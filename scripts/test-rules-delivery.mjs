import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../lib/rules-delivery.ts', import.meta.url), 'utf8');
const compiled = new vm.Script(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText);
const glob = '.rev4a/*.md';
const hook = 'bootstrap-extra-files';
const plugin = 'agent-guidance';
const directory = '/root/.openclaw/workspace/.rev4a';
const markerPath = '/root/.rev4a/rules-delivery.json';
const name = 'agent_fixture';
const failure = () => new Error('docker exec timed out: private fixture config');
const flush = () => new Promise(setImmediate);

const entry = (agents = ['main']) => ({
  enabled: true,
  hooks: { allowConversationAccess: true, allowPromptModification: true },
  config: { directory, agents, prepend: ['AGENTS.md'] },
});

function fixture() {
  return {
    manifest: true,
    file: { sha256: 'a'.repeat(64), bytes: 42, regular: true, nlink: 1, ctimeMs: 2000, blank: false },
    pid1Start: 'fixture-boot:100',
    pid1StartedMs: 1000,
    freeMemoryBytes: null,
    marker: null,
    hook: { enabled: true, paths: [glob] },
    agentIds: [],
  };
}

function mergePatch(config, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete config[key];
    else if (typeof value === 'object' && !Array.isArray(value)) config[key] = mergePatch(config[key] ?? {}, value);
    else config[key] = value;
  }
  return config;
}

function harness(snapshot = fixture()) {
  const calls = [];
  const writes = [];
  const logs = [];
  const globals = {};
  let held = false;
  const h = {
    snapshot, calls, writes, logs, ready: true, busy: null, owner: null, handlers: {}, rows: [],
    handle: async (operation, ...args) => h.handlers[operation]?.(...args),
  };
  const require = (dependency) => {
    const deps = {
      'node:util': {
        // Objects parsed inside different VM bundles have different prototypes.
        isDeepStrictEqual: (a, b) => isDeepStrictEqual(structuredClone(a), structuredClone(b)),
      },
      '@/lib/agent-readiness': {
        async probeGateway() { calls.push('probe'); return h.ready ? 'ready' : 'starting'; },
        async waitForGatewayReady() { calls.push('wait'); await h.handle('wait'); return h.ready; },
      },
      '@/lib/agent-busy': {
        async agentBusyReason(id) { calls.push(['busy', id]); return h.busy; },
        currentBusyReason() { assert.ok(held); return h.owner; },
      },
      '@/lib/agent-config-lock': {
        async withAgentConfigLock(_container, run) {
          assert.equal(held, false);
          held = true;
          try { return await run(); } finally { held = false; }
        },
      },
      '@/lib/agent-containers': {
        async listAgentContainersCached() { calls.push('list'); await h.handle('list'); return h.rows; },
      },
      '@/lib/gateway-cli': { gatewayCliArgv: (argv) => argv },
      '@/lib/docker-exec': {
        async dockerExec(container, argv, options) {
          assert.ok(held);
          assert.equal(options.rejectOnHostTimeout, true);
          if (argv[0] === 'node') {
            assert.equal(argv[1], '-e');
            if (argv.length === 3) {
              calls.push('read');
              h.reader = argv[2];
              await h.handle('read', container);
              return JSON.stringify(snapshot);
            }
            assert.match(argv[2], /renameSync/);
            assert.ok(argv[2].includes(markerPath));
            writes.push('marker');
            await h.handle('marker');
            snapshot.marker = JSON.parse(argv[3]);
            return '';
          }
          assert.deepEqual(Array.from(argv), ['plugins', 'reload', plugin]);
          writes.push('reload');
          await h.handle('reload');
          return '';
        },
        async dockerExecWithInput(_container, argv, input) {
          assert.ok(held);
          assert.deepEqual(Array.from(argv), ['config', 'patch', '--stdin']);
          const patch = JSON.parse(input);
          writes.push(structuredClone(patch));
          await h.handle('patch', patch);
          const nextHook = patch.hooks?.internal?.entries?.[hook];
          if (nextHook) snapshot.hook = mergePatch(snapshot.hook ?? {}, nextHook);
          const nextPlugins = patch.plugins;
          if (nextPlugins) {
            if (nextPlugins.allow) snapshot.allow = nextPlugins.allow;
            if (Object.hasOwn(nextPlugins.entries ?? {}, plugin)) {
              const next = nextPlugins.entries[plugin];
              snapshot.entry = next === null ? undefined : mergePatch(snapshot.entry ?? {}, next);
            }
          }
          await h.handle('afterPatch', patch);
        },
      },
    };
    assert.ok(Object.hasOwn(deps, dependency), dependency);
    return deps[dependency];
  };
  h.load = () => {
    const exports = {};
    compiled.runInNewContext({
      exports, require, globalThis: globals,
      console: {
        log: (...args) => logs.push(['log', ...args]),
        warn: (...args) => logs.push(['warn', ...args]),
      },
      setTimeout(run, ms) {
        assert.equal(ms, 2 * 60_000);
        h.first = run;
        return { unref: () => {} };
      },
      setInterval(run, ms) {
        assert.equal(ms, 30 * 60_000);
        assert.equal(h.tick, undefined);
        h.tick = run;
        return { unref: () => { h.unref = true; } };
      },
    });
    return exports;
  };
  return Object.assign(h, h.load());
}

const pluginPatch = (value) => ({ plugins: { entries: { [plugin]: value } } });
const hookPatch = (enabled, paths) => ({ hooks: { internal: { entries: { [hook]: { enabled, paths } } } } });
const result = (h) => h.ensureRulesDelivery(name);

for (const [label, change] of Object.entries({
  'missing manifest': { manifest: false },
  'unknown process identity': { pid1Start: null },
  'plugins disabled': { pluginsEnabled: false },
  'plugin denied': { deny: ['another-plugin', plugin], allow: [plugin] },
  'missing file': { file: null },
  'blank file': { file: { ...fixture().file, blank: true } },
  'non-regular file': { file: { ...fixture().file, regular: false } },
  'hard-linked file': { file: { ...fixture().file, nlink: 2 } },
  'oversize file': { file: { ...fixture().file, bytes: 16_385 } },
  'too many agent IDs': { agentIds: Array.from({ length: 64 }, (_, i) => `fixture-${i}`) },
})) {
  test(`${label} restores the hook before removing Rev4a's entry`, async () => {
    const h = harness({ ...fixture(), hook: { enabled: false, paths: ['operator/*.md'] }, entry: entry(), ...change });
    assert.equal(h.decideRulesDelivery(h.snapshot).action, 'hook');
    assert.equal(await result(h), 'hook');
    assert.deepEqual(h.writes, [hookPatch(true, ['operator/*.md', glob]), pluginPatch(null)]);
    assert.equal(await result(h), 'hook');
    assert.equal(h.writes.length, 2);
    assert.equal(h.logs.length, 1);
  });
}

test('operator plugin entry stays untouched and keeps its allowlist', async () => {
  const own = { enabled: false, config: { directory: '/operator/guidance', fixture: 'private value' } };
  const h = harness({ ...fixture(), entry: own, allow: ['another-plugin'], hook: undefined });
  assert.equal(await result(h), 'hook');
  assert.deepEqual(h.writes, [hookPatch(true, [glob])]);
  assert.deepEqual(h.snapshot.entry, own);
});

test('patch, reload, marker, then remove the glob while keeping newly added paths', async () => {
  const h = harness({ ...fixture(), agentIds: ['worker', 'main', 'helper', 'worker'], allow: ['another-plugin'] });
  h.handlers.reload = () => assert.ok(h.snapshot.hook.paths.includes(glob));
  h.handlers.marker = () => h.snapshot.hook.paths.push('operator/file.md', 'operator/file.md');
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes, [
    { plugins: { entries: { [plugin]: entry(['helper', 'main', 'worker']) }, allow: ['another-plugin', plugin] } },
    'reload', 'marker', hookPatch(true, ['operator/file.md', 'operator/file.md']),
  ]);
  assert.deepEqual(h.snapshot.marker, { sha256: h.snapshot.file.sha256, pid1Start: h.snapshot.pid1Start });
  const calls = h.calls.length;
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.calls.slice(calls), ['probe', ['busy', name], 'read']);
  assert.equal(h.writes.length, 4);
  assert.equal(h.logs.length, 1);
});

test('a handoff gives the hook back in the state the operator left it', async () => {
  const off = harness({ ...fixture(), hook: { enabled: false, paths: ['operator/*.md'] } });
  assert.equal(await result(off), 'plugin');
  assert.deepEqual(off.writes.at(0), hookPatch(true, ['operator/*.md', glob]));
  assert.deepEqual(off.snapshot.hook, { enabled: false, paths: ['operator/*.md'] });
  for (const key of ['patterns', 'files']) {
    const on = harness({ ...fixture(), hook: { enabled: true, paths: [], [key]: ['operator/AGENTS.md'] } });
    assert.equal(await result(on), 'plugin');
    assert.deepEqual(on.writes.at(0), hookPatch(true, ['operator/AGENTS.md', glob]), 'never hidden by the rules path');
    assert.deepEqual(on.snapshot.hook, { enabled: true, paths: ['operator/AGENTS.md'], [key]: ['operator/AGENTS.md'] });
    assert.equal(on.decideRulesDelivery(on.snapshot).action, 'current');
  }
});

test('the off state survives a deferred and a failed handoff', async () => {
  const h = harness({ ...fixture(), hook: { enabled: false, paths: ['operator/*.md'] } });
  h.handlers.afterPatch = () => { h.owner = 'recreating'; };
  await result(h);
  assert.equal(h.snapshot.hook.enabled, true);
  h.owner = null;
  h.handlers.afterPatch = undefined;
  h.handlers.reload = () => { throw failure(); };
  assert.equal(await result(h), 'failed');
  h.handlers.reload = undefined;
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook, { enabled: false, paths: ['operator/*.md'] });
});

test('an off state read before a restore does not switch off the restored hook', async () => {
  const h = harness({ ...fixture(), hook: { enabled: false, paths: ['operator/*.md'] } });
  h.handlers.afterPatch = () => { h.owner = 'restoring'; };
  await result(h);
  h.owner = null;
  h.handlers.afterPatch = undefined;
  Object.assign(h.snapshot, { pid1Start: 'fixture-boot:900', hook: { enabled: true, paths: ['operator/*.md', glob] } });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook, { enabled: true, paths: ['operator/*.md'] });
});

test('a handoff confirmed by a later check forgets the off state', async () => {
  const h = harness({ ...fixture(), hook: { enabled: false, paths: ['operator/*.md'] } });
  h.handlers.afterPatch = (patch) => {
    if (patch.hooks?.internal.entries[hook].enabled === false) h.handlers.read = () => { h.handlers.read = undefined; throw failure(); };
  };
  assert.equal(await result(h), 'failed');
  assert.equal(await result(h), 'plugin');
  h.snapshot.hook.enabled = true; // the operator switches it on again
  h.snapshot.agentIds = ['worker'];
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook, { enabled: true, paths: ['operator/*.md'] });
});

test('a rules path with spaces around it is removed too', async () => {
  const h = harness({ ...fixture(), hook: { enabled: true, paths: [' .rev4a/AGENTS.md ', 'operator/*.md'] } });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook.paths, ['operator/*.md']);
});

test('recovery never patches a config split with $include', async () => {
  const h = harness({ ...fixture(), hook: undefined });
  h.handlers.read = () => { h.handlers.read = undefined; h.snapshot.included = true; throw failure(); };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, []);
});

test('a config split with $include is left alone and reported once', async () => {
  const h = harness({ ...fixture(), included: true, hook: undefined });
  assert.equal(await result(h), 'skipped');
  assert.equal(await result(h), 'skipped');
  assert.deepEqual(h.writes, []);
  assert.equal(h.logs.length, 1);
});

test('no prior carrier gets a hook first, and an empty allowlist stays empty', async () => {
  const h = harness({ ...fixture(), hook: undefined, allow: [] });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes, [hookPatch(true, [glob]), pluginPatch(entry()), 'reload', 'marker', hookPatch(false, [])]);
});

test('owned entry is replaced under merge-patch semantics', async () => {
  const old = entry(['other']);
  old.hooks.extra = true;
  old.config.extra = 'stale';
  old.other = false;
  const h = harness({ ...fixture(), entry: old });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.entry, entry());
  assert.deepEqual(h.writes[0], pluginPatch({
    ...entry(), hooks: { ...entry().hooks, extra: null }, config: { ...entry().config, extra: null }, other: null,
  }));
});

test('a marker of this container start outranks the file time', () => {
  const h = harness();
  const read = { ...fixture(), entry: entry(), hook: { enabled: false, paths: [] }, pid1StartedMs: 2001 };
  const marker = { sha256: 'b'.repeat(64), pid1Start: read.pid1Start };
  assert.equal(h.decideRulesDelivery({ ...read, marker }).action, 'plugin');
  assert.equal(h.decideRulesDelivery({ ...read, marker: { ...marker, pid1Start: 'fixture-boot:1' } }).action, 'current');
});

test('start after the file change proves load even without a marker', async () => {
  const h = harness({ ...fixture(), entry: entry(), hook: { enabled: false, paths: [] }, pid1StartedMs: 2001 });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.logs, []);
});

test('a handoff interrupted after writing the marker finishes with the hook still present', async () => {
  const snapshot = { ...fixture(), entry: entry() };
  snapshot.marker = { sha256: snapshot.file.sha256, pid1Start: snapshot.pid1Start };
  const h = harness(snapshot);
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes, ['reload', 'marker', hookPatch(false, [])]);
});

test('the byte and agent limits include their upper bounds', async () => {
  const snapshot = fixture();
  snapshot.file.bytes = 16_384;
  snapshot.agentIds = Array.from({ length: 63 }, (_, i) => `fixture-${i}`);
  const decision = harness(snapshot).decideRulesDelivery(snapshot);
  assert.equal(decision.action, 'plugin');
  assert.equal(decision.entry.config.agents.length, 64);
});

test('changed rules, a stale PID and new OpenClaw agent IDs each trigger one reload', async () => {
  const h = harness();
  assert.equal(await result(h), 'plugin');
  h.snapshot.file.sha256 = 'b'.repeat(64);
  h.snapshot.file.ctimeMs++;
  assert.equal(await result(h), 'plugin');
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes.slice(4), ['reload', 'marker']);
  h.snapshot.pid1Start = 'fixture-boot:200';
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes.slice(6), ['reload', 'marker']);
  h.snapshot.agentIds.push('worker');
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.writes.slice(8), [
    hookPatch(true, [glob]), pluginPatch(entry(['main', 'worker'])), 'reload', 'marker', hookPatch(false, []),
  ]);
});

for (const operation of ['afterPatch', 'reload']) {
  test(`${operation} failure removes our persisted entry and never removes the glob`, async () => {
    const h = harness();
    h.handlers[operation] = (patch) => {
      if (operation !== 'afterPatch' || patch.plugins?.entries?.[plugin]) throw failure();
    };
    assert.equal(await result(h), 'failed');
    assert.ok(h.snapshot.hook.paths.includes(glob));
    assert.deepEqual(h.writes.at(-1), pluginPatch(null));
    assert.equal(h.snapshot.entry, undefined);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0][0], 'warn');
    assert.doesNotMatch(h.logs[0][1], /private fixture/);
    assert.equal(await result(h), 'failed');
    assert.equal(h.logs.length, 1, 'same warning is suppressed on reevaluation');
    delete h.handlers[operation];
    assert.equal(await result(h), 'plugin');
    h.handlers[operation] = () => { throw failure(); };
    h.snapshot.hook.paths.push(glob);
    h.snapshot.entry.enabled = false;
    assert.equal(await result(h), 'failed');
    assert.equal(h.logs.filter(([level]) => level === 'warn').length, 2, 'recovery cleared the warning');
  });
}

test('a handoff that kills the Gateway is tried three times, not at every pass', async () => {
  const h = harness();
  let boots = 0;
  h.handlers.reload = () => { h.snapshot.pid1Start = `fixture-boot:${200 + boots++}`; throw failure(); };
  for (let i = 0; i < 6; i++) await result(h);
  assert.equal(h.writes.filter((write) => write === 'reload').length, 3);
  assert.equal(await result(h), 'hook');
  assert.equal(h.snapshot.entry, undefined);
});

test('a failure after the reload keeps the loaded plugin and the next pass finishes', async () => {
  const h = harness();
  h.handlers.marker = () => { throw failure(); };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, [pluginPatch(entry()), 'reload', 'marker']);
  assert.deepEqual(h.snapshot.hook.paths, [glob]);
  assert.doesNotMatch(h.logs[0][1], /private fixture/);
  delete h.handlers.marker;
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook, { enabled: false, paths: [] });
});

for (const landed of ['before', 'after']) {
  test(`a timed-out glob removal that lands ${landed} recovery leaves the plugin on`, async () => {
    const h = harness();
    let late;
    h.handlers[landed === 'before' ? 'afterPatch' : 'patch'] = (patch) => {
      if (patch.hooks?.internal.entries[hook].enabled !== false) return;
      late = patch.hooks.internal.entries[hook];
      throw failure();
    };
    assert.equal(await result(h), 'failed');
    mergePatch(h.snapshot.hook, late);
    assert.deepEqual(h.snapshot.entry, entry());
    h.handlers = {};
    const writes = h.writes.length;
    assert.equal(await result(h), 'plugin');
    assert.equal(h.writes.length, writes, 'the next pass finds the handoff finished');
  });
}

for (const operation of ['reload', 'marker']) {
  test(`three ${operation} failures return to the hook until the rules change`, async () => {
    const h = harness();
    h.handlers[operation] = () => { throw failure(); };
    for (let i = 0; i < 3; i++) assert.equal(await result(h), 'failed');
    assert.equal(await result(h), 'hook');
    assert.equal(h.snapshot.entry, undefined);
    assert.deepEqual(h.snapshot.hook, { enabled: true, paths: [glob] });
    const writes = h.writes.length;
    assert.equal(await result(h), 'hook');
    assert.equal(h.writes.length, writes);
    h.handlers = {};
    h.snapshot.file.sha256 = 'b'.repeat(64);
    assert.equal(await result(h), 'plugin');
  });
}

test('every path into the rules folder is removed, so the file is never loaded twice', async () => {
  const h = harness({ ...fixture(), hook: { enabled: true, paths: ['.rev4a/AGENTS.md', './.rev4a/*.md', glob, '.rev4a-own/*.md'] } });
  assert.equal(await result(h), 'plugin');
  assert.deepEqual(h.snapshot.hook, { enabled: true, paths: ['.rev4a-own/*.md'] });
});

test('agent ids stored in another order are not a change', async () => {
  const h = harness({ ...fixture(), agentIds: ['worker'] });
  h.handlers.reload = () => h.snapshot.entry.config.agents.reverse();
  assert.equal(await result(h), 'plugin');
  assert.equal(await result(h), 'plugin');
  assert.equal(h.writes.filter((write) => write === 'reload').length, 1);
});

test('recovery writes nothing once a restore has claimed the agent', async () => {
  const h = harness();
  h.handlers.reload = () => { h.owner = 'A restore is running'; throw failure(); };
  assert.equal(await result(h), 'hook');
  assert.deepEqual(h.writes, [pluginPatch(entry()), 'reload']);
  assert.deepEqual(h.snapshot.hook.paths, [glob]);
});

test('a queued check waits for the job that queued it to release the agent', async () => {
  const h = harness();
  const sleeps = [];
  h.busy = 'Create is running';
  h.__setRulesBusySleepForTests(async (ms) => { sleeps.push(ms); if (sleeps.length === 2) h.busy = null; });
  assert.equal(await h.ensureRulesDeliveryWhenReady(name), 'plugin');
  assert.deepEqual(sleeps, [15_000, 15_000]);
  h.busy = 'Stuck';
  assert.equal(await h.ensureRulesDeliveryWhenReady(name), 'hook');
  assert.equal(sleeps.length, 2 + 39, 'bounded');
});

test('an agent close to its memory limit runs no command until memory is free again', async () => {
  for (const [megabytes, change] of [
    [768, {}], [768, { hook: undefined }], [768, { entry: entry() }],
    [512, { manifest: false, entry: entry() }], [512, { entry: entry(), hook: undefined }],
  ]) {
    const h = harness({ ...fixture(), ...change, freeMemoryBytes: megabytes * 1024 * 1024 - 1 });
    assert.equal(await h.ensureRulesDeliveryWhenReady(name), 'skipped');
    assert.equal(await result(h), 'skipped');
    assert.deepEqual(h.writes, []);
    assert.equal(h.logs.length, 1, 'warned once');
    h.snapshot.freeMemoryBytes++;
    assert.notEqual(await result(h), 'skipped');
    assert.ok(h.writes.length > 0);
  }
});

test('low memory is not reported when there is nothing to do', async () => {
  const h = harness({ ...fixture(), manifest: false, freeMemoryBytes: 0 });
  assert.equal(await result(h), 'hook');
  const current = harness({ ...fixture(), entry: entry(), hook: undefined, pid1StartedMs: 3000, freeMemoryBytes: 0 });
  assert.equal(await result(current), 'plugin');
  assert.deepEqual([...h.logs, ...current.logs], []);
});

test('recovery runs no command when the failure left too little memory', async () => {
  const h = harness();
  h.handlers.reload = () => { h.snapshot.freeMemoryBytes = 0; throw failure(); };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, [pluginPatch(entry()), 'reload']);
  assert.deepEqual(h.snapshot.hook.paths, [glob]);
});

test('failed reload with hook already off restores it and keeps operator paths', async () => {
  const h = harness({ ...fixture(), entry: entry(), hook: { enabled: true, paths: ['operator/*.md'] } });
  h.handlers.reload = () => { throw failure(); };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, ['reload', hookPatch(true, ['operator/*.md', glob]), pluginPatch(null)]);
});

test('if the hook cannot be confirmed the plugin is retained', async () => {
  const h = harness({ ...fixture(), entry: entry(), hook: { enabled: false, paths: [] } });
  h.handlers.reload = h.handlers.patch = () => { throw failure(); };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, ['reload', hookPatch(true, [glob])]);
  assert.deepEqual(h.snapshot.entry, entry());
  assert.match(h.logs[0][1], /recovery could not be confirmed/);
});

test('a file changed during reload cannot finish the plugin handoff', async () => {
  const h = harness();
  h.handlers.reload = () => { h.snapshot.file.ctimeMs++; };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, [pluginPatch(entry()), 'reload', 'marker']);
  assert.deepEqual(h.snapshot.hook.paths, [glob]);
});

test('a replacement operator entry during reload is left in place', async () => {
  const h = harness();
  const operator = { enabled: true, config: { directory: '/operator/guidance' } };
  h.handlers.reload = () => { h.snapshot.entry = operator; };
  assert.equal(await result(h), 'failed');
  assert.deepEqual(h.writes, [pluginPatch(entry()), 'reload', 'marker']);
  assert.deepEqual(h.snapshot.entry, operator);
  assert.deepEqual(h.snapshot.hook.paths, [glob]);
});

test('unready, busy and newly claimed agents skip writes quietly', async () => {
  const h = harness();
  h.ready = false;
  assert.equal(await result(h), 'hook');
  assert.deepEqual(h.calls, ['probe']);
  h.ready = true;
  h.busy = 'busy';
  assert.equal(await result(h), 'hook');
  assert.deepEqual(h.calls.slice(1), ['probe', ['busy', name]]);
  h.busy = null;
  h.owner = 'busy';
  assert.equal(await result(h), 'hook');
  assert.deepEqual(h.calls.slice(3), ['probe', ['busy', name], 'read']);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.logs, []);
});

test('callers in two bundles share the wait and the in-flight reconciliation', async () => {
  const h = harness();
  const wait = Promise.withResolvers();
  h.handlers.wait = () => wait.promise;
  const first = h.ensureRulesDeliveryWhenReady(name);
  assert.equal(h.load().ensureRulesDeliveryWhenReady(name), first);
  assert.deepEqual(h.calls, ['wait']);
  wait.resolve();
  const pass = h.load().ensureRulesDelivery(name);
  assert.equal(await first, 'plugin');
  assert.equal(await pass, 'plugin');
  assert.equal(h.writes.filter((write) => write === 'reload').length, 1);
});

test('a fleet probe of a starting Gateway does not swallow the lifecycle wait', async () => {
  const h = harness();
  h.ready = false;
  h.handlers.wait = () => { h.ready = true; };
  const pass = h.ensureRulesDelivery(name);
  const queued = h.ensureRulesDeliveryWhenReady(name);
  h.__setRulesBusySleepForTests(async () => {});
  assert.equal(await pass, 'hook');
  assert.equal(await queued, 'plugin');
});

test('startup checks only running agents sequentially and skips overlapping timer ticks', async () => {
  const h = harness();
  const read = Promise.withResolvers();
  const reads = [];
  h.rows = [
    { name: 'stopped_fixture', running: false },
    { name, agentId: 'fixture_label', running: true },
    { name: 'second_fixture', running: true },
  ];
  h.handlers.read = async (container) => { reads.push(container); await read.promise; };
  h.startRulesDelivery();
  h.load().startRulesDelivery();
  assert.deepEqual(h.calls, [], 'nothing runs while the dashboard starts');
  h.first();
  await flush();
  assert.equal(h.unref, true);
  assert.deepEqual(reads, [name]);
  assert.ok(h.calls.some((call) => Array.isArray(call) && call[1] === 'fixture_label'));
  h.tick();
  assert.equal(h.calls.filter((call) => call === 'list').length, 1);
  read.resolve();
  await flush();
  assert.equal(reads.at(-1), 'second_fixture');
  h.tick();
  await flush();
  assert.equal(h.calls.filter((call) => call === 'list').length, 2);
  assert.ok(!reads.includes('stopped_fixture'));
});

test('an agent skipped by a pass is taken up again after the others', async () => {
  const h = harness();
  const reads = [];
  h.rows = [{ name, running: true }, { name: 'second_fixture', running: true }];
  h.busy = 'A backup is running';
  h.handlers.read = (container) => { reads.push(container); };
  h.__setRulesBusySleepForTests(async () => { h.busy = null; });
  h.startRulesDelivery();
  h.first();
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(reads[0], name);
  assert.ok(reads.includes('second_fixture'));
  assert.equal(h.snapshot.hook.enabled, false);
});

test('the container reader returns only rules metadata and the required config fields', async () => {
  const h = harness();
  await result(h);
  const file = Buffer.from('Fixture rules\n');
  const stat = { size: file.length, nlink: 1, ctimeMs: 1800, ino: 2, dev: 1, isFile: () => true };
  const config = {
    gateway: { auth: { token: 'private fixture value' } },
    hooks: { internal: { entries: { [hook]: { enabled: true, paths: [glob], unrelated: 'omit this' } } } },
    agents: { entries: { worker: { model: 'omit this' } }, list: [{ id: 'legacy' }] },
    plugins: { entries: { [plugin]: entry(), unrelated: { config: 'omit this' } } },
  };
  const files = {
    '/root/.openclaw/openclaw.json': JSON.stringify(config),
    '/proc/1/stat': '1 (fixture ) process) ' + Array(19).fill('0').join(' ') + ' 153 0',
    '/proc/sys/kernel/random/boot_id': 'fixture-boot\n',
    '/proc/stat': 'btime 2\n',
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '900\n',
    '/sys/fs/cgroup/memory.stat': 'anon 600\nfile 300\ninactive_file 50\nactive_file 200\n',
  };
  let opened = 0;
  const mockedFs = {
    constants: fs.constants,
    accessSync: (path) => assert.equal(path, '/fixture/bin/openclaw'),
    realpathSync: () => '/fixture/package/openclaw.mjs',
    statSync: () => stat,
    existsSync: (path) => path === '/fixture/package/dist/extensions/agent-guidance/openclaw.plugin.json' || Object.hasOwn(files, path) && path.startsWith('/sys/'),
    lstatSync: (path) => path === directory ? { isDirectory: () => true } : stat,
    readFileSync(path) {
      if (!Object.hasOwn(files, path)) throw new Error('missing');
      return files[path];
    },
    openSync(path, flags) {
      assert.equal(path, directory + '/AGENTS.md');
      assert.ok(flags & fs.constants.O_NOFOLLOW);
      opened++;
      return 1;
    },
    fstatSync: () => stat,
    readSync: (_fd, buffer) => file.copy(buffer),
    closeSync: () => {},
  };
  const inspect = () => {
    let stdout;
    const process = { env: { PATH: '/fixture/bin' }, stdout: { write: (value) => { stdout = value; } } };
    vm.runInNewContext(h.reader, { process, Buffer, require: (id) => {
      if (id === 'node:fs') return mockedFs;
      if (id === 'node:crypto') return { createHash };
      if (id === 'node:child_process') return { execFileSync: () => '100' };
      return { delimiter: ':', resolve: (...parts) => parts.join('/'), join: (...parts) => parts.join('/'),
        dirname: (path) => path.slice(0, path.lastIndexOf('/')) };
    } });
    assert.equal(process.exitCode, undefined);
    assert.doesNotMatch(stdout, /private fixture value|omit this/);
    return JSON.parse(stdout);
  };
  assert.deepEqual(inspect(), {
    manifest: true,
    file: { sha256: createHash('sha256').update(file).digest('hex'), bytes: file.length,
      regular: true, nlink: 1, ctimeMs: 1800, blank: false },
    pid1Start: 'fixture-boot:153', pid1StartedMs: 3530, freeMemoryBytes: 350, marker: null,
    hook: { enabled: true, paths: [glob] }, entry: entry(), agentIds: ['worker', 'legacy'],
  });
  const configPath = '/root/.openclaw/openclaw.json';
  const saved = files[configPath];
  for (const [change, expected] of [
    [{ plugins: { $include: './plugins.json5' } }, true],
    [{ agents: { entries: { $include: './agents.json5' } } }, true],
    [{ $include: './base.json5' }, true],
    [{ channels: { $include: './channels.json5' } }, undefined],
  ]) {
    files[configPath] = JSON.stringify({ ...JSON.parse(saved), ...change });
    assert.equal(inspect().included, expected);
  }
  files[configPath] = saved;
  files['/sys/fs/cgroup/memory.max'] = 'max\n';
  assert.equal(inspect().freeMemoryBytes, null);
  delete files['/sys/fs/cgroup/memory.max'];
  assert.equal(inspect().freeMemoryBytes, null);
  files['/sys/fs/cgroup/memory/memory.limit_in_bytes'] = '1000\n';
  files['/sys/fs/cgroup/memory/memory.usage_in_bytes'] = '900\n';
  files['/sys/fs/cgroup/memory/memory.stat'] = 'active_file 1\ntotal_inactive_file 50\ntotal_active_file 100\n';
  assert.equal(inspect().freeMemoryBytes, 250, 'cgroup v1');
  files['/sys/fs/cgroup/memory/memory.limit_in_bytes'] = '9223372036854771712\n';
  assert.equal(inspect().freeMemoryBytes, null, 'cgroup v1 without a limit');
  opened = 0;
  stat.nlink = 2;
  assert.equal(inspect().file.sha256, null);
  stat.nlink = 1;
  stat.isFile = () => false;
  assert.equal(inspect().file.regular, false);
  assert.equal(opened, 0, 'linked and non-regular files are never opened');
});

test('the shipped system rules fit the plugin byte limit', () => {
  const rules = fs.readFileSync(new URL('../rev4a-rules/AGENTS.md', import.meta.url));
  assert.ok(rules.toString('utf8').trim());
  assert.ok(rules.length < 16_384, `rules use ${rules.length} bytes`);
});

test('preflight deploys the shared rules with an atomic rename and cleans up a failed rename', () => {
  const cli = fs.readFileSync(new URL('../bin/rev4a.js', import.meta.url), 'utf8');
  const start = cli.indexOf('function ensureRev4aRules()');
  const end = cli.indexOf('\n}', start) + 2;
  const source = '/fixture/package/rev4a-rules/AGENTS.md';
  const target = '/fixture/config/shared/rev4a-rules/AGENTS.md';
  const temp = '/fixture/config/shared/rev4a-rules/.rules-fixture.tmp';
  const files = new Map([[source, 'new rules'], [target, 'old rules']]);
  const writes = [];
  let renameFails = true;
  const deploy = () => vm.runInNewContext(cli.slice(start, end) + '\nensureRev4aRules();', {
    CONFIG_DIR: '/fixture/config', ROOT: '/fixture/package',
    join: (...parts) => parts.join('/'), mkdirSync() {}, log() {},
    existsSync: (path) => files.has(path), readFileSync: (path) => files.get(path),
    crypto: { randomUUID: () => 'fixture' },
    writeFileSync(path, value, options) {
      writes.push(path);
      assert.equal(path, temp);
      assert.equal(options.flag, 'wx');
      files.set(path, value);
    },
    renameSync(from, to) {
      assert.equal(files.get(to), 'old rules');
      assert.equal(files.get(from), 'new rules');
      if (renameFails) throw new Error('fixture rename error');
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlinkSync: (path) => files.delete(path),
  });
  deploy();
  assert.equal(files.get(target), 'old rules');
  assert.equal(files.has(temp), false);
  renameFails = false;
  deploy();
  assert.equal(files.get(target), 'new rules');
  assert.equal(files.has(temp), false);
  deploy();
  assert.deepEqual(writes, [temp, temp], 'matching content needs no write');
});
