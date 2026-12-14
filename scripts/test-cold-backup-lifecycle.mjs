#!/usr/bin/env node
/** BUG-75 regression matrix. BUG75_BASE_REF runs the same cases against the old implementation. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import ts from 'typescript';

const base = process.env.BUG75_BASE_REF;
const agentId = 'agent_lifecycle_fixture';
const agentName = 'fixture';
const containerId = 'agent-container';
const original = 'original-helper';
const replacement = 'replacement-helper';
const backupName = `rev4a-backup-${agentId}`;
const archive = `agent-${agentId}-cold-2026-12-10_000000000.tar.gz`;
const recordFile = `/backups/.rev4a-cold-restart-${agentId}`;
const initialDate = 1_800_000_000_000;
const minute = 60_000;
const absent = () => new Error('Docker error 404: no such container');
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = file => base ? execFileSync('git', ['show', `${base === ':' ? '' : base}:${file}`], { encoding: 'utf8' }) : fs.readFileSync(file, 'utf8');
const compiled = new Map();

function load(file, globals, names) {
  const key = `${file}:${names?.join(',') ?? '*'}`;
  if (!compiled.has(key)) {
    let code = source(file);
    if (names) {
      const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
      code = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text)
        || ts.isVariableStatement(node) && node.declarationList.declarations.some(decl => names.includes(decl.name.getText(ast))))
        .map(node => node.getText(ast)).join('\n') + `\nObject.assign(exports, { ${names.join(', ')} });`;
    }
    compiled.set(key, ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  const exports = {};
  vm.runInNewContext(compiled.get(key), { exports, process, AbortSignal, Error, console, require: () => ({}), ...globals }, { filename: file });
  return exports;
}

function fixture({ running = false, startedRunning = true } = {}) {
  const events = [], warnings = [], archives = new Set(), records = new Map();
  let time = 0;
  let timers = [];
  let helper;
  const h = {
    events, warnings, archives, records,
    running, log: '', agentExists: true, onInspect: null, onList: null, onCommand: null, onUnlink: null, onInspectAgent: null,
    onWriteRecord: null, onReadRecord: null, onReadPower: null, onLogs: null,
    now: () => time,
    setHelper({ id = original, reading = true, previous = startedRunning ? 'running' : 'stopped', legacy = false, kind = 'preupdate' } = {}) {
      helper = {
        Id: id, State: { Running: reading, ExitCode: 0, Status: reading ? 'running' : 'exited' },
        Config: {
          Cmd: ['-c', legacy ? 'old script' : 'echo REV4A verifying'],
          Labels: { 'rev4a.backup.agent': agentId, 'rev4a.backup.kind': kind, 'rev4a.backup.file': archive, 'rev4a.backup.prev-state': previous },
        },
      };
      return helper;
    },
    get helper() { return helper; },
    dropHelper() { helper = undefined; },
    complete() {
      const file = helper.Config.Labels['rev4a.backup.file'];
      archives.add(file);
      h.log = 'REV4A verifying\nREV4A verify 1000000\nREV4A done 10737418240';
      helper.State = { Running: false, ExitCode: 0, Status: 'exited' };
    },
    clock: {
      performance: { now: () => time },
      Date: class extends Date { static now() { return initialDate + time; } },
      setTimeout(callback, delay) { timers.push({ callback, at: time + delay }); },
    },
    async advance(to) {
      for (let count = 0; count < 30_000; count++) {
        await flush();
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > to) { time = to; await flush(); return; }
        const { at, callback } = timers.shift();
        time = at;
        callback();
      }
      throw new Error('The virtual clock did not settle');
    },
    async drive(promise, maxMs = 45 * minute) {
      let outcome;
      promise.then(value => { outcome = { value }; }, error => { outcome = { error }; });
      const limit = time + maxMs;
      for (let count = 0; count < 30_000; count++) {
        await flush();
        if (outcome) {
          if ('error' in outcome) throw outcome.error;
          return outcome.value;
        }
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > limit) throw new Error('The operation did not settle by the test deadline');
        const { at, callback } = timers.shift();
        time = at;
        callback();
      }
      throw new Error('The virtual clock did not settle');
    },
    inspectAgent() {
      return { Id: containerId, Name: `/${agentName}`, Image: 'image', State: { Running: h.running }, NetworkSettings: { Networks: { bridge: {} } } };
    },
    async startAgent() {
      assert.equal(helper?.State.Running ?? false, false, 'I1: an agent must never start while its helper reads');
      events.push(['agent-start']);
      h.running = true;
      return { ok: true };
    },
  };
  const labelsFrom = args => Object.fromEntries(args.flatMap((arg, i) => arg === '--label'
    ? [[args[i + 1].split('=')[0], args[i + 1].slice(args[i + 1].indexOf('=') + 1)]] : []));
  const runDocker = async (args, opts = {}) => {
    events.push(Array.from(args));
    if (h.onCommand && await h.onCommand(args, opts)) return;
    if (args[0] === 'create' || (args[0] === 'run' && args.includes('-d'))) {
      if (helper) throw new Error('Conflict. The container name is already in use');
      h.setHelper({ reading: args[0] === 'run' });
      helper.Config.Labels = labelsFrom(args);
      helper.State.Status = args[0] === 'create' ? 'created' : 'running';
      opts.onStdout?.(helper.Id);
    } else if (['stop', 'kill'].includes(args[0])) {
      h.running = false;
    } else if (args[0] === 'start') {
      if (helper && args[1] === helper.Id) helper.State = { Running: true, ExitCode: 0, Status: 'running' };
      else await h.startAgent();
    } else if (args[0] === 'rm') {
      assert.ok(helper && [helper.Id, backupName].includes(args.at(-1)), `unexpected removal: ${args}`);
      h.dropHelper();
    }
  };
  const dockerFetch = async (_method, endpoint, timeout, signal) => {
    if (endpoint.startsWith('/volumes/')) return { Name: `agent-${agentId}-data` };
    if (endpoint.includes('rev4a.backup.agent')) {
      const snapshot = helper ? [{ Id: helper.Id, Labels: { ...helper.Config.Labels } }] : [];
      if (h.onList) await h.onList(timeout, signal);
      return snapshot;
    }
    if (endpoint.startsWith('/containers/json?')) {
      if (h.onInspectAgent) await h.onInspectAgent(timeout, signal);
      return h.agentExists ? [{ Id: containerId, Names: [`/${agentName}`] }] : [];
    }
    if ([`/containers/${containerId}/json`, `/containers/${agentName}/json`].includes(endpoint)) {
      h.onReadPower?.();
      if (!h.agentExists) throw absent();
      return h.inspectAgent();
    }
    const snapshot = helper && [backupName, helper.Id].includes(endpoint.split('/')[2]) ? structuredClone(helper) : undefined;
    if (h.onInspect) await h.onInspect(endpoint, timeout, signal, snapshot);
    if (!snapshot) throw absent();
    return snapshot;
  };
  const disk = {
    readFileSync(file) {
      if (!records.has(file)) throw Object.assign(new Error('no record'), { code: 'ENOENT' });
      h.onReadRecord?.();
      return records.get(file);
    },
    writeFileSync(file, data, options) {
      h.onWriteRecord?.(file, data, options);
      events.push(['record-write', options.flush]);
      records.set(file, data);
    },
    renameSync(from, to) { events.push(['record-rename', from, to]); records.set(to, records.get(from)); records.delete(from); },
    unlinkSync(file) { records.delete(file); },
    readdirSync() { return [...records.keys()].map(file => path.basename(file)); },
  };
  // Same contract as lib/agent-images.ts stopContainer (tested in test-agent-stop-container.mjs).
  const stopContainer = async name => {
    try { await runDocker(['stop', '-t', '30', name], { timeoutMs: 45_000 }); return { killed: false }; } catch {
      try { await runDocker(['kill', name], { timeoutMs: 15_000 }); return { killed: true }; } catch (error) {
        if (/cannot kill container:? [^\s:]+: container [0-9a-f]+ is not running/i.test(error.message)) return { killed: false };
        const state = await dockerFetch('GET', `/containers/${name}/json`, 10_000).catch(() => undefined);
        if (state?.State?.Running === false && state.State.Restarting !== true) return { killed: false };
        throw error;
      }
    }
  };
  h.reload = () => {
    timers = [];
    h.backup = load('lib/cold-backup.ts', {
      ...h.clock,
      console: { warn: text => warnings.push(text) },
      require: name => ({
        'node:fs': disk, 'node:path': path, 'node:crypto': { randomUUID: () => 'launch-id' },
        util: { promisify: () => async () => { await h.onLogs?.(); return { stdout: h.log, stderr: '' }; } },
        '@/lib/backup-helper': { HELPER_PREFIX: 'rev4a-backup-', LABEL_AGENT: 'rev4a.backup.agent', LABEL_KIND: 'rev4a.backup.kind' },
        '@/lib/backups': {
          dirHasBackup: file => archives.has(file),
          removeDirFile: file => {
            events.push(['unlink', file]);
            assert.ok(file.endsWith('.partial'), 'I2: cleanup may only delete a partial file');
            h.onUnlink?.();
            return 'removed';
          },
        },
        '@/lib/backups-volume': { helperOwnerEnv: () => [], isDockerNotFound: error => /^Docker error 404\b/.test(error.message) },
        '@/lib/docker-socket': { dockerFetch }, '@/lib/docker-socket-path': { dockerRequestJson: dockerFetch },
        '@/lib/container': { isValidAgentId: value => value === agentId },
        '@/lib/agent-busy': { currentBusyReason: (...args) => h.busy?.currentBusyReason(...args) ?? null },
        '@/lib/agent-update': h.rollback ?? { rollbackHoldReason: async () => null, runningRollbackMark: async () => null },
        '@/lib/agent-images': { runDocker, stopContainer },
        '@/lib/agent-power': {
          hasPendingPowerCommand: () => false,
          powerCommandsSettled: async () => { await h.pendingAgentStart; return true; },
          runPowerCommand: (_id, args, { softTimeoutMs }) => runDocker(args, { timeoutMs: softTimeoutMs }),
          stopAgentContainer: (_id, name) => stopContainer(name),
        },
        '@/lib/rev4a-paths': { BACKUPS_DIR: '/backups', ensureBackupsDir() {} },
      })[name] ?? {},
    });
    return h.backup;
  };
  h.reload();
  return h;
}

const failures = [];
let passed = 0;
async function test(label, run) {
  try { await run(); passed++; console.log(`ok   ${label}`); }
  catch (error) { failures.push(label); console.error(`FAIL ${label}\n${error.stack}`); }
}

function loadBusy(h) {
  h.busy = load('lib/agent-busy.ts', {
    require: name => name === '@/lib/cold-backup' ? h.backup : {
      isUpdateActive: () => false, isRecreateActive: () => false, isRestoreActive: () => false, isEditActive: () => false,
      isLoginActive: () => false, actionBusyReason: () => null,
    },
  });
  return h.busy;
}

await test('1a/I1: an inconclusive Docker read refuses a real lifecycle busy check; a 404 clears it', async () => {
  const h = fixture();
  h.setHelper();
  const busy = loadBusy(h);
  let unavailable = true;
  h.onInspect = async () => { if (unavailable) throw new Error('Docker inspection timed out'); };
  assert.match(await busy.agentBusyReason(agentId) ?? '', /backup.*running/);
  unavailable = false;
  h.dropHelper();
  assert.equal(await busy.agentBusyReason(agentId), null);
});

await test('1b/I3: a manual watcher retries a timed-out tick and restarts the agent after exit', async () => {
  const h = fixture({ running: true });
  const launched = await h.backup.startColdBackup(agentId, { kind: 'manual' });
  assert.equal(h.running, false);
  let inspections = 0;
  h.onInspect = async () => { if (++inspections === 1) throw new Error('Docker inspection timed out'); };
  await h.advance(3_000);
  h.complete();
  await h.advance(20_000);
  assert.equal(h.running, true);
  assert.ok(h.archives.has(launched.file));
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
});

await test('2/I2: observer with a stale exited inspect joins Cancel and retains successful state', async () => {
  const h = fixture({ startedRunning: false });
  h.setHelper({ reading: false });
  h.complete();
  let release;
  let inspections = 0;
  h.onInspect = async () => {
    if (++inspections === 1) await new Promise(resolve => { release = resolve; });
  };
  const observing = h.backup.coldBackupStatus(agentId);
  await flush();
  assert.equal(await h.backup.cancelColdBackup(agentId), false);
  h.log = '';
  release();
  assert.equal((await observing).status, 'succeeded');
  assert.equal((await h.backup.coldBackupStatus(agentId)).status, 'succeeded');
  assert.ok(h.archives.has(archive));
  assert.equal(h.events.filter(event => event[0] === 'rm').length, 1);
});

function recovery(h, extra = {}) {
  const deps = {
    ...h.backup, ...h.clock,
    shortError: error => error.message,
    currentBusyReason: () => null,
    inspectAgentContainer: async () => h.inspectAgent(),
    startAndVerifyContainer: () => h.startAgent(),
    ...extra,
  };
  return load('lib/agent-recreate.ts', deps, ['startAndVerifyContainerAfterBackup']);
}

await test('3/I3: interrupted Update and Recreate retry initial Docker failure before restarting', async () => {
  const h = fixture();
  let reads = 0;
  h.onInspect = async () => { if (++reads <= 2) throw new Error('Docker restarting'); };
  const recoveryApi = recovery(h);
  for (const operation of ['Update', 'Recreate']) {
    h.running = false;
    reads = 0;
    const result = await h.drive(recoveryApi.startAndVerifyContainerAfterBackup(agentId, agentName));
    assert.equal(result.ok, true, operation);
    assert.ok(reads >= 3, operation);
    assert.equal(h.running, true, operation);
  }
});

await test('4/I1/I2: launch name conflict never removes a legitimate helper or restarts its agent', async () => {
  const h = fixture({ running: true });
  h.onCommand = async args => {
    if (args[0] === 'create' || (args[0] === 'run' && args.includes('-d'))) {
      h.running = false;
      h.setHelper({ id: replacement });
      throw new Error('Conflict. The container name is already in use');
    }
    return false;
  };
  await assert.rejects(h.backup.startColdBackup(agentId, { kind: 'manual' }), /A backup of this agent is already running/);
  assert.equal(h.helper.Id, replacement);
  assert.ok(!h.events.some(event => ['rm', 'agent-start'].includes(event[0])));
});

function restore(h, { onRow, onExtractCreated, completeRestore, restoreId = 1, ...overrides } = {}) {
  const rows = [];
  const initial = h.inspectAgent();
  let extractExists = false;
  let extractLabels = {};
  const deps = {
    ...h.backup, ...h.clock,
    randomUUID: () => 'fixture', RestoreRefusedError: Error, EXTRACT_TIMEOUT_MS: 30 * minute, READY_TIMEOUT_MS: 30_000,
    BACKUPS_DIR: '/backups', path, fsp: { rm: async () => {} },
    prepareRestore: async () => ({ directory: '/backups/.rev4a-restore-source-fixture', container: initial, name: agentName, inspection: {} }),
    inspectAgentContainer: async () => h.inspectAgent(),
    safeFailure: error => error.message, updateRestoreRow: (_id, row) => { rows.push(row); onRow?.(row); },
    completeRestoreAndResolveRollback(id, agent) {
      completeRestore?.(id, agent);
      rows.push({ status: 'done', phase: 'complete' });
    },
    require: name => name === '@/lib/agent-update' ? h.rollback ?? {
      rollbackWriterReason: async () => null, rollbackHoldReason: async () => null,
    } : {},
    startAndVerifyContainer: () => h.startAgent(), waitForGatewayReady: async () => true,
    reapplyWhenReady: async () => {}, patchRev4aProvider: async () => {}, invalidateAgentReads() {},
    dockerRequestJson: async () => extractExists ? { Id: 'extract', State: { Running: false, ExitCode: 0 }, Config: { Labels: extractLabels } } : null,
    runDocker: async (argv, options) => {
      if (argv[0] === 'create') {
        assert.equal(h.helper, undefined, 'the safety backup must be finalized before extraction');
        assert.equal(options.timeoutMs, 30 * minute);
        extractLabels = { 'rev4a.restore.agent': agentId, 'rev4a.restore.id': String(restoreId) };
        extractExists = true;
        h.events.push(['extract-create']);
        onExtractCreated?.();
      }
      if (argv[0] === 'start') { assert.equal(options.timeoutMs, 30 * minute); h.events.push(['extract-start']); }
      if (argv[0] === 'rm') extractExists = false;
    },
    ...overrides,
  };
  const methods = ['runRestore', 'inspectRestoreHelper', 'removeRestoreHelper', 'stopRestoreAgent', 'deleteRestoreSource'];
  if (source('lib/agent-restore.ts').includes('function assertNoRollbackWriter(')) methods.push('assertNoRollbackWriter');
  const api = load('lib/agent-restore.ts', deps, methods);
  return { rows, run: () => api.runRestore(restoreId, agentId, 'source.tar.gz') };
}

const interruptedRollback = 'Rev4a restarted while this step was running: rolling_back';
const rollbackHelperId = 'a'.repeat(64);
const rollbackHelperName = 'rev4a-rollback-fixture';

function rollback(latestUpdate, helperState, extra = {}) {
  const methods = ['ROLLBACK_HOLD', 'INACTIVE_ROLLBACK_HELPER_STATES', 'isUnfinishedRollback', 'rollbackMark',
    'runningRollbackMark', 'rollbackHoldReason', 'rollbackHoldMessage',
    'rollbackBackupExists', 'rollbackWriterReason', 'listRollbackHelpers', 'cleanInactiveRollbackHelpers',
    'listLegacyRollbackWriters', 'removeRollbackHelpers', 'runRollback'];
  return load('lib/agent-update.ts', {
    latestUpdate, INTERRUPTED_ROLLBACK: interruptedRollback,
    backupFileExists: async () => true,
    localVersionExists: async () => true, backupMountSource: async () => '/backups', assertRollbackArchiveReadable: async () => {}, prepareAgentRebuild: async () => ({}),
    shortError: error => error.message, RESTORE_TIMEOUT_MS: minute,
    runDocker: async (args, opts) => {
      if (args[0] === 'ps') {
        const state = helperState();
        if (state && args.includes(`label=rev4a.rollback.agent=${agentId}`)) {
          opts.onStdout(`${rollbackHelperId} ${rollbackHelperName} ${state}`);
        }
        return;
      }
      await extra.command(args, opts);
    },
    ...extra.globals,
  }, methods);
}

if (!base) {
  for (const [kind, liveWriter] of [['migrating', false], ['backing_up', false], ['recreate', false], ['recreate', true]]) {
    await test(`BUG-52: delayed ${kind} startup recovery rechecks a newly failed rollback${liveWriter ? ' with a writer' : ''}`, async () => {
      const h = fixture();
      const row = { id: 1, agent_id: agentId, status: 'interrupted', backup_file: archive, from_version: '2026.9.9' };
      let state;
      h.rollback = rollback(() => row, () => state, {
        globals: { updateRow: (_id, fields) => Object.assign(row, fields), inspectAgentContainer: async () => h.inspectAgent() },
        async command(args, opts) {
          if (args[0] === 'create') state = 'created';
          else if (args[0] === 'start') {
            state = liveWriter ? 'running' : 'exited';
            throw new Error('tar failed');
          } else if (args[0] === 'inspect') opts.onStdout(JSON.stringify({ Running: liveWriter, ExitCode: 2 }));
          else if (args[0] === 'rm') state = undefined;
          else assert.fail(`unexpected rollback command: ${args}`);
        },
      });
      h.reload();
      let finishInspection;
      const delayed = new Promise(resolve => { finishInspection = resolve; });
      let reads = 0;
      let inspectionUnderReservation;
      const inspectAgentContainer = async () => {
        if (++reads === 1) await delayed;
        if (reads === 3) inspectionUnderReservation = h.backup.isColdBackupClaimed(agentId);
        return h.inspectAgent();
      };
      const warnings = [];
      const recoveryDeps = {
        ...h.backup, ...h.clock,
        inspectAgentContainer, shortError: error => error.message,
        currentBusyReason: () => null,
        latestRecreate: () => ({ was_running: 1, backup_file: null, started_at: 1 }),
        activeRecreateAgentIds: () => new Set([agentId]), markInterruptedRecreates: () => 1,
        console: { warn: warning => warnings.push(warning) },
        require: name => ({
          '@/lib/agent-update': h.rollback,
          '@/lib/agent-power': { powerCommandsSettled: async () => true, runPowerCommand: () => h.startAgent() },
        })[name],
      };
      const recovery = load('lib/agent-recreate.ts', recoveryDeps, [
        'startAndVerifyContainer', 'startAndVerifyContainerAfterBackup', 'inspectAgentForRecovery',
        'recoverInterruptedRecreates', 'finishInterruptedRecreate',
      ]);
      const update = load('lib/agent-update.ts', {
        ...recoveryDeps,
        latestUpdate: () => ({ backup_file: null, started_at: 1 }),
        activeUpdateRows: () => [{ id: row.id, agentId, status: kind }], markInterruptedUpdates: () => 1,
        startAndVerifyContainer: recovery.startAndVerifyContainerAfterBackup,
      }, ['recoverInterruptedUpdates']);
      const job = kind === 'recreate' ? recovery.recoverInterruptedRecreates() : update.recoverInterruptedUpdates();
      await flush();
      assert.equal(reads, 1);
      row.status = 'rolling_back';
      await h.rollback.runRollback(row, h.inspectAgent(), rollbackHelperName, 'pending');
      assert.equal(row.status, 'rollback_failed');
      assert.equal(row.rollback_phase, 'extracting');
      finishInspection();
      await job;
      await h.advance(30_000);
      const starts = h.events.filter(event => event[0] === 'agent-start');
      assert.equal(inspectionUnderReservation, true);
      assert.equal(h.running, false);
      assert.deepEqual(starts, []);
      assert.equal(h.records.size, 0);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /half restored/);
      console.log(JSON.stringify({ kind, liveWriter, status: row.status, phase: row.rollback_phase, error: row.error, starts, inspectionUnderReservation }));
    });
  }

  for (const blockedAt of ['after backup', 'after helper creation', 'failure recovery']) {
    await test(`BUG-52: Restore blocked ${blockedAt} cannot restart through the cold-backup watcher`, async () => {
      const h = fixture({ running: true });
      let writer = false;
      let checks = 0;
      let recoveryRow = null;
      const row = { status: 'rollback_failed', rollback_phase: 'extracting' };
      h.rollback = rollback(() => recoveryRow, () => { checks++; return writer ? 'running' : undefined; });
      h.reload();
      const job = restore(h, {
        onRow(patch) {
          if (blockedAt === 'after backup' && patch.phase === 'backed_up') writer = true;
        },
        onExtractCreated() { if (blockedAt === 'after helper creation') writer = true; },
        ...(blockedAt === 'failure recovery' ? {
          waitForColdBackup: async (...args) => {
            const result = await h.backup.waitForColdBackup(...args);
            recoveryRow = row;
            return { ...result, status: 'failed' };
          },
        } : {}),
      });
      h.clock.setTimeout(() => h.complete(), 1_000);
      await h.drive(job.run());
      const restartRecords = h.records.size;
      await h.advance(h.now() + 30_000);
      const starts = h.events.filter(event => event[0] === 'agent-start').length;
      const extracts = h.events.filter(event => event[0] === 'extract-start').length;
      assert.equal(restartRecords, 0);
      assert.equal(starts, 0);
      assert.equal(extracts, 0);
      assert.equal(h.running, false);
      assert.equal(job.rows.at(-1).status, 'failed');
      assert.match(job.rows.at(-1).error, /still writing|half restored/);
      console.log(JSON.stringify({ blockedAt, phase: job.rows.at(-1).phase, restartRecords, after30s: h.running, starts, extracts, checks }));
    });
  }

  await test('BUG-52: an old saved backup restart is retired by the watcher when the volume is held', async () => {
    const h = fixture();
    const row = { status: 'rollback_failed', rollback_phase: 'extracting' };
    h.rollback = rollback(() => row, () => undefined);
    h.reload();
    h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate }));
    await h.backup.reconcileColdBackups();
    await h.advance(30_000);
    assert.equal(h.running, false);
    assert.equal(h.records.size, 0);
    assert.equal(h.events.filter(event => event[0] === 'agent-start').length, 0);
    assert.equal(h.warnings.filter(warning => warning.includes('half restored')).length, 1);
    console.log(JSON.stringify({ savedIntent: 'retired', after30s: h.running, starts: 0 }));
  });

  const legacyRow = () => ({ id: 7, updated_at: 100, status: 'rollback_failed', rollback_phase: null, resolved_at: null, backup_file: archive });
  const legacyBackup = async ({ row = legacyRow(), writer = () => undefined, setup, finish, opts = { kind: 'manual' } } = {}) => {
    const h = fixture({ running: true });
    h.rollback = rollback(() => row, writer);
    h.reload();
    setup?.(h);
    await h.backup.startColdBackup(agentId, opts);
    const mark = h.helper.Config.Labels['rev4a.backup.rollback-mark'];
    assert.equal(h.running, false);
    if (finish) await finish(h, row);
    else h.complete();
    await h.advance(h.now() + 60_000);
    return { h, mark, starts: h.events.filter(event => event[0] === 'agent-start').length };
  };

  for (const [label, finish] of [
    ['completes', undefined],
    ['is cancelled', h => h.backup.cancelColdBackup(agentId)],
    ['outlives a Rev4a restart', async h => { h.complete(); await h.reload().reconcileColdBackups(); }],
  ]) {
    await test(`BUG-52: an agent that ran after a legacy failed rollback starts again when its Backup ${label}`, async () => {
      const { h, mark, starts } = await legacyBackup({ finish });
      assert.equal(mark, '7:100');
      assert.equal(starts, 1);
      assert.equal(h.running, true);
      assert.equal(h.records.size, 0);
      assert.deepEqual(h.warnings.filter(warning => warning.includes('half restored')), []);
    });
  }

  await test('BUG-52: the saved restart record alone carries the mark after the helper is gone', async () => {
    for (const [rollbackMark, starts] of [['7:100', 1], ['7:99', 0], [undefined, 0]]) {
      const h = fixture();
      h.rollback = rollback(legacyRow, () => undefined);
      h.reload();
      h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate, rollbackMark }));
      await h.backup.reconcileColdBackups();
      await h.advance(60_000);
      assert.equal(h.events.filter(event => event[0] === 'agent-start').length, starts, String(rollbackMark));
      assert.equal(h.records.size, 0);
    }
  });

  let writing = false;
  for (const [label, options] of [
    ['a newer attempt on the same row', { finish: (h, row) => { row.updated_at = 101; h.complete(); } }],
    ['a newer rollback row', { finish: (h, row) => { row.id = 8; h.complete(); } }],
    ['a rollback helper that is writing', { writer: () => writing ? 'running' : undefined, finish: h => { writing = true; h.complete(); } }],
    ['a known extraction phase', { row: { ...legacyRow(), rollback_phase: 'extracting' }, noMark: true }],
    ['a helper already writing before the Backup', { writer: () => 'running', noMark: true }],
  ]) {
    await test(`BUG-52: ${label} keeps the agent stopped after its Backup and says so`, async () => {
      const { h, mark, starts } = await legacyBackup(options);
      assert.equal(mark, options.noMark ? undefined : '7:100');
      assert.equal(starts, 0);
      assert.equal(h.running, false);
      assert.equal(h.records.size, 0);
      assert.equal(h.archives.size, 1, 'the finished archive is kept');
      const state = await h.backup.coldBackupStatus(agentId);
      assert.equal(state.status, 'failed');
      assert.match(state.error, /The backup ended, but the agent was not restarted: .*half restored/);
    });
  }

  await test('BUG-52: a Docker timeout before the Backup refuses it and leaves the agent running', async () => {
    const h = fixture({ running: true });
    h.rollback = rollback(legacyRow, () => { throw new Error('docker ps timed out'); });
    h.reload();
    await assert.rejects(h.backup.startColdBackup(agentId, { kind: 'manual' }), /Docker did not confirm whether a rollback/);
    assert.equal(h.running, true);
    assert.equal(h.helper, undefined);
    assert.equal(h.backup.isColdBackupClaimed(agentId), false);
  });

  await test('BUG-52: a Docker timeout after the Backup is retried instead of leaving the agent stopped', async () => {
    let failures = 0;
    const { h, starts } = await legacyBackup({
      writer: () => { if (failures > 0) { failures--; throw new Error('docker ps timed out'); } },
      finish: h => { failures = 2; h.complete(); },
    });
    assert.equal(failures, 0);
    assert.equal(starts, 1);
    assert.equal(h.running, true);
    assert.equal(h.records.size, 0);
  });

  await test('BUG-52: Cancel reports that a hold kept the agent stopped', async () => {
    const { h, starts } = await legacyBackup({ finish: async (h, row) => {
      row.updated_at = 101;
      await assert.rejects(h.backup.cancelColdBackup(agentId), /The backup ended, but the agent was not restarted: .*half restored/);
    } });
    assert.equal(starts, 0);
    assert.equal(h.helper, undefined);
    assert.equal(h.records.size, 0);
  });

  await test('BUG-52: only a manual Backup of a running agent takes the mark', async () => {
    for (const [state, opts] of [
      [{ Running: false }, { kind: 'manual' }],
      [{ Running: true, Restarting: true }, { kind: 'manual' }],
      [{ Running: true }, { kind: 'preupdate', leaveStopped: true }],
    ]) {
      const h = fixture({ running: state.Running });
      h.rollback = rollback(legacyRow, () => undefined);
      h.reload();
      const inspect = h.inspectAgent;
      h.inspectAgent = () => ({ ...inspect(), State: { ...state, Running: h.running } });
      await h.backup.startColdBackup(agentId, opts);
      assert.equal(h.helper.Config.Labels['rev4a.backup.rollback-mark'], undefined, JSON.stringify(state));
    }
  });

  await test('BUG-52: only a successful Restore resolves the latest held row, independently of clocks', async () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE agent_upgrades (
        id INTEGER PRIMARY KEY, agent_id TEXT, status TEXT, error TEXT, rollback_phase TEXT,
        finished_at INTEGER, resolved_at INTEGER, resolution TEXT
      );
      CREATE TABLE agent_restores (
        id INTEGER PRIMARY KEY, agent_id TEXT, status TEXT, phase TEXT, updated_at INTEGER, finished_at INTEGER
      )`);
      const insert = db.prepare('INSERT INTO agent_upgrades VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)');
      const latest = () => db.prepare('SELECT * FROM agent_upgrades WHERE agent_id = ? ORDER BY id DESC LIMIT 1').get(agentId);
      const completion = load('lib/agent-update-state.ts', {
        INTERRUPTED_ROLLBACK: interruptedRollback,
        openDb: () => ({ prepare: db.prepare.bind(db), transaction: db.transaction.bind(db), close() {} }),
        Date: { now: () => 100 },
      }, ['completeRestoreAndResolveRollback']).completeRestoreAndResolveRollback;
      insert.run(1, agentId, 'rollback_failed', 'tar failed', 'extracting', 200);
      insert.run(2, agentId, 'interrupted', interruptedRollback, 'extracting', 201);
      insert.run(3, 'another_agent', 'rollback_failed', 'tar failed', 'extracting', 201);
      const h = fixture();
      h.rollback = rollback(latest, () => undefined);
      const hold = () => h.rollback.rollbackHoldReason(agentId, { ...h.inspectAgent(), State: { Running: false } });
      let restoreId = 0;
      const run = async options => {
        db.prepare("INSERT INTO agent_restores (id, agent_id, status) VALUES (?, ?, 'restoring')").run(++restoreId, agentId);
        const job = restore(h, { completeRestore: completion, restoreId, ...options });
        if (!options) h.clock.setTimeout(() => h.complete(), 1_000);
        await h.drive(job.run());
        return job.rows.at(-1);
      };
      const preflight = { prepareRestore: async () => { throw new Error('preflight failed'); } };
      assert.equal((await run(preflight)).phase, 'preflight_failed');
      assert.match(await hold(), /half restored/);
      assert.equal(latest().resolved_at, null);
      assert.equal((await run()).status, 'done');
      assert.equal(await hold(), null);
      assert.deepEqual(db.prepare('SELECT status, phase, finished_at FROM agent_restores WHERE id = 2').get(),
        { status: 'done', phase: 'complete', finished_at: 100 });
      const resolved = latest();
      assert.equal(resolved.resolved_at, 100);
      assert.equal(resolved.finished_at, 201);
      assert.equal(resolved.resolution, 'The agent was restored from a backup after an unfinished rollback');
      assert.equal((await run(preflight)).phase, 'preflight_failed');
      assert.equal(await hold(), null);
      assert.deepEqual(latest(), resolved);
      assert.equal(db.prepare('SELECT count(*) AS count FROM agent_upgrades WHERE resolved_at IS NOT NULL').get().count, 1);
      insert.run(4, agentId, 'rollback_failed', 'new rollback failed', 'extracting', 99);
      assert.match(await hold(), /half restored/);
      db.exec(`CREATE TRIGGER reject_resolution BEFORE UPDATE OF resolved_at ON agent_upgrades
        BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
      db.prepare("INSERT INTO agent_restores (id, agent_id, status) VALUES (4, ?, 'restoring')").run(agentId);
      assert.throws(() => completion(4, agentId), /fixture write failure/);
      const afterWriteFailure = db.prepare('SELECT status, finished_at FROM agent_restores WHERE id = 4').get();
      assert.deepEqual(afterWriteFailure, { status: 'restoring', finished_at: null });
      assert.equal(latest().resolved_at, null);
      console.log(JSON.stringify({ beforeRestore: 'HOLD', rollbackFinishedAt: resolved.finished_at, resolvedAt: resolved.resolved_at,
        afterRestore: 'allowed', afterFailedPreflight: 'allowed', afterNewRollback: 'HOLD', afterWriteFailure }));
    } finally { db.close(); }
  });
}

function slowVolume(h) {
  for (let time = 1; time <= 41; time += 5) h.clock.setTimeout(() => {
    h.log = `REV4A total 10737418240\nREV4A ${time < 21 ? 'progress' : 'verify'} ${time * 20_000}`;
  }, time * minute);
  h.clock.setTimeout(() => h.complete(), 42 * minute);
}

function backupRoute(h) {
  class Response {
    static json(body, { status = 200 } = {}) { return { status, body }; }
  }
  return load('app/api/agents/[id]/cold-backup/route.ts', {
    require: name => ({
      'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
      '@/lib/container': { isValidAgentId: () => true }, '@/lib/cold-backup': h.backup,
      '@/lib/agent-busy': { agentBusyReason: async () => null },
    })[name] ?? {},
  });
}

function rebuild(h, operation, overrides = {}) {
  const rows = [];
  const deps = {
    ...h.backup, ...h.clock, RECREATE_READY_TIMEOUT_MS: minute, MIGRATION_READY_TIMEOUT_MS: minute,
    shortError: error => error.message,
    updateRow: (_id, row) => rows.push(row), updateRecreateRow: (_id, row) => rows.push(row),
    inspectAgentContainer: async () => h.inspectAgent(), waitForGatewayReady: async () => true,
    async recreateAgentContainer() { h.events.push(['rebuild']); return h.startAgent(); },
    applyRuntimeConfig: async () => {}, patchRev4aProvider: async () => {}, prunePrerecreateBackups: async () => [],
    pruneBackups: async () => [], KEEP_LIFECYCLE_BACKUPS: 2, forgetBackupAvailability: () => {},
    cronJobIdentities: async () => [], cronNames: () => [], countTranscripts: async () => ({}),
    localImageRef: version => version, finishAfterRecreate: async () => {}, DEFAULT_FINISH_TIMINGS: {},
    adoptCronInferenceAccount: async () => null, pruneAgentImages: async () => [],
    restartPreviousContainer: () => h.startAgent(), startAndVerifyContainer: () => h.startAgent(),
    runDocker: args => args[0] === 'start' ? h.startAgent() : undefined,
    ...overrides,
  };
  const run = operation === 'Update'
    ? () => load('lib/agent-update.ts', deps, ['runUpdate']).runUpdate(1, agentId, agentName, 'old', 'new')
    : () => load('lib/agent-recreate.ts', deps, ['runRecreate']).runRecreate(1, agentId, 'image', true, containerId);
  return { rows, run };
}

if (!base) {
  for (const outcome of ['done', 'failed', 'prune error']) {
    await test(`BACKUP-3: Update archive retention on ${outcome}`, async () => {
      const h = fixture({ running: true });
      h.clock.setTimeout(() => h.complete(), 1_000);
      const calls = [];
      const job = rebuild(h, 'Update', {
        finishAfterRecreate: async () => { if (outcome === 'failed') throw new Error('Verification failed'); },
        pruneBackups: async (...args) => {
          calls.push(['prune', job.rows.at(-1).status, ...args]);
          if (outcome === 'prune error') throw new Error('Could not prune');
          return ['older.tar.gz'];
        },
        forgetBackupAvailability: id => calls.push(['forget', id]),
        console: { log: message => calls.push(['log', message]), warn: message => calls.push(['warn', message]) },
      });
      await h.drive(job.run());
      assert.equal(job.rows.at(-1).status, outcome === 'failed' ? 'failed' : 'done');
      if (outcome === 'failed') {
        assert.deepEqual(calls, []);
      } else {
        assert.deepEqual(calls[0], ['prune', 'done', agentId, 'preupdate', 2]);
        assert.match(calls[1][1], outcome === 'prune error' ? /cleanup failed/ : /older\.tar\.gz/);
        assert.deepEqual(calls[2], ['forget', agentId]);
      }
    });
  }

  await test('BACKUP-3: interrupted Update is marked interrupted without pruning', async () => {
    let status = 'migrating';
    const calls = [];
    const api = load('lib/agent-update.ts', {
      activeUpdateRows: () => [{ id: 1, agentId, status }], latestUpdate: () => ({ status, backup_file: archive }),
      markInterruptedUpdates: () => { status = 'interrupted'; return 1; },
      inspectAgentContainer: async () => ({ Name: agentName, State: { Running: true } }),
      pruneBackups: (...args) => calls.push(args),
    }, ['recoverInterruptedUpdates']);
    assert.equal(await api.recoverInterruptedUpdates(), 1);
    assert.equal(status, 'interrupted');
    assert.deepEqual(calls, []);
  });

  await test('BACKUP-3: Rollback finishes without pruning archives', async () => {
    const rows = [], calls = [];
    const api = load('lib/agent-update.ts', {
      localVersionExists: async () => true, backupMountSource: async () => '/backups', assertRollbackArchiveReadable: async () => {},
      inspectAgentContainer: async () => ({ Name: agentName, State: { Running: false } }),
      removeRollbackHelpers: async () => {}, updateRow: (_id, row) => rows.push(row),
      runDocker: async (args, opts) => { if (args[0] === 'inspect') opts.onStdout('{"Running":false,"ExitCode":0}'); },
      localImageRef: version => version, prepareAgentRebuild: async () => ({}), recreateAgentContainer: async () => {}, waitForGatewayReady: async () => true,
      dockerExecNoFail: async () => 'old', parseOpenClawVersion: text => text, reapplyWhenReady: async () => {},
      ROLLBACK_READY_TIMEOUT_MS: minute, RESTORE_TIMEOUT_MS: minute, shortError: error => error.message,
      pruneBackups: (...args) => calls.push(args),
    }, ['runRollback']);
    await api.runRollback({ id: 1, agent_id: agentId, from_version: 'old', backup_file: archive, status: 'done' },
      { Name: agentName, State: { Running: false } }, rollbackHelperName, 'pending');
    assert.equal(rows.at(-1).status, 'rolled_back');
    assert.deepEqual(calls, []);
  });

  for (const outcome of ['done', 'rebuild failed', 'backup failed', 'cancel unconfirmed', 'helper unconfirmed', 'late unconfirmed', 'prune error']) {
    await test(`BACKUP-3: Recreate archive retention on ${outcome}`, async () => {
      const h = fixture({ running: true });
      const file = `agent-${agentId}-prerecreate-2026-12-13_000000000.tar.gz`;
      const calls = [];
      let helperReads = 0;
      const job = rebuild(h, 'Recreate', {
        startColdBackup: async () => ({ file, helperId: original }),
        waitForColdBackup: async () => {
          if (outcome === 'cancel unconfirmed') throw new Error('Backup timed out');
          return { status: outcome === 'backup failed' ? 'failed' : 'succeeded' };
        },
        cancelColdBackup: async () => { throw new Error('Could not confirm cancellation'); },
        isColdBackupRunning: async () => outcome === 'helper unconfirmed' || (outcome === 'late unconfirmed' && ++helperReads > 2),
        recreateAgentContainer: async () => {
          h.running = false;
          if (outcome === 'rebuild failed' || outcome === 'late unconfirmed') throw new Error('Could not rebuild');
          h.running = true;
        },
        startAndVerifyContainer: async () => { calls.push(['recover']); h.running = true; return { ok: true }; },
        releaseColdBackup: (_id, _helperId, recoverPower) => { if (recoverPower) calls.push(['release']); },
        prunePrerecreateBackups: async (...args) => {
          calls.push(['prune', job.rows.at(-1).status, ...args]);
          if (outcome === 'prune error') throw new Error('Could not prune');
          return [];
        },
        console: { warn: () => {} },
      });
      await job.run();
      const success = outcome === 'done' || outcome === 'prune error';
      assert.equal(job.rows.at(-1).status, success ? 'done' : 'failed');
      if (success || outcome === 'rebuild failed') {
        assert.deepEqual(calls.at(-1), ['prune', success ? 'done' : 'failed', agentId, success ? undefined : file]);
        assert.deepEqual(calls.at(-2), ['release']);
        if (!success) assert.deepEqual(calls[0], ['recover']);
      } else {
        assert.deepEqual(calls, outcome === 'late unconfirmed' ? [['recover'], ['release']] : [['release']]);
      }
    });
  }
}

function loadOperation(busy) {
  return load('lib/agent-operation.ts', {
    require: name => name === '@/lib/agent-busy' ? busy : {
      openDb: () => ({ transaction: fn => ({ immediate: fn }), close() {}, prepare: () => ({ get: () => undefined }) }),
    },
  });
}

await test('A: a stale Docker 404 cannot admit Start over a manual backup claim', async () => {
  const h = fixture({ running: true });
  const operation = loadOperation(loadBusy(h));
  let release;
  h.onInspect = async (_endpoint, _timeout, _signal, snapshot) => {
    if (!release && !snapshot) await new Promise(resolve => { release = resolve; });
  };
  let started = false;
  const start = operation.runAgentOperation(agentId, () => { started = true; });
  const refused = assert.rejects(start, /backup.*running/i);
  await flush();
  assert.ok(release, 'Start captured a Docker 404 before the backup launched');
  await h.backup.startColdBackup(agentId, { kind: 'manual' });
  assert.ok(h.helper.State.Running);
  release();
  await refused;
  assert.equal(started, false);
  assert.equal(await h.backup.cancelColdBackup(agentId), true);
  await operation.runAgentOperation(agentId, () => { started = true; });
  assert.equal(started, true);
});

for (const operation of ['Update', 'Recreate', 'Restore']) {
  await test(`B: ${operation} refuses a same-name replacement after the original is removed`, async () => {
    const h = fixture({ running: true });
    h.clock.setTimeout(() => h.complete(), 1_000);
    h.onCommand = async args => {
      if (args[0] !== 'rm' || args.at(-1) !== original) return false;
      h.setHelper({ id: replacement });
      return true;
    };
    const job = operation === 'Restore' ? restore(h) : rebuild(h, operation);
    await h.drive(job.run());
    assert.equal(job.rows.at(-1).status, 'failed');
    assert.match(job.rows.at(-1).error, /confirm the backup helper is gone/i);
    assert.ok(!h.events.some(event => ['rebuild', 'extract-create', 'agent-start'].includes(event[0])));
    assert.equal(h.helper.Id, replacement);
    assert.equal(h.running, false);
  });
}

await test('B: Restore rechecks the helper name immediately before restarting', async () => {
  const h = fixture({ running: true });
  h.clock.setTimeout(() => h.complete(), 1_000);
  let failed;
  const job = restore(h, {
    updateRestoreRow(_id, row) {
      if (row.phase === 'awaiting_ready') h.setHelper({ id: replacement });
      if (row.status) failed = row;
    },
  });
  await h.drive(job.run());
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /confirm the backup helper is gone before restarting/i);
  assert.ok(h.events.some(event => event[0] === 'extract-start'));
  assert.ok(!h.events.some(event => event[0] === 'agent-start'));
  assert.equal(h.helper.Id, replacement);
});

for (const outcome of ['absent', 'unknown', 'present', 'retry run']) await test(`R3.2: rebuild retries an unknown post-removal read (${outcome})`, async () => {
  const h = fixture();
  const calls = [];
  let probes = 0;
  let checkedAt;
  h.onInspect = async () => {
    const removals = calls.filter(args => args[0] === 'rm').length;
    if (removals < (outcome === 'retry run' ? 2 : 1)) return;
    if (++probes === 1 && outcome === 'present') h.setHelper({ id: replacement });
    if (probes === 1 || outcome === 'unknown') throw new Error('Docker did not answer the helper name probe');
  };
  const deps = {
    ...h.backup, KEEP_ENV_PREFIXES: [], KEEP_LABEL_PREFIXES: [], agentPortsHostIp: () => undefined,
    portArgsFromBindings: () => [], assertPortArgsHostIps() {}, rebuildLimitArgs: () => [],
    getMountFlags: () => [], hostPortsFromArgs: () => [], getHostPortHolders: async () => new Map(),
    inspectImageId: async () => 'image-id', imageForRecreateRetry: async () => 'image-id', redactGatewayToken: text => text,
    runDocker: async args => {
      calls.push(Array.from(args));
      if (args[0] !== 'run') return;
      if (outcome === 'retry run' && !args.includes('--pull=never')) throw new Error('first run failed');
      checkedAt = h.now();
    },
  };
  const api = load('lib/agent-recreate.ts', deps, ['rebuildPortArgs', 'planRebuild', 'checkRebuildPorts', 'recreateAgentContainer']);
  const result = h.drive(api.recreateAgentContainer(agentId, h.inspectAgent(), 'image', { backupHelperId: original }));
  if (outcome === 'present') {
    await assert.rejects(result, /confirm the backup helper is gone/i);
    assert.deepEqual(calls.map(args => args[0]), ['rm']);
    assert.equal(h.helper.Id, replacement);
  } else {
    await result;
    assert.equal(checkedAt, outcome === 'unknown' ? 2 * minute : 1_000);
  }
  assert.ok(probes > 1, 'rebuild must retry before using the result');
});

for (const [operation, phase] of [
  ['Update', 'backed up'], ['Recreate', 'backed up'],
  ['Restore', 'backed up'], ['Restore', 'extraction helper created'], ['Restore', 'awaiting_ready'],
]) await test(`R3.3: ${operation} retries an unknown helper read after ${phase}`, async () => {
  const h = fixture({ running: true });
  h.clock.setTimeout(() => h.complete(), 1_000);
  let failNext = false;
  let failedReads = 0;
  h.onInspect = async () => {
    if (!failNext) return;
    failNext = false;
    failedReads++;
    throw new Error('transient helper read failure');
  };
  const overrides = {};
  if (phase === 'backed up') {
    overrides.waitForColdBackup = async (...args) => {
      const state = await h.backup.waitForColdBackup(...args);
      failNext = true;
      return state;
    };
  }
  if (phase === 'extraction helper created') overrides.onExtractCreated = () => { failNext = true; };
  if (phase === 'awaiting_ready') overrides.onRow = row => { if (row.phase === phase) failNext = true; };
  const job = operation === 'Restore' ? restore(h, overrides) : rebuild(h, operation, overrides);
  await h.drive(job.run());
  assert.equal(failedReads, 1);
  assert.equal(job.rows.at(-1).status, 'done');
});

for (const { phase, log, legacy, limit, reason } of [
  { phase: 'measuring', log: '', limit: 30, reason: /no progress for 30 minutes/ },
  { phase: 'archiving', log: 'REV4A total 1048576', limit: 10, reason: /no progress for 10 minutes/ },
  { phase: 'legacy', log: 'REV4A total 1048576', legacy: true, limit: 360, reason: /did not finish within 6 hours/ },
]) {
  await test(`C: the manual ${phase} deadline cancels the helper and restores power`, async () => {
    const h = fixture();
    h.setHelper({ kind: 'manual', legacy });
    h.log = log;
    await h.backup.reconcileColdBackups();
    await h.advance(limit * minute - 1);
    assert.ok(h.helper?.State.Running);
    assert.equal(h.running, false);
    await h.advance(limit * minute + 10_000);
    assert.equal(h.helper, undefined);
    assert.equal(h.running, true);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
    assert.ok(h.warnings.some(warning => reason.test(warning) && /start the agent from its panel/i.test(warning)));
  });
}

await test('C: an expired manual backup retries unconfirmed removal without another stall window', async () => {
  const h = fixture();
  h.setHelper({ kind: 'manual' });
  h.log = 'REV4A total 1048576';
  let removals = 0;
  h.onCommand = async args => {
    if (args[0] === 'rm' && ++removals === 1) throw new Error('docker rm timed out');
    return false;
  };
  await h.backup.reconcileColdBackups();
  await h.advance(11 * minute);
  assert.equal(h.running, false, 'unconfirmed removal keeps the agent stopped');
  await h.advance(12 * minute);
  assert.equal(removals, 2);
  assert.equal(h.helper, undefined);
  assert.equal(h.running, true);
});

await test('D: a stop that commits after the settle window keeps recovery reserved until the agent comes back', async () => {
  const h = fixture({ running: true });
  h.onCommand = async args => {
    if (args[0] === 'stop') {
      h.clock.setTimeout(() => { h.running = false; }, 90_000);
      throw new Error('docker stop timed out');
    }
    if (args[0] === 'kill') throw new Error('Docker restarting');
    return false;
  };
  const launching = h.backup.startColdBackup(agentId, { kind: 'manual' });
  const response = assert.rejects(launching, /Docker restarting/);
  await h.advance(70_000);
  assert.ok(h.records.has(recordFile), 'an apparent running state cannot clear the restart intent');
  assert.equal(await h.backup.isColdBackupRunning(agentId), true);
  await h.advance(110_000);
  await response;
  assert.equal(h.running, true);
  assert.equal(h.records.size, 0);
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
});

await test('E: startup retries helper discovery past two minutes and recovers records during the listing outage', async () => {
  const h = fixture();
  h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate }));
  const listingTimes = [];
  h.onList = async () => {
    listingTimes.push(h.now());
    if (h.now() < 15 * minute) throw new Error('Docker listing unavailable');
  };
  const reconciliation = h.backup.reconcileColdBackups();
  void reconciliation.catch(() => {});
  await h.advance(2 * minute);
  assert.equal(h.running, true, 'record recovery must proceed even when listing helpers fails');
  assert.equal(h.records.size, 0);
  h.running = false;
  h.setHelper({ id: replacement, reading: false });
  h.complete();
  await h.advance(20 * minute);
  await reconciliation;
  assert.equal(h.running, true);
  assert.equal(h.helper, undefined);
  assert.ok(listingTimes.at(-1) >= 15 * minute);
  const gaps = listingTimes.slice(1).map((time, index) => time - listingTimes[index]);
  assert.equal(Math.max(...gaps), 5 * minute);
});

await test('F: GET identifies the helper and DELETE rejects a stale selection without touching its replacement', async () => {
  const h = fixture();
  h.setHelper({ kind: 'manual' });
  const route = backupRoute(h);
  const ctx = { params: Promise.resolve({ id: agentId }) };
  const status = await route.GET({}, ctx);
  assert.equal(status.body.backup.helperId, original);
  h.setHelper({ id: replacement });
  for (const helperId of [status.body.backup.helperId, '']) {
    const stale = await route.DELETE({ nextUrl: new URL(`http://localhost/?helperId=${helperId}`) }, ctx);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'The backup changed; reload the page');
  }
  assert.equal(h.helper.Id, replacement);
  assert.ok(!h.events.some(event => event[0] === 'rm'));
  assert.equal((await route.DELETE({ nextUrl: new URL('http://localhost') }, ctx)).status, 200);
  assert.match(source('app/agents/PageClient.tsx'), /helperId=\$\{encodeURIComponent\(backup\.helperId\)\}/);
});

await test('G: Cancel joining a GET finalization returns 502 with restart guidance', async () => {
  const h = fixture();
  h.setHelper({ reading: false });
  h.complete();
  const route = backupRoute(h);
  const ctx = { params: Promise.resolve({ id: agentId }) };
  let release;
  h.onCommand = async args => {
    if (args[0] !== 'start') return false;
    await new Promise(resolve => { release = resolve; });
    throw new Error('Docker start refused');
  };
  const get = route.GET({}, ctx);
  await flush();
  assert.ok(release, 'GET must have begun power recovery');
  const cancel = route.DELETE({ nextUrl: new URL(`http://localhost/?helperId=${original}`) }, ctx);
  await flush();
  release();
  const [status, response] = await Promise.all([get, cancel]);
  assert.equal(status.body.backup.status, 'failed');
  assert.equal(response.status, 502);
  assert.match(response.body.error, /did not restart.*start the agent from its panel/i);
});

await test('H: startup quarantines an empty restart record and releases admission without starting', async () => {
  const h = fixture();
  h.records.set(recordFile, '');
  await h.backup.reconcileColdBackups();
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  assert.equal(h.running, false);
  assert.ok(h.records.has(`${recordFile}.corrupt-${initialDate}`));
  assert.ok(h.warnings.some(warning => /power state unknown.*start the agent from its panel/i.test(warning)));
});

await test('H/J: restart records are flushed before rename and identify the helper and creation time', async () => {
  const h = fixture();
  h.setHelper();
  let contentsAtRemoval;
  h.onCommand = async args => {
    if (args[0] === 'rm') contentsAtRemoval = h.records.get(recordFile);
    return false;
  };
  assert.equal(await h.backup.cancelColdBackup(agentId), true);
  assert.ok(contentsAtRemoval, 'the restart record must exist before removal');
  const record = JSON.parse(contentsAtRemoval);
  assert.equal(record.helperId, original);
  assert.equal(record.createdAt, initialDate);
  const write = h.events.findIndex(event => event[0] === 'record-write' && event[1] === true);
  const rename = h.events.findIndex(event => event[0] === 'record-rename');
  assert.ok(write >= 0 && write < rename, 'flush the record file before renaming it');
});

await test('I: ENOSPC still permits confirmed removal, partial cleanup and power recovery', async () => {
  const h = fixture();
  h.setHelper();
  h.onWriteRecord = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  assert.equal(await h.backup.cancelColdBackup(agentId), true);
  assert.equal(h.running, true);
  assert.equal(h.helper, undefined);
  assert.ok(h.events.some(event => event[0] === 'unlink'));
  assert.ok(h.warnings.some(warning => /could not save the restart record: ENOSPC/.test(warning)));
});

await test('J: startup discards expired and missing-agent records without issuing Start', async () => {
  for (const expired of [true, false]) {
    const h = fixture();
    h.agentExists = expired;
    h.records.set(recordFile, JSON.stringify({
      agentId, helperId: original, containerId, createdAt: initialDate - (expired ? 8 * 24 * 60 * minute : 0),
    }));
    await h.backup.reconcileColdBackups();
    await h.advance(1_000);
    assert.ok(!h.events.some(event => event[0] === 'start'));
    assert.equal(h.records.size, 0);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
    assert.ok(h.warnings.some(warning => /discarded a restart record/.test(warning)));
  }
});

await test('J: deleting the agent also deletes its restart record', async () => {
  const h = fixture();
  h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate }));
  class Response {
    static json(body, { status = 200 } = {}) { return { status, body }; }
  }
  const route = load('app/api/agents/[id]/route.ts', {
    ...h.clock, clearTimeout() {}, process: { env: {} },
    require: name => ({
      'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
      '@/lib/container': { isValidAgentId: () => true, resolveAgentedContainer: () => agentName },
      '@/lib/agent-busy': { agentBusyReason: async () => null },
      '@/lib/agent-operation': { runAgentOperation: async (_id, operation) => operation() },
      '@/lib/agent-read-cache': { invalidateAgentReads() {} },
      '@/lib/rev4a-settings': { forgetAgentPin() {} },
      '@/lib/credentials/assignments': { deleteAssignmentsForAgent: () => 0 },
      child_process: { execFile: (_command, args, _options, callback) => {
        // The route removes through the async Docker CLI; map it onto the socket stub's paths.
        const url = args[0] === 'rm' ? `/containers/${args[2]}?force=true` : `/volumes/${args[1] === 'rm' ? args[2] : args[1]}`;
        Promise.resolve().then(() => (async () => {})('DELETE', url)).then(() => callback(null, '', ''), error => callback(error, '', ''));
        return { killed: false };
      } }, '@/lib/cold-backup': h.backup,
      '@/lib/caddy': { removeAgentDomainPublicPorts: async () => {} },
      '@/lib/backups-volume': { deleteAgentBackups: async () => [] },
    })[name] ?? {},
  });
  const response = await route.DELETE({}, { params: Promise.resolve({ id: agentId }) });
  assert.equal(response.status, 200);
  assert.equal(h.records.size, 0);
});

for (const sourceOfFailure of ['inspect', 'logs']) {
  await test(`K: a full stall window of failed Docker ${sourceOfFailure} reads reports an outage`, async () => {
    const h = fixture();
    h.setHelper();
    h.log = 'REV4A total 1048576';
    const unavailable = () => { throw new Error('Docker unavailable'); };
    h.clock.setTimeout(() => {
      if (sourceOfFailure === 'inspect') h.onInspect = unavailable;
      else h.onLogs = unavailable;
    }, 1_000);
    const wait = h.backup.waitForColdBackup(agentId, { expectedHelperId: original });
    await assert.rejects(h.drive(wait), /Docker did not answer for 10 minutes/);
  });
}

for (const operation of ['Update', 'Recreate', 'Restore']) {
  await test(`L: ${operation} bounds agent inspections while the job owns the agent`, async () => {
    const h = fixture({ running: true });
    h.clock.setTimeout(() => h.complete(), 1_000);
    const inspections = [];
    const deps = { inspectAgentContainer: async (_id, signal) => { inspections.push(signal); return h.inspectAgent(); } };
    const job = operation === 'Restore' ? restore(h, deps) : rebuild(h, operation, deps);
    await h.drive(job.run());
    assert.ok(inspections.length);
    assert.ok(inspections.every(signal => signal instanceof AbortSignal), 'every claimed agent read must carry a deadline');
    assert.equal(job.rows.at(-1).status, 'done');
  });
}

await test('M: release and architecture docs explain record paths and the 1.42.0 rollback boundary', () => {
  assert.match(source('docs/ARCHITECTURE.md'), /<data>\/backups\/\.rev4a-cold-restart-<agentId>/);
  const notes = source('docs/REV4A.md').split('## Unreleased')[1].split('\n## 1.42.0')[0]; // every note newer than 1.42.0, released or not
  assert.match(notes, /Finish pending backups and agent power recovery before downgrading/);
  assert.match(notes, /1\.42\.0 ignores pending restart records/);
  assert.match(notes, /true previous power state/);
});

await test('5a/I5: Restore waits for a progressing 10 GiB safety backup past 30 minutes', async () => {
  const h = fixture({ running: true });
  slowVolume(h);
  const job = restore(h);
  await h.drive(job.run());
  assert.equal(job.rows.at(-1).status, 'done');
  assert.ok(h.events.some(event => event[0] === 'extract-start'));
  assert.ok(h.now() >= 42 * minute);
});

await test('5b/I1/I3: Restore stall cancels its helper and cleans the partial before restart', async () => {
  const h = fixture({ running: true });
  const job = restore(h);
  await h.drive(job.run());
  assert.equal(job.rows.at(-1).status, 'failed');
  assert.match(job.rows.at(-1).error, /no progress for 30 minutes/);
  const order = h.events.map(event => event[0]);
  assert.ok(order.indexOf('rm') < order.indexOf('unlink') && order.indexOf('unlink') < order.indexOf('agent-start'));
  assert.equal(h.running, true);
  assert.ok(!order.includes('extract-start'));
});

await test('5c/I1: Restore leaves the agent stopped with guidance after unconfirmed cleanup', async () => {
  const h = fixture({ running: true });
  const job = restore(h, {
    waitForColdBackup: async () => { throw new Error('backup stalled'); },
    cancelColdBackup: async () => { throw new Error('Docker removal timed out'); },
    isColdBackupRunning: async () => { throw new Error('Docker inspection timed out'); },
  });
  await job.run();
  assert.equal(h.running, false);
  assert.match(job.rows.at(-1).error, /cleanup failed.*start the agent from its panel/i);
});

await test('6a/I4: the outer deadline wins even while the finishing agent lookup is stuck', async () => {
  const h = fixture();
  h.setHelper({ reading: false });
  h.complete();
  const raf = setTimeout(() => {}, 1_000); // Keep the process alive for the real abort signal.
  h.onInspectAgent = async () => new Promise(() => {});
  try {
    const api = h.backup;
    const result = await Promise.race([
      api.waitForColdBackup(agentId, { timeoutMs: 25 }).then(() => 'success', error => error.message),
      new Promise(resolve => setTimeout(() => resolve('test deadline exceeded'), 150)),
    ]);
    assert.match(result, /did not finish within/);
  } finally { clearTimeout(raf); }
});

await test('6b/I4: startup helper enumeration is timed, retries, and is launched in the background', async () => {
  const h = fixture();
  let reads = 0;
  h.onList = async (ms, signal) => {
    assert.ok(ms > 0 && ms <= 5_000 && signal);
    if (++reads === 1) throw new Error('Docker restarting');
  };
  await h.drive(h.backup.reconcileColdBackups());
  assert.equal(reads, 2);
  assert.doesNotMatch(source('instrumentation.ts'), /await reconcileColdBackups\s*\(/);
});

await test('7/I3: another server restart during an owner backup preserves the true prior power state', async () => {
  const h = fixture({ running: true });
  const job = await h.backup.startColdBackup(agentId, { kind: 'preupdate', leaveStopped: true });
  assert.equal(h.helper.Config.Labels['rev4a.backup.prev-state'], 'running');
  assert.equal(h.helper.Config.Labels['rev4a.backup.leave-stopped'], 'true');
  await h.reload().reconcileColdBackups();
  await flush();
  h.complete();
  await h.reload().reconcileColdBackups();
  await flush();
  assert.equal(h.running, true);
  assert.ok(h.archives.has(job.file));
});

await test('7b/I3: restart after Docker removal resumes a durable restart before the claim clears', async () => {
  const h = fixture();
  h.setHelper();
  let removing;
  h.onCommand = async args => {
    if (args[0] !== 'rm') return false;
    h.dropHelper();
    await new Promise(resolve => { removing = resolve; });
    return true;
  };
  void h.backup.cancelColdBackup(agentId).catch(() => {});
  await flush();
  assert.ok(removing);
  assert.equal(h.helper, undefined);
  await h.reload().reconcileColdBackups();
  await flush();
  assert.equal(h.running, true);
  assert.equal(h.records.size, 0);
});

await test('8/I1/I2: a waiter bound to an original helper refuses the same-name replacement', async () => {
  const h = fixture({ startedRunning: false });
  h.setHelper();
  h.clock.setTimeout(() => {
    h.setHelper({ id: replacement, previous: 'stopped' });
    h.complete();
  }, 1_000);
  const wait = h.backup.waitForColdBackup(agentId, { expectedHelperId: original, pollMs: 2_000, timeoutMs: 10_000 });
  await assert.rejects(h.drive(wait), /backup job disappeared/);
  assert.equal(h.helper.Id, replacement);
  assert.ok(!h.events.some(event => event[0] === 'rm'));
});

await test('8b/I2: startup reconciliation keeps the identity from its Docker listing', async () => {
  const h = fixture({ running: true });
  h.setHelper({ legacy: true });
  h.onList = async () => { h.setHelper({ id: replacement, legacy: true }); };
  await h.backup.reconcileColdBackups();
  await flush();
  assert.equal(h.helper?.Id, replacement);
  assert.ok(!h.events.some(event => event[0] === 'rm'));
});

await test('9/I1/I4: Cancel keeps the agent busy after removal and releases it after cleanup', async () => {
  const h = fixture();
  h.setHelper();
  let busy;
  h.onUnlink = () => { busy = h.backup.isColdBackupRunning(agentId); };
  assert.equal(await h.backup.cancelColdBackup(agentId), true);
  assert.equal(await busy, true);
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  const order = h.events.map(event => event[0]);
  assert.ok(order.indexOf('rm') < order.indexOf('unlink') && order.indexOf('unlink') < order.indexOf('agent-start'));
});

await test('10: API and release notes explain final archives, 502, legacy repair and Restore progress', () => {
  const cancel = source('docs/dev/API-REFERENCE.md').split('### `DELETE /api/agents/[id]/cold-backup`')[1].split('---')[0];
  assert.doesNotMatch(cancel, /job leaves no finished archive/);
  assert.match(cancel, /rename[\s\S]{0,160}finished archive|finished archive[\s\S]{0,160}rename/i);
  const notes = source('docs/REV4A.md').split('## Unreleased')[1].split('\n## 1.42.0')[0]; // every note newer than 1.42.0, released or not
  assert.match(notes, /502/);
  assert.match(notes, /pre-update or pre-recreate backup that hit the 30-minute limit in 1.42.0/);
  assert.match(notes, /already restarted/);
  assert.match(notes, /Restore[\s\S]{0,120}progress/);
});

if (!base) {
  await test('Cancel returns 502 with restart guidance when Docker cannot confirm helper removal', async () => {
    const h = fixture();
    h.setHelper();
    h.onCommand = async args => { if (args[0] === 'rm') throw new Error('docker rm timed out'); return false; };
    h.onInspect = async endpoint => { if (endpoint.includes(original)) throw new Error('Docker unavailable'); };
    class Response {
      static json(body, { status = 200 } = {}) { return { status, body }; }
    }
    const route = load('app/api/agents/[id]/cold-backup/route.ts', {
      ...h.backup, NextResponse: Response, requireAuthJWT: async () => null,
      require: name => ({
        'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
        '@/lib/container': { isValidAgentId: () => true }, '@/lib/cold-backup': h.backup,
      })[name] ?? {},
    });
    const result = await h.drive(route.DELETE({}, { params: Promise.resolve({ id: agentId }) }));
    assert.equal(result.status, 502);
    assert.match(result.body.error, /confirm removal.*start the agent from its panel/i);
    assert.equal(h.running, false);
    assert.equal(h.helper.Id, original);
  });

  await test('Startup recovery holds admission across the asynchronous agent start', async () => {
    const h = fixture();
    let release;
    const recover = h.backup.withColdBackupRestart(agentId, containerId, async () => {
      await new Promise(resolve => { release = resolve; });
      await h.startAgent();
    });
    await flush();
    assert.equal(await h.backup.isColdBackupRunning(agentId), true);
    await assert.rejects(h.backup.startColdBackup(agentId, { kind: 'manual' }), /backup.*already running/);
    release();
    await recover;
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  });

  await test('A startup restart without a surviving helper remains reserved after another Rev4a restart', async () => {
    const h = fixture();
    const recovering = h.backup.withColdBackupRestart(agentId, containerId, () => new Promise(() => {}));
    void recovering.catch(() => {});
    await flush();
    assert.equal(h.records.size, 1);
    h.reload();
    await h.backup.reconcileColdBackups();
    await h.advance(60_000);
    assert.equal(await h.backup.isColdBackupRunning(agentId), true);
    assert.equal(h.running, false);
    h.clock.setTimeout(() => { void h.startAgent(); }, 20_000);
    await h.advance(130_000);
    assert.equal(h.running, true);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
    assert.equal(await h.backup.coldBackupStatus(agentId), null);
  });

  await test('Startup recovers an already stopped agent when its helper was only created', async () => {
    const h = fixture();
    const helper = h.setHelper({ reading: false });
    helper.State.Status = 'created';
    await h.backup.reconcileColdBackups();
    await h.advance(30_000);
    assert.equal(h.running, true);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  });

  await test('Launch failure waits out a timed-out stop and kill before restoring previous power', async () => {
    const h = fixture({ running: true });
    h.onCommand = async args => {
      if (args[0] === 'stop') throw new Error('docker stop timed out');
      if (args[0] === 'kill') {
        h.clock.setTimeout(() => { h.running = false; }, 25_000);
        throw new Error('docker kill timed out');
      }
      return false;
    };
    const launch = h.backup.startColdBackup(agentId, { kind: 'manual' });
    await assert.rejects(h.drive(launch), /docker kill timed out/);
    assert.equal(h.running, true);
    assert.equal(h.helper, undefined);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  });

  await test('Cancel holds admission until a timed-out Docker start settles', async () => {
    const h = fixture();
    h.setHelper();
    h.onCommand = async args => {
      if (args[0] !== 'start') return false;
      h.clock.setTimeout(() => { void h.startAgent(); }, 25_000);
      h.pendingAgentStart = new Promise(resolve => h.clock.setTimeout(resolve, 60_001));
      throw new Error('docker start timed out');
    };
    const cancel = h.backup.cancelColdBackup(agentId, original);
    await h.advance(30_000);
    assert.equal(h.running, true);
    assert.equal(await h.backup.isColdBackupRunning(agentId), true);
    assert.equal(await h.drive(cancel), true);
    assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  });

  await test('Startup times out the stalled safety backup of an interrupted Restore', async () => {
    const h = fixture();
    const helper = h.setHelper();
    helper.Config.Labels['rev4a.backup.kind'] = 'manual';
    helper.Config.Labels['rev4a.backup.leave-stopped'] = 'true';
    h.log = 'REV4A total 10737418240\nREV4A verify 2000';
    await h.backup.reconcileColdBackups();
    await h.advance(11 * minute);
    assert.equal(h.running, true);
    assert.equal(h.helper, undefined);
    assert.ok(h.warnings.some(warning => /no progress for 10 minutes/.test(warning)));
  });

  for (const operation of ['Update', 'Recreate']) await test(`I5: ${operation} finishes after a progressing 10 GiB backup`, async () => {
    const h = fixture({ running: true });
    slowVolume(h);
    const job = rebuild(h, operation);
    await h.drive(job.run());
    assert.equal(job.rows.at(-1).status, 'done');
    assert.ok(h.events.some(event => event[0] === 'rebuild'));
    assert.equal(h.running, true);
    assert.ok(h.now() >= 42 * minute);
  });
}

await test('R3.1: five minutes of successful running reads clear an unconfirmed stop', async () => {
  const h = fixture({ running: true });
  h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate, stopUnconfirmed: true }));
  await h.backup.reconcileColdBackups();
  h.clock.setTimeout(() => { h.onReadPower = () => { throw new Error('power inspect failed'); }; }, 4 * minute);
  h.clock.setTimeout(() => { h.onReadPower = null; }, 4.5 * minute);
  await h.advance(9 * minute);
  assert.ok(h.records.has(recordFile), 'a failed read resets the five-minute window');
  assert.equal(await h.backup.isColdBackupRunning(agentId), true);
  await h.advance(10.5 * minute);
  assert.equal(h.records.size, 0);
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  assert.ok(h.warnings.some(warning => /cleared an unconfirmed stop/.test(warning)));
  assert.equal(h.running, true);
  assert.ok(!h.events.some(event => event[0] === 'agent-start'));
});

for (const mode of ['startup', 'late create']) await test(`R3.1: ${mode} removes an inert helper without a restart record`, async () => {
  const h = fixture({ running: true });
  const create = () => {
    const helper = h.setHelper({ reading: false });
    helper.State.Status = 'created';
    helper.Config.Labels['rev4a.backup.launch'] = 'launch-id';
    helper.Config.Labels['rev4a.backup.agent-container'] = containerId;
  };
  if (mode === 'startup') {
    create();
    await h.backup.reconcileColdBackups();
  } else {
    h.onCommand = async args => {
      if (args[0] !== 'create') return false;
      h.clock.setTimeout(create, 5_000);
      throw new Error('docker create timed out');
    };
    await assert.rejects(h.backup.startColdBackup(agentId, { kind: 'manual' }), /create timed out/);
  }
  await h.advance(45_000);
  assert.equal(h.helper, undefined);
  assert.deepEqual(h.events.filter(event => event[0] === 'rm'), [['rm', '-f', original]]);
  assert.ok(!h.events.some(event => ['record-write', 'stop', 'agent-start'].includes(event[0])));
  assert.equal(h.records.size, 0);
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  assert.equal(h.running, true);
});

await test('R3.4: token rotation holds lifecycle admission through its asynchronous restart', async () => {
  const h = fixture({ running: true });
  const busy = loadBusy(h);
  const operation = loadOperation(busy);
  let release;
  let restart;
  const route = load('app/api/agents/token/route.ts', {
    require: name => ({
      'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
      '@/lib/rev4a-auth': { requireAuthJWT: async () => null }, '@/lib/agent-busy': busy, '@/lib/agent-operation': operation,
      '@/lib/rev4a-paths': { AGENTS_TOKEN_FILE: '/fixture/token' }, path, // secret-ok: mock file path
      '@/lib/agent-token-lock': { acquireTokenLock: async () => () => {} },
      '@/lib/redact-secret': { redactedMessage: error => error.message },
      '@/lib/agent-token': {
        isValidAgentsToken: () => true,
        writeTokenToContainer: () => new Promise(resolve => { release = resolve; }),
        restartArgv: name => ['restart', name],
      },
      fs: { mkdirSync() {}, writeFileSync() {}, chmodSync() {} },
      util: { promisify: () => async (_cmd, argv) => argv[0] === 'ps'
        ? { stdout: `${agentName}\t${agentId}\trunning` } : new Promise(resolve => { restart = resolve; }) },
    })[name] ?? {},
  });
  const put = route.PUT({ json: async () => ({ token: 'fixture' }) });
  await flush();
  assert.equal(typeof release, 'function');
  await assert.rejects(h.backup.startColdBackup(agentId, { kind: 'manual' }), /lifecycle operation/i);
  release();
  await flush();
  assert.equal(typeof restart, 'function');
  assert.match(await busy.agentBusyReason(agentId), /lifecycle operation/i);
  restart();
  assert.equal((await put).body.containersUpdated, 1);
  assert.equal(await busy.agentBusyReason(agentId), null);
});

await test('R3.4: interrupted Edit cannot restart while a cold backup owns the agent', async () => {
  const h = fixture();
  h.setHelper();
  const edit = load('lib/agent-edit.ts', {
    console: { warn: warning => h.warnings.push(warning) },
    activeEditAgentIds: () => new Set([agentId]), markInterruptedEdits: () => 1, latestEdit: () => ({ was_running: null }),
    inspectAgentContainer: async () => h.inspectAgent(), isAgentPoweredOn: container => container.State?.Running === true,
    require: name => name === '@/lib/agent-operation' ? loadOperation(loadBusy(h)) : { editRecoveryBlockReason: async () => null },
    startAndVerifyContainer: () => h.startAgent(),
  }, ['recoverInterruptedEdits']);
  assert.equal(await edit.recoverInterruptedEdits(), 1);
  assert.equal(h.running, false);
  assert.ok(h.warnings.some(warning => /backup.*running/.test(warning)));
});

for (const operation of ['Update', 'Recreate']) await test(`R3.6: interrupted ${operation} with a null backup file adopts its own legacy helper`, async () => {
  const h = fixture();
  const kind = operation === 'Update' ? 'preupdate' : 'prerecreate';
  const helper = h.setHelper({ kind, previous: 'stopped', legacy: true });
  helper.Config.Labels['rev4a.backup.started-at'] = String(initialDate + 1);
  const job = { backup_file: null, started_at: initialDate, was_running: 1 };
  const { startAndVerifyContainerAfterBackup } = recovery(h);
  const deps = {
    ...h.clock,
    activeUpdateRows: () => [{ id: 1, agentId, status: 'backing_up' }],
    latestUpdate: () => job, markInterruptedUpdates: () => 1,
    inspectAgentContainer: async () => h.inspectAgent(),
    startAndVerifyContainer: startAndVerifyContainerAfterBackup,
    activeRecreateAgentIds: () => new Set([agentId]), latestRecreate: () => job, markInterruptedRecreates: () => 1,
    inspectAgentForRecovery: async () => h.inspectAgent(),
    startAndVerifyContainerAfterBackup,
    COLD_BACKUP_START_GUIDANCE: h.backup.COLD_BACKUP_START_GUIDANCE ?? '',
    shortError: error => error.message, console: { warn: warning => h.warnings.push(warning) },
  };
  for (const candidate of [{ kind: 'manual', startedAtMs: initialDate }, { kind, startedAtMs: initialDate + 1 }]) {
    await assert.rejects(h.backup.recoverColdBackup(agentId, null, candidate), /different backup/);
    assert.equal(h.helper.Id, original);
  }
  if (operation === 'Update') {
    const api = load('lib/agent-update.ts', deps, ['recoverInterruptedUpdates']);
    await api.recoverInterruptedUpdates();
  } else {
    const api = load('lib/agent-recreate.ts', deps, ['recoverInterruptedRecreates', 'finishInterruptedRecreate']);
    await api.recoverInterruptedRecreates();
  }
  h.clock.setTimeout(() => h.complete(), 1_000);
  await h.advance(15_000);
  assert.equal(h.running, true, h.warnings.join('\n'));
  assert.ok(h.archives.has(archive));
});

for (const code of ['EACCES', 'EIO']) await test(`R3.7: startup quarantines an unreadable restart record (${code})`, async () => {
  const h = fixture();
  h.records.set(recordFile, JSON.stringify({ agentId, helperId: original, containerId, createdAt: initialDate }));
  h.onReadRecord = () => { throw Object.assign(new Error(code), { code }); };
  await h.backup.reconcileColdBackups();
  assert.ok(h.records.has(`${recordFile}.corrupt-${initialDate}`));
  assert.ok(h.warnings.some(warning => warning.includes(code)));
  assert.equal(await h.backup.isColdBackupRunning(agentId), false);
  assert.equal(h.running, false);
});

await test('R3.8: docs describe late power commands and manual Docker outage cancellation', () => {
  const architecture = source('docs/ARCHITECTURE.md');
  assert.match(architecture, /power commands and inspections use the immutable container ID/);
  assert.match(architecture, /lifecycle claim beyond its soft timeout/);
  assert.match(architecture, /replacement `docker run`\s+calls wait up to the 20-minute claim limit/);
  const notes = source('docs/REV4A.md').split('## Unreleased')[1].split('\n## 1.42.0')[0]; // every note newer than 1.42.0, released or not
  assert.match(notes, /pending Start blocks new backups/);
  assert.match(notes, /rebuilds wait for a pending Stop/);
  assert.match(notes, /Manual backups are cancelled after a full stall window with no answer from Docker/);
});

await test('R4.1: a Recreate is admitted through the real busy guard (it must not refuse its own claim)', async () => {
  const h = fixture({ running: true });
  const busy = loadBusy(h);
  class RecreateRefusedError extends Error {}
  let inserted = 0;
  const api = load('lib/agent-recreate.ts', {
    isValidAgentId: () => true, running: new Set(), RecreateRefusedError,
    agentBusyReason: busy.agentBusyReason,
    inspectAgentContainer: async () => h.inspectAgent(), resolveRecreateImage: async () => 'image',
    insertRecreate: () => { inserted++; return 1; }, runRecreate: async () => {},
    // A running agent has no hold: rollbackHoldReason answers null for it.
    require: name => name === '@/lib/agent-update' ? { rollbackHoldReason: async () => null } : {},
  }, ['startAgentRecreate']);
  assert.equal(await api.startAgentRecreate(agentId), 1);
  assert.equal(inserted, 1);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
