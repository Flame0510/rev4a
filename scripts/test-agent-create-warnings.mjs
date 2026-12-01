#!/usr/bin/env node
/** Exercise the real Create route and runtime setup with Docker fully mocked. */
import assert from 'node:assert/strict';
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
const volume = `agent-${agentId}-data`;
const tokenFile = '/fixture/agents-token.json';
const templateDir = '/fixture/templates/custom';
const containerId = 'a'.repeat(64);
const fixtureSecret = 'fixture-config-value-that-must-stay-private';
const failure = Object.assign(new Error(`Invalid OpenClaw config: {"apiKey":"${fixtureSecret}"}`), {
  status: 2,
  stderr: fixtureSecret,
});
const configLock = { withAgentConfigLock: (_container, run) => run() };

function loadAgentSetup({ calls, logs, failedPatches = [] }) {
  return load('lib/agent-setup.ts', {
    fs: {},
    '@/lib/rev4a-paths': {},
    '@/lib/docker-exec': {
      dockerExec: async () => '{}',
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
  }, logs);
}

const fixtureDirs = [];
process.on('exit', () => { for (const d of fixtureDirs) fs.rmSync(d, { recursive: true, force: true }); });

function createRoute({
  failConfig, failedPatches, throwRuntime, failProvider, hasKey = true,
  outcome = 'ready', restartCount = 0, emulated = false, volumeExisted = false,
  containerMissing = false, removeFails = false, authorized = true,
} = {}) {
  const calls = [];
  const dockerCalls = [];
  const logs = [];
  const setup = loadAgentSetup({ calls, logs, failedPatches });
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

  const route = load('app/api/agents/create/route.ts', {
    'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
    child_process: {
      execSync(cmd) {
        dockerCalls.push(cmd);
        return cmd.endsWith('cat /root/.openclaw/openclaw.json') ? '{}' : '';
      },
      execFileSync(bin, args) {
        dockerCalls.push([bin, ...args].join(' '));
        if (containerMissing && args[0] === 'rm') throw Object.assign(new Error('Command failed'), { stderr: Buffer.from(`Error response from daemon: No such container: ${agentId}\n`) });
        if (removeFails && args[0] === 'rm') throw Object.assign(new Error('Command failed'), { stderr: Buffer.from('Error response from daemon: cannot remove container: device busy\n') });
      },
    },
    crypto: { randomBytes: () => Buffer.from('00000001', 'hex') },
    fs: {
      existsSync: (file) => file === templateDir,
      statSync: () => ({ isDirectory: () => true }),
      readFileSync(file) {
        assert.equal(file, tokenFile);
        return JSON.stringify({ token: tokenReads++ ? 'fixture-later-"token"' : 'fixture-agents-token' });
      },
    },
    path,
    'better-sqlite3': {},
    '../../gateway/sync': {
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
      writeContainerFileAtomic() {
        calls.push('config');
        if (failConfig) throw failure;
      },
    },
    '@/app/api/provider/upstream': { extractProviderAndModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) },
    '@/lib/rev4a-paths': { AGENTS_TOKEN_FILE: tokenFile, templatesDir: () => '/fixture/templates' },
    '@/lib/agent-setup': setup,
    '@/lib/agent-images': {
      listLocalAgentImages: async () => [],
      newestLocalSupportedVersion: () => '2026.10.10',
      async runDocker(_args, { onLine }) {
        dockerCalls.push('docker run');
        onLine(containerId);
      },
    },
    '@/lib/agent-versions': { localImageRef: (version) => `test:${version}` },
    '@/lib/model-catalogue': { isModelOffered: () => true },
    '@/lib/agent-ports': { findAvailablePortBlock: () => 4500, DEFAULT_BLOCK_SIZE: 10, portMappingArgs: () => [] },
    '@/lib/agent-ports-server': { getUsedHostPorts: async () => new Set(), agentPortsHostIp: () => '127.0.0.1' },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => authorized ? null : { status: 401 } },
    '@/lib/agent-readiness': { async waitForCreatedGateway(container, timeoutMs) {
      assert.equal(container, agentId);
      assert.equal(timeoutMs, 300_000);
      calls.push('readiness');
      return { outcome, restartCount };
    } },
    '@/lib/agent-create-wait': diagnostics,
    '@/lib/redact-secret': redactor,
    '@/lib/agent-token-lock': { acquireTokenLock: async () => () => {} },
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
      volumeExists: () => volumeExisted,
      invalidateVolumesCache() {},
      removeVolume(name) { dockerCalls.push(`docker volume rm ${name}`); return true; },
    },
    '@/lib/agent-resource-preflight': {
      acquireAgentResourcePreflight: async () => () => {},
      AgentResourceRefusedError: class extends Error {},
    },
  }, logs);

  return { route, calls, dockerCalls, logs, dataDir };
}

const request = { json: async () => ({ name: 'Warnings test agent', template: 'custom' }) };
const rollbacks = (dockerCalls) => dockerCalls.filter((call) => /^docker (?:volume )?rm /.test(call));

for (const [name, options, steps] of [
  ['clean create', {}, []],
  ['config write fails', { failConfig: true }, ['config']],
  ['a runtime patch fails', { failedPatches: ['hooks'] }, ['runtime']],
  ['provider patch fails', { failProvider: true }, ['provider']],
  ['runtime and provider fail together', { failedPatches: ['skills', 'gateway'], failProvider: true }, ['runtime', 'provider']],
  ['a runtime rejection still allows a provider attempt', { throwRuntime: true, failProvider: true }, ['runtime', 'provider']],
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
      ...(options.throwRuntime ? [] : ['hooks', 'skills', 'gateway', 'credentials']),
      ...(options.hasKey === false || options.hasKey === 'unreadable' ? [] : ['provider']),
    ]);
    assert.deepEqual(rollbacks(dockerCalls), []);
    assert.ok(!JSON.stringify(body).includes(fixtureSecret));
    assert.ok(!logs.join('\n').includes(fixtureSecret));
  });
}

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
    const { applyRuntimeConfig } = loadAgentSetup({ calls, logs: [], failedPatches: [patch] });
    const { failed } = await applyRuntimeConfig(agentId);
    assert.deepEqual(Array.from(failed), [step]);
    assert.deepEqual(calls, ['hooks', 'skills', 'gateway', 'credentials']);
  }
});
