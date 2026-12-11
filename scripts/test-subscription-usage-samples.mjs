import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import ts from 'typescript';
import * as pace from '../lib/subscription-pace.js';

const require = createRequire(import.meta.url);
const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse('2026-12-03T14:00:00Z');
const EMAIL = 'Fixture@Example.invalid';
const RESET = new Date(START + 3 * HOUR).toISOString();
const account = {
  email: EMAIL,
  plan: 'Pro',
  updatedAt: null,
  windows: [
    { label: '5h', usedPercent: 7, resetAt: RESET },
    { label: 'Week', usedPercent: 5, resetAt: null },
  ],
};

function load(file, dependencies, globals) {
  const module = { exports: {} };
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  vm.runInNewContext(outputText, {
    module, exports: module.exports, ...globals,
    require: (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

function fixture(t, journalMode = 'WAL') {
  const dir = mkdtempSync(join(tmpdir(), 'rev4a-usage-test-'));
  const path = join(dir, 'events.db');
  const db = new Database(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.pragma(`journal_mode = ${journalMode}`);
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY); INSERT INTO events VALUES (1)');
  const clock = { now: START };
  const warnings = [];
  const globals = {
    Date: class extends Date { static now() { return clock.now; } },
    console: { info: () => {}, warn: (line) => warnings.push(line) },
  };
  const samples = (sqlite = Database) => load('lib/subscription-usage-samples.ts', {
    './db': { DB_PATH: path },
    'better-sqlite3': sqlite,
    'node:crypto': { createHash },
  }, globals);
  const rows = () => db.prepare('SELECT * FROM subscription_usage_samples ORDER BY ts, provider, label').all();
  return { db, clock, globals, warnings, samples, rows };
}

test('stores one hashed sample per provider, account and label per five minutes', (t) => {
  const { samples, clock, rows } = fixture(t);
  const { recordSamples, recentSamples } = samples();
  for (let i = 0; i < 1000; i++) {
    clock.now = START + i * 300;
    recordSamples('openai', { ...account, email: i % 2 ? EMAIL.toLowerCase() : EMAIL });
  }
  const first = rows();
  assert.equal(first.length, 2);
  assert.ok(first.every(({ account }) => account === createHash('sha256').update(EMAIL.toLowerCase()).digest('hex')));
  assert.ok(!JSON.stringify(first).toLowerCase().includes(EMAIL.toLowerCase()));
  assert.equal(first[0].reset_at, Date.parse(RESET));
  assert.equal(first[1].reset_at, null);

  clock.now = START + 5 * MIN - 1;
  recordSamples('openai', account);
  assert.equal(rows().length, 2);

  clock.now = START + 5 * MIN;
  recordSamples('openai', account);
  recordSamples('anthropic', account);
  recordSamples('anthropic', { ...account, email: 'another@example.invalid' });
  recordSamples('anthropic', { ...account, email: null });
  assert.equal(rows().length, 8);
  assert.deepEqual(recentSamples('openai', EMAIL.toLowerCase(), '5h', START + 1), [
    { ts: START + 5 * MIN, resetAt: Date.parse(RESET), usedPercent: 7 },
  ]);
});

test('prunes only samples older than eight days, leaving existing events alone', (t) => {
  const { samples, db, clock, rows } = fixture(t);
  const writer = samples();
  const eightDays = 8 * 24 * HOUR;
  db.exec(`
    WITH RECURSIVE seq(id) AS (SELECT 2 UNION ALL SELECT id + 1 FROM seq WHERE id < 100000)
    INSERT INTO events SELECT id FROM seq
  `);
  writer.recordSamples('openai', account);
  const plan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM subscription_usage_samples WHERE ts < ?').all(START);
  assert.match(plan[0].detail, /SEARCH.*idx_subscription_usage_samples_ts/);
  clock.now = START + eightDays;
  writer.recordSamples('openai', account);
  assert.equal(rows().length, 4, 'the cutoff keeps entries exactly eight days old');
  clock.now++;
  writer.recordSamples('openai', account);
  assert.equal(rows().length, 2);
  assert.deepEqual(db.prepare('SELECT count(*) AS count, min(id) AS first, max(id) AS last FROM events').get(),
    { count: 100000, first: 1, last: 100000 });
});

test('samples only finite provider percentages and recognized window labels', (t) => {
  const { samples, rows } = fixture(t);
  const { parseUsageStatus } = require('../lib/subscriptions-parse.js');
  const parsed = parseUsageStatus(JSON.stringify({
    usage: { providers: [{
      provider: 'openai', accountEmail: EMAIL, windows: [
        { label: '5h', usedPercent: null },
        { label: '5 hours', usedPercent: '7' },
        { label: 'Week', usedPercent: true },
        { label: 'Weekly' },
        { label: 'week · Sonnet 4.5 (+)', usedPercent: 79.5 },
        { label: 'Week · account@example.invalid', usedPercent: 55 },
        { label: 'Week · ' + 'a'.repeat(41) + '@example.invalid', usedPercent: 30 },
        { label: 'Unrecognized', usedPercent: 40 },
      ],
    }] },
  })).accounts[0];
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.windows.slice(0, 4))), [
    { label: '5h', usedPercent: 0, resetAt: null },
    { label: '5 hours', usedPercent: 7, resetAt: null },
    { label: 'Week', usedPercent: 1, resetAt: null },
    { label: 'Weekly', usedPercent: 0, resetAt: null },
  ]);
  const history = samples();
  history.recordSamples('openai', parsed);
  history.recordSamples('anthropic', {
    ...account,
    windows: [
      { label: '5H', usedPercent: 0, resetAt: RESET },
      { label: 'Week', usedPercent: Infinity, resetAt: RESET },
      { label: 'Week · ' + 'a'.repeat(41), usedPercent: 10, resetAt: RESET },
    ],
  });
  assert.deepEqual(rows().map(({ label, used_percent }) => [label, used_percent]), [
    ['5H', 0], ['week · Sonnet 4.5 (+)', 79.5],
  ]);
});

test('a history read error returns no samples, logs once, and recovers after retry', (t) => {
  const { samples, db, clock, warnings } = fixture(t, 'DELETE');
  const history = samples();
  history.recordSamples('openai', account);
  const read = () => history.recentSamples('openai', EMAIL, '5h', START);
  db.exec('BEGIN EXCLUSIVE');
  try {
    assert.equal(read().length, 0);
    assert.equal(read().length, 0);
    assert.deepEqual(warnings, ['[usage-samples] disabled: SQLITE_BUSY']);
  } finally {
    db.exec('ROLLBACK');
  }
  clock.now += MIN;
  assert.equal(read().length, 1);
});

test('read-only history logs one SQLite reason, omits the email and recovers after retry', (t) => {
  const { samples, clock, warnings, rows } = fixture(t);
  samples().recordSamples('openai', account);
  let readonly = true;
  function OpenDatabase(path, options) {
    return new Database(path, { ...options, readonly });
  }
  OpenDatabase.SqliteError = Database.SqliteError;
  const writer = samples(OpenDatabase);
  clock.now += 30 * MIN;
  writer.recordSamples('openai', account);
  writer.recordSamples('openai', account);
  assert.equal(writer.recentSamples('openai', EMAIL, '5h', START).length, 0);
  assert.deepEqual(warnings, ['[usage-samples] disabled: SQLITE_READONLY']);
  readonly = false;
  clock.now += MIN;
  writer.recordSamples('openai', account);
  assert.equal(rows().length, 4);
});

test('the usage route samples fresh successful reads, preserves cache hits and projects without a locked DB', async (t) => {
  const { samples, db, clock, globals, warnings, rows } = fixture(t);
  const history = samples();
  const sampleCalls = [];
  const recordSamples = (...args) => { sampleCalls.push(args[0]); history.recordSamples(...args); };
  const subscriptions = {
    subscriptionGeneration: () => 0,
    findAccountSources: async () => new Map([[EMAIL, { container: 'test-agent', name: 'Test agent' }]]),
  };
  const parse = require('../lib/subscriptions-parse.js');
  let openaiWindows = account.windows;
  let openaiEmail = EMAIL;
  const openai = load('lib/subscription-usage.ts', {
    '@/lib/subscriptions': subscriptions,
    '@/lib/subscriptions-parse': parse,
    '@/lib/gateway-cli': { gatewayCliArgv: (argv) => argv },
    '@/lib/docker-exec': { dockerExec: async () => openaiWindows ? JSON.stringify({
      usage: { providers: [{ provider: 'openai', accountEmail: openaiEmail, windows: openaiWindows }] },
    }) : '' },
  }, globals);
  let claudeWindow = { ...account.windows[0], label: '5 hours' };
  let probe = { windows: [claudeWindow] };
  let termsAnswer;
  const claude = load('lib/subscription-claude-usage.ts', {
    '@/lib/subscriptions': subscriptions,
    '@/lib/subscriptions-parse': parse,
    '@/lib/subscription-claude': { findClaudeSources: async () => new Map([[EMAIL, 'test-agent']]), claudePlanFor: () => 'Pro' },
    '@/lib/subscription-claude-parse': { CLAUDE_TERMS_MESSAGE: 'Please accept the terms.' },
    '@/lib/claude-probe': {
      claudeTermsAnswer: () => termsAnswer,
      beginClaudeTermsCall: () => 1,
      recordClaudeTerms: (_email, required) => { termsAnswer = { required, at: clock.now }; },
      runClaudeUsage: async () => claudeWindow ? { windows: [claudeWindow], insights: [] } : { failed: true },
      runClaudeProbe: async () => probe,
    },
  }, globals);
  const { GET } = load('app/api/subscriptions/usage/route.ts', {
    'next/server': require('next/server'),
    '@/lib/subscriptions-parse': parse,
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/subscriptions': { SubscriptionError: class extends Error {} },
    '@/lib/subscription-usage': openai,
    '@/lib/subscription-claude-usage': claude,
    '@/lib/subscription-providers': {
      providerFromParam: (id) => ({ id: id ?? 'openai', hasUsage: true }),
    },
    '@/lib/subscription-pace': pace,
    '@/lib/subscription-usage-samples': { ...history, recordSamples },
  }, { ...globals, URL });
  const read = async (provider, suffix = '') => {
    const response = await GET(new Request(`http://localhost/api/subscriptions/usage?provider=${provider}${suffix}`));
    assert.equal(response.status, 200);
    return response.json();
  };

  const first = (await read('openai')).accounts[0];
  assert.equal(first.windows[0].pace.basis, 'linear');
  assert.equal(first.windows[1].pace, null);
  assert.equal(first.updatedAt, null);
  assert.equal('observedAt' in first, false);
  await Promise.all([read('anthropic'), read('anthropic')]);
  await Promise.all([read('openai'), read('anthropic')]);
  assert.deepEqual(sampleCalls, ['openai', 'anthropic']);

  clock.now += 30 * MIN;
  openaiWindows = [{ ...account.windows[0], usedPercent: 34 }];
  const latest = (await read('openai')).accounts[0].windows[0].pace;
  assert.equal(latest.state, 'runs-out');
  assert.equal(latest.basis, 'recent');
  assert.equal(rows().length, 4);

  db.exec('BEGIN IMMEDIATE');
  try {
    const cached = (await read('openai')).accounts[0].windows[0].pace;
    assert.equal(cached.basis, 'recent', 'a WAL read can use committed history during a write');
    const locked = (await read('openai', '&refresh=1')).accounts[0].windows[0].pace;
    assert.equal(locked.basis, 'linear');
    assert.deepEqual(warnings, ['[usage-samples] disabled: SQLITE_BUSY']);
  } finally {
    db.exec('ROLLBACK');
  }

  clock.now += 5 * MIN;
  sampleCalls.length = 0;
  openaiWindows = null;
  claudeWindow = null;
  probe = { failed: true };
  for (const provider of ['openai', 'anthropic']) {
    assert.equal((await read(provider, '&refresh=1')).errors.length, 1);
  }
  const retained = await read('openai');
  assert.deepEqual(retained.errors, []);
  assert.equal(retained.accounts[0].windows[0].usedPercent, 34);
  assert.equal(retained.accounts[0].stale, true);
  assert.equal(retained.accounts[0].refreshing, false);
  assert.equal((await read('anthropic')).errors.length, 1, 'the last Claude reading is already over 30 minutes old');
  claudeWindow = { ...account.windows[0], label: '5 hours' };
  probe = { termsRequired: true };
  termsAnswer = undefined;
  clock.now += 3 * MIN + 1;
  assert.equal((await read('anthropic', '&refresh=1')).errors[0].code, 'terms-required');
  assert.deepEqual(sampleCalls, [], 'failed reads, terms notices and cache hits write no samples');
  assert.equal(rows().length, 4);

  probe = { windows: [claudeWindow] };
  clock.now += 10_000;
  assert.equal((await read('anthropic', '&terms=1')).accounts.length, 1);
  assert.deepEqual(sampleCalls, ['anthropic']);
  assert.equal(rows().length, 5);

  openaiEmail = 'different@example.invalid';
  openaiWindows = account.windows;
  const relabelled = (await read('openai', '&refresh=1')).accounts[0];
  assert.equal(relabelled.email, EMAIL);
  assert.deepEqual(sampleCalls, ['anthropic'], 'the single-account fallback remains display-only');
  assert.equal(rows().length, 5);
});

test('the usage route looks up history at observation time and refuses cross-site terms checks', async () => {
  let now = START;
  const calls = [];
  const { GET } = load('app/api/subscriptions/usage/route.ts', {
    'next/server': require('next/server'),
    '@/lib/subscriptions-parse': require('../lib/subscriptions-parse.js'),
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/subscriptions': { SubscriptionError: class extends Error {} },
    '@/lib/subscription-usage': { getSubscriptionUsage: assert.fail },
    '@/lib/subscription-claude-usage': {
      getClaudeUsage: async (opts) => {
        calls.push(opts);
        return { accounts: [{ ...account, updatedAt: new Date(START).toISOString() }], errors: [] };
      },
    },
    '@/lib/subscription-providers': { providerFromParam: (id) => ({ id, hasUsage: true }) },
    '@/lib/subscription-pace': pace,
    '@/lib/subscription-usage-samples': {
      recordSamples: assert.fail, sampleEligible: () => true,
      recentSamples: (_provider, _email, _label, since) => {
        assert.equal(since, START - 3 * HOUR);
        return [{ ts: START - 3 * HOUR, resetAt: Date.parse(RESET), usedPercent: 5 }];
      },
    },
  }, { Date: class extends Date { static now() { return now; } }, URL });
  const url = 'http://localhost/api/subscriptions/usage?provider=anthropic';
  const crossSite = { headers: { 'Sec-Fetch-Site': 'cross-site' } };
  const refused = await GET(new Request(url + '&terms=1', crossSite));
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: 'Cross-site request refused' });
  assert.equal(calls.length, 0);

  for (const [suffix, init] of [['', crossSite], ['&terms=1', undefined], ['&terms=1', { headers: { 'Sec-Fetch-Site': 'same-origin' } }]]) {
    const response = await GET(new Request(url + suffix, init));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).accounts[0].windows[0].pace.basis, 'recent');
    now += 60_000;
  }
  assert.deepEqual(calls.map(({ terms }) => terms), [false, true, true]);
});

test('a malformed percentage drops only its own window; a clipped label is never sampled', (t) => {
  const { samples, rows } = fixture(t);
  const { parseUsageStatus } = require('../lib/subscriptions-parse.js');
  const parsed = parseUsageStatus(JSON.stringify({
    usage: { providers: [{
      provider: 'openai', accountEmail: EMAIL, windows: [
        { label: '5h', usedPercent: { toString: null } },
        { label: 'Week', usedPercent: 43 },
        { label: 'Week · ' + 'b'.repeat(40) + 'X', usedPercent: 10 },
        { label: 'Week · ' + 'b'.repeat(40) + 'Y', usedPercent: 38 },
      ],
    }] },
  })).accounts[0];
  assert.equal(parsed.windows.length, 3, 'the window whose percentage throws is dropped');
  assert.equal(parsed.windows[0].label, 'Week');
  assert.equal(parsed.windows[0].usedPercent, 43);
  const { sampleEligible } = samples();
  assert.equal(sampleEligible(parsed.windows[1]), false, 'a clipped label is not used for history lookups either');
  assert.equal(sampleEligible(parsed.windows[0]), true);
  samples().recordSamples('openai', parsed);
  assert.deepEqual(rows().map(({ label, used_percent }) => [label, used_percent]), [['Week', 43]]);
});

test('a ChatGPT reading relabelled from another account never looks up the requested account history', async () => {
  const relabelled = { ...account, updatedAt: new Date(START).toISOString() };
  Object.defineProperty(relabelled, 'unverifiedAccount', { value: true });
  const { GET } = load('app/api/subscriptions/usage/route.ts', {
    'next/server': require('next/server'),
    '@/lib/subscriptions-parse': require('../lib/subscriptions-parse.js'),
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/subscriptions': { SubscriptionError: class extends Error {} },
    '@/lib/subscription-usage': { getSubscriptionUsage: async () => ({ accounts: [relabelled], errors: [] }) },
    '@/lib/subscription-claude-usage': { getClaudeUsage: assert.fail },
    '@/lib/subscription-providers': { providerFromParam: (id) => ({ id: id ?? 'openai', hasUsage: true }) },
    '@/lib/subscription-pace': pace,
    '@/lib/subscription-usage-samples': { recordSamples: () => {}, sampleEligible: () => true, recentSamples: assert.fail },
  }, { Date: class extends Date { static now() { return START; } }, URL });
  const response = await GET(new Request('http://localhost/api/subscriptions/usage?provider=openai'));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.accounts[0].windows[0].pace?.basis ?? 'linear', 'linear');
  assert.equal('unverifiedAccount' in body.accounts[0], false, 'the marker is never serialised');
});

test('a provider email clipped at 200 characters is never a verified match', () => {
  const { parseUsageStatus } = require('../lib/subscriptions-parse.js');
  const long = `${'a'.repeat(190)}@example.invalid`; // 206 characters
  const [parsed] = parseUsageStatus(JSON.stringify({ usage: { providers: [{ provider: 'openai', accountEmail: long, windows: [{ label: 'Week', usedPercent: 88 }] }] } })).accounts;
  assert.equal(parsed.email.length, 200);
  assert.equal(parsed.emailClipped, true);
  assert.equal('emailClipped' in JSON.parse(JSON.stringify(parsed)), false, 'internal marker, never serialised');
  const [short] = parseUsageStatus(JSON.stringify({ usage: { providers: [{ provider: 'openai', accountEmail: 'a@example.invalid', windows: [{ label: 'Week', usedPercent: 1 }] }] } })).accounts;
  assert.equal(short.emailClipped, undefined);
});
