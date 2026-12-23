#!/usr/bin/env node
/** Exercise the real Create route and runtime setup with Docker fully mocked. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';
import memory from '../lib/agent-memory-limit.js';
import stats from '../lib/docker-stats.js';

const compiled = new Map();
function load(file, mocks, logs = []) {
  if (!compiled.has(file)) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    compiled.set(file, new vm.Script(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText, { filename: file }));
  }
  const exports = {};
  compiled.get(file).runInNewContext({
    exports, Buffer, AbortController, AbortSignal, setTimeout, clearTimeout, process: { env: {}, cwd: () => '/fixture' },
    console: Object.fromEntries(['log', 'warn', 'error'].map((level) => [level, (...args) => logs.push(args.join(' '))])),
    require(id) {
      assert.ok(Object.hasOwn(mocks, id), `Unmocked dependency: ${id}`);
      return mocks[id];
    },
  });
  return exports;
}

const warningModule = load('lib/agent-create-warnings.ts', {});
const { CREATE_WARNING_MESSAGES } = warningModule;
const modelSetup = load('lib/agent-model-setup.ts', {});
const redactor = load('lib/redact-secret.ts', { './update-state.js': {} });
const agentId = 'agent_00000001';
const providerBlock = { baseUrl: 'http://fixture.test/v1', models: [{ id: 'deepseek/deepseek-flash' }] };
const volume = `agent-${agentId}-data`;
const tokenFile = '/fixture/agents-token.json';
const templateDir = '/fixture/templates/custom';
const containerId = 'a'.repeat(64);
const fixtureSecret = 'fixture-config-value-that-must-stay-private';
const failure = Object.assign(new Error(`Invalid OpenClaw config: {"apiKey":"${fixtureSecret}"}`), {
  status: 2,
  stderr: fixtureSecret,
});
let lockHeld = false;
const configLock = { async withAgentConfigLock(_container, run) {
  lockHeld = true;
  try { return await run(); } finally { lockHeld = false; }
} };

const ports = load('lib/agent-ports.ts', {});
class PortAllocationPausedError extends Error {}
const loadBusy = () => load('lib/agent-busy.ts', {
  '@/lib/cold-backup': { isColdBackupClaimed: () => false, isColdBackupRunning: async () => false },
  '@/lib/agent-update-state': { isUpdateActive: () => false },
  '@/lib/agent-recreate-state': { isRecreateActive: () => false },
  '@/lib/agent-restore-state': { isRestoreActive: () => false },
  '@/lib/agent-edit-state': { isEditActive: () => false },
  '@/lib/subscription-login': { isLoginActive: () => false },
  '@/lib/subscription-actions': { actionBusyReason: () => null },
});

const configValues = load('lib/config-values.ts', {});

function loadAgentSetup({ calls, logs, saved, failedPatches = [] }) {
  return load('lib/agent-setup.ts', {
    fs: {},
    '@/lib/rev4a-paths': {},
    '@/lib/docker-exec': {
      dockerExec: async () => saved.config,
      async dockerExecWithInput(_container, _args, patch) {
        const [key] = Object.keys(JSON.parse(patch));
        calls.push(key);
        if (failedPatches.includes(key)) throw failure;
      },
    },
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => args },
    '@/lib/credentials/delivery': { async reapplyWhenReady() { calls.push('credentials'); } },
    '@/lib/agent-config-lock': configLock,
    '@/lib/redact-secret': redactor,
    '@/lib/config-values': configValues,
    '@/lib/openclaw-defaults': { async ensureOpenClawDefaultsWhenReady() { return 'present'; } },
    '@/lib/rules-delivery': {
      RULES_DIRECTORY: '/root/.openclaw/workspace/.rev4a',
      RULES_HOOK: 'bootstrap-extra-files', RULES_PLUGIN: 'agent-guidance', SYSTEM_RULES_GLOB: '.rev4a/*.md',
      isRev4aRulesPlugin: (entry) => entry?.config?.directory === '/root/.openclaw/workspace/.rev4a',
      rulesConfigIncluded: () => false, pathsWithRules: () => ['.rev4a/*.md'],
      async ensureRulesDeliveryWhenReady() {},
    },
  }, logs);
}

const fixtureDirs = [];
process.on('exit', () => { for (const d of fixtureDirs) fs.rmSync(d, { recursive: true, force: true }); });

function createRoute({
  failConfig, failedPatches, throwRuntime, failProvider, failBlock, hasKey = true, initialConfig = {},
  outcome = 'ready', restartCount = 0, emulated = false, volumeExisted = false,
  containerMissing = false, removeFails = false, authorized = true,
  networks = [], networkMissing = false, nameTaken = false, templates = [], volumeRemoveFails = false,
  savedDuring, tokenWriteFails = false, shared = {}, portReads, atReadiness, atRollback, duringBlock,
  defaultVersion = '2026.10.10', defaultMarker = null, markerFails = false, withDefaults = (config) => config,
} = {}) {
  const calls = [];
  const dockerCalls = [];
  const seeded = [];
  const logs = [];
  const saved = { config: JSON.stringify(initialConfig) };
  const setup = loadAgentSetup({ calls, logs, saved, failedPatches });
  if (throwRuntime) setup.applyRuntimeConfig = async () => { throw failure; };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug47-route-'));
  fixtureDirs.push(dataDir);
  const diagnostics = load('lib/agent-create-wait.ts', {
    'node:child_process': { execFile: Object.assign(() => {}, {
      async [promisify.custom](bin, args) {
        dockerCalls.push([bin, ...args].join(' '));
        return { stdout: '', stderr: [
          `2026-12-01T00:00:00.123456789Z startup failed for fixture-agents-token and ${JSON.stringify('fixture-later-"token"').slice(1, -1)}`,
          'stack line',
          '2026-12-01T00:00:00.123456790Z {"apiKey":"provider-secret"}',
        ].join('\n') };
      },
    }) },
    'node:fs': fs,
    'node:os': { cpus: () => [] },
    'node:path': path,
    'node:timers/promises': {},
    'node:util': { promisify },
    '@/lib/rev4a-paths': { REV4A_DATA: dataDir },
    '@/app/api/gateway/provider/keys': { loadProviderKeys: () => ({ keys: {} }) },
    '@/lib/docker-socket-path': { dockerRequestJson: async (_method, apiPath) => {
      dockerCalls.push(`Docker API ${apiPath}`);
      return apiPath === '/info' ? { NCPU: 8 } : [];
    } },
    '@/lib/docker-stats': stats,
    '@/lib/redact-secret': redactor,
  }, logs);
  let tokenReads = 0;
  let ran = false;
  const id = shared.id ?? agentId;
  const busy = shared.busy ?? loadBusy();
  const lock = shared.lock ?? load('lib/agent-token-lock.ts', {});

  const route = load('app/api/agents/create/route.ts', {
    'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
    // No child_process here on purpose: the route must reach Docker only through async helpers (PERF-3f).
    '@/lib/docker-exec': {
      async dockerExec(container, argv, opts) {
        assert.equal(container, id);
        assert.equal(opts.rejectOnHostTimeout, true);
        dockerCalls.push(['docker exec', ...argv].join(' '));
        await new Promise((resolve) => setImmediate(resolve));
        if (argv[0] === 'cat') { saved.reads = (saved.reads ?? 0) + 1; return saved.config; }
        return '';
      },
      async dockerExecWithInput(container, argv, input) {
        assert.equal(container, id);
        seeded.push({ argv, input });
        return '';
      },
    },
    crypto: { randomBytes: () => Buffer.from(id.slice('agent_'.length), 'hex') },
    fs: {
      existsSync: (file) => file === templateDir || templates.includes(path.basename(file)),
      statSync: () => ({ isDirectory: () => true, isFile: () => true }),
      readFileSync(file) {
        if (file.startsWith(templateDir)) return Buffer.from([0x61, 0xe9, 0x0d, 0x0a, 0xc3, 0xa8, 0x62]); // not valid UTF-8 on purpose
        assert.equal(file, tokenFile);
        if (ran && savedDuring) return savedDuring === 'unreadable' ? '' : JSON.stringify({ token: savedDuring });
        return JSON.stringify({ token: tokenReads++ ? 'fixture-later-"token"' : 'fixture-agents-token' });
      },
    },
    path,
    'better-sqlite3': {},
    '@/lib/config-values': configValues,
    '../../gateway/sync': {
      async rev4aProviderBlock(container) {
        assert.equal(container, id);
        assert.ok(lockHeld, 'built in the hold that writes it');
        duringBlock?.(saved);
        if (failBlock) throw failure;
        return hasKey === true ? { rev4a: providerBlock, version: '2026.12.3' } : null;
      },
      async patchRev4aProvider() {
        calls.push('provider');
        if (failProvider) throw failure;
      },
    },
    '../../gateway/provider/keys': {
      loadProviderKeys: () => (hasKey === 'unreadable'
        ? { keys: {}, state: 'unreadable' }
        : { keys: hasKey ? { rev4a: 'fixture-gateway-key' } : {}, state: hasKey ? 'ok' : 'missing' }),
    },
    '@/lib/agent-model-setup': modelSetup,
    '@/lib/agent-create-warnings': warningModule,
    '@/lib/agent-config-lock': configLock,
    '@/lib/container-file-write': {
      async writeContainerFileAtomicAsync(_container, file, content) {
        assert.equal(file, '/root/.openclaw/openclaw.json');
        await new Promise((resolve) => setImmediate(resolve));
        calls.push('config');
        if (failConfig) throw failure;
        saved.config = content; saved.writes = (saved.writes ?? 0) + 1;
      },
    },
    '@/app/api/provider/upstream': { extractProviderAndModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) },
    '@/lib/rev4a-paths': { AGENTS_TOKEN_FILE: tokenFile, templatesDir: () => '/fixture/templates' },
    '@/lib/agent-setup': setup,
    '@/lib/openclaw-defaults': {
      async inspectOpenClawDefaultsVersion(container) {
        assert.equal(container, id);
        assert.equal(lockHeld, true);
        return defaultVersion;
      },
      readOpenClawDefaultsMarker: async (container) => {
        assert.equal(container, id);
        // Read before the config, so the config snapshot stays right before the write.
        assert.equal(saved.reads ?? 0, 0);
        if (markerFails) throw new Error('marker unreadable');
        return defaultMarker;
      },
      seedOpenClawDefaults: (config, version, marker) => ({ config: withDefaults(config, version, marker), record: ['browser-no-sandbox'] }),
      async recordOpenClawDefaults(container, marker, ids) {
        assert.equal(container, id);
        assert.equal(lockHeld, true);
        (saved.records ??= []).push({ marker, ids, afterWrite: saved.writes === 1 });
      },
    },
    '@/lib/agent-images': {
      listLocalAgentImages: async () => [],
      newestLocalSupportedVersion: () => '2026.10.10',
      async runDocker(args, { onLine, onStdout, timeoutMs }) {
        assert.ok(timeoutMs > 0);
        // buildCreateRunArgs is mocked to []: no arguments means `docker run`.
        dockerCalls.push(args.length ? ['docker', ...args].join(' ') : 'docker run');
        if (args.length === 0) { ran = true; shared.onRun?.(id); }
        if (args[0] === 'rm') await atRollback?.(busy);
        await new Promise((resolve) => setImmediate(resolve));
        if (args.length === 0) onLine(containerId);
        if (args[0] === 'ps' && nameTaken) onStdout('taken-container');
        if (args[0] === 'network' && args[1] === 'ls') networks.forEach((name) => onStdout(name));
        if (args[0] === 'network' && args[1] === 'inspect' && networkMissing) throw new Error('network not found');
        // runDocker rejects with Docker's own stderr line.
        if (args[0] === 'rm' && containerMissing) {
          // The cause between two warnings: the rejection keeps only the first and the last line.
          for (const line of ['WARNING: one', `Error response from daemon: No such container: ${agentId}`, 'WARNING: two']) onLine?.(line);
          throw new Error('WARNING: one (WARNING: two)');
        }
        if (args[0] === 'rm' && removeFails) throw new Error('Error response from daemon: cannot remove container: device busy');
      },
    },
    '@/lib/agent-versions': { localImageRef: (version) => `test:${version}` },
    '@/lib/model-catalogue': { isModelOffered: () => true },
    '@/lib/agent-ports': ports,
    '@/lib/agent-ports-server': {
      agentPortsHostIp: () => '127.0.0.1',
      PortAllocationPausedError,
      getUsedHostPorts: async (opts) => {
        await new Promise((resolve) => setImmediate(resolve));
        return portReads ? portReads(opts) : new Set();
      },
    },
    '@/lib/agent-busy': busy,
    '@/lib/agent-token': {
      restartArgv: (container) => ['restart', container],
      async writeTokenToContainer(container, token) {
        assert.equal(container, id);
        dockerCalls.push(`token ${token}`);
        if (tokenWriteFails) throw new Error(`docker exec ${container}: exit 1 — ${token}`);
      },
    },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => authorized ? null : { status: 401 } },
    '@/lib/agent-readiness': { async waitForCreatedGateway(container, timeoutMs) {
      assert.equal(container, id);
      await atReadiness?.(busy);
      assert.equal(timeoutMs, 300_000);
      calls.push('readiness');
      return { outcome, restartCount };
    } },
    '@/lib/agent-create-wait': diagnostics,
    '@/lib/redact-secret': redactor,
    '@/lib/agent-token-lock': lock,
    '@/lib/agent-create-args': { buildCreateRunArgs: () => [] },
    '@/lib/agent-memory-limit': memory,
    '@/lib/agent-volumes': {
      agentVolumeName: () => volume,
      isEmulated: (image, host) => image !== host,
      NATIVE_READY_TIMEOUT_MS: 300_000,
    },
    '@/lib/docker-socket-path': { dockerRequestJson: async (_method, apiPath, _timeout, signal) => {
      assert.ok(signal instanceof AbortSignal);
      return { Architecture: emulated && apiPath.startsWith('/images/') ? 'amd64' : 'arm64' };
    } },
    '@/lib/agent-volumes-server': {
      volumeExists: async () => volumeExisted,
      invalidateVolumesCache() { dockerCalls.push('invalidate'); },
      async removeVolume(name) { dockerCalls.push(`docker volume rm ${name}`); return !volumeRemoveFails; },
    },
    '@/lib/agent-resource-preflight': {
      acquireAgentResourcePreflight: async () => () => {},
      AgentResourceRefusedError: class extends Error {},
    },
  }, logs);

  return { route, calls, dockerCalls, seeded, logs, dataDir, busy, saved };
}

const request = { json: async () => ({ name: 'Warnings test agent', template: 'custom' }) };
const rollbacks = (dockerCalls) => dockerCalls.filter((call) => /^docker (?:volume )?rm /.test(call));

for (const [name, options, steps] of [
  ['clean create', {}, []],
  ['config write fails', { failConfig: true }, ['config']],
  ['a runtime patch fails after a failed write', { failConfig: true, failedPatches: ['hooks'] }, ['config', 'runtime']],
  ['everything fails', { failConfig: true, failedPatches: ['skills', 'gateway'], failProvider: true }, ['config', 'runtime', 'provider']],
  ['a runtime rejection still allows a provider attempt', { failConfig: true, throwRuntime: true, failProvider: true }, ['config', 'runtime', 'provider']],
  // BUG-54: patches that would fail are never sent, because the single write carries their values.
  ['a busy host whose CLI patches would all fail', { failedPatches: ['hooks', 'skills', 'gateway'], failProvider: true }, []],
  ['a block that cannot be built is tried once more', { failBlock: true }, []],
  ['a block that cannot be built twice is reported', { failBlock: true, failProvider: true }, ['provider']],
  ['no Gateway key skips the provider patch', { hasKey: false, failProvider: true }, []],
  // Checker finding: an unreadable keys file must not pass as "no key yet".
  ['unreadable provider-keys.json reports the provider step', { hasKey: 'unreadable' }, ['provider']],
]) {
  await test(name, async () => {
    const { route, calls, dockerCalls, logs } = createRoute(options);
    const { body, status } = await route.POST(request);
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.containerName, agentId);
    assert.equal(body.containerId, containerId);
    assert.deepEqual(structuredClone(body.warnings), steps.map((step) => ({ step, message: CREATE_WARNING_MESSAGES[step] })));
    assert.deepEqual(calls, [
      'readiness', 'config',
      ...(options.failConfig && !options.throwRuntime ? ['hooks', 'skills', 'gateway'] : []),
      ...(options.throwRuntime ? [] : ['credentials']),
      ...(options.failConfig || options.failBlock ? ['provider'] : []),
    ]);
    assert.deepEqual(rollbacks(dockerCalls), []);
    assert.ok(!JSON.stringify(body).includes(fixtureSecret));
    assert.ok(!logs.join('\n').includes(fixtureSecret));
  });
}

await test('the single write carries the model, the guaranteed settings and the provider, and keeps the rest', async () => {
  const initialConfig = {
    gateway: { auth: { mode: 'token' }, controlUi: { allowedOrigins: ['*'], basePath: '/ui' } },
    hooks: { internal: { entries: { other: { enabled: true } } } },
    skills: { load: { extraDirs: ['/data/.openclaw/shared-skills', '/operator/skills'], watch: true } },
    models: { mode: 'merge', providers: { other: { baseUrl: 'http://other.test' }, rev4a: { stale: true } } },
  };
  const { route, calls, saved } = createRoute({ initialConfig });
  assert.equal((await route.POST(request)).body.success, true);
  assert.equal(calls.filter((call) => call === 'config').length, 1);
  const config = JSON.parse(saved.config);
  assert.deepEqual(config.gateway, { auth: { mode: 'token' }, controlUi: { basePath: '/ui', dangerouslyAllowHostHeaderOriginFallback: true } });
  assert.deepEqual(config.hooks.internal.entries, {
    other: { enabled: true }, 'bootstrap-extra-files': { enabled: true, paths: ['.rev4a/*.md'] },
  });
  assert.deepEqual(config.skills, initialConfig.skills);
  assert.equal(config.models.mode, 'merge');
  assert.deepEqual(config.models.providers.other, { baseUrl: 'http://other.test' });
  assert.deepEqual(config.models.providers.rev4a, { stale: true, ...providerBlock });
  assert.ok(config.agents.defaults.model.primary.startsWith('rev4a/'));
  assert.equal(config.update.checkOnStart, false);
});

await test('Create includes tool defaults in its single write and forwards a pre-existing marker', async () => {
  for (const volumeExisted of [false, true]) {
    const defaultMarker = '{"applied":{"browser-no-sandbox":"2026-12-22T00:00:00.000Z"}}';
    const { route, calls, saved } = createRoute({ volumeExisted, defaultMarker, withDefaults(config, version, marker) {
      assert.equal(version, '2026.10.10');
      assert.equal(marker, volumeExisted ? defaultMarker : null);
      return marker ? config : { ...config, browser: { noSandbox: true } };
    } });
    assert.equal((await route.POST(request)).body.success, true);
    assert.equal(calls.filter((call) => call === 'config').length, 1);
    assert.equal(JSON.parse(saved.config).browser?.noSandbox, volumeExisted ? undefined : true);
    // The rows are recorded once, under the lock, after the single write and with the marker read before it.
    assert.deepEqual(saved.records, [{ marker: volumeExisted ? defaultMarker : null, ids: ['browser-no-sandbox'], afterWrite: true }]);
  }
});

await test('an unreadable marker on a reused volume leaves the defaults to the next check', async () => {
  const { route, calls, saved, logs } = createRoute({ volumeExisted: true, markerFails: true,
    withDefaults: (config) => ({ ...config, browser: { noSandbox: true } }) });
  assert.equal((await route.POST(request)).body.success, true);
  assert.equal(calls.filter((call) => call === 'config').length, 1);
  assert.equal(JSON.parse(saved.config).browser, undefined);
  assert.deepEqual(saved.records?.flatMap(({ ids }) => ids) ?? [], []);
});

await test('a change OpenClaw saves while the provider block is built is kept', async () => {
  const { route, saved } = createRoute({
    duringBlock(current) { current.config = JSON.stringify({ ...JSON.parse(current.config), channels: { telegram: { enabled: true } } }); },
  });
  assert.equal((await route.POST(request)).body.success, true);
  const config = JSON.parse(saved.config);
  assert.deepEqual(config.channels, { telegram: { enabled: true } });
  assert.ok(config.models.providers.rev4a);
});

await test('a config that is not an object is reported, not replaced', async () => {
  for (const initialConfig of [null, [], 'text', -1]) {
    const { route, calls, saved } = createRoute({ initialConfig, failedPatches: ['hooks', 'skills', 'gateway'] });
    const { body } = await route.POST(request);
    assert.ok(body.warnings.some(({ step }) => step === 'config'));
    assert.ok(!calls.includes('config'));
    assert.equal(saved.config, JSON.stringify(initialConfig));
  }
});

for (const outcome of ['timeout', 'crashed']) {
  await test(`${outcome}: diagnostics run before rollback and before configuration`, async () => {
    const { route, calls, dockerCalls, logs, dataDir } = createRoute({ outcome });
    const { body, status } = await route.POST(request);
    assert.equal(status, 500);
    assert.equal(body.success, false);
    assert.match(body.error, /The agent and its data were removed\./);
    assert.match(body.error, outcome === 'timeout' ? /within 300s/ : /exited or restarted/);
    assert.deepEqual(calls, ['readiness']);
    assert.deepEqual(rollbacks(dockerCalls), [`docker rm -f ${agentId}`, `docker volume rm ${volume}`]);
    const logCall = dockerCalls.indexOf(`docker logs --tail 50 --timestamps ${agentId}`);
    assert.ok(logCall >= 0 && logCall < dockerCalls.indexOf(`docker rm -f ${agentId}`));
    // The route context is not Linux: no CPU reading (covered by test-agent-create-wait.mjs).
    assert.deepEqual(dockerCalls.filter((call) => call.startsWith('Docker API ')), []);
    const saved = /saved to (\S+)$/.exec(logs[0])?.[1];
    assert.ok(saved, logs[0]);
    assert.ok(!logs[0].includes('startup failed'), 'no gateway output in the server log');
    const text = fs.readFileSync(saved, 'utf8');
    assert.ok(text.includes('startup failed for *** and ***'));
    assert.ok(text.includes('stack line\n{"apiKey":"***"}'));
    assert.ok(!text.includes('provider-secret'));
    assert.match(body.error, new RegExp(`saved as create-failures/` + path.basename(saved).replace(/[.]/g, '\\.')));
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.match(logs[1], /rollback/);
  });
}

await test('ready after a restart returns 200, logs exactly one warning and keeps the agent', async (t) => {
  const { route, logs, dockerCalls } = createRoute({ restartCount: 1 });
  const { status } = await route.POST(request);
  const warnings = logs.filter((line) => line.includes('gateway ready after'));
  assert.equal(status, 200);
  assert.deepEqual(warnings, [`[agent:create] ${agentId}: gateway ready after 1 container restart(s)`]);
  assert.deepEqual(rollbacks(dockerCalls), []);
  t.diagnostic(`HTTP ${status}, ${warnings[0]}`);
});

await test('rollback keeps an existing volume, cleans up after an already missing container, keeps data when rm fails', async () => {
  // Existing volume: container removed, volume kept.
  let r = createRoute({ outcome: 'crashed', volumeExisted: true });
  let res = await r.route.POST(request);
  assert.equal(res.status, 500);
  assert.deepEqual(rollbacks(r.dockerCalls), [`docker rm -f ${agentId}`]);
  assert.match(res.body.error, /The container was removed\./);
  assert.match(r.logs.at(-1), /existed before this request and was kept/);
  // Already missing container ("No such container"): nothing left to remove, the new volume is removed too.
  r = createRoute({ outcome: 'crashed', containerMissing: true });
  res = await r.route.POST(request);
  assert.deepEqual(rollbacks(r.dockerCalls), [`docker rm -f ${agentId}`, `docker volume rm ${volume}`]);
  assert.match(res.body.error, /The agent and its data were removed\./);
  // Any other rm failure: the data is left in place and the user is told where to remove it.
  r = createRoute({ outcome: 'crashed', removeFails: true });
  res = await r.route.POST(request);
  assert.deepEqual(rollbacks(r.dockerCalls), [`docker rm -f ${agentId}`]);
  assert.match(res.body.error, /Containers page/);
  assert.match(r.logs.at(-1), /left in place/);
});

await test('rollback forgets the cached volume list after the container and again after the volume', async () => {
  for (const volumeRemoveFails of [false, true]) {
    const r = createRoute({ outcome: 'crashed', volumeRemoveFails });
    const res = await r.route.POST(request);
    assert.deepEqual(r.dockerCalls.slice(-4), [`docker rm -f ${agentId}`, 'invalidate', `docker volume rm ${volume}`, 'invalidate']);
    // A volume that could not be removed must be reported, not taken for removed.
    assert.match(res.body.error, volumeRemoveFails ? /its data volume could not be/ : /The agent and its data were removed/);
  }
});

await test('the name check runs first and stops a create whose name is taken', async () => {
  const { route, dockerCalls } = createRoute({ nameTaken: true });
  const { body, status } = await route.POST(request);
  assert.equal(status, 409);
  assert.match(body.error, /already exists \(container: taken-container\)/);
  assert.deepEqual(dockerCalls, [`docker ps -a --filter label=AGENT_ID=${agentId} --format {{.Names}}`]);
});

await test('network: the first openclaw* name wins, else the default; a missing one is created before docker run', async () => {
  for (const [networks, expected] of [
    [['bridge', 'my-openclaw', 'openclaw-net', 'openclaw-two'], 'openclaw-net'],
    [['bridge', 'my-openclaw'], 'rev4a-network'],
  ]) {
    const { route, dockerCalls } = createRoute({ networks, networkMissing: true });
    assert.equal((await route.POST(request)).body.network, expected);
    const create = dockerCalls.indexOf(`docker network create ${expected}`);
    assert.ok(create > 0 && create < dockerCalls.indexOf('docker run'));
  }
});

await test('templates: a file is written whole and never over one that exists, even one saved meanwhile', async () => {
  const { route, seeded } = createRoute({ templates: ['AGENTS.md', 'SOUL.md'] });
  assert.equal((await route.POST(request)).status, 200);
  assert.deepEqual(seeded.map(({ argv }) => argv[4]), ['AGENTS.md', 'SOUL.md'].map((f) => `/root/.openclaw/workspace/${f}`));
  // Run the real script on the host shell.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf3f-seed-'));
  fixtureDirs.push(dir);
  const { argv, input } = seeded[0];
  const script = argv[2];
  const target = path.join(dir, 'AGENTS.md');
  const run = (text, stdin, size) => spawnSync('sh', ['-c', text, 'sh', target, String(size)], { input: stdin }).status;
  assert.notEqual(run(script, input.slice(0, 5), argv[5]), 0);
  assert.deepEqual(fs.readdirSync(dir), [], 'a stream cut short installs nothing and leaves nothing');
  assert.equal(run(script, input, argv[5]), 0);
  assert.equal(fs.readFileSync(target).equals(input), true);
  fs.writeFileSync(target, 'operator edit');
  assert.equal(run(script, input, argv[5]), 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'operator edit');
  // Saved between the first check and the install: the same script with the save injected before `ln`.
  fs.rmSync(target);
  const racing = script.replace('\nln ', '\nprintf "operator edit" > "$1"\nln ');
  assert.notEqual(racing, script);
  assert.equal(run(racing, input, argv[5]), 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'operator edit');
  assert.deepEqual(fs.readdirSync(dir), ['AGENTS.md']);
});

await test('volume helpers: an unanswered check reads as "existed", removal reports its result', async () => {
  const seen = [];
  let answer = async () => {};
  const helpers = load('lib/agent-volumes-server.ts', Object.fromEntries([
    '@/lib/docker-socket-path', '@/lib/agent-busy', '@/lib/agent-recreate-state', '@/lib/agent-update-state',
    '@/lib/agent-edit-state', '@/lib/container', '@/lib/container-metrics', '@/lib/docker-stats', '@/lib/metrics-db', '@/lib/agent-volumes',
  ].map((id) => [id, {}]).concat([['@/lib/agent-images', { runDocker: (args, opts) => { seen.push(args.join(' ')); return answer(opts); } }]])));
  assert.equal(await helpers.volumeExists(volume), false);
  answer = async ({ onStdout }) => onStdout(`${volume}-other`);
  assert.equal(await helpers.volumeExists(volume), false);
  answer = async ({ onStdout }) => onStdout?.(volume);
  assert.equal(await helpers.volumeExists(volume), true);
  assert.equal(await helpers.removeVolume(volume), true);
  answer = async () => { throw new Error('docker volume timed out'); };
  assert.equal(await helpers.volumeExists(volume), true);
  assert.equal(await helpers.removeVolume(volume), false);
  assert.equal(seen[0], `volume ls -q --filter name=^${volume}$`);
  assert.equal(seen[3], `volume rm -f ${volume}`);
});

await test('no synchronous child process in the create route or its volume helpers', () => {
  for (const file of ['app/api/agents/create/route.ts', 'lib/agent-volumes-server.ts']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /child_process|execSync|execFileSync|spawnSync|writeContainerFileAtomic\(/, file);
  }
});

const BUSY = /still being created/;
await test('the agent is busy from docker run to the end of a create, and free afterwards', async () => {
  let during;
  const r = createRoute({ atReadiness: async (busy) => { during = await busy.agentBusyReason(agentId); } });
  assert.equal(await r.busy.agentBusyReason(agentId), null);
  assert.equal((await r.route.POST(request)).status, 200);
  assert.match(during, BUSY);
  assert.equal(await r.busy.agentBusyReason(agentId), null);
  // A live limit change takes its claim synchronously.
  const release = r.busy.holdAgentCreate(agentId);
  assert.match(r.busy.claimCpuLimit(agentId), BUSY);
  assert.equal(r.busy.claimMemoryLimit(agentId), false);
  release();
  assert.equal(r.busy.claimCpuLimit(agentId), null);
});

await test('a failed create keeps the agent busy through its rollback, then frees it', async () => {
  for (const options of [{ outcome: 'crashed' }, { atReadiness: () => { throw new Error('readiness broke'); } }]) {
    let during;
    const r = createRoute({ ...options, atRollback: async (busy) => { during = await busy.agentBusyReason(agentId); } });
    assert.equal((await r.route.POST(request)).status, 500);
    assert.match(during, BUSY);
    assert.equal(await r.busy.agentBusyReason(agentId), null);
  }
});

await test('two creates at once get different port blocks; the same typed range goes to one of them', async () => {
  for (const portRange of [undefined, '4500-4509']) {
    const used = new Set();
    const shared = { busy: loadBusy(), lock: load('lib/agent-token-lock.ts', {}) };
    const results = [];
    const make = (id) => {
      const r = createRoute({ portReads: () => new Set(used), shared: { ...shared, id, onRun: () => {
        // Docker holds the block of the create that runs; the test reads it from what the route answers.
        for (let p = 0; p < 10; p++) used.add((portRange ? 4500 : 3700) + used.size);
      } } });
      return r.route.POST({ json: async () => ({ name: id, template: 'custom', ...(portRange ? { portRange } : {}) }) });
    };
    results.push(...await Promise.all([make('agent_00000001'), make('agent_00000002')]));
    if (portRange) {
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
      assert.match(results.find((r) => r.status === 400).body.error, /already in use/);
    } else {
      assert.deepEqual(results.map((r) => [r.status, r.body.portDisplay]), [[200, '3700-3709'], [200, '3710-3719']]);
      assert.deepEqual(results.map((r) => r.body.warnings.length), [0, 0]);
    }
  }
});

await test('the read that settles the ports is strict: without an answer from Docker nothing is created', async () => {
  const strict = [];
  const r = createRoute({ portReads: (opts) => { strict.push(opts?.strict); throw new Error('raw docker text'); } });
  const { body, status } = await r.route.POST(request);
  assert.equal(status, 500);
  assert.match(body.error, /Docker did not say which ports are in use\. Nothing was created/);
  assert.ok(!r.dockerCalls.includes('docker run'));
  assert.deepEqual(strict, ['list']);
  const paused = createRoute({ portReads: () => { throw new PortAllocationPausedError('Cannot read the managed Caddy file'); } });
  assert.match((await paused.route.POST(request)).body.error, /managed Caddy file/);
});

await test('the ports read of a create: bounded, needs the container list, skips one broken container', async () => {
  const lib = (dockerFetch) => load('lib/agent-ports-server.ts', new Proxy({}, {
    has: () => true, getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: {} }),
    get: (_t, id) => (/docker-socket$/.test(String(id)) ? { dockerFetch } : String(id).includes('domain') || String(id).includes('caddy')
      ? { domainConfig: () => null } : { readFileSync: () => { throw new Error('ENOENT'); } }),
  }));
  const info = { Name: '/a', Config: {}, HostConfig: { PortBindings: { '3000/tcp': [{ HostPort: '3700' }] } } };
  const one = lib(async (_m, p) => { if (p.includes('all=true')) return [{ Id: 'a' }, { Id: 'b' }]; if (p.includes('/b/')) throw new Error('Docker error 503: broken'); return info; });
  assert.deepEqual(Array.from(await one.getUsedHostPorts({ strict: 'list' })), [3700]);
  await assert.rejects(one.getUsedHostPorts({ strict: true }), /503/);
  let signal;
  const down = lib(async (_m, _p, _t, s) => { signal = s; throw new Error('down'); });
  await assert.rejects(down.getUsedHostPorts({ strict: 'list' }), /down/);
  assert.ok(signal instanceof AbortSignal);
});

await test('a token saved during a create reaches the new agent before it is freed', async () => {
  const r = createRoute({ savedDuring: 'token-saved-meanwhile' });
  const res = await r.route.POST(request);
  assert.equal(res.status, 200);
  assert.equal(res.body.warnings.length, 0);
  assert.deepEqual(r.dockerCalls.slice(-2), ['token token-saved-meanwhile', `docker restart ${agentId}`]);
  assert.equal(await r.busy.agentBusyReason(agentId), null);
  const failed = createRoute({ savedDuring: 'token-saved-meanwhile', tokenWriteFails: true });
  const { body } = await failed.route.POST(request);
  assert.deepEqual(structuredClone(body.warnings), [{ step: 'token', message: CREATE_WARNING_MESSAGES.token }]);
  assert.ok(!failed.logs.join('\n').includes('token-saved-meanwhile'));
  const unreadable = await createRoute({ savedDuring: 'unreadable' }).route.POST(request);
  assert.equal(unreadable.body.warnings.map((w) => w.step).join(), 'token');
  // Unchanged token: no write, no restart.
  const plain = createRoute();
  await plain.route.POST(request);
  assert.ok(!plain.dockerCalls.some((c) => /^token |restart/.test(c)));
});

await test('unauthorized Create returns 401 without Docker calls', async () => {
  const { route, dockerCalls } = createRoute({ authorized: false });
  assert.equal((await route.POST(request)).status, 401);
  assert.deepEqual(dockerCalls, []);
});

await test('an emulated image keeps the timeout hint and the same startup window', async () => {
  const { route } = createRoute({ outcome: 'timeout', emulated: true });
  const { body, status } = await route.POST(request);
  assert.equal(status, 500);
  assert.match(body.error, /within 300s \(the image runs under emulation on this host, so it is slower\)/);
});

await test('runtime reports failed steps and continues with the remaining patches', async () => {
  for (const [patch, step] of [['hooks', 'system-rules'], ['skills', 'shared-skills'], ['gateway', 'control-ui']]) {
    const calls = [];
    const { applyRuntimeConfig } = loadAgentSetup({ calls, logs: [], saved: { config: '{}' }, failedPatches: [patch] });
    const { failed } = await applyRuntimeConfig(agentId);
    assert.deepEqual(Array.from(failed), [step]);
    assert.deepEqual(calls, ['hooks', 'skills', 'gateway', 'credentials']);
  }
});
