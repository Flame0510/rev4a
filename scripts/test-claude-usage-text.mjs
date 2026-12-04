#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as parse from '../lib/subscription-claude-parse.ts';

const require = createRequire(import.meta.url);
const plain = (value) => JSON.parse(JSON.stringify(value));
const NOW = Date.parse('2026-12-04T15:00:00Z');
const SAMPLE = `You are currently using your subscription to power your Claude Code usage

Current session: 21% used · resets Dec 4, 6:30pm (Europe/Rome)
Current week (all models): 86% used · resets Dec 5, 11pm (Europe/Rome)

What's contributing to your usage?
Approximate · sessions on this machine only · shares overlap

Last 24h · 320 requests · 21 sessions
  58%  Review sessions active over many hours · whole sessions with requests in 8 or more separate hours
  57%  Turn off openclaw when you don't need it
  43%  Turn off skills you don't use · 16k tokens per request
  25%  Compact before you step away · run /compact
  24%  Run fewer sessions at once · up to 5 at once
  Top skills: /openclaw-skills:memory-archive-audit 7%, /openclaw-skills:redazio-commit-and-pr 1%
  Top plugins: openclaw-skills 8%
  Top MCP servers: openclaw 57%

Last 7d · 2639 requests · 138 sessions
  61%  Turn off openclaw when you don't need it
  57%  Start fresh when you switch tasks · run /clear
  51%  Check which models your subagents use · share covers whole sessions, not only subagents
  51%  Review sessions active over many hours · whole sessions with requests in 8 or more separate hours
  26%  Turn off skills you don't use · 16k tokens per request
  Top skills: /openclaw-skills:memory-archive-audit 1%, /openclaw-skills:redazio-trello 1%
  Top subagents: general-purpose 18%
  Top plugins: openclaw-skills 5%
  Top MCP servers: openclaw 61%`;
const envelope = (result, extra = {}) => JSON.stringify({
  result, local_command: 'usage', type: 'result', subtype: 'success', is_error: false, num_turns: 0,
  total_cost_usd: 0, duration_ms: 5800, credential_expires_at: 'private-expiry', session_id: 'private-session',
  uuid: 'private-uuid', usage: { input_tokens: 0 }, modelUsage: {}, ...extra,
});
const read = (result, now = NOW) => parse.parseClaudeUsageText(envelope(result), now);
const session = (when, percent = 21) => `Current session: ${percent}% used · resets ${when}`;
const SESSION = session('Dec 4, 6:30pm (Europe/Rome)');
const WINDOWS = [
  { label: '5 hours', usedPercent: 21, resetAt: '2026-12-04T17:30:00.000Z' },
  { label: 'Week', usedPercent: 86, resetAt: '2026-12-05T22:00:00.000Z' },
];

test('parses the verbatim usage result and exposes only quota windows and advice', () => {
  const parsed = parse.parseClaudeUsageText(`Startup warning {details}\n${envelope(SAMPLE)}\n`, NOW);
  assert.deepEqual(Object.keys(parsed), ['windows', 'insights']);
  assert.deepEqual(parsed.windows, WINDOWS);
  const [day, week] = parsed.insights;
  assert.deepEqual([day.period, day.requests, day.sessions], ['24h', 320, 21]);
  assert.deepEqual([week.period, week.requests, week.sessions], ['7d', 2639, 138]);
  assert.deepEqual(day.items.map((item) => item.percent), [58, 57, 43, 25, 24]);
  assert.deepEqual(day.items[0], {
    percent: 58,
    text: 'Review sessions active over many hours · whole sessions with requests in 8 or more separate hours',
  });
  assert.deepEqual(week.items.map((item) => item.percent), [61, 57, 51, 51, 26]);
  assert.deepEqual(day.top, [
    { label: 'Top skills', text: '/openclaw-skills:memory-archive-audit 7%, /openclaw-skills:redazio-commit-and-pr 1%' },
    { label: 'Top plugins', text: 'openclaw-skills 8%' },
    { label: 'Top MCP servers', text: 'openclaw 57%' },
  ]);
  assert.deepEqual(week.top.map((entry) => entry.label), ['Top skills', 'Top subagents', 'Top plugins', 'Top MCP servers']);
  assert.doesNotMatch(JSON.stringify(parsed), /private-|credential_expires_at|num_turns|modelUsage/);
});

test('finds the result among JSON and plain-text diagnostics', () => {
  const stdout = `{"warning":"Before Claude starts"}\n${envelope(SESSION)}\nStartup warning {details}\n`;
  assert.deepEqual(parse.parseClaudeUsageText(stdout, NOW), read(SESSION));
  const pretty = JSON.stringify(JSON.parse(envelope(SESSION)), null, 2);
  assert.deepEqual(parse.parseClaudeUsageText(`Startup warning\n${pretty}\nStartup warning {details}`, NOW), read(SESSION));
});

test('handles single and per-model windows, clips model names and clamps quota percentages', () => {
  assert.deepEqual(read(SESSION), { windows: [WINDOWS[0]], insights: [] });
  const fable = 'Current week (Fable): 0% used · resets Dec 8, 3:59pm (Europe/Rome)';
  assert.deepEqual(read(`${SAMPLE}\n${fable}`).windows, [
    ...WINDOWS, { label: 'Week · Fable', usedPercent: 0, resetAt: '2026-12-08T14:59:00.000Z' },
  ]);
  const model = 'M'.repeat(50);
  const { windows, insights } = read(`${session('6:30pm', 100)}
Current week (  ${model}  ): 130% used · resets Dec 5, 11pm (Europe/Rome)
${session('6:30pm', -2)}
Last 24h · 320 requests · 21 sessions
  58%  A line outside the advice section`);
  assert.deepEqual(windows.map(({ usedPercent }) => usedPercent), [100, 100, 0]);
  assert.equal(windows[1].label, `Week · ${model.slice(0, 40)}`);
  assert.deepEqual(insights, []);
});

test('requires a usable quota line in a successful usage or result envelope', () => {
  for (const stdout of [
    undefined, null, {}, '', 'garbage', SESSION, '{not JSON}', envelope(SESSION, { is_error: true }),
    envelope(undefined), envelope(5), envelope('No limits available'),
    envelope(SESSION, { local_command: 'different', type: 'other' }),
    `[${envelope(SESSION)}]`,
    envelope(SAMPLE.slice(SAMPLE.indexOf("What's contributing"))),
  ]) {
    assert.equal(parse.parseClaudeUsageText(stdout, NOW), null);
  }
  for (const extra of [{ local_command: undefined }, { type: undefined }]) {
    assert.deepEqual(parse.parseClaudeUsageText(envelope(SESSION, extra), NOW), read(SESSION));
  }
});

test('handles time zones, missing dates, the year boundary and DST', () => {
  const reset = (when, now = NOW) => read(session(when), now).windows[0].resetAt;
  assert.equal(reset('Dec 4, 6:30pm'), null);
  assert.equal(reset('Dec 4, 6:30pm (Europe/Invalid)'), null);
  assert.equal(reset('Dec 4, 7:30pm (PST)'), null);
  assert.equal(reset('Dec 4, 7:30pm (AET)'), null);
  assert.equal(reset('Dec 4, 7:30pm (UTC)'), '2026-12-04T19:30:00.000Z');
  assert.equal(reset('Dec 13, 6:30pm (Europe/Rome)'), null);
  assert.equal(reset('Dec 12, 4pm (Europe/Rome)'), '2026-12-12T15:00:00.000Z');
  assert.equal(reset('Dec 12, 4:01pm (Europe/Rome)'), null);
  assert.equal(reset('Dec 4, 2pm (Europe/Rome)'), null);
  assert.equal(reset('6:30pm (Europe/Rome)'), '2026-12-04T17:30:00.000Z');
  assert.equal(reset('6:30pm (Europe/Rome)', Date.parse('2026-12-04T17:30:00Z')), '2026-12-05T17:30:00.000Z');
  assert.equal(reset('Jan 1, 12am (Asia/Kolkata)', Date.parse('2026-12-31T12:00:00Z')), '2026-12-31T18:30:00.000Z');
  assert.equal(reset('Mar 29, 2:30am (Europe/Rome)', Date.parse('2026-03-28T15:00:00Z')), null);
  assert.equal(reset('Oct 25, 2:30am (Europe/Rome)', Date.parse('2026-10-25T00:45:00Z')), '2026-10-25T01:30:00.000Z');
});

test('bounds and cleans advice and ignores unknown lines', () => {
  const long = 'a'.repeat(210);
  const lines = [
    SESSION, "What's contributing to your usage?", 'Last 24h · 99999999999999999 requests · 21 sessions',
    'Unknown line',
    ...Array(13).fill(`  12%  \x00\x85 ${long}  `),
    ...Array(9).fill(`  Top \x07skills: \x01 ${long} `),
    'Last 7d · 0 requests · 0 sessions', '  5%  Another tip',
    'Last 30d · 2 requests · 1 sessions', '  8%  Ignored third period',
  ];
  const { insights } = read(lines.join('\n'));
  assert.equal(insights.length, 2);
  assert.equal(insights[0].requests, null);
  assert.equal(insights[0].items.length, 12);
  assert.equal(insights[0].top.length, 8);
  assert.deepEqual(insights[0].items[0], { percent: 12, text: long.slice(0, 200) });
  assert.deepEqual(insights[0].top[0], { label: 'Top skills', text: long.slice(0, 200) });
  assert.deepEqual(insights[1], { period: '7d', requests: 0, sessions: 0, items: [{ percent: 5, text: 'Another tip' }], top: [] });
});

function evaluate(file, dependencies, globals = {}) {
  const module = { exports: {} };
  const code = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  vm.runInNewContext(ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    module, exports: module.exports, ...globals,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

test('runs the fixed local command with a 70 second host timeout', async () => {
  assert.equal(parse.CLAUDE_USAGE_COMMAND, 'cd /tmp && timeout 60 /root/.local/bin/claude -p /usage --output-format json 2>&1; true');
  assert.doesNotMatch(parse.CLAUDE_USAGE_COMMAND, /\$\{|\$\(|credentials/);
  let output = envelope(SAMPLE);
  const runner = evaluate('lib/claude-probe.ts', {
    '@/lib/subscription-claude-parse': { ...parse, parseClaudeUsageText: (stdout) => parse.parseClaudeUsageText(stdout, NOW) },
    '@/lib/docker-exec': {
      dockerExec: async (...args) => {
        assert.deepEqual(plain(args), ['fixture-container', ['sh', '-c', parse.CLAUDE_USAGE_COMMAND], { timeoutMs: 70_000 }]);
        if (output instanceof Error) throw output;
        return output;
      },
    },
  });
  assert.deepEqual(plain(await runner.runClaudeUsage('fixture-container')), read(SAMPLE));
  for (output of ['Unknown command /usage', envelope('Could not read quota'), new Error('private exec error')]) {
    assert.deepEqual(plain(await runner.runClaudeUsage('fixture-container')), { failed: true });
  }
});

/** The real terms register and read logic, with fake commands and clock. One fresh context per call. */
function harness({ usage, probe, emails = ['fixture@example.invalid', 'other@example.invalid'] }) {
  const calls = [];
  const clock = { now: Date.parse('2026-12-04T15:00:00Z') };
  const FakeDate = class extends Date { static now() { return clock.now; } };
  const real = evaluate('lib/claude-probe.ts', {
    '@/lib/subscription-claude-parse': parse,
    '@/lib/docker-exec': { dockerExec: async () => { throw new Error('no docker in tests'); } },
  }, { Date: FakeDate });
  const probeModule = {
    ...real,
    runClaudeUsage: async (container) => { calls.push(`${container}:usage`); return usage(container); },
    runClaudeProbe: async (container) => { calls.push(`${container}:probe`); return probe(container); },
  };
  const logs = [];
  const mod = evaluate('lib/subscription-claude-usage.ts', {
    '@/lib/subscriptions-parse': require('../lib/subscriptions-parse.js'),
    '@/lib/subscriptions': { subscriptionGeneration: () => 0 },
    '@/lib/subscription-claude': { findClaudeSources: async () => new Map(emails.map((e, n) => [e, `c${n + 1}`])), claudePlanFor: () => 'Pro' },
    '@/lib/subscription-claude-parse': parse,
    '@/lib/claude-probe': probeModule,
  }, { console: { info: (line) => logs.push(line) }, Date: FakeDate });
  const email = emails[0];
  return { mod, real, calls, logs, clock, email, get: (opts = {}) => mod.getClaudeUsage({ email, ...opts }) };
}
const flushAll = () => new Promise((resolve) => setImmediate(resolve));
const sorted = (list) => [...list].sort();

test('first read: one probe for the terms and /usage for the quotas; then /usage only until the terms answer ages', async () => {
  const h = harness({ usage: () => read(SAMPLE), probe: () => ({ windows: WINDOWS }) });
  assert.deepEqual(plain((await h.get()).accounts[0].insights), read(SAMPLE).insights);
  assert.deepEqual(sorted(h.calls.splice(0)), ['c1:probe', 'c1:usage']);
  await h.get();
  assert.deepEqual(h.calls.splice(0), [], 'cache hit, terms answer fresh');
  await h.get({ refresh: true });
  assert.deepEqual(h.calls.splice(0), ['c1:usage'], 'a refresh of a known account costs no tokens');
  h.clock.now += 30 * 60_000;
  await h.get();
  assert.deepEqual(sorted(h.calls.splice(0)), ['c1:probe', 'c1:usage'], 'the terms answer is asked again after 30 minutes');
  assert.ok(h.logs.every((line) => !line.includes('@')), 'no email in logs');
});

test('a terms-required answer wins over quotas, is asked again on every read, and clears on a probe without it', async () => {
  let haiku = { termsRequired: true };
  const h = harness({ usage: () => read(SAMPLE), probe: () => haiku });
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.deepEqual(sorted(h.calls.splice(0)), ['c1:probe', 'c1:usage'], 'a probe answer is reused for 60 s');
  h.clock.now += 61_000;
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.deepEqual(h.calls.splice(0), ['c1:probe'], 'quotas cached, the pending notice asked again');
  haiku = { windows: WINDOWS };
  assert.equal((await h.get({ terms: true })).accounts.length, 1);
  assert.equal(h.real.claudeTermsAnswer(h.email).required, false);
});

test('a "Check again" whose probe fails is an error, never "accepted"; a marked account stays marked', async () => {
  let haiku = { failed: true };
  const h = harness({ usage: () => read(SAMPLE), probe: () => haiku });
  const first = await h.get({ terms: true });
  assert.equal(first.accounts.length, 0);
  assert.equal(first.errors[0].message, 'Could not check the Anthropic terms for this account. Try again.');
  h.real.recordClaudeTerms(h.email, true, h.real.beginClaudeTermsCall());
  assert.equal((await h.get({ terms: true })).errors[0].code, 'terms-required');
  assert.equal((await h.get()).errors[0].code, 'terms-required', 'a failed probe never clears the answer');
});

test('a /usage read pending when a terms answer arrives returns the terms error', async () => {
  let release;
  const h = harness({ usage: () => new Promise((resolve) => { release = () => resolve(read(SAMPLE)); }), probe: () => ({ windows: WINDOWS }) });
  h.real.recordClaudeTerms(h.email, false, h.real.beginClaudeTermsCall()); // known and fresh: /usage only
  const slow = h.get();
  await flushAll();
  h.real.recordClaudeTerms(h.email, true, h.real.beginClaudeTermsCall()); // the connect check meets the notice
  release();
  const late = await slow;
  assert.equal(late.accounts.length, 0);
  assert.equal(late.errors[0].code, 'terms-required');
});

test('answers that arrive out of order never overwrite a newer one (probe vs connect, connect vs connect)', async () => {
  let release;
  const h = harness({ usage: () => read(SAMPLE), probe: () => new Promise((resolve) => { release = () => resolve({ windows: WINDOWS }); }) });
  const old = h.get({ terms: true });
  await flushAll();
  h.real.recordClaudeTerms(h.email, true, h.real.beginClaudeTermsCall()); // newer: the notice
  release();
  assert.equal((await old).errors[0].code, 'terms-required');
  assert.equal(h.real.claudeTermsAnswer(h.email).required, true);
  const olderConnect = h.real.beginClaudeTermsCall();
  const newerConnect = h.real.beginClaudeTermsCall();
  h.real.recordClaudeTerms(h.email, true, newerConnect);
  h.real.recordClaudeTerms(h.email, false, olderConnect);
  assert.equal(h.real.claudeTermsAnswer(h.email).required, true);
});

test('the whole response is assembled after every account answered', async () => {
  let releaseOther;
  const h = harness({
    usage: (container) => (container === 'c2' ? new Promise((resolve) => { releaseOther = () => resolve(read(SAMPLE)); }) : read(SAMPLE)),
    probe: () => ({ windows: WINDOWS }),
  });
  const all = h.mod.getClaudeUsage({});
  await flushAll(); await flushAll();
  h.real.recordClaudeTerms(h.email, true, h.real.beginClaudeTermsCall()); // A meets the notice while B is slow
  releaseOther();
  const response = await all;
  assert.deepEqual(plain(response.accounts.map((a) => a.email)), ['other@example.invalid']);
  assert.equal(response.errors[0].code, 'terms-required');
});

test('one probe per account at a time: a /usage fallback and a terms check share it', async () => {
  let release; let probes = 0;
  const h = harness({ usage: () => ({ failed: true }), probe: () => { probes++; return new Promise((resolve) => { release = () => resolve({ windows: WINDOWS }); }); } });
  const a = h.get({ refresh: true }); const b = h.get({ terms: true });
  await flushAll(); await flushAll(); release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(probes, 1);
  assert.equal(ra.accounts[0].windows.length, WINDOWS.length);
  assert.equal('insights' in rb.accounts[0], false, 'quotas from the probe carry no advice');
});

test('a terms check answers from the probe alone, without waiting for /usage', async () => {
  let usageCalls = 0;
  const h = harness({ usage: () => { usageCalls++; return new Promise(() => {}); }, probe: () => ({ termsRequired: true }) });
  const response = await h.get({ terms: true });
  assert.equal(response.errors[0].code, 'terms-required');
  assert.equal(usageCalls, 0);
});

test('older Claude Code: a probe answer is reused by the /usage fallback; a failed probe is not retried at once', async () => {
  let haiku = { windows: WINDOWS }; let probes = 0;
  const h = harness({ usage: () => ({ failed: true }), probe: () => { probes++; return haiku; } });
  const first = await h.get();
  assert.equal(first.accounts.length, 1);
  assert.equal(probes, 1, 'terms probe and quota fallback share one call');
  haiku = { failed: true };
  const h2 = harness({ usage: () => read(SAMPLE), probe: () => { probes++; return haiku; } });
  probes = 0;
  await h2.get();
  h2.clock.now += 60_000; await h2.get({ refresh: true });
  h2.clock.now += 60_000; await h2.get({ refresh: true });
  assert.equal(probes, 1, 'periodic reads wait 3 minutes after a failed probe');
  h2.clock.now += 61_000; await h2.get({ refresh: true });
  assert.equal(probes, 2);
});

test('parsing stays bounded on huge outputs', () => {
  const env = (r) => JSON.stringify({ type: 'result', local_command: 'usage', is_error: false, result: r });
  const rows = 'Current session: 3% used · resets Dec 4, 6:30pm (Europe/Rome)\n'.repeat(8000);
  const started = Date.now();
  const parsed = parse.parseClaudeUsageText(env(rows), NOW);
  assert.ok(parsed.windows.length <= 8);
  assert.ok(Date.now() - started < 300, 'well under the event-loop budget');
});
