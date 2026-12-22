#!/usr/bin/env node
/** Run runtime config setup with Docker, Gateway readiness and retry sleeps stubbed. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { format, isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';

function compile(file) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return new vm.Script(outputText, { filename: file });
}

function load(script, dependencies, capturedConsole = console, globals = {}) {
  const exports = {};
  script.runInNewContext({
    exports,
    console: capturedConsole,
    setTimeout,
    clearTimeout,
    ...globals,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const setup = compile('lib/agent-setup.ts');
const configLock = compile('lib/agent-config-lock.ts');
const redactor = load(compile('lib/redact-secret.ts'), { './update-state.js': {} });
const configValues = load(compile('lib/config-values.ts'));
// The real constants and pure helpers; the background handoff itself is stubbed in the harness.
const rulesDelivery = load(compile('lib/rules-delivery.ts'), {
  'node:util': { isDeepStrictEqual }, '@/lib/agent-config-lock': {}, '@/lib/agent-readiness': {}, '@/lib/docker-exec': {}, '@/lib/gateway-cli': {},
});
const name = 'agent_fixture';
const configPath = '/root/.openclaw/openclaw.json';
const rules = { hooks: { internal: { entries: { 'bootstrap-extra-files': { enabled: true, paths: ['.rev4a/*.md'] } } } } };
const skills = { skills: { load: { extraDirs: ['/data/.openclaw/shared-skills'] } } };
const fallback = { dangerouslyAllowHostHeaderOriginFallback: true };
const policy = { gateway: { controlUi: fallback } };
const satisfied = () => structuredClone({ ...rules, ...skills, ...policy });
const rulesMissing = () => structuredClone({ ...skills, ...policy });
const timeout = () => new Error('docker exec timed out after 15000ms');
const flush = () => new Promise(setImmediate);
const firstWarning = '[agent-setup] config patch failed on agent_fixture: Error (timed out)';
const successLog = '[agent-setup] agent_fixture: runtime config applied after retry';
const failureLog = '[agent-setup] agent_fixture: runtime config still missing system-rules after 3 attempts';
const notReadyLog = '[agent-setup] runtime config retry skipped on agent_fixture: Gateway not ready';

function mergePatch(config, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete config[key];
    else if (typeof value === 'object' && !Array.isArray(value)) config[key] = mergePatch(config[key] ?? {}, value);
    else config[key] = value;
  }
  return config;
}

function harness({
  config = satisfied(), read = () => JSON.stringify(config), patchErrors = [], onPatch = () => {},
  ready = async () => true, sleep = async () => {}, checkRunning = () => {},
  agentName = name, retryGlobal = {}, loadReadiness = () => {},
} = {}) {
  const patches = [];
  const reads = [];
  const logs = [];
  const waits = [];
  const delays = [];
  const checks = [];
  const holds = [];
  const patchTimes = [];
  let running = true;
  let busy = null;
  let time = 0;
  let credentialCalls = 0;
  let rulesCalls = 0;
  let held;
  const checked = (container, options, needsLock) => {
    assert.equal(container, agentName);
    assert.equal(Boolean(held), needsLock, 'only config reads and writes hold the lock');
    assert.equal(options.timeoutMs, 15_000);
  };

  const capturedConsole = Object.fromEntries(['log', 'warn'].map((level) =>
    [level, (...args) => logs.push([level, format(...args)])]));
  const { withAgentConfigLock } = load(configLock, {}, capturedConsole);
  const dependencies = {
    fs: {},
    '@/lib/rev4a-paths': {},
    '@/lib/docker-exec': {
      async dockerExec(container, args, options) {
        checked(container, options, args[0] !== 'true');
        if (args[0] === 'true') {
          checks.push('running');
          await checkRunning();
          if (!running) throw new Error('Container is stopped');
          return '';
        }
        assert.deepEqual(Array.from(args), ['cat', configPath]);
        held.push('cat');
        reads.push(container);
        return read(reads.length);
      },
      async dockerExecWithInput(container, args, body, options) {
        checked(container, options, true);
        assert.deepEqual(Array.from(args), ['config', 'patch', '--stdin']);
        held.push('patch');
        const patch = JSON.parse(body);
        patches.push(patch);
        patchTimes.push(time);
        await onPatch(patches.length);
        const error = patchErrors[patches.length - 1];
        if (error) throw error;
        mergePatch(config, patch);
      },
    },
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => args },
    '@/lib/credentials/delivery': { async reapplyWhenReady() { credentialCalls++; } },
    '@/lib/agent-config-lock': {
      withAgentConfigLock(container, run) {
        return withAgentConfigLock(container, async () => {
          assert.equal(container, agentName);
          assert.equal(held, undefined, 'the lock is never taken recursively');
          const hold = [];
          held = hold;
          try { return await run(); } finally {
            holds.push(hold);
            held = undefined;
          }
        });
      },
    },
    '@/lib/redact-secret': redactor,
    '@/lib/config-values': configValues,
    '@/lib/browser-no-sandbox': { withBrowserNoSandbox: (config) => config, async ensureBrowserNoSandboxWhenReady() { return 'present'; } },
    '@/lib/rules-delivery': {
      ...rulesDelivery,
      async ensureRulesDeliveryWhenReady(container) { assert.equal(container, agentName); rulesCalls++; },
    },
    get ['@/lib/agent-readiness']() {
      loadReadiness();
      return {
        async waitForGatewayReady(container, ms) {
          waits.push([container, ms]);
          return ready();
        },
      };
    },
    '@/lib/agent-busy': {
      async agentBusyReason(container) {
        assert.equal(container, agentName);
        if (held) assert.equal(held.at(-1), 'cat', 'the async ownership recheck follows a read');
        checks.push(held ? 'busy after cat' : 'busy');
        return busy;
      },
      currentBusyReason(container) {
        assert.equal(container, agentName);
        return busy;
      },
    },
  };
  const globals = { globalThis: retryGlobal };
  const loadSetup = () => {
    const module = load(setup, dependencies, capturedConsole, globals);
    module.__setRuntimeRetryTimingForTests(async (ms) => {
      delays.push(ms);
      time += ms;
      await sleep(ms, time);
    }, () => time);
    return module;
  };
  const { applyRuntimeConfig, missingRuntimeSteps, withGuaranteedConfig } = loadSetup();

  return {
    async apply() { return Array.from((await applyRuntimeConfig(agentName)).failed); },
    async applyFromOtherBundle() { return Array.from((await loadSetup().applyRuntimeConfig(agentName)).failed); },
    missing: (config) => Array.from(missingRuntimeSteps(config)),
    withGuaranteedConfig,
    patches, reads, logs, waits, delays, checks, holds, patchTimes,
    withLock: (run) => dependencies['@/lib/agent-config-lock'].withAgentConfigLock(agentName, run),
    get credentialCalls() { return credentialCalls; },
    get rulesCalls() { return rulesCalls; },
    stop: () => { running = false; },
    setBusy: (reason) => { busy = reason; },
  };
}

test('a satisfied file is read once and produces zero config patches or log lines', async () => {
  const h = harness();
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(h.reads, [name]);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.logs, []);
  assert.equal(h.credentialCalls, 1);
  assert.equal(h.rulesCalls, 1);
});

test('only the missing rules hook is patched', async () => {
  const h = harness({ config: rulesMissing() });
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(h.patches, [rules]);
});

test('the origin policy deletes a wildcard-only allowlist and removes retired device auth separately', async (t) => {
  const config = satisfied();
  Object.assign(config.gateway.controlUi, { allowedOrigins: ['*'], dangerouslyDisableDeviceAuth: false });
  const h = harness({ config });
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(h.reads, [name, name]);
  assert.deepEqual(h.patches, [
    { gateway: { controlUi: { ...fallback, allowedOrigins: null } } },
    { gateway: { controlUi: { dangerouslyDisableDeviceAuth: null } } },
  ]);
  assert.deepEqual(h.holds, [['cat'], ['cat', 'patch'], ['patch']]);
  t.diagnostic(`Control UI patch includes ${JSON.stringify(h.patches[0].gateway.controlUi)}; each write has its own lock hold`);
});

test('a missing rules path is added next to the files the operator loads today', async () => {
  for (const key of ['paths', 'patterns', 'files']) {
    const config = satisfied();
    config.hooks.internal.entries['bootstrap-extra-files'] = { enabled: true, paths: [' '], [key]: ['operator/*.md'] };
    const h = harness({ config });
    assert.deepEqual(await h.apply(), []);
    assert.deepEqual(h.patches.map((patch) => patch.hooks?.internal?.entries?.['bootstrap-extra-files']), [
      { enabled: true, paths: ['operator/*.md', '.rev4a/*.md'] },
    ]);
  }
});

test('included hook or plugin settings never get a hook patch', async () => {
  for (const change of [{ hooks: { $include: './hooks.json5' } }, { hooks: undefined, $include: './base.json5' },
    { hooks: undefined, plugins: { $include: './plugins.json5' } }]) {
    const h = harness({ config: { ...satisfied(), ...change } });
    assert.deepEqual(await h.apply(), []);
    assert.deepEqual(h.patches, []);
  }
});

test('operator paths, extra directories and allowlists pass when the required settings are present', async () => {
  const config = satisfied();
  config.hooks.internal.entries['bootstrap-extra-files'].paths.unshift('operator/*.md');
  config.skills.load.extraDirs.unshift('/operator/skills');
  config.gateway.controlUi.allowedOrigins = ['*', 'https://operator.example'];
  const h = harness({ config });
  assert.deepEqual(h.missing(config), []);
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(h.patches, []);
  const allSteps = ['system-rules', 'shared-skills', 'control-ui'];
  for (const root of [null, undefined, {}, [], 0, 'foo', { hooks: 1, skills: 'x', gateway: false }]) {
    assert.deepEqual(h.missing(root), allSteps);
  }
  config.hooks.internal.entries['bootstrap-extra-files'].paths = ['.rev4a/*.markdown'];
  assert.deepEqual(h.missing(config), ['system-rules']);
  config.hooks.internal.entries['bootstrap-extra-files'].enabled = 'true';
  config.skills.load.extraDirs = '/data/.openclaw/shared-skills';
  config.gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback = 1;
  assert.deepEqual(h.missing(config), allSteps);
});

for (const [label, firstRead] of [
  ['exec error', () => { throw new Error('Cannot read config'); }],
  ['invalid JSON', () => '{'],
]) {
  test(`a first read with ${label} rechecks rules before the fallback patches`, async () => {
    const h = harness({ read: (count) => count === 1 ? firstRead() : JSON.stringify(satisfied()) });
    assert.deepEqual(await h.apply(), []);
    assert.deepEqual(h.patches, [skills, policy]);
    assert.deepEqual(h.reads, [name, name, name]);
  });
}

test('a timeout is reported on the first pass and retried after readiness in the background', async () => {
  const ready = Promise.withResolvers();
  const h = harness({ config: rulesMissing(), patchErrors: [timeout()], ready: () => ready.promise });
  assert.deepEqual(await h.apply(), ['system-rules']);
  assert.deepEqual(h.patches, [rules]);
  ready.resolve(true);
  await flush();
  assert.deepEqual(h.waits, [[name, 120_000]]);
  assert.deepEqual(h.reads, Array(6).fill(name));
  assert.deepEqual(h.patches, [rules, rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

test('three background timeouts produce one final warning, with the expected backoff', async (t) => {
  const h = harness({ config: rulesMissing(), patchErrors: Array.from({ length: 4 }, timeout) });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules, rules, rules, rules]);
  assert.deepEqual(h.delays, [30_000, 60_000]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', failureLog]]);
  t.diagnostic(`Retry writes at ${h.patchTimes.slice(1).join(', ')} ms; ${h.logs.at(-1)[1]}`);
});

test('a write that lands on the final retry despite a timeout is verified as applied', async () => {
  const config = rulesMissing();
  const h = harness({
    config,
    patchErrors: Array.from({ length: 4 }, timeout),
    onPatch: (count) => { if (count === 4) Object.assign(config, rules); },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules, rules, rules, rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

test('an unreadable retry snapshot cannot cause a blind patch', async () => {
  const config = rulesMissing();
  const h = harness({
    config, patchErrors: [timeout()],
    onPatch: () => Object.assign(config, rules),
    read: (count) => count === 3 || count === 4 ? '{' : JSON.stringify(config),
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.delays, [30_000]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

test('a failed read before the rules write never replaces the operator paths', async () => {
  const config = rulesMissing();
  config.hooks = { internal: { entries: { 'bootstrap-extra-files': { enabled: true, paths: ['operator/*.md'] } } } };
  const h = harness({ config, read: (count) => count === 1 ? JSON.stringify(config) : '{' });
  assert.deepEqual(await h.apply(), ['system-rules']);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(config.hooks.internal.entries['bootstrap-extra-files'].paths, ['operator/*.md']);
});

test('unreadable retry snapshots preserve the known missing settings without patching blindly', async (t) => {
  const config = rulesMissing();
  const h = harness({ config, patchErrors: [timeout()], read: (count) => count <= 2 ? JSON.stringify(config) : '{' });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.delays, [30_000, 60_000]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', failureLog]]);
  t.diagnostic(`Unreadable retry snapshots: ${h.patches.length - 1} writes; ${h.logs.at(-1)[1]}`);
});

test('an unreadable final read preserves the known result after three timeout writes', async (t) => {
  const config = rulesMissing();
  const h = harness({
    config, patchErrors: Array.from({ length: 4 }, timeout),
    read: (count) => count === 10 ? '{' : JSON.stringify(config),
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.equal(h.reads.length, 10);
  assert.deepEqual(h.patches, [rules, rules, rules, rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', failureLog]]);
  t.diagnostic(`Unreadable final read: ${h.patches.length - 1} writes; ${h.logs.at(-1)[1]}`);
});

test('a stopped agent is left alone before a retry', async () => {
  const ready = Promise.withResolvers();
  const h = harness({ config: rulesMissing(), patchErrors: [timeout()], ready: () => ready.promise });
  assert.deepEqual(await h.apply(), ['system-rules']);
  h.stop();
  ready.resolve(true);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.reads, [name, name, name]);
  assert.deepEqual(h.logs, [['warn', firstWarning]]);
});

test('an agent that stays busy exhausts the ten-minute waiting budget without using an attempt', async (t) => {
  const h = harness({ config: rulesMissing(), patchErrors: [timeout()] });
  h.setBusy('Update is verifying');
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.delays, Array(40).fill(15_000));
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.reads, [name, name, name]);
  const busyLog = '[agent-setup] runtime config retry gave up on agent_fixture: busy (system-rules)';
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', busyLog]]);
  t.diagnostic(`${h.delays.reduce((total, ms) => total + ms, 0)} ms of busy waiting; ${busyLog}`);
});

for (const verificationMs of [90_000, 90_001, 119_999, 120_000]) {
  test(`update verification finishing at ${verificationMs} ms leaves the first attempt available`, async (t) => {
    const config = rulesMissing();
    const h = harness({
      config, patchErrors: [timeout()],
      sleep: async (_ms, time) => { if (time >= verificationMs) h.setBusy(null); },
    });
    h.setBusy('Update is verifying');
    assert.deepEqual(await h.apply(), ['system-rules']);
    await flush();
    assert.deepEqual(h.delays, Array(Math.ceil(verificationMs / 15_000)).fill(15_000));
    assert.deepEqual(h.patches, [rules, rules]);
    assert.deepEqual(h.missing(config), []);
    assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
    t.diagnostic(`Update finished at ${verificationMs} ms; first retry write at ${h.patchTimes[1]} ms; rules present`);
  });
}

test('a recreate claiming the agent during the config read delays the first retry write', async (t) => {
  const config = rulesMissing();
  const h = harness({
    config, patchErrors: [timeout()],
    read: (count) => {
      if (count === 3) h.setBusy('Recreate is running');
      return JSON.stringify(config);
    },
    sleep: async () => {
      assert.deepEqual(h.patches, [rules]);
      await h.withLock(async () => h.setBusy(null));
    },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.delays, [15_000]);
  assert.deepEqual(h.patchTimes, [0, 15_000]);
  assert.deepEqual(h.patches, [rules, rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
  t.diagnostic('Real config lock: zero retry writes while recreate owned the agent; first write after 15000 ms');
});

test('a lifecycle claim between the read hold and the write hold is checked before patching', async () => {
  const config = rulesMissing();
  const h = harness({
    config, patchErrors: [timeout()],
    read: (count) => {
      if (count === 3) void h.withLock(async () => h.setBusy('Update is running'));
      return JSON.stringify(config);
    },
    sleep: async () => {
      assert.deepEqual(h.patches, [rules]);
      h.setBusy(null);
    },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.delays, [15_000]);
  assert.deepEqual(h.patchTimes, [0, 15_000]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

test('busy on the third attempt retains the previous timeouts and waits until it can write', async (t) => {
  const h = harness({
    config: rulesMissing(), patchErrors: Array.from({ length: 4 }, timeout),
    sleep: async (_ms, time) => {
      if (time === 90_000) h.setBusy('Edit is running');
      if (time === 105_000) h.setBusy(null);
    },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.delays, [30_000, 60_000, 15_000]);
  assert.deepEqual(h.patchTimes, [0, 0, 30_000, 105_000]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', failureLog]]);
  t.diagnostic(`Final slot delayed by edit: third write at ${h.patchTimes.at(-1)} ms; ${h.logs.at(-1)[1]}`);
});

test('a liveness exec failure ends the loop silently without using another attempt', async () => {
  let runningChecks = 0;
  const h = harness({
    config: rulesMissing(), patchErrors: [timeout()],
    checkRunning: () => { if (++runningChecks === 1) throw timeout(); },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.equal(runningChecks, 1);
  assert.deepEqual(h.delays, []);
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning]]);
});

test('a second call from another route bundle joins the existing loop', async (t) => {
  const ready = Promise.withResolvers();
  const config = rulesMissing();
  const h = harness({ config, patchErrors: [timeout(), timeout()], ready: () => ready.promise });
  assert.deepEqual(await h.apply(), ['system-rules']);
  Object.assign(config, rules);
  delete config.skills;
  assert.deepEqual(await h.applyFromOtherBundle(), ['shared-skills']);
  ready.resolve(true);
  await flush();
  assert.deepEqual(h.waits, [[name, 120_000]]);
  assert.deepEqual(h.patches, [rules, skills, skills]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', firstWarning], ['log', successLog]]);
  t.diagnostic(`Two route bundles, ${h.waits.length} readiness wait, ${h.patches.length} total writes`);
});

test('a later call waiting behind a readiness expiry starts a fresh loop for its queued steps', async (t) => {
  const ready = Promise.withResolvers();
  const config = rulesMissing();
  let probes = 0;
  const h = harness({
    config, patchErrors: [timeout(), timeout()],
    ready: () => ++probes === 1 ? ready.promise : true,
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  Object.assign(config, rules);
  delete config.skills;
  assert.deepEqual(await h.applyFromOtherBundle(), ['shared-skills']);
  assert.deepEqual(h.waits, [[name, 120_000]]);
  ready.resolve(false);
  await flush();
  assert.deepEqual(h.waits, [[name, 120_000], [name, 120_000]]);
  assert.deepEqual(h.patches, [rules, skills, skills]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', firstWarning], ['warn', notReadyLog], ['log', successLog]]);
  t.diagnostic(`Expired readiness followed by ${h.waits.length - 1} fresh loop; queued shared-skills was written`);
});

test('a step queued after the closing read is handed off even after a successful retry', async (t) => {
  const closingCheck = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const config = rulesMissing();
  let runningChecks = 0;
  const h = harness({
    config, patchErrors: [timeout(), undefined, timeout()],
    checkRunning: async () => {
      if (++runningChecks !== 2) return;
      closingCheck.resolve();
      await finish.promise;
    },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await closingCheck.promise;
  delete config.skills;
  assert.deepEqual(await h.applyFromOtherBundle(), ['shared-skills']);
  assert.deepEqual(h.waits, [[name, 120_000]]);
  finish.resolve();
  await flush();
  assert.deepEqual(h.waits, [[name, 120_000], [name, 120_000]]);
  assert.deepEqual(h.patches, [rules, rules, skills, skills]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', firstWarning], ['log', successLog], ['log', successLog]]);
  t.diagnostic(`Queued after closing read: ${h.waits.length} sequential loops; ${h.missing(config).length} missing settings`);
});

test('a pending readiness promise reserves only its own agent', async (t) => {
  const ready = Promise.withResolvers();
  const retryGlobal = {};
  const pending = harness({ config: rulesMissing(), patchErrors: [timeout()], ready: () => ready.promise, retryGlobal });
  const other = harness({ agentName: 'agent_other', config: rulesMissing(), patchErrors: [timeout()], retryGlobal });
  assert.deepEqual(await pending.apply(), ['system-rules']);
  assert.deepEqual(await other.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(pending.patches, [rules]);
  assert.deepEqual(pending.logs, [['warn', firstWarning]]);
  assert.deepEqual(other.patches, [rules, rules]);
  assert.deepEqual(other.logs.at(-1), ['log', '[agent-setup] agent_other: runtime config applied after retry']);
  t.diagnostic('Readiness promise pending for agent_fixture; agent_other completed its retry');
  ready.resolve(false);
  await flush();
});

test('a failed readiness import releases the retry guard and keeps the raw error private', async () => {
  let loads = 0;
  const h = harness({
    config: rulesMissing(), patchErrors: [timeout(), timeout()],
    loadReadiness: () => { if (++loads === 1) throw new Error('fixture raw config'); },
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.logs, [
    ['warn', firstWarning],
    ['warn', '[agent-setup] agent_fixture: runtime config still missing system-rules after 0 attempts'],
  ]);
  assert.deepEqual(await h.applyFromOtherBundle(), ['system-rules']);
  await flush();
  assert.deepEqual(h.waits, [[name, 120_000]]);
  assert.deepEqual(h.logs.at(-1), ['log', successLog]);
});

test('same-agent writers can acquire the real lock between runtime patches', async (t) => {
  const config = rulesMissing();
  delete config.skills;
  Object.assign(config.gateway.controlUi, { allowedOrigins: ['*'], dangerouslyDisableDeviceAuth: false });
  const concurrent = [];
  const h = harness({
    config, patchErrors: [timeout(), timeout(), timeout()],
    onPatch: (count) => {
      if (count === 1 || count === 4) {
        concurrent.push(h.withLock(async () => h.patches.length));
      }
    },
  });
  assert.deepEqual(await h.apply(), ['system-rules', 'shared-skills', 'control-ui']);
  await flush();
  assert.deepEqual(await Promise.all(concurrent), [1, 4]);
  assert.equal(h.patches.length, 7);
  assert.deepEqual(h.missing(config), []);
  assert.ok(h.holds.every((hold) => hold.filter((action) => action === 'patch').length <= 1));
  assert.deepEqual(h.holds.filter((hold) => hold.includes('patch')), [
    ['cat', 'patch'], ['patch'], ['cat', 'patch'],
    ['cat', 'patch'], ['patch'], ['cat', 'patch'], ['patch'],
  ]);
  t.diagnostic('Real config lock: same-agent writers ran after patches 1 and 4; maximum one patch per hold');
});

test('each retry rereads the file and skips a step another writer has applied', async () => {
  const config = rulesMissing();
  const h = harness({
    config,
    patchErrors: [timeout(), timeout()],
    sleep: async () => Object.assign(config, rules),
  });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.delays, [30_000]);
  assert.deepEqual(h.checks, ['running', 'busy', 'busy after cat', 'running', 'busy', 'busy after cat', 'running']);
  assert.deepEqual(h.reads, Array(6).fill(name));
  assert.deepEqual(h.patches, [rules, rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

// BUG-54: on a busy host the CLI can be killed after the Gateway has written its patch.
test('a patch that landed although its CLI timed out is neither a failure nor retried', async () => {
  const config = rulesMissing();
  const h = harness({ config, patchErrors: [timeout()], onPatch: () => Object.assign(config, rules) });
  assert.deepEqual(await h.apply(), []);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.reads, [name, name, name]);
  assert.deepEqual(h.waits, []);
  assert.deepEqual(h.logs, []);
});

test('with two timeouts only the one still missing is reported', async () => {
  const config = rulesMissing();
  delete config.skills;
  const h = harness({
    config, patchErrors: [timeout(), timeout()],
    onPatch: (count) => { if (count === 1) Object.assign(config, rules); },
  });
  assert.deepEqual(await h.apply(), ['shared-skills']);
  await flush();
  assert.deepEqual(h.patches, [rules, skills, skills]);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['log', successLog]]);
});

test('a non-timeout failure is reported and never retried, even when another step times out', async (t) => {
  const config = rulesMissing();
  delete config.skills;
  const exit2 = new Error('docker exec agent_fixture: exit 2');
  const h = harness({ config, patchErrors: [exit2, timeout()] });
  assert.deepEqual(await h.apply(), ['system-rules', 'shared-skills']);
  await flush();
  assert.deepEqual(h.patches, [rules, skills, skills]);
  assert.deepEqual(h.logs, [
    ['warn', '[agent-setup] config patch failed on agent_fixture: Error (exit 2)'],
    ['warn', firstWarning],
    ['warn', '[agent-setup] agent_fixture: runtime config still missing system-rules after 1 attempt'],
  ]);
  t.diagnostic(`Exit 2 on rules, timeout on skills: ${h.logs.at(-1)[1]}`);

  const onlyExit2 = harness({ config: rulesMissing(), patchErrors: [exit2] });
  assert.deepEqual(await onlyExit2.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(onlyExit2.waits, []);
  assert.deepEqual(onlyExit2.patches, [rules]);
});

test('a timeout that turns into exit 2 is never patched again by the retry loop', async () => {
  const exit2 = new Error('docker exec agent_fixture: exit 2');
  const h = harness({ config: rulesMissing(), patchErrors: [timeout(), exit2] });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules, rules]);
  assert.deepEqual(h.logs, [
    ['warn', firstWarning],
    ['warn', '[agent-setup] agent_fixture: runtime config still missing system-rules after 1 attempt'],
  ]);
});

test('readiness expiry warns once while the container is running', async (t) => {
  const h = harness({ config: rulesMissing(), patchErrors: [timeout()], ready: async () => false });
  assert.deepEqual(await h.apply(), ['system-rules']);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.checks, ['running']);
  assert.deepEqual(h.logs, [['warn', firstWarning], ['warn', notReadyLog]]);
  t.diagnostic(h.logs.at(-1)[1]);
});

test('readiness expiry leaves no retry warning when the agent has stopped', async () => {
  const ready = Promise.withResolvers();
  const h = harness({ config: rulesMissing(), patchErrors: [timeout()], ready: () => ready.promise });
  assert.deepEqual(await h.apply(), ['system-rules']);
  h.stop();
  ready.resolve(false);
  await flush();
  assert.deepEqual(h.patches, [rules]);
  assert.deepEqual(h.logs, [['warn', firstWarning]]);
});

test('runtime accepts only the enabled Rev4a plugin and Create still seeds the hook', async () => {
  const config = rulesMissing();
  const entry = { enabled: true, config: { directory: '/root/.openclaw/workspace/.rev4a' } };
  config.plugins = { entries: { 'agent-guidance': entry } };
  const h = harness({ config });
  assert.deepEqual(h.missing(config), []);
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(JSON.parse(JSON.stringify(h.withGuaranteedConfig(config).hooks)), rules.hooks);
  config.plugins.deny = ['agent-guidance'];
  assert.deepEqual(h.missing(config), ['system-rules']);
  config.plugins = { enabled: false, entries: config.plugins.entries };
  assert.deepEqual(h.missing(config), ['system-rules']);
  delete config.plugins.enabled;
  entry.enabled = false;
  assert.deepEqual(h.missing(config), ['system-rules']);
  entry.enabled = true;
  entry.config.directory = '/operator/rules';
  assert.deepEqual(h.missing(config), ['system-rules']);
});

test('runtime preserves operator hook paths and skips a hook write if the plugin wins the lock', async () => {
  const config = rulesMissing();
  const hook = { enabled: false, paths: ['operator/*.md'] };
  config.hooks = { internal: { entries: { 'bootstrap-extra-files': hook } } };
  const h = harness({ config });
  assert.deepEqual(await h.apply(), []);
  assert.deepEqual(hook, { enabled: true, paths: ['operator/*.md', '.rev4a/*.md'] });
  const won = harness({ read: (count) => JSON.stringify(count === 1 ? rulesMissing() : {
    ...rulesMissing(),
    plugins: { entries: { 'agent-guidance': {
      enabled: true, config: { directory: '/root/.openclaw/workspace/.rev4a' },
    } } },
  }) });
  assert.deepEqual(await won.apply(), []);
  assert.deepEqual(won.patches, []);
});
