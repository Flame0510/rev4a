#!/usr/bin/env node
/** Cold backup progress and lifecycle recovery with a fake clock and Docker. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const minute = 60_000;
const limits = { stallMs: 10 * minute, timeoutMs: 360 * minute, pollMs: minute };
const agentId = 'agent_fixture';
const name = 'rev4a-backup-agent_fixture';
const backupId = 'backup-container-id';
const file = 'agent-agent_fixture-preupdate-2026.10.10-2026-12-10_000000001.tar.gz';
const done = (log = '') => ({ log: `${log}\nREV4A done 2100`, running: false });
const progress = (value) => `tar: REV4A progress ${value}`;
const verify = (value) => `tar: REV4A verify ${value}`;

function load(filePath, globals, functions) {
  const file = fs.readFileSync(new URL(`../${filePath}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(filePath, file, ts.ScriptTarget.Latest, true);
  const source = functions ? ast.statements
    .filter((node) => ts.isFunctionDeclaration(node) && functions.includes(node.name?.text))
    .map((node) => node.getText(ast)).join('\n') + `\nObject.assign(exports, {${functions.join(',')}});` : file;
  const exports = {};
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, { exports, console, AbortSignal, require: () => ({}), ...globals });
  return exports;
}

function harness(sample, { legacy = false, removal = 'normal', agentRunning = false, previousState = 'stopped', partial = 'removed' } = {}) {
  let now = 0;
  let removed = false;
  let removalRequested = false;
  let pollingAfterRemoval = 0;
  const records = new Map();
  const missingFile = () => Object.assign(new Error('missing file'), { code: 'ENOENT' });
  const events = [];
  const warnings = [];
  const getState = () => {
    const observation = sample(now / minute);
    return typeof observation === 'string' ? { log: observation, running: true } : observation;
  };
  const missing = () => new Error('Docker error 404: no such container');
  const backup = load('lib/cold-backup.ts', {
    performance: { now: () => now },
    setTimeout: (callback, delay) => {
      if (delay === 3_000) return; // Background watcher, separate from the lifecycle wait under test.
      now += delay;
      callback();
    },
    console: { warn: (warning) => warnings.push(warning) },
    require: (specifier) => ({
      'node:crypto': { randomUUID },
      'node:path': path,
      'node:fs': {
        readFileSync: (file) => { if (!records.has(file)) throw missingFile(); return records.get(file); },
        writeFileSync: (file, value) => records.set(file, value),
        renameSync: (from, to) => { records.set(to, records.get(from)); records.delete(from); },
        unlinkSync: (file) => records.delete(file),
        readdirSync: () => [],
      },
      '@/lib/container': { isValidAgentId: () => true },
      // Every Cancel rechecks the rollback hold (BUG-52); these fixtures hold no rollback.
      '@/lib/agent-update': { rollbackHoldReason: async () => null },
      '@/lib/rev4a-paths': { BACKUPS_DIR: '/backups', ensureBackupsDir() {} },
      util: { promisify: () => async () => ({ stdout: getState().log, stderr: '' }) },
      '@/lib/backup-helper': { HELPER_PREFIX: 'rev4a-backup-', LABEL_AGENT: 'rev4a.backup.agent', LABEL_KIND: 'rev4a.backup.kind' },
      '@/lib/backups': { dirHasBackup: () => false, removeDirFile: (path) => { events.push(['unlink', path]); return partial; } },
      '@/lib/backups-volume': { isDockerNotFound: (error) => /^Docker error 404\b/.test(error.message) },
      '@/lib/docker-socket': { dockerFetch: async (_method, path) => {
        if (path.includes('rev4a.backup.agent')) return removed ? [] : [{ Id: backupId, Labels: { 'rev4a.backup.agent': agentId } }];
        if (path.startsWith('/containers/json?')) return [{ Id: 'fixture-id', Names: ['/fixture'] }];
        if (['/containers/fixture/json', '/containers/fixture-id/json'].includes(path)) {
          return { Id: 'fixture-id', State: { Running: agentRunning } };
        }
        assert.ok([`/containers/${name}/json`, `/containers/${backupId}/json`].includes(path), path);
        if (removalRequested && removal === 'delayed' && ++pollingAfterRemoval === 3) {
          events.push(['helper gone']);
          removed = true;
        }
        if (removed) throw missing();
        if (getState().unreachable || (removalRequested && removal === 'unconfirmed')) throw new Error('Docker unavailable');
        return {
          Id: backupId, State: { Running: getState().running, ExitCode: 0 },
          Config: {
            Cmd: ['-c', legacy ? 'old script' : 'echo "REV4A verifying"'],
            Labels: { 'rev4a.backup.agent': agentId, 'rev4a.backup.file': file, 'rev4a.backup.kind': 'preupdate', 'rev4a.backup.prev-state': previousState },
          },
        };
      } },
      '@/lib/agent-images': { runDocker: async (argv) => {
        events.push(Array.from(argv));
        if (argv[0] === 'run' && partial === 'denied') throw new Error('Unable to find image alpine:latest locally');
        if (argv[0] !== 'rm') return;
        assert.equal(argv[2], backupId);
        removalRequested = true;
        if (removal !== 'normal') throw new Error('docker rm timed out');
        removed = true;
      } },
      '@/lib/agent-power': {
        hasPendingPowerCommand: () => false,
        powerCommandsSettled: async () => true,
        runPowerCommand: async (_id, argv) => {
          assert.equal(argv[0], 'start');
          events.push(Array.from(argv));
          agentRunning = true;
        },
      },
    })[specifier] ?? {},
  });
  return { backup, events, warnings, now: () => now };
}

let passed = 0;
async function test(label, run) {
  await run();
  passed++;
  console.log(`ok   ${label}`);
}

await test('archiving with checkpoints still succeeds after 30 minutes', async () => {
  const h = harness((time) => time >= 42 ? done() : progress(2_000 * Math.floor(time / 7)));
  const result = await h.backup.waitForColdBackup(agentId, limits);
  assert.equal(result.status, 'succeeded');
  assert.equal(h.now(), 42 * minute);
});

await test('an unchanged checkpoint stalls 10 minutes after the last progress', async () => {
  const h = harness((time) => progress(time >= 7 ? 4000 : 2000));
  await assert.rejects(h.backup.waitForColdBackup(agentId, limits), { message: 'The cold backup made no progress for 10 minutes' });
  assert.equal(h.now(), 17 * minute);
});

await test('a silent du gets a 30-minute window and finishing measurement grants a normal one', async () => {
  const stuck = harness(() => '');
  await assert.rejects(stuck.backup.waitForColdBackup(agentId, limits), { message: 'The cold backup made no progress for 30 minutes' });
  assert.equal(stuck.now(), 30 * minute);
  const slowDu = harness((time) => time >= 42 ? done() : time >= 25 ? `REV4A total 50000000\n${progress(2_000 * Math.floor(time / 7))}` : '');
  assert.equal((await slowDu.backup.waitForColdBackup(agentId, limits)).status, 'succeeded');
  const measured = harness((time) => time >= 8 ? 'REV4A total 50000000' : '');
  await assert.rejects(measured.backup.waitForColdBackup(agentId, limits), /made no progress/);
  assert.equal(measured.now(), 18 * minute);
});

await test('verification starts its own window and verification checkpoints keep extending it', async () => {
  const h = harness((time) => {
    if (time >= 34) return done(verify(6000));
    if (time >= 24) return verify(2000 * Math.floor((time - 16) / 8)); // Only verification remains in the log tail.
    if (time >= 16) return `REV4A total 60000000\nREV4A verifying\n${progress(4000)}`;
    return progress(time >= 7 ? 4000 : 2000);
  });
  const phases = new Set();
  const result = await h.backup.waitForColdBackup(agentId, { ...limits, onProgress: (state) => phases.add(state.phase) });
  assert.deepEqual([...phases], ['archiving', 'verifying']);
  assert.equal(result.status, 'succeeded');
  assert.equal(h.now(), 34 * minute);
});

await test('missing or truncated logs and transient Docker failures do not reset a stall', async () => {
  const h = harness((time) => {
    if (time >= 6 && time < 8) return { unreachable: true };
    if (time % 2 === 0) return `REV4A total 60000000\nREV4A verifying\n${progress(4000)}\n${verify(2000)}`;
    return time % 3 === 0 ? '' : verify(2000);
  });
  await assert.rejects(h.backup.waitForColdBackup(agentId, limits), /made no progress/);
  assert.equal(h.now(), 10 * minute);
});

await test('the six-hour ceiling wins even while the helper keeps progressing', async () => {
  const h = harness((time) => progress(time * 2000));
  await assert.rejects(h.backup.waitForColdBackup(agentId, limits), { message: 'The cold backup did not finish within 6 hours' });
  assert.equal(h.now(), 360 * minute);
});

await test('legacy helpers can finish a silent read-back that exceeds the stall window', async () => {
  const h = harness((time) => time >= 35 ? done() : progress(4000), { legacy: true });
  assert.equal((await h.backup.waitForColdBackup(agentId, limits)).status, 'succeeded');
  assert.equal(h.now(), 35 * minute);
  const stalled = harness(() => progress(4000), { legacy: true });
  await assert.rejects(stalled.backup.waitForColdBackup(agentId, limits), /within 6 hours/);
});

await test('a timeout-only wait retains the Restore error and does not apply the stall window', async () => {
  const h = harness(() => progress(4000));
  await assert.rejects(h.backup.waitForColdBackup(agentId, { timeoutMs: 60 * minute, pollMs: minute }), /within 60 minutes/);
  assert.equal(h.now(), 60 * minute);
});

await test('startup recovery waits for a legacy helper to finish before starting a stopped agent', async () => {
  const h = harness((time) => time >= 33 ? done() : progress(4000), { legacy: true });
  const recovery = load('lib/agent-recreate.ts', {
    ...h.backup,
    recoverColdBackup: (id) => h.backup.waitForColdBackup(id, limits),
    withColdBackupRestart: (_id, _container, start, check) => { check(); return start(); },
    currentBusyReason: () => null,
    inspectAgentContainer: async () => ({ Id: 'original', Name: '/fixture', State: { Running: false } }),
    // The ID read before the restart record is the only container recovery may start.
    startAndVerifyContainer: async (_id, name, afterBackup, expectedId) => { h.events.push(['start agent', name, afterBackup, expectedId]); return { ok: true }; },
  }, ['startAndVerifyContainerAfterBackup']);
  assert.equal((await recovery.startAndVerifyContainerAfterBackup(agentId, 'fixture')).ok, true);
  assert.equal(h.now(), 33 * minute);
  assert.deepEqual(h.events, [['rm', '-f', backupId], ['start agent', 'fixture', true, 'original']]);
});

await test('startup reconciliation cancels a legacy helper whose agent already restarted, once', async () => {
  const h = harness(() => progress(4000), { legacy: true, agentRunning: true });
  await h.backup.reconcileColdBackups();
  await new Promise((resolve) => setImmediate(resolve));
  await h.backup.reconcileColdBackups();
  assert.deepEqual(h.events, [['rm', '-f', backupId], ['unlink', `${file}.partial`]]);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /already restarted/);
});

await test('cancellation racing an already verified backup leaves the archive and success status intact', async () => {
  const h = harness(() => done());
  assert.equal(await h.backup.cancelColdBackup(agentId), false);
  assert.equal((await h.backup.coldBackupStatus(agentId)).status, 'succeeded');
  assert.deepEqual(h.events, [['rm', '-f', backupId]]);
});

for (const operation of ['Update', 'Recreate']) {
  for (const [removal, sample, message] of [
    ['normal', () => '', 'made no progress for 30 minutes'],
    ['delayed', (time) => progress(Math.floor(time) * 2000), 'did not finish within 6 hours'],
    ['unconfirmed', () => '', 'made no progress for 30 minutes'],
  ]) {
    await test(`${operation} recovery after a failed wait with ${removal} removal`, async () => {
      const h = harness(sample, { removal });
      const rows = [];
      let agentRunning = true;
      const start = () => { h.events.push(['start agent']); agentRunning = true; return { ok: true }; };
      const globals = {
        startColdBackup: async () => { agentRunning = false; return { file, helperId: backupId }; },
        releaseColdBackup() {},
        isColdBackupRunning: h.backup.isColdBackupRunning,
        COLD_BACKUP_PROGRESS_LIMITS: limits,
        waitForColdBackup: (id, opts) => {
          assert.equal(opts.expectedHelperId, backupId);
          return h.backup.waitForColdBackup(id, { ...opts, pollMs: minute });
        },
        cancelColdBackup: h.backup.cancelColdBackup,
        inspectAgentContainer: async () => ({ Id: 'original', Name: '/fixture', State: { Running: agentRunning } }),
        startAndVerifyContainer: async () => start(),
        restartPreviousContainer: async () => start(),
        runDocker: async ([cmd]) => { assert.equal(cmd, 'start'); start(); },
        updateRow: (_id, row) => rows.push(row),
        updateRecreateRow: (_id, row) => rows.push(row),
        waitForGatewayReady: async () => true,
        cronJobIdentities: async () => [], cronNames: () => [], countTranscripts: async () => ({}),
        shortError: (error) => error.message,
      };
      if (operation === 'Update') {
        await load('lib/agent-update.ts', globals, ['runUpdate']).runUpdate(1, agentId, 'fixture', 'old', 'new');
      } else {
        await load('lib/agent-recreate.ts', globals, ['runRecreate']).runRecreate(1, agentId, 'image', true, 'original');
      }
      assert.equal(rows.at(-1).status, 'failed');
      assert.ok(rows.at(-1).error.includes(message), rows.at(-1).error);
      const rm = ['rm', '-f', backupId];
      if (removal === 'unconfirmed') {
        assert.match(rows.at(-1).error, /left stopped.*within 60 seconds/);
        assert.deepEqual(h.events, [rm]);
        assert.equal(h.now(), 31 * minute);
      } else {
        const gone = removal === 'delayed' ? [['helper gone']] : [];
        assert.deepEqual(h.events, [rm, ...gone, ['unlink', `${file}.partial`], ['start agent']]);
      }
    });
  }
}

await test('a partial archive that cannot be removed is logged and never keeps a running agent down', async () => {
  const h = harness(() => progress(2000), { previousState: 'running', partial: 'denied' });
  assert.equal(await h.backup.cancelColdBackup(agentId), true);
  const kinds = h.events.map((event) => event[0]);
  assert.deepEqual(kinds.slice(0, 3), ['rm', 'unlink', 'run']);
  assert.ok(kinds.includes('start'), 'the agent is started again');
  assert.ok(kinds.indexOf('start') > kinds.indexOf('run'));
});

await test('a stalled Recreate admitted on a stopped agent removes the partial and leaves the agent stopped', async () => {
  const h = harness(() => '');
  const rows = [];
  const recreate = load('lib/agent-recreate.ts', {
    startColdBackup: async () => ({ file, helperId: backupId }),
    releaseColdBackup() {},
    COLD_BACKUP_PROGRESS_LIMITS: limits,
    waitForColdBackup: (id, opts) => h.backup.waitForColdBackup(id, { ...opts, pollMs: minute }),
    cancelColdBackup: h.backup.cancelColdBackup,
    updateRecreateRow: (_id, row) => rows.push(row),
    shortError: (error) => error.message,
  }, ['runRecreate']);
  await recreate.runRecreate(1, agentId, 'image', false, 'original');
  assert.equal(rows.at(-1).status, 'failed');
  assert.deepEqual(h.events, [['rm', '-f', backupId], ['unlink', `${file}.partial`]]);
});

console.log(`\n${passed} passed`);
