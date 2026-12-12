// OC-12: OpenClaw's Doctor copies models.providers.rev4a.apiKey into auth profile rev4a:default
// (and rev4a:models-json on a later run). lib/agent-rev4a-profile.ts removes every rev4a profile.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as parse from '../lib/subscriptions-parse.js';

// Same order as lib/agent-versions.ts compareVersions (that file needs the app's module resolution).
const compareVersions = (a, b) => {
  const parts = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/.exec(v); return m ? [m[1], m[2], m[3], m[4] ?? 0].map(Number) : [-1, -1, -1, -1]; };
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};
const V = '2026.12.3';


function load(dependencies, globals = {}) {
  const source = readFileSync(new URL('../lib/agent-rev4a-profile.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, console, globalThis: globals,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

const status = (profiles, extra = {}) => JSON.stringify({ profiles, model: null, ...extra });
const rev4aProfile = { id: 'rev4a:default', type: 'api_key', provider: 'rev4a', email: null, expiresAt: null, plan: null };
const chatgpt = { id: 'openai:me@example.test', type: 'oauth', provider: 'openai', email: 'me@example.test', expiresAt: null, plan: 'plus' };

function harness({ statusOutput, logoutOutput = '', readFails = false, logoutFails = false, gateway = 'ready' } = {}) {
  const calls = [];
  const logs = [];
  const locks = [];
  const invalidated = [];
  const api = load({
    '@/lib/docker-exec': {
      async dockerExec(container, argv) {
        if (argv[0] === 'node') {
          calls.push({ container, kind: 'read' });
          if (readFails) throw new Error('docker exec failed');
          return statusOutput;
        }
        calls.push({ container, kind: 'logout', argv });
        if (logoutFails) throw new Error('docker exec failed');
        return logoutOutput;
      },
    },
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => ['openclaw', ...args] },
    '@/lib/agent-versions': { compareVersions },
    '@/lib/agent-readiness': { probeGateway: async (container) => { calls.push({ container, kind: 'probe' }); return gateway; } },
    '@/lib/agent-config-lock': { withAgentConfigLock: async (name, fn) => { locks.push(name); return fn(); } },
    '@/lib/subscriptions-parse': parse,
  }, { __rev4aInvalidateAgentRead: (kind, name) => invalidated.push(`${kind}:${name}`) });
  const origLog = console.log, origWarn = console.warn;
  const capture = async (fn) => {
    console.log = (...a) => logs.push(['log', a.join(' ')]);
    console.warn = (...a) => logs.push(['warn', a.join(' ')]);
    try { return await fn(); } finally { console.log = origLog; console.warn = origWarn; }
  };
  return { api, calls, logs, locks, invalidated, capture };
}

test('every rev4a profile is removed, rev4a:models-json included', async () => {
  const second = { ...rev4aProfile, id: 'rev4a:models-json' };
  const h = harness({
    statusOutput: status([rev4aProfile, chatgpt, second]),
    logoutOutput: JSON.stringify({ removedProfiles: ['rev4a:default', 'rev4a:models-json'] }),
  });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'removed');
  const logout = h.calls.find((c) => c.kind === 'logout');
  const params = JSON.parse(logout.argv[logout.argv.indexOf('--params') + 1]);
  assert.deepEqual(params.profileIds, ['rev4a:default', 'rev4a:models-json']);
});

test('2026.9.3 (refuses api_key ids) and an unknown version are not tried: no Docker call', async () => {
  const h = harness({ statusOutput: status([rev4aProfile]) });
  for (const v of ['2026.9.3', null, 'not-a-version']) {
    assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', v)), 'not-applicable');
  }
  assert.deepEqual(h.calls, []);
  assert.equal(h.api.canRemoveCopiedProfile('2026.9.9'), true);
  assert.equal(h.api.canRemoveCopiedProfile('2026.12.10'), true);
});

test('a copy on a Gateway that is not ready is deferred: no CLI call, no warning', async () => {
  const h = harness({ statusOutput: status([rev4aProfile]), gateway: 'starting' });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'deferred');
  assert.deepEqual(h.calls.map((c) => c.kind), ['read', 'probe']);
  assert.deepEqual(h.logs, []);
});

test('ids from the agent that are not plain (control characters, spaces, too long, too many) are refused', async () => {
  const odd = [
    [{ ...rev4aProfile, id: 'rev4a:x\n[rev4a] forged' }],
    [{ ...rev4aProfile, id: 'rev4a:a b' }],
    [{ ...rev4aProfile, id: 'rev4a:' + 'x'.repeat(101) }],
    Array.from({ length: 21 }, (_, i) => ({ ...rev4aProfile, id: `rev4a:k${i}` })),
  ];
  for (const profiles of odd) {
    const h = harness({ statusOutput: status(profiles) });
    assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'failed');
    assert.deepEqual(h.calls.map((c) => c.kind), ['read']);
    assert.doesNotMatch(JSON.stringify(h.logs), /forged/);
  }
});

test('no copy: one read, no OpenClaw CLI call, nothing logged', async () => {
  const h = harness({ statusOutput: status([chatgpt]) });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'absent');
  assert.deepEqual(h.calls.map((c) => c.kind), ['read']);
  assert.deepEqual(h.logs, []);
});


test('a copy is removed by profile id only, so the key in openclaw.json stays', async () => {
  const h = harness({
    statusOutput: status([chatgpt, rev4aProfile]),
    logoutOutput: JSON.stringify({ provider: 'rev4a', removedProfiles: ['rev4a:default'], abortedRunIds: [] }),
  });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'removed');
  const logout = h.calls.find((c) => c.kind === 'logout');
  assert.equal(logout.argv[0], 'timeout');
  const params = JSON.parse(logout.argv[logout.argv.indexOf('--params') + 1]);
  // No credentialType: with credentialType api_key, OpenClaw also strips models.providers.rev4a.apiKey.
  assert.deepEqual(params, { provider: 'rev4a', profileIds: ['rev4a:default'] });
  assert.ok(logout.argv.includes('models.authLogout'));
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0][0], 'log');
  assert.match(h.logs[0][1], /removed the copy of the Gateway key/);
  assert.deepEqual(h.invalidated, ['model-config:agent_a']);
});

test('the ChatGPT sign-in is never part of the removal', async () => {
  const h = harness({
    statusOutput: status([chatgpt, rev4aProfile]),
    logoutOutput: JSON.stringify({ removedProfiles: ['rev4a:default'] }),
  });
  await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V));
  const logout = h.calls.find((c) => c.kind === 'logout');
  assert.doesNotMatch(logout.argv.join(' '), /openai:/);
});

test('a failed or unconfirmed removal is logged and reported, never thrown', async () => {
  for (const opts of [{ logoutFails: true }, { logoutOutput: 'gateway closed' }, { logoutOutput: JSON.stringify({ removedProfiles: [] }) }]) {
    const h = harness({ statusOutput: status([rev4aProfile]), ...opts });
    assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'failed');
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0][0], 'warn');
    assert.match(h.logs[0][1], /could not be removed/);
  }
});

test('an unreadable store is logged and reported, never thrown; an older layout is not applicable', async () => {
  for (const opts of [{ readFails: true }, { statusOutput: 'state database locked' }]) {
    const h = harness(opts);
    assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'failed');
    assert.deepEqual(h.calls.map((c) => c.kind), ['read']);
    assert.equal(h.logs[0][0], 'warn');
  }
  const h = harness({ statusOutput: JSON.stringify({ unsupported: true }) });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V)), 'not-applicable');
});

test('the unlocked entry point takes the agent config lock: OpenClaw rewrites openclaw.json', async () => {
  const h = harness({ statusOutput: status([]) });
  assert.equal(await h.capture(() => h.api.removeCopiedRev4aProfiles('agent_b', V)), 'absent');
  assert.deepEqual(h.locks, ['agent_b']);
});

test('the profile secret is never in the log line', async () => {
  const withSecret = status([{ ...rev4aProfile, key: 'sk-fixture-secret' }]);
  const h = harness({ statusOutput: withSecret, logoutOutput: JSON.stringify({ removedProfiles: ['rev4a:default'] }) });
  await h.capture(() => h.api.removeCopiedRev4aProfilesLocked('agent_a', V));
  assert.doesNotMatch(JSON.stringify(h.logs), /sk-fixture-secret/);
});
