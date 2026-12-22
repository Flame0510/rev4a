/** FEAT-37: pure config and startup repair tests with Docker and the config lock stubbed. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { gatewayCliArgv } from '../lib/gateway-cli.ts';

const source = readFileSync(new URL('../lib/browser-no-sandbox.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const patch = { browser: { noSandbox: true } };
const reloadTimeoutMs = 150_000;
const configPath = '/root/.openclaw/openclaw.json';

const asJsonLocal = (value) => JSON.parse(JSON.stringify(value));
function load({ configs = {}, listing = [], busy = {}, claimed = {}, ready = true, apply = true, patchFails = false } = {}) {
  const timers = [];
  const module = { exports: {} };
  const logs = { log: [], warn: [] };
  const calls = [];
  let locked = null;
  const dependencies = {
    '@/lib/docker-exec': {
      dockerExec: async (container, argv, options) => {
        calls.push(['read', container, locked, argv, options]);
        const config = configs[container];
        if (config instanceof Error) throw config;
        return typeof config === 'string' ? config : JSON.stringify(config);
      },
      dockerExecWithInput: async (container, argv, input, options) => {
        calls.push(['patch', container, locked, argv, input, options]);
        if (apply) {
          const config = configs[container];
          configs[container] = { ...config, browser: { ...config.browser, ...JSON.parse(input).browser } };
        }
        if (patchFails) throw new Error('test-patch-timeout');
      },
    },
    '@/lib/agent-config-lock': {
      withAgentConfigLock: async (container, callback) => {
        assert.equal(locked, null, 'startup must be sequential');
        calls.push(['lock', container]);
        locked = container;
        try {
          return await callback();
        } finally {
          locked = null;
        }
      },
    },
    '@/lib/gateway-cli': { gatewayCliArgv },
    '@/lib/credentials/native': { OPENCLAW_RELOAD_TIMEOUT_MS: reloadTimeoutMs },
    '@/lib/agent-containers': {
      listAgentContainersCached: async (options) => {
        assert.deepEqual(asJsonLocal(options), { revalidate: true });
        return listing.map(({ container, agentId, running }) => ({ name: container, agentId: agentId ?? container, running }));
      },
    },
    '@/lib/agent-busy': {
      agentBusyReason: async (container) => {
        calls.push(['busy', container]);
        if (busy[container] instanceof Error) throw busy[container];
        return busy[container] ?? null;
      },
      currentBusyReason: (container, options) => {
        calls.push(['claimed', container, locked, options?.includePreparing === true]);
        return claimed[container] ?? null;
      },
    },
    '@/lib/agent-readiness': {
      waitForGatewayReady: async (container, timeoutMs) => {
        calls.push(['ready', container, timeoutMs]);
        return ready;
      },
    },
  };
  vm.runInNewContext('(function(require,module,exports){' + code + '\n})', {
    JSON, Object, setTimeout: (fn, ms) => { timers.push([fn, ms]); return {}; }, console: { log: (msg) => logs.log.push(msg), warn: (msg) => logs.warn.push(msg) },
  })((name) => {
    assert.ok(Object.hasOwn(dependencies, name), 'unexpected dependency: ' + name);
    return dependencies[name];
  }, module, module.exports);
  return { mod: module.exports, calls, logs, timers };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('ok  ' + name);
}

const { decideBrowserNoSandbox: decide, withBrowserNoSandbox: withDefault } = load().mod;
const asJson = (value) => JSON.parse(JSON.stringify(value));

await test('pure: absent settings get the default without changing the input or sibling keys', () => {
  for (const config of [{}, { browser: {} }, { browser: { headless: true }, agents: {} }]) {
    const before = asJson(config);
    assert.equal(decide(JSON.stringify(config)), 'write');
    assert.deepEqual(asJson(withDefault(config)), {
      ...before, browser: { ...before.browser, noSandbox: true },
    });
    assert.deepEqual(config, before);
  }
});

await test('pure: existing values and non-object browser settings stay untouched', () => {
  for (const browser of [null, [], 'x', { noSandbox: true }, { noSandbox: false }, { noSandbox: null }, { noSandbox: 'x' }]) {
    const config = { browser };
    assert.equal(decide(JSON.stringify(config)), 'present');
    assert.equal(withDefault(config), config);
  }
  const config = { browser: { noSandbox: undefined } };
  assert.equal(withDefault(config), config);
});

await test('a disabled Browser plugin leaves config unchanged and avoids a Gateway patch', async () => {
  const plugins = { entries: { browser: { enabled: false } } };
  for (const config of [{ plugins }, { plugins, browser: { headless: true } }]) {
    assert.equal(decide(JSON.stringify(config)), 'present');
    assert.equal(withDefault(config), config);
    const { mod, calls, logs } = load({ configs: { a: config } });
    assert.equal(await mod.ensureBrowserNoSandbox('a'), 'present');
    assert.deepEqual(calls.map(([op]) => op), ['lock', 'read']);
    assert.deepEqual(logs, { log: [], warn: [] });
  }
  assert.equal(decide(JSON.stringify({ plugins: { entries: { browser: { enabled: true } } } })), 'write');
});

await test('pure: invalid JSON and non-object roots are invalid', () => {
  for (const text of ['{', '', 'null', '[]', '1', 'true', '"x"']) assert.equal(decide(text), 'invalid');
});

await test('ensure: one lock across read, exact patch and read-back; one success log', async () => {
  const configs = { a: { browser: { headless: true } } };
  const { mod, calls, logs } = load({ configs });
  assert.equal(await mod.ensureBrowserNoSandbox('a'), 'written');
  const read = ['read', 'a', 'a', ['cat', configPath], { timeoutMs: 15_000 }];
  assert.deepEqual(asJson(calls), [
    ['lock', 'a'], read, ['claimed', 'a', 'a', true],
    ['patch', 'a', 'a', gatewayCliArgv(['config', 'patch', '--stdin']), JSON.stringify(patch), { timeoutMs: reloadTimeoutMs }],
    read,
  ]);
  assert.deepEqual(configs.a, { browser: { headless: true, noSandbox: true } });
  assert.deepEqual(logs, { log: ['[browser] set browser.noSandbox in a so Chromium can start as root'], warn: [] });
});

await test('ensure: missing read-back fails, even after a successful patch exec', async () => {
  const { mod, calls, logs } = load({ configs: { a: {} }, apply: false });
  assert.equal(await mod.ensureBrowserNoSandbox('a'), 'failed');
  assert.equal(calls.filter(([op]) => op === 'patch').length, 1);
  assert.deepEqual(logs, { log: [], warn: ['[browser] could not set browser.noSandbox in a: failed'] });
});

await test('ensure: patch timeout does not override a successful read-back', async () => {
  const { mod } = load({ configs: { a: {} }, patchFails: true });
  assert.equal(await mod.ensureBrowserNoSandbox('a'), 'written');
});

await test('ensure: present is silent; invalid or unreadable warns without config or error text', async () => {
  const { mod, calls, logs } = load({ configs: { a: { browser: { noSandbox: false } }, b: 'not-json-marker', c: new Error('read-error-marker') } });
  assert.equal(await mod.ensureBrowserNoSandbox('a'), 'present');
  assert.deepEqual(logs, { log: [], warn: [] });
  assert.equal(await mod.ensureBrowserNoSandbox('b'), 'invalid');
  assert.equal(await mod.ensureBrowserNoSandbox('c'), 'failed');
  assert.deepEqual(logs.warn, [
    '[browser] could not set browser.noSandbox in b: invalid',
    '[browser] could not set browser.noSandbox in c: failed',
  ]);
  assert.equal(calls.some(([op]) => op === 'patch'), false);
});

await test('startup: skips stopped and busy agents, isolates failures, and patches only once', async () => {
  const configs = { broken: new Error('gone'), first: {}, last: {}, present: { browser: { noSandbox: false } } };
  const listing = ['broken', 'stopped', 'busy', 'first', 'busy-check-error', 'last', 'present']
    .map((container) => ({ container, running: container !== 'stopped' }));
  const busy = { busy: 'agent is busy', 'busy-check-error': new Error('busy-check-marker') };
  const { mod, calls } = load({ configs, listing, busy });
  assert.equal(await mod.repairBrowserNoSandboxAtStartup(), 2);
  assert.deepEqual(calls.filter(([op]) => op === 'busy').map(([, c]) => c),
    ['broken', 'busy', 'first', 'busy-check-error', 'last', 'present']);
  assert.deepEqual(calls.filter(([op]) => op === 'lock').map(([, c]) => c), ['broken', 'first', 'last', 'present']);
  assert.equal(await mod.repairBrowserNoSandboxAtStartup(), 0);
  assert.deepEqual(calls.filter(([op]) => op === 'patch').map(([, c]) => c), ['first', 'last']);
});

await test('pure: an $include at the root or under browser counts as present (the value may live in another file)', () => {
  for (const config of [{ $include: './more.json5' }, { browser: { $include: './browser.json5' } }]) {
    assert.equal(decide(JSON.stringify(config)), 'present');
    assert.equal(withDefault(config), config);
  }
  // An include elsewhere cannot set browser.noSandbox: the default still applies.
  assert.equal(decide(JSON.stringify({ agents: { $include: './agents.json5' } })), 'write');
});

await test('ensure: a job that claimed the agent while it waited for the lock stops the patch', async () => {
  const { mod, calls, logs } = load({ configs: { a: {} }, claimed: { a: 'An update of this agent is running' } });
  assert.equal(await mod.ensureBrowserNoSandbox('a'), 'busy');
  assert.deepEqual(asJson(calls.filter(([op]) => op === 'claimed')), [['claimed', 'a', 'a', true]]);
  assert.equal(calls.some(([op]) => op === 'patch'), false);
  assert.deepEqual(logs, { log: [], warn: [] });
});

await test('when ready: waits for the Gateway first; not ready means no read and no patch', async () => {
  const ok = load({ configs: { a: {} } });
  assert.equal(await ok.mod.ensureBrowserNoSandboxWhenReady('a'), 'written');
  assert.deepEqual(asJson(ok.calls.slice(0, 2)), [['claimed', 'a', null, true], ['ready', 'a', 120_000]]);
  const down = load({ configs: { a: {} }, ready: false });
  assert.equal(await down.mod.ensureBrowserNoSandboxWhenReady('a'), 'failed');
  assert.deepEqual(down.calls.map(([op]) => op), ['claimed', 'ready']);
});

await test("when ready: waits while the caller's own job holds the claim, then writes once it is released", async () => {
  const claimed = { 'agent-id': 'An edit of this agent is running' };
  const { mod, calls } = load({ configs: { box: {} }, claimed });
  let sleeps = 0;
  mod.__setSleepForTests(async (ms) => { assert.equal(ms, 15_000); if (++sleeps === 3) delete claimed['agent-id']; });
  assert.equal(await mod.ensureBrowserNoSandboxWhenReady('box', 'agent-id'), 'written');
  assert.equal(sleeps, 3);
  // The claim is looked up by AGENT_ID, Docker and the lock by the container name.
  assert.ok(calls.filter(([op]) => op === 'claimed').every(([, id]) => id === 'agent-id'));
  assert.deepEqual(calls.filter(([op]) => op === 'patch').map(([, c, lockedOn]) => [c, lockedOn]), [['box', 'box']]);
});

await test('when ready: gives up after ten minutes of busy without writing', async () => {
  const { mod, calls, logs } = load({ configs: { a: {} }, claimed: { a: 'A backup of this agent is running' } });
  let sleeps = 0;
  mod.__setSleepForTests(async () => { sleeps++; });
  assert.equal(await mod.ensureBrowserNoSandboxWhenReady('a'), 'busy');
  assert.equal(sleeps, 40);
  assert.equal(calls.some(([op]) => op === 'patch' || op === 'ready'), false);
  assert.deepEqual(logs.warn, ['[browser] gave up setting browser.noSandbox in a: busy']);
});

await test('startup: a legacy container whose name differs from AGENT_ID is checked by its AGENT_ID', async () => {
  const { mod, calls } = load({
    configs: { 'renamed-box': {} },
    listing: [{ container: 'renamed-box', agentId: 'original-id', running: true }],
    busy: { 'original-id': 'An update of this agent is running' },
  });
  assert.equal(await mod.repairBrowserNoSandboxAtStartup(1), 0);
  assert.deepEqual(calls.filter(([op]) => op === 'busy').map(([, id]) => id), ['original-id']);
  assert.equal(calls.some(([op]) => op === 'patch'), false);
});

await test('startup: only busy or failed agents are retried, once after the first pass', async () => {
  const configs = { busy: {}, claimed: {}, transient: new Error('read timed out'),
    stillFailing: new Error('read timed out'), invalid: '{', present: { browser: { noSandbox: false } }, free: {} };
  const listing = Object.keys(configs).map((container) => ({ container, running: true }));
  const busy = { busy: 'A backup of this agent is running' };
  const claimed = { claimed: 'An edit of this agent is running' };
  const { mod, calls, timers } = load({ configs, listing, busy, claimed });
  assert.equal(await mod.repairBrowserNoSandboxAtStartup(1234), 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0][1], 1234);
  delete busy.busy;
  delete claimed.claimed;
  configs.transient = {};
  const firstPassCalls = calls.length;
  timers[0][0]();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.slice(firstPassCalls).filter(([op]) => op === 'busy').map(([, c]) => c),
    ['busy', 'claimed', 'transient', 'stillFailing']);
  assert.deepEqual(calls.filter(([op]) => op === 'patch').map(([, c]) => c), ['free', 'busy', 'claimed', 'transient']);
  assert.equal(timers.length, 1, 'no third pass');
});

console.log('\n' + passed + ' passed');
