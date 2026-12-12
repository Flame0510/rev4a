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

Current session: 32% used · resets Dec 4, 7:15pm (Europe/Rome)
Current week (all models): 63% used · resets Dec 7, 9pm (Europe/Rome)

What's contributing to your usage?
Approximate · sessions on this machine only · shares overlap

Last 24h · 137 requests · 12 sessions
  47%  Review long-running sessions · sessions active across six separate hours
  42%  Turn off unused integrations
  36%  Review active skills · 9k tokens per request
  19%  Shorten retained context · run /compact
  12%  Review parallel work · up to 3 sessions at once
  Top skills: /example-skill-a 4%, /example-skill-b 2%
  Top plugins: example-plugin 6%
  Top MCP servers: example-mcp 42%

Last 7d · 924 requests · 54 sessions
  54%  Turn off unused integrations
  49%  Start fresh when changing tasks · run /clear
  39%  Review subagent models · share covers the full session
  39%  Review long-running sessions · sessions active across six separate hours
  18%  Review active skills · 9k tokens per request
  Top skills: /example-skill-a 4%, /example-skill-c 3%
  Top subagents: example-subagent 11%
  Top plugins: example-plugin 7%
  Top MCP servers: example-mcp 54%`;
const envelope = (result, extra = {}) => JSON.stringify({
  result, local_command: 'usage', type: 'result', subtype: 'success', is_error: false, num_turns: 0,
  total_cost_usd: 0, duration_ms: 5800, credential_expires_at: 'private-expiry', session_id: 'private-session',
  uuid: 'private-uuid', usage: { input_tokens: 0 }, modelUsage: {}, ...extra,
});
const read = (result, now = NOW) => parse.parseClaudeUsageText(envelope(result), now);
const session = (when, percent = 32) => `Current session: ${percent}% used · resets ${when}`;
const SESSION = session('Dec 4, 7:15pm (Europe/Rome)');
const WINDOWS = [
  { label: '5 hours', usedPercent: 32, resetAt: '2026-12-04T18:15:00.000Z' },
  { label: 'Week', usedPercent: 63, resetAt: '2026-12-07T20:00:00.000Z' },
];

test('parses a synthetic usage result and exposes only quota windows and advice', () => {
  const parsed = parse.parseClaudeUsageText(`Startup warning {details}\n${envelope(SAMPLE)}\n`, NOW);
  assert.deepEqual(Object.keys(parsed), ['windows', 'insights']);
  assert.deepEqual(parsed.windows, WINDOWS);
  const [day, week] = parsed.insights;
  assert.deepEqual([day.period, day.requests, day.sessions], ['24h', 137, 12]);
  assert.deepEqual([week.period, week.requests, week.sessions], ['7d', 924, 54]);
  assert.deepEqual(day.items.map((item) => item.percent), [47, 42, 36, 19, 12]);
  assert.deepEqual(day.items[0], {
    percent: 47,
    text: 'Review long-running sessions · sessions active across six separate hours',
  });
  assert.deepEqual(week.items.map((item) => item.percent), [54, 49, 39, 39, 18]);
  assert.deepEqual(day.top, [
    { label: 'Top skills', text: '/example-skill-a 4%, /example-skill-b 2%' },
    { label: 'Top plugins', text: 'example-plugin 6%' },
    { label: 'Top MCP servers', text: 'example-mcp 42%' },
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
Last 24h · 137 requests · 12 sessions
  58%  A line outside the advice section`);
  assert.deepEqual(windows.map(({ usedPercent }) => usedPercent), [100, 100, 0]);
  assert.equal(windows[1].label, `Week · ${model.slice(0, 40)}`);
  assert.equal(windows[1].providerLabel, `Week · ${model}`);
  assert.equal(Object.keys(windows[1]).includes('providerLabel'), false);
  assert.deepEqual(insights, []);
});

test('reads every window when Claude Code adds a progress part before the reset (2.1.346+)', () => {
  const text = `You are currently using your subscription to power your Claude Code usage

Current session: 89% used · 4h 56m of 5h · resets Dec 4, 7:15pm (Europe/Rome)
Current week (all models): 52% used · day 2 of 7 · resets Dec 7, 9pm (Europe/Rome)
Current week (Fable): 75% used · resets Dec 8, 3:59pm (Europe/Rome)`;
  assert.deepEqual(read(text).windows, [
    { label: '5 hours', usedPercent: 89, resetAt: '2026-12-04T18:15:00.000Z' },
    { label: 'Week', usedPercent: 52, resetAt: '2026-12-07T20:00:00.000Z' },
    { label: 'Week · Fable', usedPercent: 75, resetAt: '2026-12-08T14:59:00.000Z' },
  ]);
  // The reset part is found wherever it sits; unknown parts are ignored; a window without a reset still counts.
  assert.deepEqual(read('Current session: 10% used · resets Dec 4, 7:15pm (Europe/Rome) · new part').windows,
    [{ label: '5 hours', usedPercent: 10, resetAt: '2026-12-04T18:15:00.000Z' }]);
  assert.deepEqual(read('Current session: 10% used · 1h of 5h').windows, [{ label: '5 hours', usedPercent: 10, resetAt: null }]);
  assert.deepEqual(read('Current session: 10% used').windows, [{ label: '5 hours', usedPercent: 10, resetAt: null }]);
  // An empty part is not a quota line.
  for (const line of ['Current session: 10% used · ', 'Current session: 10% used ·  · resets 7:15pm (UTC)', 'Current session: 10% usedx']) {
    assert.equal(read(line), null, line);
  }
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

test('bounds session and weekly resets and handles time zones, year boundaries and DST', () => {
  const reset = (when, now = NOW) => read(session(when), now).windows[0].resetAt;
  const week = (when, now = NOW) => read(`Current week (all models): 21% used · resets ${when}`, now).windows[0].resetAt;
  assert.equal(reset('Dec 4, 6:30pm'), null);
  assert.equal(reset('Dec 4, 6:30pm (Europe/Invalid)'), null);
  assert.equal(reset('Dec 4, 7:30pm (PST)'), null);
  assert.equal(reset('Dec 4, 7:30pm (AET)'), null);
  assert.equal(reset('Dec 4, 7:30pm (UTC)'), '2026-12-04T19:30:00.000Z');
  assert.equal(week('Dec 13, 6:30pm (Europe/Rome)'), null);
  assert.equal(week('Dec 12, 4pm (Europe/Rome)'), '2026-12-12T15:00:00.000Z');
  assert.equal(week('Dec 12, 4:01pm (Europe/Rome)'), null);
  assert.equal(reset('8:05pm (UTC)'), '2026-12-04T20:05:00.000Z');
  assert.equal(reset('8:06pm (UTC)'), null);
  assert.equal(reset('Dec 4, 2pm (Europe/Rome)'), null);
  assert.equal(reset('6:30pm (Europe/Rome)'), '2026-12-04T17:30:00.000Z');
  assert.equal(reset('6pm (Europe/Rome)', Date.parse('2026-12-04T17:00:01Z')), null);
  assert.equal(week('6pm (Europe/Rome)', Date.parse('2026-12-04T17:00:01Z')), '2026-12-05T17:00:00.000Z');
  assert.equal(reset('Jan 1, 12am (Asia/Kolkata)', Date.parse('2026-12-31T14:00:00Z')), '2026-12-31T18:30:00.000Z');
  assert.equal(reset('Mar 29, 2:30am (Europe/Rome)', Date.parse('2026-03-28T15:00:00Z')), null);
  assert.equal(reset('Oct 25, 2:30am (Europe/Rome)', Date.parse('2026-10-25T00:45:00Z')), '2026-10-25T01:30:00.000Z');
});

test('an overflowed usage percentage keeps its display shape but is unverified', () => {
  const { windows: [window] } = read(session('7:15pm (Europe/Rome)', '9'.repeat(310)));
  assert.equal(window.unverifiedPercent, true);
  assert.deepEqual(plain(window), { ...WINDOWS[0], usedPercent: 100 });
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
  assert.equal(parse.CLAUDE_USAGE_COMMAND, 'cd /tmp && timeout 60 /root/.local/bin/claude -p /usage --tools "" --strict-mcp-config --setting-sources "" --no-session-persistence --output-format json 2>&1; true');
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
  const generation = { current: 0 };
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
    '@/lib/subscriptions': { subscriptionGeneration: () => generation.current },
    '@/lib/subscription-claude': { findClaudeSources: async () => new Map(emails.map((e, n) => [e, `c${n + 1}`])), claudePlanFor: () => 'Pro' },
    '@/lib/subscription-claude-parse': parse,
    '@/lib/claude-probe': probeModule,
  }, { console: { info: (line) => logs.push(line) }, Date: FakeDate });
  const email = emails[0];
  return { mod, real, calls, logs, clock, email, generation, get: (opts = {}) => mod.getClaudeUsage({ email, ...opts }) };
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

test('a terms notice wins over quotas and is rechecked at most once a minute on ordinary reads', async () => {
  let haiku = { termsRequired: true };
  const h = harness({ usage: () => read(SAMPLE), probe: () => haiku });
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.deepEqual(sorted(h.calls.splice(0)), ['c1:probe', 'c1:usage'], 'a probe answer is reused for 60 s');
  h.clock.now += 61_000;
  assert.equal((await h.get()).errors[0].code, 'terms-required');
  assert.deepEqual(h.calls.splice(0), ['c1:probe'], 'quotas cached, the pending notice asked again');
  haiku = { windows: WINDOWS };
  h.clock.now += 10_000;
  assert.equal((await h.get({ terms: true })).accounts.length, 1);
  assert.equal(h.real.claudeTermsAnswer(h.email).required, false);
});

test('a "Check again" whose probe fails is an error, never "accepted"; a marked account stays marked', async () => {
  const h = harness({ usage: () => read(SAMPLE), probe: () => ({ failed: true }) });
  const first = await h.get({ terms: true });
  assert.equal(first.accounts.length, 0);
  assert.equal(first.errors[0].message, 'Could not check the Anthropic terms for this account. Try again.');
  h.real.recordClaudeTerms(h.email, true, h.real.beginClaudeTermsCall());
  assert.deepEqual(plain(await h.get({ terms: true })), plain(first));
  assert.equal(h.real.claudeTermsAnswer(h.email).required, true);
  assert.equal((await h.get()).errors[0].code, 'terms-required', 'a failed probe never clears the answer');
});

test('an explicit email with no running source returns a check error', async () => {
  const h = harness({ emails: [], usage: assert.fail, probe: assert.fail });
  const email = 'missing@example.invalid';
  h.real.recordClaudeTerms(email, true, h.real.beginClaudeTermsCall());
  assert.deepEqual(plain(await h.get({ email, terms: true })), {
    accounts: [], errors: [{ email, message: h.mod.CLAUDE_TERMS_CHECK_ERROR }],
  });
  assert.deepEqual(plain(await h.get({ email })), { accounts: [], errors: [] });
  assert.deepEqual(h.calls, []);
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

test('an older terms notice superseded by a clear register answer returns the check error', async () => {
  let release;
  const h = harness({ usage: assert.fail, probe: () => new Promise((resolve) => { release = resolve; }) });
  const check = h.get({ terms: true });
  await flushAll();
  h.real.recordClaudeTerms(h.email, false, h.real.beginClaudeTermsCall());
  release({ termsRequired: true });
  assert.deepEqual(plain(await check), {
    accounts: [], errors: [{ email: h.email, message: h.mod.CLAUDE_TERMS_CHECK_ERROR }],
  });
  assert.equal(h.real.claudeTermsAnswer(h.email).required, false);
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

test('a successful terms check repairs failed or absent quotas and preserves local advice', async () => {
  for (const previous of ['failed', 'absent', 'local']) {
    let result = { termsRequired: true };
    const h = harness({
      usage: () => previous === 'local' ? read(SAMPLE) : { failed: true },
      probe: () => result,
    });
    if (previous !== 'absent') {
      assert.equal((await h.get()).errors[0].code, 'terms-required');
      h.clock.now += 10_000;
    }
    result = { windows: WINDOWS };
    const checked = (await h.get({ terms: true })).accounts[0];
    assert.ok(checked);
    assert.equal('insights' in checked, false);
    h.calls.length = 0;
    h.clock.now += 1000;
    const cached = (await h.get()).accounts[0];
    assert.deepEqual(h.calls, []);
    assert.deepEqual(plain(cached.windows), WINDOWS);
    if (previous === 'local') assert.deepEqual(plain(cached.insights), read(SAMPLE).insights);
    else assert.deepEqual(plain(cached), plain(checked));
  }
});

test('a terms check started before a subscription change cannot populate its quota cache', async () => {
  let release; let probes = 0;
  const h = harness({ usage: () => read(SAMPLE), probe: () => (++probes === 1 ? new Promise((resolve) => { release = resolve; }) : { windows: WINDOWS }) });
  const check = h.get({ terms: true });
  await flushAll();
  h.generation.current++;
  release({ windows: WINDOWS });
  assert.equal((await check).accounts.length, 1);
  // The old probe answered for the previous agent: the register ignores it, so the next read asks the
  // current agent with a real call, and reads its quotas from /usage (with advice), not the old probe.
  assert.equal(h.real.claudeTermsAnswer(h.email), null);
  assert.deepEqual(plain((await h.get()).accounts[0].insights), read(SAMPLE).insights);
  assert.deepEqual(sorted(h.calls), ['c1:probe', 'c1:probe', 'c1:usage']);
});

test('the fallback and pending terms polls share the failed-probe cooldown', async () => {
  for (const required of [false, true]) {
    const h = harness({ usage: () => ({ failed: true }), probe: () => ({ failed: true }) });
    h.real.recordClaudeTerms(h.email, required, h.real.beginClaudeTermsCall());
    await h.get();
    h.clock.now += 61_000;
    const cachedFailure = await h.get();
    assert.equal(cachedFailure.errors[0].code, required ? 'terms-required' : undefined);
    h.clock.now += 118_999;
    await h.get();
    assert.equal(h.calls.filter((call) => call === 'c1:probe').length, 1);
    h.clock.now++;
    await h.get();
    assert.equal(h.calls.filter((call) => call === 'c1:probe').length, 2);
  }
});

test('explicit checks reuse the last result inside ten seconds and can bypass a failed probe cooldown', async () => {
  let result = { failed: true };
  const h = harness({ usage: assert.fail, probe: () => result });
  const failed = await h.get({ terms: true });
  result = { windows: WINDOWS };
  h.clock.now += 9999;
  assert.deepEqual(plain(await h.get({ terms: true })), plain(failed));
  assert.equal(h.calls.length, 1);
  h.clock.now++;
  const checked = await h.get({ terms: true });
  assert.equal(checked.accounts.length, 1);
  h.clock.now += 1000;
  assert.deepEqual(plain(await h.get({ terms: true })), plain(checked));
  assert.deepEqual(h.calls, ['c1:probe', 'c1:probe']);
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
  h2.clock.now += 60_000; await h2.get();
  h2.clock.now += 60_000; await h2.get();
  assert.equal(probes, 1, 'periodic reads wait 3 minutes after a failed probe');
  h2.clock.now += 61_000; await h2.get();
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

test('a terms check never repairs the quota cache with a probe started before a subscription change', async () => {
  let release;
  let quota = 3;
  const h = harness({
    usage: () => ({ failed: true }),
    probe: () => new Promise((resolve) => { const q = quota; release = () => resolve({ windows: [{ label: '5 hours', usedPercent: q, resetAt: null }] }); }),
  });
  const old = h.get({ terms: true });
  await flushAll();
  h.generation.current = 1; // the account moved to another agent meanwhile
  quota = 74;
  release();
  await old;
  h.clock.now += 11_000;
  const next = h.get();
  await flushAll(); await flushAll();
  release?.();
  const response = await next;
  assert.notEqual(response.accounts[0]?.windows[0]?.usedPercent, 3, 'the pre-change probe must not be served from the cache');
});

test('a late probe of an older generation never overwrites the current probe cooldown', async () => {
  const releases = [];
  let probes = 0;
  const h = harness({ usage: () => read(SAMPLE), probe: () => { probes++; return new Promise((resolve) => { releases.push(resolve); }); } });
  const old = h.get({ terms: true });
  await flushAll();
  h.generation.current = 1;
  const fresh = h.get({ terms: true });
  await flushAll(); await flushAll();
  assert.equal(probes, 2);
  releases[1]({ windows: WINDOWS });
  await fresh;
  releases[0]({ windows: WINDOWS });
  await old;
  h.clock.now += 1;
  await h.get({ terms: true });
  assert.equal(probes, 2, 'the current generation still reuses its own probe inside 10 s');
});

test('after a subscription change, quotas cached for the previous agent are never served', async () => {
  let quota = 3;
  const h = harness({ usage: () => ({ windows: [{ label: '5 hours', usedPercent: quota, resetAt: null }], insights: [] }), probe: () => ({ windows: WINDOWS }) });
  assert.equal((await h.get()).accounts[0].windows[0].usedPercent, 3);
  h.generation.current++;
  quota = 74;
  assert.equal((await h.get()).accounts[0].windows[0].usedPercent, 74, 'the new generation reads the current agent');
});

test('probe percentages drop floating-point noise and never round across a threshold', () => {
  const event = (u) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: u, resetsAt: 1795000000 } } } });
  for (const [u, expected] of [[0.29, 29], [0.55, 55], [0.795, 79.5], [0.999, 99.9], [1.2, 100], [-0.1, 0]]) {
    assert.equal(parse.parseClaudeUsageEvent(event(u))[0].usedPercent, expected, String(u));
  }
  // Never rounded across a threshold: values just below 5, 55, 80 and 100 stay below, exactly.
  for (const [u, expected] of [[0.049999999999, 4.9999999999], [0.550000000001, 55.0000000001], [0.799999, 79.9999],
    [0.799999999999, 79.9999999999], [0.999999, 99.9999], [0.999999999999, 99.9999999999]]) {
    const got = parse.parseClaudeUsageEvent(event(u))[0].usedPercent;
    assert.equal(got, expected, String(u));
    assert.ok(Math.floor(got) < Math.ceil(expected) || Number.isInteger(expected), String(u));
  }
});
