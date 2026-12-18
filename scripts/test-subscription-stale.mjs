#!/usr/bin/env node
/** Subscription route tests with a fake clock and individually gated command results. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import parse from '../lib/subscriptions-parse.js';
import pace from '../lib/subscription-pace.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-11T12:00:00Z');
const PROVIDER_UPDATED_AT = new Date(START - MINUTE).toISOString();
const EMAIL = 'fixture@example.invalid';
const TERMS_NOTICE = '[ACTION REQUIRED] An update to our Consumer Terms and Privacy Policy has taken effect. You must run `claude` to review the updated terms.';
const flush = () => new Promise((resolve) => setImmediate(resolve));
const compiled = new Map();

function load(file, dependencies, context) {
  if (!compiled.has(file)) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    compiled.set(file, ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText);
  }
  const module = { exports: {} };
  vm.runInNewContext(compiled.get(file), {
    ...context,
    module,
    exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(provider, kind) {
  const clock = { now: START };
  const globals = {};
  const context = {
    globalThis: globals,
    Date: class extends Date { static now() { return clock.now; } },
    URL,
    console: { info() {} },
  };
  const evaluate = (file, dependencies = {}) => load(file, dependencies, context);
  const registry = evaluate('lib/subscription-providers.ts');
  const claudeParse = evaluate('lib/subscription-claude-parse.ts');
  const container = evaluate('lib/container.ts', { child_process: {} });
  const commands = [];
  const probes = [];
  const samples = [];
  let connected = true;
  let probeOutput = () => '';
  let auth = async () => null;

  function dockerExec(_container, argv) {
    if (argv[0] === 'node') {
      if (argv[2] === claudeParse.CLAUDE_STATUS_SCRIPT_SRC) {
        return JSON.stringify({
          installed: true,
          status: { loggedIn: connected, authMethod: 'claude.ai', email: EMAIL },
          models: { 'anthropic/*': { agentRuntime: { id: 'claude-cli' } } },
        });
      }
      return JSON.stringify({ profiles: connected ? [{ id: 'openai:fixture', type: 'oauth', email: EMAIL }] : [] });
    }
    const args = Array.from(argv);
    if (args[2] === claudeParse.CLAUDE_USAGE_PROBE) {
      probes.push(clock.now);
      return probeOutput();
    }
    if (kind === 'models') assert.deepEqual(args, ['models', 'list', '--provider', provider, '--json']);
    else if (provider === 'anthropic') assert.deepEqual(args, ['sh', '-c', claudeParse.CLAUDE_USAGE_COMMAND]);
    else assert.deepEqual(args, ['timeout', '120', 'status', '--usage', '--json']);
    const command = deferred();
    commands.push(command);
    return command.promise;
  }

  const shared = {
    '@/lib/container': container,
    '@/lib/docker-exec': { dockerExec, mapWithConcurrency: (items, _limit, fn) => Promise.all(items.map(fn)) },
    '@/lib/agent-config-lock': {},
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => args },
    '@/lib/credentials/native': {},
    '@/lib/subscriptions-parse': parse,
    '@/lib/subscription-claude-parse': claudeParse,
    '@/lib/subscription-providers': registry,
  };
  const subscriptions = evaluate('lib/subscriptions.ts', {
    ...shared,
    child_process: { execFile: (_cmd, _args, _options, callback) => callback(null, { stdout: 'fixture\tcontainer-fixture\trunning' }) },
    util: { promisify },
    '@/lib/agent-names': { getAgentDisplayNames: async () => new Map() },
    '@/lib/agent-versions': { SUPPORTED_VERSIONS: [{ version: '2026.10.10' }], KNOWN_VERSIONS: [{ version: '2026.10.10' }] },
    '@/lib/agent-images': {},
    '@/lib/docker-socket-path': { dockerRequestJson: async () => null },
  });
  const probe = evaluate('lib/claude-probe.ts', shared);
  // A known account normally needs no Haiku check while the quota cache is usable.
  probe.recordClaudeTerms(EMAIL, false, probe.beginClaudeTermsCall());

  const claudeDeps = {
    ...shared,
    child_process: {},
    '@/lib/docker-socket': {},
    '@/lib/subscriptions': subscriptions,
    '@/lib/claude-lean-tools': {},
    '@/lib/claude-probe': probe,
    '@/lib/subscription-claude-usage': {},
    '@/lib/claude-sandbox-env': {},
  };
  const claude = evaluate('lib/subscription-claude.ts', claudeDeps);
  const routes = {
    ...claudeDeps,
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/rev4a-auth': { requireAuthJWT: () => auth() },
    '@/lib/subscription-claude': claude,
    '@/lib/subscription-usage': evaluate('lib/subscription-usage.ts', claudeDeps),
    '@/lib/subscription-claude-usage': evaluate('lib/subscription-claude-usage.ts', { ...claudeDeps, '@/lib/subscription-claude': claude }),
    '@/lib/subscription-pace': pace,
    '@/lib/subscription-usage-samples': { recordSamples: (...args) => samples.push(args), sampleEligible: () => false },
  };
  const { GET } = evaluate(`app/api/subscriptions/${kind}/route.ts`, routes);

  return {
    clock, commands, probes, samples,
    mergeModels: subscriptions.mergeSubscriptionModels,
    invalidate: subscriptions.invalidateSubscriptions,
    disconnect() { connected = false; subscriptions.invalidateSubscriptions(); },
    setAuth(fn) { auth = fn; },
    setProbe(fn) { probeOutput = fn; },
    async read(query = '') {
      const result = await GET(new Request(`http://localhost/api/subscriptions/${kind}?provider=${provider}${query}`));
      assert.equal(result.status, 200);
      return result.json();
    },
    finish(index, value) {
      let output = '';
      if (kind === 'models' && value !== 'fail') {
        output = JSON.stringify({ models: value === 'empty' ? [] : [{ key: `${provider}/fixture-${value}`, available: true }] });
      } else if (kind === 'usage' && value !== 'fail') {
        output = provider === 'anthropic'
          ? JSON.stringify({ type: 'result', local_command: 'usage', result: `Current session: ${value}% used · resets Dec 11, 4pm (Europe/Rome)` })
          : JSON.stringify({ usage: {
            updatedAt: PROVIDER_UPDATED_AT,
            providers: [{ provider, accountEmail: EMAIL, windows: [{ label: '5h', usedPercent: value }] }],
          } });
      }
      commands[index].resolve(output);
    },
  };
}

async function assertBlocked(promise) {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  assert.equal(settled, false, 'the HTTP response waits for the command');
}

function checkReading(result, kind, value, readAt, stale, refreshing = stale) {
  if (kind === 'usage') {
    assert.deepEqual(result.errors, []);
    assert.equal(result.accounts.length, 1);
    const [account] = result.accounts;
    assert.equal(account.email, EMAIL);
    assert.equal(account.windows[0].usedPercent, value);
    assert.equal(account.readAt, readAt);
    assert.equal(account.stale, stale);
    assert.equal(account.refreshing, refreshing);
  } else {
    assert.equal(result.pending, false);
    assert.equal(result.error, null);
    assert.deepEqual(result.models.map(({ key }) => key.split('/')[1]), [`fixture-${value}`]);
    assert.equal(result.readAt, readAt);
  }
}

function haikuUsage(percent) {
  return JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { unifiedWindows: { five_hour: { utilization: percent / 100, resetsAt: START / 1000 + 300 } } },
  });
}

function usageState({ accounts: [account], errors }, calls) {
  return { readAt: account?.readAt ?? null, stale: account?.stale ?? null, refreshing: account?.refreshing ?? null, errors: errors.length, calls };
}

async function warm(h, kind) {
  const first = h.read();
  await assertBlocked(first);
  assert.equal(h.commands.length, 1);
  h.finish(0, 25);
  checkReading(await first, kind, 25, START, false);
}

for (const provider of ['openai', 'anthropic']) {
  for (const kind of ['usage', 'models']) {
    const ttl = (kind === 'usage' ? 3 : 10) * MINUTE;
    const maxAge = (kind === 'usage' ? 30 : 60) * MINUTE;

    test(`${provider} ${kind}: fresh hit and one background refresh for concurrent stale hits`, async () => {
      const h = harness(provider, kind);
      await warm(h, kind);
      h.clock.now = START + ttl - 1;
      checkReading(await h.read(), kind, 25, START, false);
      assert.equal(h.commands.length, 1);

      h.clock.now = START + ttl;
      const reads = Array.from({ length: 5 }, (_, i) => h.read(kind === 'models' && i % 2 ? '&agentId=fixture' : ''));
      const results = [];
      for (const read of reads) void read.then((result) => results.push(result));
      await flush();
      assert.equal(results.length, reads.length, 'all stale readers answer before the command');
      assert.equal(h.commands.length, 2);
      for (const result of results) checkReading(result, kind, 25, START, true);
      if (kind === 'usage') {
        const updatedAt = provider === 'openai' ? PROVIDER_UPDATED_AT : new Date(START).toISOString();
        assert.ok(results.every((result) => result.accounts[0].updatedAt === updatedAt));
      }

      h.clock.now += 500;
      h.finish(1, 39);
      await flush();
      checkReading(await h.read(), kind, 39, START + ttl + 500, false);
      assert.equal(h.commands.length, 2);
      if (kind === 'usage') assert.deepEqual(h.samples.map(([, account]) => account.windows[0].usedPercent), [25, 39]);
    });

    test(`${provider} ${kind}: the maximum age requires a new read`, async () => {
      const h = harness(provider, kind);
      await warm(h, kind);
      h.clock.now = START + maxAge + 1;
      const next = h.read();
      await assertBlocked(next);
      assert.equal(h.commands.length, 2);
      h.finish(1, 39);
      checkReading(await next, kind, 39, h.clock.now, false);
    });

    test(`${provider} ${kind}: a failed background read retains data, observes cooldown and surfaces errors after expiry`, async () => {
      const h = harness(provider, kind);
      await warm(h, kind);
      h.clock.now = START + ttl;
      checkReading(await h.read(), kind, 25, START, true);
      assert.equal(h.commands.length, 2);
      h.finish(1, 'fail');
      await flush();

      h.clock.now += ttl - 1;
      checkReading(await h.read(), kind, 25, START, true, false);
      assert.equal(h.commands.length, 2);
      h.clock.now++;
      checkReading(await h.read(), kind, 25, START, true);
      assert.equal(h.commands.length, 3);
      h.finish(2, 'fail');
      await flush();

      h.clock.now = START + maxAge + 1;
      const expired = h.read();
      await assertBlocked(expired);
      assert.equal(h.commands.length, 4);
      h.finish(3, 'fail');
      const result = await expired;
      if (kind === 'usage') {
        assert.deepEqual(result.accounts, []);
        assert.equal(result.errors[0].message, provider === 'openai'
          ? 'Could not read the usage from fixture' : 'Could not read the Claude usage limits.');
        assert.deepEqual(await h.read(), result, 'usage errors still have a three-minute negative cache');
        assert.equal(h.commands.length, 4);
      } else {
        assert.deepEqual(result, { models: [], readAt: null, error: 'Could not read the model list from a connected agent.', pending: false });
      }
    });

    test(`${provider} ${kind}: old generations cannot seed a cache or show a disconnected account`, async () => {
      const h = harness(provider, kind);
      await warm(h, kind);
      h.clock.now = START + ttl;
      checkReading(await h.read(), kind, 25, START, true);

      h.invalidate();
      const next = h.read();
      if (provider === 'openai' && kind === 'usage') {
        // The ChatGPT quota belongs to the account: the last reading is still served while a read of
        // the new generation runs.
        checkReading(await next, kind, 25, START, true);
        assert.equal(h.commands.length, 3, 'a new generation can read while the old one is pending');
        h.finish(2, 39);
        await flush();
      } else {
        await assertBlocked(next);
        assert.equal(h.commands.length, 3, 'a new generation can read while the old one is pending');
        h.finish(2, 39);
        checkReading(await next, kind, 39, h.clock.now, false);
      }
      h.finish(1, 32);
      await flush();
      checkReading(await h.read(), kind, 39, h.clock.now, false);

      h.clock.now += maxAge;
      const raced = h.read();
      await assertBlocked(raced);
      h.disconnect();
      h.finish(3, 42);
      const empty = kind === 'usage' ? { accounts: [], errors: [] } : { models: [], readAt: null, error: null, pending: false };
      assert.deepEqual(await raced, empty);
      assert.deepEqual(await h.read(), empty);
      assert.equal(h.commands.length, 4);
    });
  }

  test(`${provider} usage: a failure landing at 30 minutes is shared and negatively cached`, async (t) => {
    const h = harness(provider, 'usage');
    await warm(h, 'usage');
    const maxAge = 30 * MINUTE;
    h.clock.now = START + maxAge - 1;
    const stale = await h.read();
    checkReading(stale, 'usage', 25, START, true);
    h.clock.now++;
    const expired = h.read();
    await assertBlocked(expired);
    assert.equal(h.commands.length, 2);
    h.finish(1, 'fail');
    const error = await expired;
    assert.equal(error.accounts.length, 0);
    assert.equal(error.errors.length, 1);
    assert.deepEqual(await h.read(), error);
    assert.equal(h.commands.length, 2);
    t.diagnostic(JSON.stringify({ startAge: maxAge - 1, failureAge: maxAge, before: usageState(stale, 2), reread: usageState(error, h.commands.length) }));

    h.clock.now += 3 * MINUTE - 1;
    assert.deepEqual(await h.read(), error);
    assert.equal(h.commands.length, 2);
    h.clock.now++;
    const retry = h.read();
    await assertBlocked(retry);
    assert.equal(h.commands.length, 3);
    h.finish(2, 39);
    checkReading(await retry, 'usage', 39, h.clock.now, false);
  });

  for (const queued of [false, true]) {
    test(`${provider} usage: a failed forced read retains a ${queued ? 'newly refreshed' : 'fresh'} value`, async (t) => {
      const h = harness(provider, 'usage');
      await warm(h, 'usage');
      h.clock.now += queued ? 3 * MINUTE : 1000;
      if (queued) {
        checkReading(await h.read(), 'usage', 25, START, true);
      }
      const forced = h.read('&refresh=1');
      await assertBlocked(forced);
      assert.equal(h.commands.length, 2);
      const readAt = queued ? h.clock.now : START;
      const value = queued ? 32 : 25;
      if (queued) {
        h.finish(1, value);
        await assertBlocked(forced);
        assert.equal(h.commands.length, 3);
      }
      const calls = h.commands.length;
      h.finish(calls - 1, 'fail');
      const error = await forced;
      assert.equal(error.accounts.length, 0);
      assert.equal(error.errors.length, 1);
      const next = await h.read();
      checkReading(next, 'usage', value, readAt, true, false);
      h.clock.now += 3 * MINUTE - 1;
      checkReading(await h.read(), 'usage', value, readAt, true, false);
      assert.equal(h.commands.length, calls);
      t.diagnostic(JSON.stringify({ forcedErrors: error.errors.length, ordinary: usageState(next, calls), usedPercent: value }));
    });
  }

  test(`${provider} usage: forced reads queue behind a read that started before the request, even in the same millisecond`, async () => {
    const h = harness(provider, 'usage');
    await warm(h, 'usage');
    h.clock.now += 3 * MINUTE;
    checkReading(await h.read(), 'usage', 25, START, true);
    const first = h.read('&refresh=1');
    const second = h.read('&refresh=1');
    await assertBlocked(first);
    await assertBlocked(second);
    assert.equal(h.commands.length, 2);
    h.finish(1, 32);
    await assertBlocked(first);
    await assertBlocked(second);
    assert.equal(h.commands.length, 3, 'both forced readers share the queued command');
    h.finish(2, 39);
    for (const response of await Promise.all([first, second])) checkReading(response, 'usage', 39, h.clock.now, false);
  });

  test(`${provider} usage: a forced request may join a read started after it entered the route`, async () => {
    const h = harness(provider, 'usage');
    const auth = deferred();
    h.setAuth(() => auth.promise);
    const forced = h.read('&refresh=1');
    h.setAuth(async () => null);
    const ordinary = h.read();
    await assertBlocked(ordinary);
    auth.resolve(null);
    await assertBlocked(forced);
    h.finish(0, 25);
    for (const response of await Promise.all([forced, ordinary])) checkReading(response, 'usage', 25, START, false);
    assert.equal(h.commands.length, 1);
  });

  test(`${provider} models: concurrent cold readers share one command and retry an empty catalogue`, async () => {
    const h = harness(provider, 'models');
    const reads = [h.read(), h.read('&agentId=fixture'), h.read()];
    await assertBlocked(reads[0]);
    assert.equal(h.commands.length, 1);
    h.finish(0, 'empty');
    for (const response of await Promise.all(reads)) {
      assert.deepEqual(response, { models: [], readAt: null, error: null, pending: true });
    }
    const next = h.read();
    await assertBlocked(next);
    assert.equal(h.commands.length, 2);
    h.finish(1, 39);
    checkReading(await next, 'models', 39, START, false);
  });

  test(`${provider} models: an empty background result removes the old list from the cache`, async () => {
    const h = harness(provider, 'models');
    await warm(h, 'models');
    h.clock.now += 10 * MINUTE;
    checkReading(await h.read(), 'models', 25, START, true);
    h.finish(1, 'empty');
    await flush();
    const next = h.read();
    await assertBlocked(next);
    assert.equal(h.commands.length, 3);
    h.finish(2, 'empty');
    assert.deepEqual(await next, { models: [], readAt: null, error: null, pending: true });
  });
}

test('Claude stale quotas and the next fresh poll do not wait for a held terms probe', async (t) => {
  const h = harness('anthropic', 'usage');
  const probe = deferred();
  const first = h.read();
  await assertBlocked(first);
  h.clock.now = START + 27 * MINUTE;
  h.finish(0, 25);
  checkReading(await first, 'usage', 25, h.clock.now, false);

  h.clock.now += 3 * MINUTE;
  h.setProbe(() => probe.promise);
  const stale = h.read();
  let result;
  void stale.then((response) => { result = response; });
  await flush();
  assert.ok(result, 'stale response arrives with both commands in flight');
  checkReading(result, 'usage', 25, START + 27 * MINUTE, true);
  assert.equal(h.commands.length, 2);
  h.finish(1, 39);
  await flush();
  const readAt = h.clock.now;
  h.clock.now += MINUTE;
  let fresh;
  void h.read().then((response) => { fresh = response; });
  await flush();
  assert.ok(fresh, 'the 60-second poll returns while terms are still pending');
  checkReading(fresh, 'usage', 39, readAt, false);
  assert.equal(h.probes.length, 1);
  probe.resolve(TERMS_NOTICE);
  await flush();
  const next = await h.read();
  assert.deepEqual(next.accounts, []);
  assert.equal(next.errors[0].code, 'terms-required');
  t.diagnostic(JSON.stringify({ heldProbe: h.probes.length, freshPoll: usageState(fresh, h.commands.length), afterProbe: next.errors[0].code }));
});

for (const pending of [false, true]) {
  test(`Claude manual refresh skips an older ${pending ? 'in-flight' : 'completed'} Haiku probe`, async (t) => {
    const h = harness('anthropic', 'usage');
    const old = deferred();
    const replacement = deferred();
    h.setProbe(() => h.probes.length === 1 ? old.promise : replacement.promise);
    const terms = h.read('&refresh=1&terms=1');
    await assertBlocked(terms);
    assert.deepEqual(h.probes, [START]);
    if (!pending) {
      old.resolve(haikuUsage(25));
      checkReading(await terms, 'usage', 25, START, false);
    }

    h.clock.now += 1000;
    const requestAt = h.clock.now;
    const forced = h.read('&refresh=1');
    await assertBlocked(forced);
    h.finish(0, 'fail');
    if (pending) {
      await assertBlocked(forced);
      assert.equal(h.probes.length, 1, 'the forced fallback queues behind the older probe');
      old.resolve(haikuUsage(25));
      await terms;
    }
    await assertBlocked(forced);
    assert.deepEqual(h.probes, [START, requestAt]);
    replacement.resolve(haikuUsage(39));
    const result = await forced;
    checkReading(result, 'usage', 39, requestAt, false);
    t.diagnostic(JSON.stringify({ requestAt, readAt: result.accounts[0].readAt, probes: h.probes.length }));
  });
}

test('Claude forced usage re-reads when a joined ordinary read reuses a probe from before the request', async () => {
  const h = harness('anthropic', 'usage');
  h.setProbe(() => haikuUsage(25));
  await warm(h, 'usage');
  h.clock.now += 3 * MINUTE - 1000;
  // The explicit check refreshes the reusable probe, without replacing the good local quota.
  await h.read('&terms=1');
  h.clock.now += 1000;
  const auth = deferred();
  h.setAuth(() => auth.promise);
  const forced = h.read('&refresh=1');
  h.setAuth(async () => null);
  checkReading(await h.read(), 'usage', 25, START, true);
  auth.resolve(null);
  await assertBlocked(forced);
  h.setProbe(() => haikuUsage(39));
  h.finish(1, 'fail');
  await assertBlocked(forced);
  assert.equal(h.commands.length, 3);
  assert.equal(h.probes.length, 1, 'the ordinary read reused the earlier probe');
  h.finish(2, 'fail');
  checkReading(await forced, 'usage', 39, h.clock.now, false);
  assert.deepEqual(h.probes, [h.clock.now - 1000, h.clock.now]);
});

test('Model readAt counts only the lists supplying retained models', async (t) => {
  const { mergeModels } = harness('openai', 'models');
  const x = { key: 'openai/x', name: 'x', contextWindow: null };
  const older = { ...x, name: 'older x' };
  const y = { ...x, key: 'openai/y', name: 'y' };
  const list = (readAt, ...models) => Promise.resolve({ models, readAt });
  const duplicate = await mergeModels([list(123, x), list(0, older)]);
  assert.equal(duplicate.models.length, 1);
  assert.equal(duplicate.models[0], x);
  assert.equal(duplicate.readAt, 123);
  const contributor = await mergeModels([list(123, x), list(0, older, y), list(null)]);
  assert.equal(contributor.models[0], x);
  assert.equal(contributor.models[1], y);
  assert.equal(contributor.readAt, 0);
  assert.equal(contributor.pending, true);
  t.diagnostic(JSON.stringify({ duplicateOnly: { models: ['x'], readAt: duplicate.readAt }, addedModel: { models: ['x', 'y'], readAt: contributor.readAt } }));
});

test('UsageBlock renders the age and the refresh state for an epoch-zero reading', (t) => {
  const context = { Date: class extends Date { static now() { return 60 * MINUTE; } } };
  const format = load('app/subscriptions/usage-format.ts', {}, context);
  const account = { email: EMAIL, windows: [], updatedAt: new Date(57 * MINUTE).toISOString() };
  let data;
  let stateIndex = 0;
  const provider = { id: 'openai' };
  const { default: UsageBlock } = load('app/subscriptions/UsageBlock.tsx', {
    'react/jsx-runtime': jsxRuntime,
    react: {
      useState: (initial) => [stateIndex++ === 0 ? data : initial],
      useRef: (current) => ({ current }),
      useCallback: (fn) => fn,
      useEffect() {},
    },
    '@/app/components/ui': { Button: ({ children }) => children },
    '@/lib/subscription-providers': { DEFAULT_SUBSCRIPTION_PROVIDER: provider },
    '@/app/components/Skeleton': {},
    './providers': { getProviderCopy: () => ({}) },
    './usage': format,
  }, context);
  for (const [fields, expected] of [
    [{ readAt: 0, stale: true, refreshing: true }, 'Updated 1 h ago · refreshing'],
    [{ readAt: 0, stale: true, refreshing: false }, 'Updated 1 h ago · update failed, retrying'],
    [{ readAt: 0, stale: false, refreshing: false }, 'Updated 1 h ago'],
    [{}, 'Updated 3 min ago'],
  ]) {
    data = { accounts: [{ ...account, ...fields }], errors: [] };
    stateIndex = 0;
    const html = renderToStaticMarkup(UsageBlock({ provider, emails: [EMAIL], fallbackName: null }));
    assert.equal(html.match(/Updated [^<]+/)?.[0], expected);
    t.diagnostic(expected);
  }
});

test('openai usage: a failure cached before a connect is not served after it', async () => {
  const h = harness('openai', 'usage');
  const first = h.read();
  await assertBlocked(first);
  h.finish(0, 'fail');
  assert.equal((await first).errors.length, 1);
  h.invalidate();
  const next = h.read();
  await assertBlocked(next);
  assert.equal(h.commands.length, 2, 'the new sign-in gets a fresh read');
  h.finish(1, 41);
  checkReading(await next, 'usage', 41, h.clock.now, false);
});

test('openai usage: a failed refresh before a connect does not delay the read after it', async () => {
  const h = harness('openai', 'usage');
  await warm(h, 'usage');
  h.clock.now = START + 3 * MINUTE;
  checkReading(await h.read(), 'usage', 25, START, true);
  h.finish(1, 'fail');
  await flush();
  // Within the cooldown: the last reading, no new read.
  checkReading(await h.read(), 'usage', 25, START, true, false);
  assert.equal(h.commands.length, 2);
  h.invalidate();
  // After a connect the reading is still shown, and a read for the new sign-in starts at once.
  checkReading(await h.read(), 'usage', 25, START, true, true);
  assert.equal(h.commands.length, 3);
  h.finish(2, 44);
  await flush();
  checkReading(await h.read(), 'usage', 44, h.clock.now, false);
});
