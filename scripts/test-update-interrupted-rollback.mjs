#!/usr/bin/env node
/** Run production startup recovery against SQLite with stubbed container operations. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import ts from 'typescript';
import { initializeRev4aDb } from '../lib/db-bootstrap.mjs';

const fromVersion = '2026.9.9';
const toVersion = '2026.10.10';
const agentId = 'agent_fixture';
const directory = mkdtempSync(join(tmpdir(), 'rev4a-interrupted-rollback-'));
const dbFile = join(directory, 'events.db');
let now = 100;

function load(source, globals) {
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, { module, exports: module.exports, setTimeout, clearTimeout, ...globals });
  return module.exports;
}

const source = ts.createSourceFile('agent-update.ts', readFileSync('lib/agent-update.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const recovery = ['recoverInterruptedUpdates', 'isUnfinishedRollback', 'rollbackMark', 'runningRollbackMark', 'rollbackHoldReason', 'rollbackHoldMessage', 'rollbackBackupExists', 'rollbackWriterReason', 'backupFileExists', 'listRollbackHelpers', 'cleanInactiveRollbackHelpers', 'listLegacyRollbackWriters', 'INACTIVE_ROLLBACK_HELPER_STATES'].map(name => {
  const method = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name
    || ts.isVariableStatement(node) && node.declarationList.declarations.some(decl => decl.name.getText(source) === name));
  assert.ok(method, name);
  return method.getText(source);
}).join('\n');
const holdMessage = "A rollback that did not finish may have left this agent's data half restored, so it stays stopped. Use Roll back in its OpenClaw Version section to restore the pre-update backup, or restore another backup if that one is damaged.";

try {
  initializeRev4aDb(dbFile);
  const db = new Database(dbFile);
  try {
    const dbPort = { openDb: (readonly) => new Database(dbFile, { readonly }) };
    const jobs = load(readFileSync('lib/agent-job-state.ts', 'utf8'), {
      Date: { now: () => now++ },
      require: () => dbPort,
    });
    const resolution = load(readFileSync('lib/agent-update-resolution.ts', 'utf8'), {});
    const state = load(readFileSync('lib/agent-update-state.ts', 'utf8'), {
      require: (name) => ({
        '@/lib/db': dbPort,
        '@/lib/agent-job-state': jobs,
        '@/lib/agent-update-resolution': resolution,
        '@/lib/cron-account-adoption-state': {},
        '@/lib/agent-update-cron': {},
      })[name],
    });
    const insert = db.prepare(`INSERT INTO agent_upgrades
      (agent_id, status, from_version, to_version, backup_file, baseline_json, started_at, updated_at, rollback_phase, rollback_helper)
      VALUES (?, ?, ?, ?, 'pre-update.tar.gz', '{}', 1, 2, ?, ?) RETURNING *`);
    const read = db.prepare('SELECT * FROM agent_upgrades WHERE id = ?');

    async function check(description, {
      status, version = toVersion, previousVersion = fromVersion, running = false, missing = false,
      expectsStart = false, expectsError = false, olderStatus, lookupFails = false,
      phase = 'extracted', backupExists = true, helper = null, legacyWriter = false, retryClaimed = false,
      legacyClaim = false, legacyFailed = false, helperState = 'running',
    } = {}) {
      const older = olderStatus && insert.get(agentId, olderStatus, fromVersion, toVersion, null, null);
      let row = status && insert.get(agentId, legacyClaim ? 'rollback_failed' : status, previousVersion, toVersion, phase, helper);
      if (legacyClaim) {
        // The 1.45.0 claim only wrote the existing status, timestamps and resolution fields.
        db.prepare(`UPDATE agent_upgrades SET status = 'rolling_back', error = NULL, resolved_at = NULL,
          resolution = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`).run(now, row.id);
        row = read.get(row.id);
        assert.equal(row.rollback_phase, null);
        assert.equal(row.rollback_helper, null);
        if (legacyFailed) {
          db.prepare("UPDATE agent_upgrades SET status = 'rollback_failed', finished_at = ? WHERE id = ?").run(now, row.id);
        }
      }
      const markTime = now;
      const inspected = [];
      const started = [];
      const warnings = [];
      const versionReads = [];
      const images = [{ id: 'image-id', version }];
      let listings = 0;
      let existingHelper = helper;
      const removals = [];
      const { recoverInterruptedUpdates, rollbackHoldReason } = load(recovery, {
        ...state, ...resolution, ROLLBACK_HOLD: holdMessage, AbortSignal,
        require: name => {
          assert.equal(name, '@/lib/agent-operation');
          return {
            runAgentOperation: async (_id, operation) => {
              if (retryClaimed) throw new Error('A retry already owns the agent');
              return operation();
            },
          };
        },
        shortError: error => error.message,
        isArchiveName: () => false,
        console: { warn: (warning) => warnings.push(warning) },
        inspectAgentContainer: async (id) => {
          inspected.push(id);
          return missing ? null : { Id: 'container-id', Name: '/agent-name', Image: 'image-id', State: { Running: running } };
        },
        listLocalAgentImages: async () => { listings++; return images; },
        locateBackup: async () => backupExists ? 'dir' : null,
        runDocker: async (args, opts) => {
          if (args[0] === 'rm') {
            assert.deepEqual(Array.from(args), ['rm', 'a'.repeat(64)]);
            removals.push(existingHelper);
            existingHelper = null;
            return;
          }
          assert.equal(args[0], 'ps');
          if (args.some(arg => arg.startsWith('volume='))) {
            if (legacyWriter) opts.onStdout(JSON.stringify({
              Command: 'sh -c \'test -f "/backup/$FILE" || exit 3; tar xzf "/backup/$FILE" -C /target\'',
              Names: 'anonymous-helper',
              State: 'running',
            }));
          } else if (existingHelper && !legacyClaim) opts.onStdout(`${'a'.repeat(64)} ${existingHelper} ${helperState}`);
        },
        containerOpenClawVersion: async (container, localImages) => {
          versionReads.push({ container: { ...container }, correctImages: localImages === images });
          if (lookupFails) throw new Error('Image version lookup failed');
          return version;
        },
        startAndVerifyContainer: async (id, name) => { started.push([id, name]); return { ok: true }; },
        restartPreviousContainer: async (id, name, afterBackup, originalId) => {
          assert.equal(afterBackup, false);
          assert.equal(originalId, 'container-id');
          started.push([id, name]);
          return { ok: true };
        },
      });

      assert.equal(await recoverInterruptedUpdates(), Number(!!row && !legacyFailed) + Number(!!older));
      assert.deepEqual(inspected, !row || legacyFailed ? []
        : status === 'rolling_back' && !retryClaimed ? [agentId, agentId] : [agentId]);
      assert.deepEqual(started, expectsStart ? [[agentId, 'agent-name']] : []);
      const helperName = legacyWriter ? 'anonymous-helper' : legacyClaim || helperState !== 'running' ? null : helper;
      const detail = helperName ? ` Docker still lists rollback helpers: ${helperName}.` : '';
      const guidance = backupExists ? holdMessage : holdMessage + ' If the pre-update backup is gone, restore another backup of this agent or delete it.';
      const expectedWarning = retryClaimed
        ? `[agent:update] ${agentId}: could not recover interrupted rollback (row ${row.id}): A retry already owns the agent`
        : expectsError ? `[agent:update] ${agentId}: interrupted rollback (row ${row.id}). ${guidance}${detail}` : null;
      assert.deepEqual(warnings, expectedWarning ? [expectedWarning] : []);
      if (helperState === 'exited') {
        assert.deepEqual(removals, [helper]);
        console.log(JSON.stringify({ helperState, startupRemoved: removals, started, phase: row.rollback_phase }));
      }
      const checksVersion = status === 'rolling_back' && !running && !missing && !retryClaimed && !legacyFailed && !helperName
        && (row.rollback_phase === 'extracted' || (row.rollback_phase === null && !backupExists));
      assert.equal(listings, checksVersion ? 1 : 0);
      assert.deepEqual(versionReads, checksVersion ? [{
        container: { id: 'container-id', name: 'agent-name', imageId: 'image-id', running: false },
        correctImages: true,
      }] : []);

      for (const active of [older, legacyFailed ? null : row].filter(Boolean)) {
        assert.deepEqual(read.get(active.id), {
          ...active,
          status: 'interrupted',
          // The row keeps the standard text: the panel matches it exactly to offer Roll back.
          error: `Rev4a restarted while this step was running: ${active.status}`,
          updated_at: markTime,
          finished_at: markTime,
        });
      }
      if (legacyFailed) {
        assert.equal(await rollbackHoldReason(agentId, { State: { Running: false } }), guidance);
        assert.equal(listings, 0);
      }
      if (legacyClaim) console.log(JSON.stringify({
        legacyPhase: row.rollback_phase, anonymousWriter: legacyWriter, started,
        ...(legacyFailed ? { status: 'rollback_failed', start: 'HOLD' } : { warnings }),
      }));
      console.log(`ok   ${description}`);
    }

    await check('interrupted rollback leaves the outgoing version stopped, keeps the standard row text and logs the guidance', { status: 'rolling_back', expectsError: true, olderStatus: 'backing_up' });
    await check('interrupted rollback starts a stopped container rebuilt on the previous version', { status: 'rolling_back', version: fromVersion, expectsStart: true });
    await check('startup cannot start when a retry wins the operation claim', { status: 'rolling_back', version: fromVersion, retryClaimed: true });
    await check('matching version is insufficient when the existing backup has no extraction evidence', { status: 'rolling_back', phase: null, version: fromVersion, expectsError: true });
    await check('legacy rollback without a backup starts on the previous version', { status: 'rolling_back', phase: null, backupExists: false, version: fromVersion, expectsStart: true });
    await check('pending rollback starts on the installed version without reading it', { status: 'rolling_back', phase: 'pending', expectsStart: true });
    await check('known incomplete extraction stays stopped after archive deletion', { status: 'rolling_back', phase: 'extracting', backupExists: false, version: fromVersion, expectsError: true });
    await check('1.45.0 retry clears extracted evidence; startup logs the anonymous writer and does not start', {
      status: 'rolling_back', version: fromVersion, helper: 'stale-helper', legacyClaim: true, legacyWriter: true, expectsError: true,
    });
    await check('1.45.0 retry failure clears extracted evidence; no helper and matching version still hold with the backup present', {
      status: 'rolling_back', version: fromVersion, legacyClaim: true, legacyFailed: true,
    });
    await check('interrupted extraction leaves the agent stopped and logs the named helper', { status: 'rolling_back', phase: 'extracting', helper: 'rev4a-rollback-agent_fixture-1-fixture', version: fromVersion, expectsError: true });
    await check('interrupted rollback leaves an unreadable version stopped', { status: 'rolling_back', version: null, expectsError: true });
    await check('interrupted rollback leaves a container stopped when the version lookup throws', { status: 'rolling_back', lookupFails: true, expectsError: true });
    await check('missing versions on both the update row and the container do not match', { status: 'rolling_back', previousVersion: null, version: null, expectsError: true });
    await check('interrupted rollback leaves a running container alone', { status: 'rolling_back', running: true });
    await check('interrupted rollback skips a missing container', { status: 'rolling_back', missing: true });
    await check('startup removes an exited helper even without a container or backup', {
      status: 'rolling_back', phase: 'extracting', backupExists: false, missing: true, helper: 'exited-helper', helperState: 'exited',
    });
    await check('interrupted backup starts the stopped container using the newest active row', { status: 'backing_up', expectsStart: true, olderStatus: 'rolling_back' });
    await check('interrupted migration starts the stopped container', { status: 'migrating', expectsStart: true });
    await check('no active rows cause no container operations');
    console.log('\n19 passed');
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
