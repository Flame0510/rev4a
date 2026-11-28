#!/usr/bin/env node
/** Exercise the real Create route and runtime setup with Docker fully mocked. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import memory from '../lib/agent-memory-limit.js';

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
    exports, Buffer, process: { env: {}, cwd: () => '/fixture' },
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

function createRoute({ failConfig, failedPatches, throwRuntime, failProvider, hasKey = true, ready = true } = {}) {
  const calls = [];
  const dockerCalls = [];
  const logs = [];
  const setup = loadAgentSetup({ calls, logs, failedPatches });
  if (throwRuntime) setup.applyRuntimeConfig = async () => { throw failure; };

  const route = load('app/api/agents/create/route.ts', {
    'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
    child_process: {
      execSync(cmd) {
        dockerCalls.push(cmd);
        return cmd.endsWith('cat /root/.openclaw/openclaw.json') ? '{}' : '';
      },
      execFileSync(bin, args) { dockerCalls.push([bin, ...args].join(' ')); },
    },
    crypto: { randomBytes: () => Buffer.from('00000001', 'hex') },
    fs: {
      existsSync: (file) => file === templateDir,
      statSync: () => ({ isDirectory: () => true }),
      readFileSync(file) {
        assert.equal(file, tokenFile);
        return '{"token":"fixture-agents-token"}';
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
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/agent-readiness': { async waitForGatewayReady() { calls.push('readiness'); return ready; } },
    '@/lib/redact-secret': redactor,
    '@/lib/agent-token-lock': { acquireTokenLock: async () => () => {} },
    '@/lib/agent-create-args': { buildCreateRunArgs: () => [] },
    '@/lib/agent-memory-limit': memory,
    '@/lib/agent-volumes': { agentVolumeName: () => volume, isEmulated: () => false, readyTimeoutMs: () => 120_000 },
    '@/lib/agent-volumes-server': {
      volumeExists: () => false,
      invalidateVolumesCache() {},
      removeVolume(name) { dockerCalls.push(`docker volume rm ${name}`); return true; },
      dockerGet: async () => ({ Architecture: 'arm64' }),
    },
    '@/lib/agent-resource-preflight': {
      acquireAgentResourcePreflight: async () => () => {},
      AgentResourceRefusedError: class extends Error {},
    },
  }, logs);

  return { route, calls, dockerCalls, logs };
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

await test('readiness failure still removes the new container and volume before configuration', async () => {
  const { route, calls, dockerCalls } = createRoute({ ready: false });
  const { body, status } = await route.POST(request);
  assert.equal(status, 500);
  assert.equal(body.success, false);
  assert.match(body.error, /The agent and its data were removed\./);
  assert.deepEqual(calls, ['readiness']);
  assert.deepEqual(rollbacks(dockerCalls), [`docker rm -f ${agentId}`, `docker volume rm ${volume}`]);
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
