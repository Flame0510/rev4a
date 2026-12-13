import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { ContainerConfigError } from '../lib/container-file-write.ts';
import { configErrorSummary } from '../lib/redact-secret.ts';

const require = createRequire(import.meta.url);

function load(file, dependencies) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Buffer, setTimeout, clearTimeout,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

const versions = load('lib/agent-versions.ts', {
  './agent-versions.json': require('../lib/agent-versions.json'),
  './image-revision': require('../lib/image-revision.js'),
});
const configPath = '/root/.openclaw/openclaw.json';
const marker = '/root/.openclaw/.last-version';
const config = { agents: { defaults: { model: 'rev4a/example' } } };
const container = 'openclaw-atlas';
const supportedImage = `openclaw-agent-base:${versions.newestSupportedVersion()}`;
const syncDefaults = {
  fs: {}, os: {}, path,
  util: { promisify: (fn) => (...args) => Object.assign(
    fn(...args).then((stdout) => ({ stdout })),
    { child: { killed: false } },
  ) },
  './provider/keys': { readProviderKeys: () => ({ rev4a: 'fixture-key' }) },
  '@/lib/agent-config-lock': { withAgentConfigLock: async (_name, fn) => fn() },
  '@/lib/docker-exec': { mapWithConcurrency: (items, _limit, fn) => Promise.all(items.map(fn)) },
  '@/lib/gateway-cli': {},
  '@/lib/model-catalogue': { bundledCatalogueStatus: () => 'available', loadOfferedModels: () => [] },
  '@/lib/container-file': load('lib/container-file.ts', {}),
  '@/lib/container-file-write': { ContainerConfigError, writeContainerFileAtomicAsync: async () => assert.fail('Unexpected atomic write') },
  '@/lib/redact-secret': { configErrorSummary },
  '@/lib/docker-utils': { detectProviderGatewayUrl: () => 'http://fixture.test/api/provider/v1' },
  '@/lib/agent-versions': versions,
  '@/lib/agent-update-state': { activeUpdateAgentIds: () => [], isUpdateActive: () => false },
  '@/lib/agent-recreate-state': { activeRecreateAgentIds: () => [], isRecreateActive: () => false },
  '@/lib/agent-restore-state': { activeRestoreAgentIds: () => [], isRestoreActive: () => false },
  '@/lib/agent-edit-state': { activeEditAgentIds: () => [], isEditActive: () => false },
  '@/lib/subscription-login': { isLoginActive: () => false },
  '@/lib/cold-backup': { isColdBackupClaimed: () => false, isColdBackupRunning: async () => false },
  '@/lib/agent-names': { getAgentDisplayNames: async () => new Map() },
  '@/lib/model-pricing': {},
  '@/lib/proxy-usage': { AGENT_HEADER: 'X-Rev4a-Agent' },
  '@/lib/agent-proxy-token': { deriveAgentProxyToken: () => 'fixture-agent-token' },
  '@/lib/agent-rev4a-profile': { removeCopiedRev4aProfilesLocked: async () => 'absent' },
};
const cases = [
  ['supported image tag', supportedImage, '', true],
  ['supported version marker', 'locally-built:latest', versions.newestSupportedVersion(), true],
  ['older unsupported version', 'openclaw-agent-base:2026.8.1', '2026.8.1', false],
  ['unknown version', 'locally-built:latest', '', false],
];

for (const failure of ['stderr property', 'atomic script message']) {
  test(`running sync hides foreign keys in a failed write's ${failure}`, async () => {
    const otherKey = 'sk-other-fixture';
    const { syncAllAgents } = load('app/api/gateway/sync.ts', {
      ...syncDefaults,
      child_process: {
        async execFile(_command, args) {
          if (args[0] === 'ps') return args[1] === '-a' ? `${container}\trunning\tatlas` : '';
          if (args[0] === 'inspect') return supportedImage;
          assert.equal(args[2], 'rm');
          return '';
        },
      },
      '@/lib/docker-exec': { ...syncDefaults['@/lib/docker-exec'], dockerExec: async () => JSON.stringify(config) },
      '@/lib/container-file-write': {
        ContainerConfigError,
        async writeContainerFileAtomicAsync() {
          const detail = `openclaw.json contains ${otherKey}\nfollow-up output`;
          const err = Object.assign(new Error(detail), { status: 1 });
          if (failure === 'stderr property') err.stderr = Buffer.from(detail);
          throw err;
        },
      },
    });
    const outcome = await syncAllAgents();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failed.length, 1);
    assert.equal(outcome.failed[0].error.includes(otherKey), false);
    assert.equal(outcome.summary.includes(otherKey), false);
    assert.equal(outcome.failed[0].error, 'Error (exit 1)');
  });
}

for (const [name, image, lastVersion, shouldClean] of cases) {
  test(`sync ${shouldClean ? 'removes' : 'preserves'} legacy files for ${name}`, async () => {
    const removals = [];
    const writes = [];
    const profileChecks = [];
    const { syncAllAgents } = load('app/api/gateway/sync.ts', {
      ...syncDefaults,
      '@/lib/agent-rev4a-profile': {
        async removeCopiedRev4aProfilesLocked(name) { profileChecks.push(name); return 'absent'; },
      },
      child_process: {
        async execFile(command, args) {
          assert.equal(command, 'docker');
          if (args[0] === 'ps') {
            if (args[1] === '-a') return `${container}\trunning\tatlas`;
            assert.ok(args.includes('label=rev4a.backup.agent'));
            return '';
          }
          if (args[0] === 'inspect') return image;
          if (args[0] === 'cp') throw new Error('No saved version marker');
          assert.equal(args[2], 'rm');
          removals.push(Array.from(args));
          return '';
        },
      },
      '@/lib/docker-exec': {
        ...syncDefaults['@/lib/docker-exec'],
        async dockerExec(name, argv) {
          assert.equal(name, container);
          assert.equal(argv[0], 'cat');
          if (argv[1] === configPath) return JSON.stringify(config);
          if (argv[1] === marker) return lastVersion;
          assert.fail(`Unexpected Docker arguments: ${argv}`);
        },
      },
      '@/lib/container-file-write': {
        ContainerConfigError,
        async writeContainerFileAtomicAsync(name, path, input, options) {
          assert.equal(name, container);
          assert.equal(path, configPath);
          assert.equal(options.timeoutMs, 10000);
          writes.push(JSON.parse(input));
        },
      },
    });

    const outcome = await syncAllAgents();
    assert.equal(outcome.ok, true, outcome.summary);
    assert.deepEqual(Array.from(outcome.synced), [container]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].agents, config.agents);
    assert.ok(writes[0].models.providers.rev4a);
    assert.deepEqual(removals, shouldClean ? [['exec', container, 'rm', '-f',
      '/root/.openclaw/agents/main/agent/models.json',
      '/root/.openclaw/agents/main/agent/auth-profiles.json',
    ]] : []);
    // OC-12: a running agent, whatever its version, is checked for a copied Gateway key after the write,
    // and the block written makes the config key win over a stored profile.
    assert.deepEqual(profileChecks, [container]);
    assert.equal(writes[0].models.providers.rev4a.auth, 'api-key');
  });
}

function archive(body, mode) {
  const header = Buffer.alloc(512);
  header.write(mode.toString(8), 100);
  header.write(body.length.toString(8), 124);
  return Buffer.concat([header, body]);
}

const stoppedCases = [
  { scenario: 'successful copy', reads: 2 },
  { scenario: 'short copy', shortCopy: true, reads: 3 },
  { scenario: 'failed copy that tore the file', shortCopy: true, copyFailed: true, reads: 3 },
  // BUG-44 checker finding: a copy that fails before touching the file must not be "restored" by
  // a second, non-atomic copy that could tear the intact original.
  { scenario: 'failed copy that left the file untouched', untouched: true, copyFailed: true, reads: 2 },
  { scenario: 'failed copy that applied fully', copyFailed: true, reads: 2 },
  { scenario: 'failed read-back', readBackFailed: true, reads: 2 },
  { scenario: 'failed restore', shortCopy: true, restoreFailed: true, reads: 3 },
  { scenario: 'invalid original', invalidOriginal: true, reads: 1 },
  // Deep review dr-1350: the agent started mid-sync and OpenClaw wrote a newer, valid config.
  // Restoring the old bytes would discard it.
  { scenario: 'concurrent rewrite by OpenClaw', concurrent: true, reads: 2 },
];

for (const { scenario, shortCopy, copyFailed, readBackFailed, restoreFailed, invalidOriginal, untouched, concurrent, reads } of stoppedCases) {
  test(`stopped sync verifies or restores the config after a ${scenario}`, async () => {
    const mode = 0o640;
    // This byte in a quoted string is replaced during UTF-8 decoding. Restoration
    // must use the bytes we read, including whitespace and the undecodable byte.
    const original = invalidOriginal
      ? Buffer.from('{"token":"fixture-secret"')
      : Buffer.concat([Buffer.from('{ "fixture": "'), Buffer.from([0x80]), Buffer.from('" }\r\n')]);
    let remote = original;
    let readCount = 0;
    const writes = [];
    const staged = new Map();
    const target = `${container}:${configPath}`;
    const stoppedProfileChecks = [];
    const { syncAllAgents } = load('app/api/gateway/sync.ts', {
      ...syncDefaults,
      '@/lib/agent-rev4a-profile': { removeCopiedRev4aProfilesLocked: async (name) => { stoppedProfileChecks.push(name); return 'absent'; } },
      fs: {
        mkdtempSync: () => '/virtual/sync',
        writeFileSync: (file, bytes, options) => staged.set(file, { bytes, mode: options.mode }),
        chmodSync: (file, nextMode) => { staged.get(file).mode = nextMode; },
        rmSync: () => staged.clear(),
      },
      os: { tmpdir: () => '/virtual' },
      child_process: {
        async execFile(command, args, options) {
          assert.equal(command, 'docker');
          if (args[0] === 'ps') {
            if (args[1] === '-a') return `${container}\texited\tatlas`;
            assert.ok(args.includes('label=rev4a.backup.agent'));
            return '';
          }
          if (args[0] === 'inspect') return supportedImage;
          if (args[2] === '-') {
            assert.deepEqual(Array.from(args), ['cp', target, '-']);
            assert.equal(options.encoding, 'buffer');
            readCount++;
            if (readBackFailed && readCount === 2) throw new Error('fixture-secret');
            return archive(remote, mode);
          }
          assert.equal(args[0], 'cp');
          assert.equal(args[2], target);
          const file = staged.get(args[1]);
          assert.equal(file.mode, mode);
          writes.push(file.bytes);
          const first = writes.length === 1;
          if (first && concurrent) remote = Buffer.from('{"workspace":"/new"}');
          else if (!(first && untouched)) remote = (first ? shortCopy : restoreFailed) ? file.bytes.subarray(0, 5) : file.bytes;
          if (first && copyFailed) throw new Error('fixture-secret');
          return Buffer.alloc(0);
        },
      },
    });

    const outcome = await syncAllAgents();
    assert.equal(readCount, reads);
    assert.equal(staged.size, 0);
    if (invalidOriginal) {
      assert.equal(writes.length, 0);
      assert.deepEqual(remote, original);
      assert.equal(outcome.failed[0].error, `${configPath} is not valid JSON; refusing to overwrite it`);
    } else if (untouched) {
      assert.equal(writes.length, 1);
      assert.deepEqual(remote, original);
      assert.equal(outcome.failed[0].error, `${configPath} write did not apply; the previous file is unchanged`);
    } else if (concurrent) {
      assert.equal(writes.length, 1);
      assert.equal(remote.toString(), '{"workspace":"/new"}');
      assert.equal(outcome.failed[0].error, `${configPath} changed during the write; left as it is, run Sync All Agents again`);
    } else if (readBackFailed) {
      assert.equal(writes.length, 1);
      assert.equal(outcome.failed[0].error, `${configPath} could not be read back after the write; nothing restored`);
      assert.deepEqual(Array.from(outcome.stopped), []);
    } else if (shortCopy) {
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[1], original);
      assert.deepEqual(remote, restoreFailed ? original.subarray(0, 5) : original);
      const result = restoreFailed ? 'restore failed' : 'restored the previous file';
      assert.equal(outcome.failed[0].error, `${configPath} read-back after write did not match; ${result}`);
      assert.deepEqual(Array.from(outcome.stopped), []);
    } else {
      assert.equal(outcome.ok, true, outcome.summary);
      assert.deepEqual(Array.from(outcome.stopped), [container]);
      // OC-12: docker exec cannot reach a stopped agent; it gets `auth` through the copied file only.
      assert.deepEqual(stoppedProfileChecks, []);
      assert.equal(writes.length, 1);
      assert.deepEqual(remote, writes[0]);
      assert.equal(JSON.parse(remote).models.providers.rev4a.apiKey, 'fixture-agent-token');
    }
    assert.ok(!outcome.summary.includes('fixture-secret'));
  });
}
