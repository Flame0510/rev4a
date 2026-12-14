#!/usr/bin/env node
/** Rollback hold and extraction ordering with the production functions and stubbed Docker. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const agentId = 'agent_fixture';
const version = '2026.9.9';
const backup = 'agent-agent_fixture-preupdate.tar.gz';
const interrupted = 'Rev4a restarted while this step was running: rolling_back';
const message = "A rollback that did not finish may have left this agent's data half restored, so it stays stopped. Use Roll back in its OpenClaw Version section to restore the pre-update backup, or restore another backup if that one is damaged.";
const missingMessage = message + ' If the pre-update backup is gone, restore another backup of this agent or delete it.';
const writerMessage = 'A rollback of this agent is still writing to its data. Wait for it to finish, then try again.';
const helperId = 'a'.repeat(64);
const helperName = 'rev4a-rollback-agent_fixture-42-test-uuid';
const container = { Id: 'agent-container', Image: 'image-id', Name: '/agent-name', State: { Running: false } };
const source = ts.createSourceFile('agent-update.ts', readFileSync(new URL('../lib/agent-update.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const names = new Set(['rollbackReaderReason', 'isUnfinishedRollback', 'runningRollbackMark', 'rollbackHoldReason', 'rollbackHoldMessage', 'rollbackBackupExists', 'rollbackWriterReason', 'backupFileExists', 'listRollbackHelpers', 'cleanInactiveRollbackHelpers', 'removeRollbackHelpers', 'listLegacyRollbackWriters', 'assertRollbackArchiveReadable', 'runRollback', 'runRollbackStart']);
const constants = new Set(['ROLLBACK_HOLD', 'rollbackMark', 'INACTIVE_ROLLBACK_HELPER_STATES', 'ARCHIVE_CHECK_LABEL', 'activeArchiveChecks']);
const declarations = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text)
  || ts.isVariableStatement(node) && node.declarationList.declarations.some(decl => constants.has(decl.name.getText(source))));
assert.equal(declarations.length, names.size + constants.size);
const { outputText } = ts.transpileModule(declarations.map(node => node.getText(source)).join('\n') + '\nexport { runRollback, runRollbackStart };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const stateSource = ts.createSourceFile('agent-update-state.ts', readFileSync(new URL('../lib/agent-update-state.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const versionGate = stateSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'rollbackVersionMatches');
const versionCode = ts.transpileModule(versionGate.getText(stateSource), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function compile(text) {
  return ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
}

const nextServer = { NextResponse: class { static json(body, { status = 200 } = {}) { return { body, status }; } } };
function loadRoute(route, modules) {
  const exports = {};
  vm.runInNewContext(compile(readFileSync(new URL(`../app/api/agents/[id]/${route}/route.ts`, import.meta.url), 'utf8')), {
    exports, URL, process: { env: {} },
    require: name => {
      if (name === 'next/server') return nextServer;
      if (name === '@/lib/rev4a-auth') return { requireAuthJWT: async () => null };
      assert.ok(name in modules, name);
      return modules[name];
    },
  });
  return exports;
}

function fixture(options = {}) {
  const row = {
    id: 42, agent_id: agentId, status: 'rollback_failed', from_version: version,
    backup_file: backup, resolved_at: null, finished_at: 20, rollback_phase: null, rollback_helper: null, ...options.row,
  };
  const events = [];
  const warnings = [];
  let helper = options.helper ? 'leftover-helper' : null;
  let helperState = options.helperState ?? 'running';
  let target = container;
  let checkScript = null;
  const exports = {};
  vm.runInNewContext(versionCode + '\n' + outputText, {
    exports, AbortSignal, setTimeout, clearTimeout, randomUUID: () => 'check-uuid', INTERRUPTED_ROLLBACK: interrupted,
    ROLLBACK_FROM: ['rollback_failed'], UpdateRefusedError: Error, isSupportedVersion: () => true, isKnownVersion: () => true,
    console: { warn: warning => warnings.push(warning) },
    RESTORE_TIMEOUT_MS: 60_000, ROLLBACK_READY_TIMEOUT_MS: 60_000,
    latestUpdate: () => options.noRow ? null : row,
    backupDeletionRunning: file => { assert.equal(file, backup); return !!options.deleting; },
    forgetBackupAvailability: () => {},
    claimRollbackUpdate: (claimed, name) => { events.push('claim'); Object.assign(claimed, { status: 'rolling_back', rollback_helper: name }); return claimed.rollback_phase; },
    latestRestore: () => options.restore ?? null,
    isArchiveName: () => true,
    BACKUPS_DIR: '/backups',
    path: { join: (a, b) => `${a}/${b}` },
    fs: { lstatSync: () => {
      if (options.statError) throw new Error('Permission denied');
      return undefined;
    } },
    locateBackup: async file => {
      assert.equal(file, backup);
      events.push('backup');
      if (options.backupError) throw new Error('Docker did not answer the backup check');
      return options.backupGone ? null : 'dir';
    },
    listLocalAgentImages: async () => { events.push('version'); return []; },
    containerOpenClawVersion: async target => {
      assert.equal(target.imageId, container.Image);
      if (options.versionError) throw new Error('Image lookup failed');
      return 'version' in options ? options.version : version;
    },
    localVersionExists: async () => true,
    backupMountSource: async () => {
      if (options.sourceGone) return null;
      return options.migratedDuringCheck && !events.includes('check') ? 'rev4a-backups' : '/backups';
    },
    localImageRef: value => `openclaw-agent-base:${value}`,
    prepareAgentRebuild: async () => {
      events.push('prepare');
      if (options.prepareError) throw new Error(options.prepareError);
      return 'plan';
    },
    inspectAgentContainer: async () => ('live' in options ? options.live : target),
    stopAgentContainer: async () => { events.push('stop'); },
    recreateAgentContainer: async (_id, _container, _image, opts) => { assert.deepEqual({ ...opts }, { plan: 'plan' }); events.push('recreate'); },
    waitForGatewayReady: async () => true,
    dockerExecNoFail: async () => version,
    parseOpenClawVersion: value => value,
    reapplyWhenReady: async () => {},
    shortError: error => error.message,
    updateRow: (id, patch) => {
      assert.equal(id, row.id);
      Object.assign(row, patch);
      events.push(patch.rollback_phase ?? patch.status ?? 'helper cleared');
    },
    runDocker: async (args, opts) => {
      const [command] = args;
      if (command === 'run') {
        events.push('check');
        assert.deepEqual(Array.from(args.slice(0, -1)), [
          'run', '--rm', '--name', 'rev4a-archive-check-check-uuid', '--label', `rev4a.archive-check.agent=${agentId}`, '--network', 'none',
          '-v', `${options.migratedDuringCheck ? 'rev4a-backups' : '/backups'}:/backup:ro`, 'alpine', 'sh', '-c',
        ]);
        assert.equal(opts.env.FILE, backup);
        checkScript = args.at(-1);
        if (options.checkError) throw new Error(options.checkError);
        const answer = options.checkAnswer ?? 'readable';
        if (answer) opts.onStdout(answer);
        return;
      }
      if (command === 'rm' && args.at(-1) === 'rev4a-archive-check-check-uuid') {
        events.push('check removed');
        return;
      }
      events.push(command);
      if (command === 'ps') {
        if (args.includes(`volume=agent-${agentId}-data`)) {
          assert.ok(args.includes('-a'), 'Docker state disambiguates legacy helpers');
          events[events.length - 1] = 'legacy ps';
          if (options.legacyLookupError) throw new Error('docker ps timed out');
          if (options.legacyWriter || options.legacyState) opts.onStdout(JSON.stringify({
            Names: 'anonymous-helper',
            State: options.legacyState ?? 'running',
            Command: 'sh -c \'test -f "/backup/$FILE" || exit 3; rm -rf /target/*; tar xzf "/backup/$FILE" -C /target\'',
          }));
          return;
        }
        assert.deepEqual(Array.from(args), ['ps', '-a', '--no-trunc', '--filter', `label=rev4a.rollback.agent=${agentId}`, '--format', '{{.ID}} {{.Names}} {{.State}}']);
        if (options.helperLookupError) throw new Error('docker ps timed out');
        if (helper) opts.onStdout(`${options.helperIdentity ?? helperId} ${helper} ${helperState}`);
      } else if (command === 'rm') {
        assert.equal(args.at(-1), helperId);
        if (args.length === 2) {
          assert.ok(options.helperState);
          if (options.startsDuringCleanup) {
            helperState = 'running';
            throw new Error('Docker refused to remove a running container');
          }
        }
        else assert.deepEqual(Array.from(args), ['rm', '-f', helperId]);
        if (options.removalFails || (options.removalFailsAfterExtraction && helper === helperName)) throw new Error('Docker refused removal');
        helper = null;
        if (options.removalTimeout) throw new Error('docker rm timed out');
      } else if (command === 'create') {
        assert.equal(helper, null);
        assert.equal(row.rollback_phase, 'extracting');
        assert.equal(row.rollback_helper, helperName);
        assert.deepEqual(Array.from(args.slice(0, -1)), [
          'create', '--name', helperName, '--label', `rev4a.rollback.agent=${agentId}`, '--label', 'rev4a.rollback.id=42',
          '--network', 'none', '-v', `agent-${agentId}-data:/target`, '-v', '/backups:/backup:ro', 'alpine', 'sh', '-c',
        ]);
        assert.equal(opts.env.FILE, backup);
        assert.match(args.at(-1), /rm -rf .* && tar xzf/);
        helper = helperName;
      } else if (command === 'start') {
        assert.deepEqual(Array.from(args), ['start', '--attach', helperName]);
        if (options.exitCode) throw new Error(`docker start exited with code ${options.exitCode}`);
      } else if (command === 'inspect') {
        assert.equal(args.at(-1), helperName);
        opts.onStdout(options.malformedInspect ? 'invalid JSON' : JSON.stringify({ Running: !!options.helperStillRunning, ExitCode: options.exitCode ?? 0 }));
      } else assert.fail(`Unexpected Docker command ${command}`);
    },
  });
  return { ...exports, row, events, warnings, get helper() { return helper; }, get checkScript() { return checkScript; },
    extract: (phase = row.rollback_phase, atClick = container) => {
      target = atClick;
      return exports.runRollback(row, atClick, helperName, phase);
    } };
}

for (const [label, options, allowed, state] of [
  ['no update', { noRow: true }, true],
  ['ordinary interrupted update', { row: { status: 'interrupted', error: 'unrelated' } }, true],
  ...[-1, 0, 1, Number.MAX_SAFE_INTEGER].map(resolved_at => [`resolved_at=${resolved_at}`, { row: { resolved_at } }, true]),
  ['running container', {}, true, { Running: true }],
  ['NULL phase with a backup', {}, false],
  ['NULL phase after backup deletion with matching version', { backupGone: true }, true],
  ['NULL phase after backup deletion with a different version', { backupGone: true, version: '2026.10.10' }, false],
  ['backup existence check fails', { backupError: true }, false],
  ['backup directory entry cannot be read', { statError: true, backupGone: true }, false],
  ['interrupted extraction with a backup', { row: { status: 'interrupted', error: interrupted, rollback_phase: 'extracting' } }, false],
  ['extracting + backup gone stays held with restore/delete guidance', { row: { rollback_phase: 'extracting' }, backupGone: true }, false],
  ['pending allows an intact agent on the updated version', { row: { rollback_phase: 'pending' }, version: '2026.10.10' }, true],
  ['pending with a writer stays held', { row: { rollback_phase: 'pending' }, legacyWriter: true }, false],
  ['extracted with a matching version and no helper', { row: { rollback_phase: 'extracted' } }, true],
  ['extracted with a helper', { row: { rollback_phase: 'extracted' }, helper: true }, false],
  ['helper lookup times out', { row: { rollback_phase: 'extracted' }, helperLookupError: true }, false],
  ['missing backup while a helper is still present', { backupGone: true, helper: true }, false],
  ['missing backup while a pre-upgrade helper is still writing', { backupGone: true, legacyWriter: true }, false],
  ['extracted with unknown version', { row: { rollback_phase: 'extracted' }, version: null }, false],
  ['extracted with failed version lookup', { row: { rollback_phase: 'extracted' }, versionError: true }, false],
  ['extracted with mismatching version', { row: { rollback_phase: 'extracted' }, version: '2026.10.10' }, false],
  ...['', '2026.9.8'].map(version => [`extracted with version ${JSON.stringify(version)} stays held`, { row: { rollback_phase: 'extracted' }, version }, false]),
  ...[199, 200, 201].map(finished_at => [`rollback with no recorded resolution stays held at timestamp ${finished_at}`,
    { row: { rollback_phase: 'extracting', finished_at }, restore: { status: 'done', phase: 'complete', finished_at: 200 } }, false]),
]) {
  test(label, async () => {
    const f = fixture(options);
    const confirmedMissing = options.backupGone && !options.statError;
    const reason = await f.rollbackHoldReason(agentId, { ...container, State: state ?? container.State });
    assert.equal(reason, allowed ? null : confirmedMissing ? missingMessage : message);
    if (options.restore) console.log(JSON.stringify({ rollbackFinishedAt: f.row.finished_at, earlierRestoreFinishedAt: options.restore.finished_at, start: reason ? 'HOLD' : 'allowed' }));
    if (state?.Running || options.noRow || options.row?.resolved_at != null || options.row?.error === 'unrelated') {
      assert.deepEqual(f.events, []);
    }
  });
}

for (const at of [9_999, 10_000, 10_001]) {
  test(`version lookup scheduled first at ${at} ms: ${at <= 10_000}`, async () => {
    const timers = [];
    const exports = {};
    vm.runInNewContext(versionCode, {
      exports, Promise, setTimeout: (callback, delay) => timers.push({ callback, delay }), clearTimeout() {},
    });
    const lookup = new Promise(resolve => timers.push({ callback: () => resolve(version), delay: at }));
    const result = exports.rollbackVersionMatches(version, lookup);
    timers.sort((a, b) => a.delay - b.delay);
    for (const { callback } of timers) {
      callback();
      await Promise.resolve();
    }
    assert.equal(await result, at <= 10_000);
  });
}

test('retry removes leftover helper by ID before writing phase and creating; extraction is confirmed before rebuild', async () => {
  const f = fixture({ helper: true });
  await f.extract();
  assert.deepEqual(f.events, ['check', 'prepare', 'ps', 'rm', 'ps', 'legacy ps', 'extracting', 'create', 'start', 'inspect', 'ps', 'rm', 'ps', 'extracted', 'recreate', 'rolled_back']);
  assert.equal(f.row.rollback_phase, 'extracted');
  assert.equal(f.row.rollback_helper, null);
});

test('BUG-89: a rollback is refused while its pre-update backup is being deleted, before the claim', async () => {
  const f = fixture({ deleting: true });
  await assert.rejects(f.runRollbackStart(agentId), /is being deleted/);
  assert.ok(!f.events.includes('claim'));
  assert.equal(f.row.status, 'rollback_failed');
});

test('BUG-89: deleting the latest rollback archive asks Docker for a surviving helper first', async () => {
  for (const [writing, other, status, deletes] of [
    ['A rollback of this agent may still read this backup. Wait for it to finish, then try again.', false, 409, 0],
    [null, false, 200, 1],
    ['writing', true, 200, 1],
  ]) {
    let deleted = 0; let asked = 0;
    const route = loadRoute('backup', {
      '@/lib/container': { isValidAgentId: () => true },
      '@/lib/backups-volume': { BackupInUseError: class extends Error {}, BackupsMigratingError: class extends Error {}, deleteBackupFile: async () => { deleted++; }, listAgentBackups: async () => [] },
      '@/lib/backups': { isValidBackupFile: () => true },
      '@/lib/backups-names': {},
      '@/lib/agent-restore-state': {},
      '@/lib/agent-update': { forgetBackupAvailability() {}, rollbackReaderReason: async id => { asked++; assert.equal(id, agentId); return writing; } },
      '@/lib/agent-update-state': { latestUpdate: () => ({ backup_file: backup }) },
    });
    const file = other ? 'agent-agent_fixture-cold.tar.gz' : backup.toUpperCase().replace('.TAR.GZ', '.tar.gz');
    const result = await route.DELETE({ url: `http://x/api/agents/${agentId}/backup?file=${encodeURIComponent(file)}` }, { params: Promise.resolve({ id: agentId }) });
    assert.equal(result.status, status);
    assert.equal(deleted, deletes);
    assert.equal(asked, other ? 0 : 1);
  }
});

test('BUG-89: the delete-side reader check never removes a helper and counts created ones', async () => {
  for (const [helperState, expected] of [['created', true], ['running', true], ['exited', false], ['dead', false]]) {
    const f = fixture({ helper: true, helperState });
    const reason = await f.rollbackReaderReason(agentId);
    assert.equal(reason !== null, expected, helperState);
    assert.ok(!f.events.includes('rm'), 'read-only');
  }
  const failing = fixture({ helperLookupError: true });
  assert.match(await failing.rollbackReaderReason(agentId), /may still read/);
});

test('exited helpers are cleaned even when the archive is missing, and incomplete extraction stays held', async () => {
  const results = [];
  for (const helperState of ['created', 'dead', 'exited']) {
    const options = { helper: true, helperState, backupGone: true, row: { rollback_phase: 'extracting' } };
    const f = fixture(options);
    await assert.rejects(f.runRollbackStart(agentId), /no longer exists/);
    assert.deepEqual(f.events, ['ps', 'rm', 'ps', 'backup']);
    assert.equal(f.helper, null);
    assert.equal(await f.rollbackHoldReason(agentId, container), missingMessage);
    const restore = fixture(options);
    assert.equal(await restore.rollbackWriterReason(agentId), null);
    assert.equal(restore.helper, null);
    const start = fixture(options);
    assert.equal(await start.rollbackHoldReason(agentId, container), missingMessage);
    assert.equal(start.helper, null);
    results.push({ helperState, rollback: 'archive missing', helper: start.helper, restore: 'allowed', start: 'HOLD' });
  }
  console.log(JSON.stringify(results));
});

test('a helper whose removal fails keeps Restore and Start refused (it could still be started)', async () => {
  for (const helperState of ['exited', 'created']) {
    const f = fixture({ helper: true, helperState, removalFails: true, row: { rollback_phase: 'extracted' } });
    assert.match(await f.rollbackWriterReason(agentId), /still writing/);
    assert.equal(await f.rollbackHoldReason(agentId, container), message);
    assert.equal(f.helper, 'leftover-helper');
    assert.match(f.warnings[0], /could not remove rollback helper leftover-helper/);
    console.log(JSON.stringify({ helperState, retained: f.helper, restore: 'refused', start: 'refused' }));
  }
});

test('a crash-looping container (Running and Restarting) is held like a stopped one', async () => {
  const f = fixture({ row: { rollback_phase: 'extracting' } });
  const looping = { ...container, State: { ...container.State, Running: true, Restarting: true } };
  assert.equal(await f.rollbackHoldReason(agentId, looping), message);
  assert.equal(await f.rollbackHoldReason(agentId, async () => looping), message);
});

test('a created helper that starts during cleanup blocks recovery', async () => {
  const f = fixture({ helper: true, helperState: 'created', startsDuringCleanup: true, row: { rollback_phase: 'extracted' } });
  assert.equal(await f.rollbackHoldReason(agentId, container), message);
  assert.equal(f.helper, 'leftover-helper');
  assert.deepEqual(f.events.slice(0, 3), ['ps', 'rm', 'ps']);
});

test('named and legacy helper states distinguish writers', async () => {
  const results = [];
  for (const state of ['running', 'restarting', 'paused', 'created', 'exited', 'dead']) {
    const writer = ['running', 'restarting', 'paused'].includes(state);
    const named = fixture({ helper: true, helperState: state });
    const legacy = fixture({ legacyState: state });
    assert.equal(await named.rollbackWriterReason(agentId), writer ? writerMessage : null);
    assert.equal(await legacy.rollbackWriterReason(agentId), writer ? writerMessage : null);
    results.push([state, writer ? 'writer' : 'inactive']);
  }
  console.log(JSON.stringify(results));
});

test('power admission refuses a possibly held agent when the fresh inspect fails', async () => {
  const f = fixture();
  assert.equal(await f.rollbackHoldReason(agentId, async () => { throw new Error('Docker did not answer'); }), message);
  assert.deepEqual(f.events, ['backup']);
});

test('explicit Recreate returns rollback_hold before resolving an image or inserting a job', async () => {
  const f = fixture();
  const recreatePath = 'lib/agent-recreate.ts';
  const recreateSource = ts.createSourceFile(recreatePath, readFileSync(new URL(`../${recreatePath}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const recreateNames = new Set(['RecreateRefusedError', 'recreateErrorStatus', 'recreateErrorBody', 'startAgentRecreate']);
  const recreateCode = recreateSource.statements.filter(node =>
    (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && recreateNames.has(node.name?.text))
    .map(node => node.getText(recreateSource)).join('\n');
  const recreate = {};
  const running = new Set();
  vm.runInNewContext(compile(recreateCode), {
    exports: recreate, AbortSignal, running,
    require: name => { assert.equal(name, '@/lib/agent-update'); return f; },
    isValidAgentId: () => true,
    agentBusyReason: async () => null,
    inspectAgentContainer: async () => container,
    resolveRecreateImage: () => assert.fail('A held agent must not resolve an image'),
    insertRecreate: () => assert.fail('A held agent must not write a Recreate row'),
  });
  const route = loadRoute('recreate', {
    '@/lib/container': { isValidAgentId: () => true },
    '@/lib/agent-recreate': recreate,
  });
  const { status, body } = await route.POST({}, { params: Promise.resolve({ id: agentId }) });
  assert.equal(status, 409);
  assert.deepEqual({ ...body }, { error: message, code: 'rollback_hold' });
  assert.equal(running.has(agentId), false);
});

for (const [label, options, expected, phase, retainsHelper] of [
  ...[-1, 1, 2, 4, 255, 1_000_000_000_000].map(exitCode => [`exit ${exitCode}: rollback_failed extracting, helper removed`, { exitCode }, new RegExp(`code ${exitCode}`), 'extracting', false]),
  ['helper is still running after attach', { helperStillRunning: true }, /did not confirm a successful exit/, 'extracting', true],
  ['malformed inspect leaves the helper and extracting phase', { malformedInspect: true }, /JSON|Unexpected token/, 'extracting', true],
  ['old helper cannot be removed', { helper: true, removalFails: true }, /Could not confirm removal/, null, false],
  ['previous release still has an anonymous helper', { legacyWriter: true }, /Docker still lists a previous rollback helper/, null, false],
  ['exited helper cannot be removed', { removalFailsAfterExtraction: true }, /Could not confirm removal/, 'extracting', true],
]) {
  test(label, async () => {
    const f = fixture(options);
    await f.extract();
    assert.equal(f.row.status, 'rollback_failed');
    assert.equal(f.row.rollback_phase, phase);
    assert.equal(f.row.rollback_helper, retainsHelper ? helperName : null);
    assert.match(f.row.error, expected);
    assert.equal(f.events.includes('recreate'), false);
    if (options.removalFails) assert.deepEqual(f.events, ['check', 'prepare', 'ps', 'rm', 'ps', 'rollback_failed']);
    if (options.legacyWriter) assert.deepEqual(f.events, ['check', 'prepare', 'ps', 'legacy ps', 'rollback_failed']);
  });
}

const runningContainer = { ...container, State: { Running: true } };
for (const [label, options, expected] of [
  ['a Docker timeout', { prepareError: 'docker info timed out' }, /docker info timed out/],
  ['a missing backup', { sourceGone: true }, /no longer exists/],
  ['a helper that cannot be removed', { helper: true, removalFails: true }, /Could not confirm removal/],
]) {
  test(`BUG-58: ${label} fails the rollback before the agent is stopped or its data touched`, async () => {
    const f = fixture({ ...options, row: { status: 'rolling_back', rollback_phase: 'pending' } });
    await f.extract('pending', runningContainer);
    assert.equal(f.row.status, 'rollback_failed');
    assert.equal(f.row.rollback_phase, 'pending', 'an intact volume can start on its installed version');
    assert.match(f.row.error, expected);
    for (const event of ['stop', 'extracting', 'create', 'recreate']) assert.ok(!f.events.includes(event), event);
  });
}

test('BUG-58: a running agent is stopped after the checks and right before the extraction', async () => {
  const f = fixture({ row: { status: 'rolling_back', rollback_phase: 'pending' } });
  await f.extract('pending', runningContainer);
  assert.equal(f.row.status, 'rolled_back');
  assert.deepEqual(f.events.slice(0, 6), ['check', 'prepare', 'ps', 'stop', 'extracting', 'create']);
});

for (const [label, options, expected, removed] of [
  ['a damaged archive', { checkAnswer: 'damaged tar: crc error' }, /is damaged or cannot be read \(tar: crc error\)\. This rollback did not change/, false],
  ['a damaged archive without a reason', { checkAnswer: 'damaged' }, /is damaged or cannot be read\. This rollback did not change/, false],
  ['an archive that vanished', { checkAnswer: 'missing' }, /no longer exists/, false],
  ['a check without an answer', { checkAnswer: '' }, /gave no answer/, false],
  ['a check Docker could not run', { checkError: 'docker run timed out' }, /Could not check the pre-update backup.*timed out/, true],
]) {
  for (const phase of ['pending', 'extracting', null]) {
    test(`BUG-89: ${label} fails the rollback with the agent and its data untouched, phase ${phase} kept`, async () => {
      const f = fixture({ ...options, row: { status: 'rolling_back', rollback_phase: phase } });
      await f.extract(phase, runningContainer);
      assert.equal(f.row.status, 'rollback_failed');
      assert.equal(f.row.rollback_phase, phase);
      assert.match(f.row.error, expected);
      assert.deepEqual(f.events, ['check', ...(removed ? ['check removed'] : []), 'rollback_failed']);
    });
  }
}

test('BUG-89: an agent started outside Rev4a during the check is stopped before the extraction', async () => {
  const f = fixture({ live: runningContainer, row: { status: 'rolling_back', rollback_phase: 'pending' } });
  await f.extract('pending', container);
  assert.equal(f.row.status, 'rolled_back');
  assert.deepEqual(f.events.slice(0, 6), ['check', 'prepare', 'ps', 'stop', 'extracting', 'create']);
});

for (const [label, live] of [['removed', null], ['replaced', { ...runningContainer, Id: 'another-container' }]]) {
  test(`BUG-89: a container ${label} during the check fails the rollback before the stop`, async () => {
    const f = fixture({ live, row: { status: 'rolling_back', rollback_phase: 'pending' } });
    await f.extract('pending', runningContainer);
    assert.equal(f.row.status, 'rollback_failed');
    assert.equal(f.row.rollback_phase, 'pending');
    assert.match(f.row.error, /container changed during the checks/);
    for (const event of ['stop', 'extracting', 'create']) assert.ok(!f.events.includes(event), event);
  });
}

test('BUG-89: the check command itself tells a good, a truncated and a missing archive apart', async () => {
  const f = fixture();
  await f.extract();
  const dir = mkdtempSync(join(tmpdir(), 'rev4a-archive-check-'));
  try {
    writeFileSync(join(dir, 'data'), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251)));
    execFileSync('tar', ['czf', join(dir, 'good.tar.gz'), '-C', dir, 'data']);
    const good = readFileSync(join(dir, 'good.tar.gz'));
    writeFileSync(join(dir, 'bad.tar.gz'), good.subarray(0, good.length >> 1));
    // The same command as in the helper, with the mount and the error file moved to this directory.
    const script = f.checkScript.replaceAll('/backup/', `${dir}/`).replaceAll('/tmp/error', join(dir, 'error'));
    const run = FILE => execFileSync('sh', ['-c', script], { env: { ...process.env, FILE }, encoding: 'utf8' }).trim();
    assert.equal(run('good.tar.gz'), 'readable');
    assert.match(run('bad.tar.gz'), /^damaged ./);
    assert.equal(run('gone.tar.gz'), 'missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-89: an archive migrated during the check is extracted from its new place', async () => {
  const f = fixture({ migratedDuringCheck: true, row: { status: 'rolling_back', rollback_phase: 'pending' } });
  await f.extract('pending', runningContainer);
  assert.equal(f.row.status, 'rolled_back');
});

test('a removal timeout with confirmed absence still records extracted', async () => {
  const f = fixture({ removalTimeout: true });
  await f.extract();
  assert.equal(f.row.status, 'rolled_back');
  assert.equal(f.row.rollback_phase, 'extracted');
  assert.equal(f.helper, null);
});

for (const length of [0, 1, 63, 64, 65, 100_000]) {
  test(`helper ID length ${length}: ${length === 64 ? 'accepted' : 'rejected'}`, async () => {
    const f = fixture({ helper: true, helperIdentity: 'a'.repeat(length) });
    const helpers = [];
    assert.equal(await f.rollbackWriterReason(agentId, names => helpers.push(...names)), writerMessage);
    assert.deepEqual(helpers, length === 64 ? ['leftover-helper'] : []);
  });
}

const portCode = readFileSync(new URL('../lib/agent-ports.ts', import.meta.url), 'utf8');
const agentPorts = {};
vm.runInNewContext(compile(portCode), { exports: agentPorts });

function powerRoutes(f, commands, state = container.State) {
  const modules = {
    '@/lib/agent-update': f,
    '@/lib/container': { isValidAgentId: () => true, isLifecycleCoolingDown: () => false, markLifecycleCooldown() {} },
    '@/lib/agent-busy': { agentBusyReason: async () => null },
    '@/lib/agent-read-cache': { invalidateAgentReads() {} },
    '@/lib/credentials/delivery': { reapplyWhenReady: async () => {} },
    '@/lib/agent-ports-server': { currentAgentPortsListen: () => ({}) },
    '@/lib/agent-ports': agentPorts,
    '@/lib/agent-recreate': {},
    '@/lib/agent-operation': { AgentOperationBusyError: class extends Error {}, runAgentOperation: async (_id, run) => run() },
    '@/lib/agent-power': {
      resolvePowerContainer: async () => ({ id: container.Id, name: container.Name }),
      inspectRoutePower: async () => ({ ...container, State: state }),
      powerCommandsSettled: async () => true,
      runPowerCommand: async (_id, args) => { commands.push(Array.from(args)); },
      stopAgentContainer: async (_id, target) => { commands.push(['stop', target]); },
    },
  };
  return ['lifecycle', 'restart'].map(name => loadRoute(name, modules));
}

async function postPower(route, body) {
  return route.POST({ json: async () => body, text: async () => JSON.stringify(body) }, { params: Promise.resolve({ id: agentId }) });
}

test('power routes keep all stopped and unknown Docker statuses held, and allow running Restart and Stop', async () => {
  const commands = [];
  const statuses = ['dead', 'created', 'exited', 'restarting', '', null];
  for (const Status of statuses) {
    const [lifecycle, restart] = powerRoutes(fixture(), commands, { Running: false, Status });
    for (const [route, body] of [[lifecycle, { action: 'start' }], [lifecycle, { action: 'restart' }], [restart, {}]]) {
      const response = await postPower(route, body);
      assert.equal(response.status, 409);
      assert.equal(response.body.code, 'rollback_hold');
    }
  }
  assert.deepEqual(commands, []);
  console.log(JSON.stringify({ statuses, result: '409/rollback_hold', commands }));
  const [lifecycle, restart] = powerRoutes(fixture({ helper: true }), commands, { Running: true, Status: 'running' });
  assert.equal((await postPower(restart, {})).status, 200);
  assert.equal((await postPower(lifecycle, { action: 'stop' })).status, 200);
  assert.deepEqual(commands, [['restart', container.Id], ['stop', container.Id]]);
  console.log(JSON.stringify({ runningRestart: 200, stop: 200, commands }));
});

test('Restore admission blocks writers and failed lookups, and admits Restore after cleaning an exited helper', async () => {
  const restorePath = 'lib/agent-restore.ts';
  const source = ts.createSourceFile(restorePath, readFileSync(new URL(`../${restorePath}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const declarations = source.statements.filter(node =>
    (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) &&
    ['RestoreRefusedError', 'safeFailure', 'assertNoRollbackWriter', 'startAgentRestore'].includes(node.name?.text),
  ).map(node => node.getText(source)).join('\n');
  for (const [label, options] of Object.entries({
    labelled: { helper: true }, legacy: { legacyWriter: true },
    labelLookupError: { helperLookupError: true }, legacyLookupError: { legacyLookupError: true },
    exitedArchiveMissing: { helper: true, helperState: 'exited', backupGone: true, row: { rollback_phase: 'extracting' } },
  })) {
    const f = fixture(options);
    const admitted = label === 'exitedArchiveMissing';
    const restore = {};
    const running = new Set();
    let jobs = 0;
    vm.runInNewContext(compile(declarations), {
      exports: restore, running, BACKUPS_DIR: '/backups', path: { join: (a, b) => `${a}/${b}` },
      require: name => { assert.equal(name, '@/lib/agent-update'); return f; },
      isValidAgentId: () => true, isValidBackupFile: () => true, isRestoreActive: () => false,
      agentBusyReason: async () => null,
      fsp: { lstat: async () => {
        assert.ok(admitted, 'Restore must refuse before opening the source');
        return { isFile: () => true };
      } },
      insertRestore: () => {
        assert.ok(admitted, 'Restore must refuse before inserting a job');
        return ++jobs;
      },
      updateRestoreRow() {}, runRestore: async () => {},
    });
    const route = loadRoute('restore', { '@/lib/container': { isValidAgentId: () => true }, '@/lib/agent-restore': restore });
    const response = await route.POST({ url: 'http://localhost/restore?file=compatible-cold-backup.tar.gz' }, { params: Promise.resolve({ id: agentId }) });
    assert.equal(response.status, admitted ? 202 : 409);
    if (admitted) {
      assert.equal(f.helper, null);
      assert.equal(await f.rollbackHoldReason(agentId, container), missingMessage);
    } else assert.equal(response.body.error, writerMessage);
    assert.equal(jobs, Number(admitted));
    assert.equal(running.size, 0);
    console.log(JSON.stringify({ restore: label, status: response.status, error: response.body.error, jobs }));
  }
});

for (const [exitCode, initialPhase, expectedPhase, status] of [
  [3, 'pending', 'pending', 200],
  [3, 'extracting', 'extracting', 409],
  [2, 'pending', 'extracting', 409],
]) {
  test(`exit ${exitCode} + missing backup: ${expectedPhase}, Start and Restart return ${status}`, async () => {
    const f = fixture({ exitCode, backupGone: true, row: { status: 'rolling_back', rollback_phase: initialPhase } });
    await f.extract();
    assert.equal(f.row.status, 'rollback_failed');
    assert.equal(f.row.rollback_phase, expectedPhase);
    assert.equal(f.row.rollback_helper, null);
    assert.equal(f.helper, null);
    if (exitCode === 3) assert.match(f.row.error, /pre-update backup .* no longer exists/);
    const commands = [];
    const routes = powerRoutes(f, commands);
    const responses = [];
    for (const [route, body] of [[routes[0], { action: 'start' }], [routes[0], { action: 'restart' }], [routes[1], {}]]) {
      const response = await postPower(route, body);
      assert.equal(response.status, status);
      if (status === 409) assert.deepEqual({ ...response.body }, { error: missingMessage, code: 'rollback_hold' });
      responses.push(`${response.status}/${response.body.code ?? 'ok'}`);
    }
    assert.deepEqual(commands, status === 409 ? [] : ['start', 'restart', 'restart'].map(action => [action, container.Id]));
    console.log(JSON.stringify({ exitCode, phase: f.row.rollback_phase, helper: f.helper, responses, commands }));
  });
}
