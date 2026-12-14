// BUG-46: patchRev4aProvider must refuse to write when the bundled catalogue cannot be read,
// even when it is the first catalogue read of a fresh module instance (the status starts as 'ok').
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { ContainerConfigError } from '../lib/container-file-write.ts';
import { configErrorSummary } from '../lib/redact-secret.ts';
import * as configValues from '../lib/config-values.ts';

function load(file, dependencies) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Buffer, console, process, clearTimeout,
    setTimeout: (fn) => setImmediate(fn),
    __dirname: '/fixture/lib',
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

const providerKeys = { readProviderKeys: () => ({ rev4a: 'fixture-key', deepseek: 'fixture-deepseek' }) };

/** A fresh model-catalogue module; `readable` decides whether models.config.json can be read. */
function freshCatalogue(readable) {
  const bundled = JSON.stringify({ models: [{ id: 'deepseek/fixture', name: 'Fixture', provider: 'deepseek', enabled: true }] });
  const fsMock = {
    existsSync: () => false,
    readFileSync: (file) => {
      if (readable && String(file).endsWith('models.config.json')) return bundled;
      const err = new Error(`EACCES: permission denied, open '${file}'`);
      err.code = 'EACCES';
      throw err;
    },
  };
  return load('lib/model-catalogue.ts', {
    fs: fsMock, path,
    '@/lib/rev4a-paths': { REV4A_DATA: '/fixture/data' },
    '@/app/api/gateway/provider/keys': providerKeys,
  });
}

function loadSync(catalogue, writes, dockerCalls = [], { keys = providerKeys, profileChecks = [], patchFails = false, readConfig, lock = async (_name, fn) => fn() }  = {}) {
  return load('app/api/gateway/sync.ts', {
    fs: {}, os: {}, path,
    util: { promisify: (fn) => (...args) => Object.assign(
      fn(...args).then((stdout) => ({ stdout })),
      { child: { killed: false } },
    ) },
    child_process: {
      execFile: async (_command, args) => { dockerCalls.push(args[0]); throw new Error('no docker in this test'); },
    },
    './provider/keys': keys,
    '@/lib/agent-config-lock': { withAgentConfigLock: lock },
    '@/lib/docker-exec': {
      dockerExec: async (_container, args) => {
        if (readConfig && args[1] === '/root/.openclaw/openclaw.json') return readConfig(writes);
        dockerCalls.push('exec'); throw new Error('no docker in this test'); },
      dockerExecWithInput: async (container, argv, input) => {
        if (patchFails !== 'timeout' && patchFails) throw new Error('config patch failed');
        writes.push({ container, argv, input });
        if (patchFails === 'timeout') throw new Error(`docker exec ${container}: timed out or was killed (exit 137)`);
        return '';
      },
    },
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => ['sh', '-c', 'openclaw', 'sh', ...args] },
    '@/lib/model-catalogue': catalogue,
    '@/lib/container-file': {},
    '@/lib/container-file-write': { ContainerConfigError, writeContainerFileAtomicAsync: async () => assert.fail('Unexpected atomic write') },
    '@/lib/redact-secret': { configErrorSummary },
    '@/lib/config-values': configValues,
    '@/lib/docker-utils': { detectProviderGatewayUrl: () => 'http://fixture.test/api/provider/v1' },
    '@/lib/agent-versions': { parseOpenClawVersion: () => null, isKnownVersion: () => false, newestSupportedVersion: () => null },
    '@/lib/agent-update-state': { activeUpdateAgentIds: () => [], isUpdateActive: () => false },
    '@/lib/agent-recreate-state': { activeRecreateAgentIds: () => [], isRecreateActive: () => false },
    '@/lib/agent-restore-state': { activeRestoreAgentIds: () => [], isRestoreActive: () => false },
    '@/lib/agent-edit-state': { activeEditAgentIds: () => [], isEditActive: () => false },
    '@/lib/subscription-login': { isLoginActive: () => false },
    '@/lib/cold-backup': { isColdBackupClaimed: () => false, isColdBackupRunning: async () => false },
    '@/lib/agent-names': { getAgentDisplayNames: async () => new Map() },
    '@/lib/model-pricing': { priceAt: () => null },
    '@/lib/proxy-usage': { AGENT_HEADER: 'X-Rev4a-Agent' },
    '@/lib/agent-proxy-token': { deriveAgentProxyToken: () => 'fixture-agent-token' },
    '@/lib/agent-legacy-auth': { setAsideLegacyAuthFile: async () => 'absent' },
    '@/lib/agent-rev4a-profile': {
      removeCopiedRev4aProfilesLocked: async (name, version) => { profileChecks.push({ name, version, afterWrites: writes.length }); return 'absent'; },
    },
  });
}

test('a fresh module with an unreadable catalogue throws before any Docker call and writes nothing', async () => {
  const catalogue = freshCatalogue(false);
  assert.equal(catalogue.bundledCatalogueStatus(), 'ok', 'precondition: a fresh module reports ok before its first read');
  const writes = [];
  const dockerCalls = [];
  const { patchRev4aProvider } = loadSync(catalogue, writes, dockerCalls);
  await assert.rejects(patchRev4aProvider('openclaw-fixture'), /models\.config\.json could not be read; models\.providers\.rev4a left unchanged/);
  assert.equal(writes.length, 0);
  assert.deepEqual(dockerCalls, [], 'refused before the Docker lookups, so no exec timeout can delay it');
  assert.equal(catalogue.bundledCatalogueStatus(), 'unavailable');
});

test('a readable catalogue is patched in with its models', async () => {
  const catalogue = freshCatalogue(true);
  const writes = [];
  const { patchRev4aProvider } = loadSync(catalogue, writes);
  await patchRev4aProvider('openclaw-fixture');
  assert.equal(writes.length, 1);
  const rev4a = JSON.parse(writes[0].input).models.providers.rev4a;
  assert.deepEqual(rev4a.models.map((m) => m.id), ['deepseek/fixture']);
  // OC-12: the config key wins over a copy OpenClaw's Doctor keeps in an auth profile.
  assert.equal(rev4a.auth, 'api-key');
  assert.deepEqual(writes[0].argv.slice(-3), ['config', 'patch', '--stdin']);
});

// OC-12: the stale copy of the key in an auth profile is removed after the patch, inside the same
// lock hold, and only when the patch was written.
test('the copied-key removal runs after a successful patch, not after a failed one', async () => {
  const writes = [];
  const profileChecks = [];
  const { patchRev4aProvider } = loadSync(freshCatalogue(true), writes, [], { profileChecks });
  await patchRev4aProvider('openclaw-fixture');
  assert.deepEqual(profileChecks, [{ name: 'openclaw-fixture', version: null, afterWrites: 1 }]);

  const failedChecks = [];
  const failing = loadSync(freshCatalogue(true), [], [], { profileChecks: failedChecks, patchFails: true });
  await assert.rejects(failing.patchRev4aProvider('openclaw-fixture'), /config patch failed/);
  assert.deepEqual(failedChecks, []);
});

test('without a Gateway key the patch does nothing and does not throw', async () => {
  const writes = [];
  const dockerCalls = [];
  const profileChecks = [];
  const keys = { readProviderKeys: () => ({ deepseek: 'fixture-deepseek' }) };
  const { patchRev4aProvider } = loadSync(freshCatalogue(true), writes, dockerCalls, { keys, profileChecks });
  await patchRev4aProvider('openclaw-fixture');
  assert.deepEqual(writes, []);
  assert.deepEqual(dockerCalls, []);
  assert.deepEqual(profileChecks, []);
});

// BUG-54: the CLI can be killed at its deadline after the Gateway has already written the block.
test('a timed-out patch whose block is in the file is a success', async () => {
  const profileChecks = [];
  let reads = 0;
  const { patchRev4aProvider } = loadSync(freshCatalogue(true), [], [], {
    profileChecks, patchFails: 'timeout',
    // Lands after the first read, next to keys OpenClaw adds by itself.
    readConfig: (writes) => {
      if (++reads === 1) return '{}';
      const config = JSON.parse(writes[0].input);
      config.meta = { lastTouchedVersion: 'fixture' };
      config.models.providers.rev4a.added = true;
      return JSON.stringify(config);
    },
  });
  await patchRev4aProvider('openclaw-fixture');
  assert.equal(reads, 2);
  assert.equal(profileChecks.length, 1);
});

test('a timed-out patch is a failure when the saved block differs or cannot be read', async () => {
  for (const readConfig of [
    () => '{}',
    () => { throw new Error('docker exec openclaw-fixture: exit 1'); },
    (writes) => {
      const config = JSON.parse(writes[0].input);
      config.models.providers.rev4a.apiKey += 'x';
      return JSON.stringify(config);
    },
    (writes) => {
      const config = JSON.parse(writes[0].input);
      config.models.providers.rev4a.models = [];
      return JSON.stringify(config);
    },
  ]) {
    const profileChecks = [];
    const { patchRev4aProvider } = loadSync(freshCatalogue(true), [], [], { profileChecks, patchFails: 'timeout', readConfig });
    await assert.rejects(patchRev4aProvider('openclaw-fixture'), /timed out/);
    assert.deepEqual(profileChecks, []);
  }
});

test('rev4aProviderBlock builds without writing, and is null without a Gateway key', async () => {
  const writes = [];
  const { rev4aProviderBlock } = loadSync(freshCatalogue(true), writes);
  const block = await rev4aProviderBlock('openclaw-fixture');
  assert.deepEqual(Array.from(block.rev4a.models, (m) => m.id), ['deepseek/fixture']);
  assert.deepEqual(writes, []);
  const keys = { readProviderKeys: () => ({}) };
  assert.equal(await loadSync(freshCatalogue(true), writes, [], { keys }).rev4aProviderBlock('openclaw-fixture'), null);
  await assert.rejects(loadSync(freshCatalogue(false), writes).rev4aProviderBlock('openclaw-fixture'), /could not be read/);
});

test('the block is built inside the lock: a key saved while waiting for it is the one written', async () => {
  const current = { rev4a: 'fixture-before' };
  const reads = [];
  const { patchRev4aProvider } = loadSync(freshCatalogue(true), [], [], {
    keys: { readProviderKeys: () => { reads.push(current.rev4a); return current; } },
    lock: async (_name, fn) => { assert.deepEqual(reads, []); current.rev4a = 'fixture-after'; return fn(); },
  });
  await patchRev4aProvider('openclaw-fixture');
  assert.ok(reads.length > 0 && reads.every((key) => key === 'fixture-after'));
});
