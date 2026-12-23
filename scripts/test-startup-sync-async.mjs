import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';
import { ContainerConfigError } from '../lib/container-file-write.ts';
import { configErrorSummary } from '../lib/redact-secret.ts';
import * as configValues from '../lib/config-values.ts';

const syncFile = 'app/api/gateway/sync.ts';
const configPath = '/root/.openclaw/openclaw.json';
const original = Buffer.from('{"agents":{"defaults":{"model":"rev4a/example"}}}\n');
const readSource = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function load(file, dependencies, globals = {}) {
  const { outputText } = ts.transpileModule(readSource(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Buffer, setTimeout, clearTimeout, ...globals,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename: file });
  return module.exports;
}

for (const outcome of [true, false, 'throw']) {
  test(`register returns before startup sync settles (${outcome})`, async () => {
    const sync = Promise.withResolvers();
    const rules = Promise.withResolvers();
    const defaults = Promise.withResolvers();
    const events = [];
    const logs = [];
    const { register } = load('instrumentation.ts', {
      './lib/rules-delivery': { startRulesDelivery: () => { events.push('rules'); return rules.promise; } },
      './lib/credentials/file-mode': { secureDbFiles: () => events.push('vault') },
      './lib/credentials/db': { CREDENTIALS_DB_PATH: '/virtual/vault' },
      './app/api/gateway/sync': { syncAllAgents: () => { events.push('sync'); return sync.promise; } },
      './lib/credentials/delivery': { repairCredentialTimeoutsAtStartup: () => { events.push('repair'); } },
      './lib/credentials/retry': { startCredentialRetry: () => { events.push('retry'); } },
      './lib/price-schedule-sync': { startPriceScheduleSync: (ok) => events.push(['prices', ok]) },
      './lib/agent-update': { removeLeftoverArchiveChecks: async () => {}, recoverInterruptedUpdates: async () => 0, resolveFailedUpdatesAtStartup: async () => {} },
      './lib/backup-cron-evidence': { readPreUpdateCronEvidence() {} },
      './lib/agent-update-cron-account': { startCronAccountModelRecovery() {} },
      './lib/agent-recreate': { recoverInterruptedRecreates: async () => { events.push('recreate'); return 0; } },
      './lib/cold-backup': { reconcileColdBackups: async () => {} },
      './lib/agent-restore': { recoverInterruptedRestores: async () => { events.push('restore'); return 0; } },
      './lib/agent-edit': { recoverInterruptedEdits: async () => { events.push('edit'); return 0; } },
      './lib/backups-migration-host': { startBackupsMigration() {} },
      './lib/agent-images': { repairUntaggedAgentImages: async () => [] },
      './lib/agent-token': { repairAllTokenFileModes: async () => 0, isValidAgentsToken: () => false },
      './lib/agent-token-lock': { withTokenLock: async (fn) => fn() },
      './lib/agent-busy': {},
      './lib/rev4a-paths': { AGENTS_TOKEN_FILE: '/virtual/token' }, // secret-ok
      'node:fs': { readFileSync: () => '{}' },
      'node:util': { promisify },
      'node:child_process': { execFile: () => assert.fail('Unexpected Docker invocation') },
      './lib/claude-lean-tools': { repairLeanClaudeToolsAtStartup: async () => {} },
      './lib/claude-context-cap': { repairClaudeContextCapAtStartup: async () => {} },
      './lib/openclaw-defaults': { repairOpenClawDefaultsAtStartup: () => { events.push('defaults'); return defaults.promise; } },
      './lib/agent-jobs-maintenance': { pruneLifecycleRows: () => { events.push('prune'); return []; } },
    }, {
      process: { env: { NEXT_RUNTIME: 'nodejs' } },
      console: { log: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) },
    });

    await register();
    const startup = ['rules', 'vault', 'sync', 'recreate', 'restore', 'edit', 'defaults', 'prune'];
    assert.deepEqual(events, startup);
    assert.deepEqual(logs, []);
    rules.resolve();
    defaults.resolve(0);
    if (outcome === 'throw') sync.reject(new Error('offline sync failed'));
    else sync.resolve({ ok: outcome, summary: 'fixture outcome' });
    await delay(0);
    assert.deepEqual(events, [...startup, 'repair', 'retry', ['prices', outcome === true]]);
    const log = outcome === true ? '[rev4a] Startup sync: fixture outcome'
      : outcome === false ? '[rev4a] Startup sync incomplete: fixture outcome Run Sync All Agents once the cause is fixed.'
      : '[rev4a] Failed to sync agents on startup';
    assert.deepEqual(logs, [log]);
  });
}

test('fleet sync has no synchronous child processes', () => {
  assert.doesNotMatch(readSource(syncFile), /\b(?:execSync|execFileSync|spawnSync)\b/);
});

function mockExecFile(run) {
  return Object.assign(() => assert.fail('Expected promisified execFile'), {
    [promisify.custom]: (command, args, options) => {
      assert.equal(command, 'docker');
      const child = { killed: false, exitCode: null, signalCode: null };
      const pending = Promise.resolve().then(async () => ({ stdout: await run(args, options, child), stderr: '' }));
      return Object.assign(pending, { child });
    },
  });
}

// Use the production pool and lock, but intercept every Docker and staging operation.
const dryExecFile = mockExecFile(() => assert.fail('Unexpected Docker invocation'));
const { mapWithConcurrency } = load('lib/docker-exec.ts', {
  child_process: { execFile: dryExecFile }, util: { promisify },
  '@/lib/docker-socket': {}, './exec-timeout': {},
});
const { singleFileFromTar } = load('lib/container-file.ts', {});

function archive(body, mode) {
  const header = Buffer.alloc(512);
  header.write(mode.toString(8), 100);
  header.write(body.length.toString(8), 124);
  return Buffer.concat([header, body]);
}

function syncFixture({
  execFile, dockerExec, write, withLock, readKeys, busyReason = () => null, loginActive = () => false, editing = () => [],
  backupClaimed = () => false, backupRunning = async () => false, fs = {}, globals = {},
}) {
  const lock = load('lib/agent-config-lock.ts', {});
  return load(syncFile, {
    child_process: { execFile: mockExecFile(execFile) }, util: { promisify }, fs, os: { tmpdir: () => '/virtual' }, path,
    './provider/keys': { readProviderKeys: readKeys ?? (() => ({ rev4a: 'fixture-root' })) },
    '@/lib/agent-config-lock': { withAgentConfigLock: withLock ?? lock.withAgentConfigLock },
    '@/lib/docker-exec': { dockerExec, mapWithConcurrency },
    '@/lib/gateway-cli': {},
    '@/lib/model-catalogue': { bundledCatalogueStatus: () => 'ok', loadOfferedModels: () => [] },
    '@/lib/container-file': { singleFileFromTar },
    '@/lib/container-file-write': {
      ContainerConfigError, writeContainerFileAtomicAsync: write ?? (() => assert.fail('Unexpected atomic write')),
    },
    '@/lib/docker-utils': { detectProviderGatewayUrl: () => 'http://fixture.test/api/provider/v1' },
    '@/lib/agent-versions': { parseOpenClawVersion: () => '2026.11.2', isSupportedVersion: () => true, isKnownVersion: () => true },
    '@/lib/agent-update-state': { activeUpdateAgentIds: () => [], isUpdateActive: (id) => /update/i.test(busyReason(id) ?? '') },
    '@/lib/agent-recreate-state': { activeRecreateAgentIds: () => [], isRecreateActive: (id) => /recreate/i.test(busyReason(id) ?? '') },
    '@/lib/agent-restore-state': { activeRestoreAgentIds: () => [], isRestoreActive: (id) => /restore/i.test(busyReason(id) ?? '') },
    '@/lib/agent-edit-state': { activeEditAgentIds: () => new Set(editing()), isEditActive: (id) => /edit/i.test(busyReason(id) ?? '') },
    '@/lib/subscription-login': { isLoginActive: loginActive },
    '@/lib/agent-busy': { currentBusyReason: () => assert.fail('The sync must not use the general busy check') },
    '@/lib/cold-backup': { isColdBackupClaimed: backupClaimed, isColdBackupRunning: backupRunning },
    '@/lib/agent-names': { getAgentDisplayNames: async () => new Map() },
    '@/lib/model-pricing': {},
    '@/lib/proxy-usage': { AGENT_HEADER: 'X-Rev4a-Agent' },
    '@/lib/agent-proxy-token': { deriveAgentProxyToken: (key, id) => `${key}:${id}` },
    '@/lib/agent-rev4a-profile': { removeCopiedRev4aProfilesLocked: async () => 'absent' },
    '@/lib/agent-legacy-auth': { setAsideLegacyAuthFile: async () => 'absent' },
    '@/lib/redact-secret': { configErrorSummary },
    '@/lib/config-values': configValues,
  }, globals);
}

for (const { name, output, ignoresTerm } of [
  { name: 'empty listing, exit 0 after SIGTERM', output: '' },
  { name: 'partial listing, exit 0 after SIGTERM', output: 'only-first-agent\trunning\tatlas' },
  { name: 'client ignores SIGTERM', ignoresTerm: true },
]) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signals = [];
    let elapsed = 0;
    const { syncAllAgents, dockerUnreachableReason } = syncFixture({
      execFile(args, options, child) {
        assert.deepEqual(Array.from(args.slice(0, 2)), ['ps', '-a']);
        assert.equal(options.timeout, 5_000);
        assert.equal(options.maxBuffer, 64 * 1024);
        return new Promise((resolve, reject) => {
          child.kill = (signal) => {
            signals.push(`${signal}@${elapsed}ms`);
            child.killed = true;
            if (ignoresTerm && signal === 'SIGTERM') return;
            if (signal === 'SIGKILL') {
              child.signalCode = signal;
              reject(Object.assign(new Error('fixture killed'), { signal, killed: true }));
            } else {
              child.exitCode = 0;
              resolve(output);
            }
          };
          setTimeout(() => child.kill('SIGTERM'), options.timeout);
        });
      },
    });
    let finished = false;
    const sync = syncAllAgents().finally(() => { finished = true; });
    const preflight = dockerUnreachableReason();
    await Promise.resolve();
    elapsed = 5_000;
    t.mock.timers.tick(5_000);
    if (ignoresTerm) {
      await Promise.resolve();
      assert.equal(finished, false);
      elapsed = 10_000;
      t.mock.timers.tick(5_000);
    }

    const outcome = await sync;
    const reason = await preflight;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.total, 0);
    assert.equal(outcome.dockerError, 'Docker command timed out');
    assert.equal(outcome.summary, 'Not applied to any agent: Docker is unreachable (Docker command timed out).');
    assert.equal(reason, outcome.dockerError);
    assert.deepEqual(signals, ['SIGTERM@5000ms', 'SIGTERM@5000ms', ...(ignoresTerm ? ['SIGKILL@10000ms', 'SIGKILL@10000ms'] : [])]);
    console.log(`probe ${name}: ok=${outcome.ok}, total=${outcome.total}, reason="${reason}", signals=${[...new Set(signals)].join(', ')}`);
  });
}

test('discovery uses a single stderr line or a short error code', async () => {
  for (const [errorFields, expected] of [
    [{ stderr: Buffer.from('Docker\tdaemon unavailable\r\nsecond line'), code: 1 }, 'Docker daemon unavailable'],
    [{ code: 'ENOENT' }, 'Docker CLI not found'],
    [{ code: 'ETIMEDOUT' }, 'Docker command timed out'],
    [{ code: 'EACCES' }, 'EACCES'],
    [{ code: 1 }, '1'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'],
  ]) {
    const { dockerUnreachableReason } = syncFixture({
      execFile() { throw Object.assign(new Error('Command failed: docker ps -a\t--filter …'), errorFields); },
    });
    const reason = await dockerUnreachableReason();
    assert.equal(reason, expected);
    console.log(`probe discovery reason: "${reason}"`);
  }
});

test('jobs and cold backups admitted during a fleet sync prevent writes', async () => {
  const names = ['recreate', 'backup-claim', 'backup-helper', 'queued-recreate'];
  const active = new Set();
  const claimed = new Set();
  const helpers = new Set();
  const reads = [];
  const writes = [];
  const heldReads = Promise.withResolvers();
  const releaseReads = Promise.withResolvers();
  const { syncAllAgents } = syncFixture({
    busyReason: (id) => active.has(id) ? 'A recreate of this agent is running' : null,
    backupClaimed: (id) => claimed.has(id),
    backupRunning: async (id) => helpers.has(id),
    async execFile(args) {
      if (args[0] === 'ps') {
        return args[1] === '-a'
          ? names.map((name) => `${name}\t${name.startsWith('backup') ? 'exited' : 'running'}\t${name}`).join('\n')
          : '';
      }
      if (args[0] === 'inspect') return 'fixture:2026.11.2';
      assert.equal(args[0], 'cp');
      assert.equal(args[2], '-', 'no copy in while a cold backup is active');
      await holdRead(args[1].split(':')[0]);
      return archive(original, 0o640);
    },
    async dockerExec(name) {
      await holdRead(name);
      return original.toString();
    },
    async write(name) { writes.push(name); },
  });
  async function holdRead(name) {
    reads.push(name);
    if (reads.length === 3) heldReads.resolve();
    await releaseReads.promise;
  }

  const sync = syncAllAgents();
  await heldReads.promise;
  active.add('recreate');
  active.add('queued-recreate');
  claimed.add('backup-claim');
  helpers.add('backup-helper');
  releaseReads.resolve();
  const outcome = await sync;
  const operation = 'an update or recreate of this agent is running; it applies Rev4a config itself when it ends';
  const backup = 'a cold backup of this agent is running, or Docker could not tell whether it ended; sync again once it finishes';
  assert.equal(outcome.ok, false);
  assert.deepEqual(reads, names.slice(0, 3));
  assert.deepEqual(writes, []);
  assert.equal(outcome.synced.length, 0);
  assert.deepEqual(Array.from(outcome.failed, ({ container, error }) => [container, error]),
    [[names[0], operation], [names[1], backup], [names[2], backup], [names[3], operation]]);
  console.log(`probe mid-sync admission: reads=${reads.join(', ')}, writes=${writes.length}; ${outcome.summary}`);
});

test('power actions and limit changes are synced; a sign-in or restore is synced again when it ends', async () => {
  // A power action or a limit change never writes openclaw.json, so a toggle made meanwhile must
  // reach the agent. A sign-in CLI rewrites openclaw.json outside the config lock and a restore
  // never writes the provider block: both are skipped, then synced once they end.
  const names = ['restarting', 'limit-change', 'signing-in', 'restoring'];
  const reasons = {
    restarting: 'A lifecycle operation for this agent is in progress',
    'limit-change': 'A memory limit change for this agent is being applied',
    restoring: 'A restore of this agent is running',
  };
  const signingIn = new Set(['signing-in']);
  const intervals = [];
  const writes = [];
  const { syncAllAgents } = syncFixture({
    busyReason: (id) => reasons[id] ?? null,
    loginActive: (id) => signingIn.has(id),
    async execFile(args) {
      if (args[0] === 'ps') return args[1] === '-a' ? names.map((name) => `${name}\trunning\t${name}`).join('\n') : '';
      if (args[0] === 'inspect') return 'fixture:2026.11.2';
      if (args[0] === 'exec') return '';
      return assert.fail(`Unexpected docker ${args[0]}`);
    },
    dockerExec: async () => original.toString(),
    async write(name) { writes.push(name); },
    globals: {
      setInterval(fn, ms) { const timer = { fn, ms, cleared: false }; intervals.push(timer); return timer; },
      clearInterval(timer) { timer.cleared = true; },
    },
  });
  const waiting = 'an edit, restore or subscription sign-in of this agent is running; Rev4a syncs it again when that ends';
  const first = await syncAllAgents();
  assert.deepEqual(Array.from(first.synced).sort(), ['limit-change', 'restarting']);
  assert.deepEqual(Array.from(first.failed, ({ container, error }) => [container, error]).sort(),
    [['restoring', waiting], ['signing-in', waiting]]);
  assert.equal(intervals.length, 1, 'one shared retry timer');
  assert.equal(intervals[0].ms, 15_000);

  // Both still running: the timer does nothing.
  intervals[0].fn();
  await delay(0);
  assert.equal(writes.length, 2);

  // The sign-in ends: one fleet sync runs and reaches that agent; the restore keeps waiting.
  signingIn.clear();
  intervals[0].fn();
  await delay(0);
  await delay(0);
  assert.ok(writes.includes('signing-in'), 'the agent is synced after its sign-in');
  assert.ok(!writes.includes('restoring'));
  assert.equal(intervals[0].cleared, false, 'still waiting for the restore');

  // The restore ends: synced, and the timer stops once nothing is waiting.
  delete reasons.restoring;
  const before = writes.length;
  intervals.at(-1).fn();
  await delay(0);
  await delay(0);
  assert.ok(writes.slice(before).includes('restoring'));
  assert.ok(intervals.every((timer) => timer.cleared), 'no timer left running');
});

test('an edited agent is synced again when the edit ends, also when Docker did not list it', async () => {
  // An edit of a stopped agent does not write the provider block, and its container is absent for a moment.
  const editing = new Set(['edited']);
  let listed = false;
  const intervals = [];
  const writes = [];
  const { syncAllAgents } = syncFixture({
    editing: () => editing,
    busyReason: (id) => editing.has(id) ? 'An edit of this agent is running' : null,
    async execFile(args) {
      if (args[0] === 'ps') return args[1] === '-a' ? ['other', ...(listed ? ['edited'] : [])].map((name) => `${name}\trunning\t${name}`).join('\n') : '';
      if (args[0] === 'inspect') return 'fixture:2026.11.2';
      if (args[0] === 'exec') return '';
      return assert.fail(`Unexpected docker ${args[0]}`);
    },
    dockerExec: async () => original.toString(),
    async write(name) { writes.push(name); },
    globals: {
      setInterval(fn) { const timer = { fn, cleared: false }; intervals.push(timer); return timer; },
      clearInterval(timer) { timer.cleared = true; },
    },
  });
  const first = await syncAllAgents();
  assert.deepEqual(Array.from(first.synced), ['other']);
  assert.equal(intervals.length, 1);
  intervals[0].fn();
  await delay(0);
  assert.equal(writes.length, 1, 'waits while the edit runs');
  listed = true;
  editing.clear();
  intervals[0].fn();
  await delay(0);
  await delay(0);
  assert.ok(writes.includes('edited'));
  assert.equal(intervals[0].cleared, true);
});

test('an edit that starts while Docker lists the agents is synced when it ends', async () => {
  const editing = new Set();
  const intervals = [];
  const { syncAllAgents } = syncFixture({
    editing: () => editing,
    async execFile(args) {
      if (args[0] === 'ps' && args[1] === '-a') editing.add('edited');
      return '';
    },
    globals: { setInterval(fn) { intervals.push(fn); return fn; }, clearInterval() {} },
  });
  await syncAllAgents();
  assert.equal(intervals.length, 1);
});

function loadModelToggleRoute(modelId, toggleModelOverride, sync) {
  return load('app/api/gateway/provider/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    child_process: {}, './keys': {},
    '../sync': sync,
    '@/lib/docker-utils': { detectProviderGatewayUrl: () => 'http://fixture.test/api/provider/v1' },
    '@/lib/model-pricing': {}, '@/lib/model-details': {},
    '@/lib/provider-labels': { PROVIDER_LABELS: {} },
    '@/lib/model-catalogue': {
      loadModelsConfig: () => [{ id: modelId, provider: 'deepseek' }],
      toggleModelOverride,
    },
    '@/lib/openrouter-pricing': {},
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
  }, { Error });
}

test('model toggle PUT saves in arrival order when the later preflight is ready first', async () => {
  const modelId = 'deepseek/example';
  const firstEntered = Promise.withResolvers();
  const preflights = [Promise.withResolvers(), Promise.withResolvers()];
  const firstSync = Promise.withResolvers();
  const bothSaved = Promise.withResolvers();
  const saved = [];
  let preflightCalls = 0;
  let syncCalls = 0;
  const { PUT } = loadModelToggleRoute(modelId, (id, enabled) => {
    assert.equal(id, modelId);
    saved.push(enabled);
    if (saved.length === 2) bothSaved.resolve();
  }, {
    dockerUnreachableReason() {
      const index = preflightCalls++;
      if (index === 0) firstEntered.resolve();
      return preflights[index].promise;
    },
    syncAllAgents: async () => ++syncCalls === 1 ? firstSync.promise : { ok: true },
  });

  const first = PUT({ json: async () => ({ modelId, enabled: false }) });
  await firstEntered.promise;
  const second = PUT({ json: async () => ({ modelId, enabled: true }) });
  preflights[1].resolve(undefined);
  await delay(0);
  assert.equal(preflightCalls, 1, 'later Docker preflight must wait for the earlier save');
  assert.deepEqual(saved, []);
  preflights[0].resolve(undefined);
  await bothSaved.promise;
  assert.deepEqual(saved, [false, true]);
  // The PUT queue ends with the save. An earlier request can still be waiting for its fleet sync.
  firstSync.resolve({ ok: false });
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map(({ status, body }) => [status, body.enabled, body.sync.ok]),
    [[200, false, false], [200, true, true]]);
  console.log(`probe reversed PUT preflight readiness: saves=${JSON.stringify(saved)}, final enabled=${saved.at(-1)}`);
});

test('model toggle PUT skips sync on a missing model or save error and forwards a recovery warning', async () => {
  const modelId = 'deepseek/example';
  const warning = 'The damaged file was set aside.';
  let toggleCalls = 0;
  let syncCalls = 0;
  const { PUT } = loadModelToggleRoute(modelId, () => {
    toggleCalls++;
    if (toggleCalls === 1) return false;
    if (toggleCalls === 2) throw new Error('Permission denied');
    return { warning };
  }, {
    dockerUnreachableReason: async () => undefined,
    syncAllAgents: async () => { syncCalls++; return { ok: true }; },
  });
  const request = { json: async () => ({ modelId, enabled: false }) };

  const missing = await PUT(request);
  assert.equal(missing.status, 409);
  assert.equal(missing.body.status, 'error');
  assert.equal(missing.body.error, 'Not changed: the model is no longer in the catalogue');
  assert.equal(syncCalls, 0);

  const failed = await PUT(request);
  assert.equal(failed.status, 500);
  assert.equal(failed.body.status, 'error');
  assert.equal(failed.body.error, 'Permission denied');
  assert.equal(syncCalls, 0);

  const saved = await PUT(request);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.status, 'ok');
  assert.equal(saved.body.enabled, false);
  assert.equal(saved.body.warning, warning);
  assert.equal(saved.body.sync.ok, true);
  assert.equal(syncCalls, 1);
});

test('sync yields to timers, limits concurrency, and reports results in fleet order', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const stopped = new Set(['b', 'd']);
  const files = new Map([...stopped].map((name) => [name, original]));
  const staged = new Map();
  const locked = new Set();
  const done = [];
  const events = new Map(names.map((name) => [name, []]));
  const gates = new Map(['a', 'b', 'c'].map((name) => [name, Promise.withResolvers()]));
  const firstThree = Promise.withResolvers();
  const lastThree = Promise.withResolvers();
  const { withAgentConfigLock } = load('lib/agent-config-lock.ts', {});
  let maxInFlight = 0;
  let tempSequence = 0;
  function record(name, event) {
    assert.ok(locked.has(name), `${event} of ${name} must hold the config lock`);
    events.get(name).push(event);
  }
  const { syncAllAgents } = syncFixture({
    withLock: (name, fn) => withAgentConfigLock(name, async () => {
      locked.add(name);
      record(name, 'lock');
      maxInFlight = Math.max(maxInFlight, locked.size);
      if (locked.size === 3) firstThree.resolve();
      try {
        await fn();
      } finally {
        record(name, 'unlock');
        locked.delete(name);
        done.push(name);
        if (name === 'f') lastThree.resolve();
      }
    }),
    async execFile(args, options) {
      if (args[0] === 'ps') {
        return args[1] === '-a' ? names.map((name) => `${name}\t${stopped.has(name) ? 'exited' : 'running'}\t${name}`).join('\n') : '';
      }
      if (args[0] === 'inspect') {
        await gates.get(args[3])?.promise;
        return 'fixture:2026.11.2';
      }
      if (args[0] === 'exec') {
        record(args[1], `exec ${args.slice(2).join(' ')}`);
        return '';
      }
      assert.equal(args[0], 'cp');
      const read = args[2] === '-';
      const name = (read ? args[1] : args[2]).split(':')[0];
      record(name, read ? 'copy out' : 'copy in');
      if (read) {
        assert.equal(options.encoding, 'buffer');
        return archive(files.get(name), 0o640);
      }
      files.set(name, staged.get(args[1]));
      return '';
    },
    async dockerExec(name, argv, options) {
      assert.deepEqual(Array.from(argv), ['cat', configPath]);
      assert.equal(options.timeoutMs, 8000);
      assert.equal(options.rejectOnHostTimeout, true);
      record(name, 'read');
      await delay(1);
      if (name === 'a' || name === 'e') throw new Error(`docker exec ${name}: timed out`);
      return original.toString();
    },
    async write(name, file, _content, options) {
      assert.equal(file, configPath);
      assert.equal(options.timeoutMs, 10000);
      record(name, 'write');
      await delay(1);
    },
    fs: {
      mkdtempSync: () => `/virtual/sync-${++tempSequence}`,
      writeFileSync: (file, bytes) => staged.set(file, bytes),
      chmodSync() {},
      rmSync(dir) { staged.delete(path.join(dir, 'openclaw.json')); },
    },
  });

  let finished = false;
  const sync = syncAllAgents().then((outcome) => { finished = true; return outcome; });
  await firstThree.promise;
  await delay(0);
  assert.equal(finished, false, 'a timer fired while the sync was still in progress');
  assert.deepEqual([...locked], ['a', 'b', 'c']);
  gates.get('c').resolve();
  await lastThree.promise;
  gates.get('b').resolve();
  gates.get('a').resolve();
  const outcome = await sync;
  assert.equal(maxInFlight, 3);
  assert.equal(locked.size, 0);
  assert.deepEqual(done.slice(0, 4), ['c', 'd', 'e', 'f']);
  assert.deepEqual(Array.from(outcome.synced), ['b', 'c', 'd', 'f']);
  assert.deepEqual(Array.from(outcome.stopped), ['b', 'd']);
  assert.deepEqual(Array.from(outcome.failed, ({ container, error }) => [container, error]),
    [['a', 'Error (timed out)'], ['e', 'Error (timed out)']]);
  assert.deepEqual(events.get('a'), ['lock', 'read', 'unlock']);
  assert.deepEqual(events.get('c'), ['lock', 'read', 'write', 'unlock']);
  assert.deepEqual(events.get('b'), ['lock', 'copy out', 'copy in', 'copy out', 'unlock']);
  assert.equal(staged.size, 0);
});

test('callers across bundles share one follow-up and a later call starts a new run', async () => {
  const enteredWrite = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  let runs = 0;
  let key = 'fixture-first';
  const keysWritten = [];
  const fixture = {
    globals: { globalThis: {} },
    readKeys: () => ({ rev4a: key }),
    async execFile(args) {
      if (args[0] === 'ps' && args[1] === '-a') {
        runs++;
        return 'a\trunning\ta';
      }
      if (args[0] === 'inspect') return 'fixture:2026.11.2';
      return '';
    },
    dockerExec: async () => original.toString(),
    async write(_name, _file, content) {
      keysWritten.push(JSON.parse(content).models.providers.rev4a.apiKey);
      if (keysWritten.length === 1) {
        enteredWrite.resolve();
        await finishWrite.promise;
      }
    },
  };
  const firstBundle = syncFixture(fixture);
  const secondBundle = syncFixture(fixture);
  const first = firstBundle.syncAllAgents();
  await enteredWrite.promise;
  key = 'fixture-second';
  const second = secondBundle.syncAllAgents();
  const third = firstBundle.syncAllAgents();
  assert.notEqual(first, second);
  assert.equal(second, third);
  await delay(0);
  assert.equal(runs, 1, 'the current write must finish before the follow-up starts');
  finishWrite.resolve();
  const outcomes = await Promise.all([first, second, third]);
  assert.ok(outcomes.every(({ ok }) => ok));
  assert.equal(outcomes[1], outcomes[2]);
  assert.equal(runs, 2);
  assert.deepEqual(keysWritten, ['fixture-first:a', 'fixture-second:a']);
  key = 'fixture-later';
  assert.equal((await secondBundle.syncAllAgents()).ok, true);
  assert.equal(runs, 3);
  assert.equal(keysWritten.at(-1), 'fixture-later:a');
});

test('a stopped agent with a damaged read-back is restored and reported as failed', async () => {
  const mode = 0o644;
  const target = `stopped:${configPath}`;
  const raw = Buffer.concat([Buffer.from('{ "fixture": "'), Buffer.from([0x80]), Buffer.from('" }\n')]);
  let remote = raw;
  const staged = new Map();
  const actions = [];
  const { syncAllAgents } = syncFixture({
    async execFile(args, options) {
      if (args[0] === 'ps') return args[1] === '-a' ? 'stopped\texited\tstopped' : '';
      if (args[0] === 'inspect') return 'fixture:2026.11.2';
      assert.equal(args[0], 'cp');
      await delay(1);
      if (args[2] === '-') {
        assert.equal(args[1], target);
        assert.equal(options.encoding, 'buffer');
        assert.equal(options.timeout, 8000);
        actions.push('read');
        return archive(remote, mode);
      }
      assert.equal(args[2], target);
      assert.equal(options.timeout, 10000);
      const file = staged.get(args[1]);
      assert.equal(file.mode, mode);
      if (args[1].endsWith('.previous')) {
        actions.push('restore');
        remote = file.body;
      } else {
        actions.push('write');
        remote = file.body.subarray(0, 5);
      }
      return '';
    },
    fs: {
      mkdtempSync: () => '/virtual/staging',
      writeFileSync: (file, body) => staged.set(file, { body }),
      chmodSync: (file, mode) => { staged.get(file).mode = mode; },
      rmSync: () => staged.clear(),
    },
  });
  const outcome = await syncAllAgents();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.stopped.length, 0);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].error, `${configPath} read-back after write did not match; restored the previous file`);
  assert.deepEqual(actions, ['read', 'write', 'read', 'restore', 'read']);
  assert.deepEqual(remote, raw);
  assert.equal(staged.size, 0);
});
