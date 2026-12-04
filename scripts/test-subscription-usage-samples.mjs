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
  const openai = load('lib/subscription-usage.ts', {
    '@/lib/subscriptions': subscriptions,
    '@/lib/subscriptions-parse': parse,
    '@/lib/gateway-cli': { gatewayCliArgv: (argv) => argv },
    '@/lib/docker-exec': { dockerExec: async () => openaiWindows ? JSON.stringify({
      usage: { providers: [{ provider: 'openai', accountEmail: EMAIL, windows: openaiWindows }] },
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
    assert.equal((await read(provider)).errors.length, 1);
  }
  claudeWindow = { ...account.windows[0], label: '5 hours' };
  probe = { termsRequired: true };
  termsAnswer = undefined;
  clock.now += 3 * MIN + 1;
  assert.equal((await read('anthropic', '&refresh=1')).errors[0].code, 'terms-required');
  assert.deepEqual(sampleCalls, [], 'failed reads, terms notices and cache hits write no samples');
  assert.equal(rows().length, 4);

  probe = { windows: [claudeWindow] };
  assert.equal((await read('anthropic', '&terms=1')).accounts.length, 1);
  assert.deepEqual(sampleCalls, ['anthropic']);
  assert.equal(rows().length, 5);
});
