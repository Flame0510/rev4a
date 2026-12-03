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
const recovery = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'recoverInterruptedUpdates');
assert.ok(recovery);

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
      (agent_id, status, from_version, to_version, backup_file, baseline_json, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'pre-update.tar.gz', '{}', 1, 2) RETURNING *`);
    const read = db.prepare('SELECT * FROM agent_upgrades WHERE id = ?');

    async function check(description, {
      status, version = toVersion, previousVersion = fromVersion, running = false, missing = false,
      expectsStart = false, expectsError = false, olderStatus, lookupFails = false,
    } = {}) {
      const older = olderStatus && insert.get(agentId, olderStatus, fromVersion, toVersion);
      const row = status && insert.get(agentId, status, previousVersion, toVersion);
      const markTime = now;
      const inspected = [];
      const started = [];
      const warnings = [];
      const versionReads = [];
      const images = [{ id: 'image-id', version }];
      let listings = 0;
      const { recoverInterruptedUpdates } = load(recovery.getText(source), {
        ...state,
        console: { warn: (warning) => warnings.push(warning) },
        inspectAgentContainer: async (id) => {
          inspected.push(id);
          return missing ? null : { Id: 'container-id', Name: '/agent-name', Image: 'image-id', State: { Running: running } };
        },
        listLocalAgentImages: async () => { listings++; return images; },
        containerOpenClawVersion: async (container, localImages) => {
          versionReads.push({ container: { ...container }, correctImages: localImages === images });
          if (lookupFails) throw new Error('Image version lookup failed');
          return version;
        },
        startAndVerifyContainer: async (id, name) => { started.push([id, name]); return { ok: true }; },
      });

      assert.equal(await recoverInterruptedUpdates(), Number(!!row) + Number(!!older));
      assert.deepEqual(inspected, row ? [agentId] : []);
      assert.deepEqual(started, expectsStart ? [[agentId, 'agent-name']] : []);
      assert.deepEqual(warnings, expectsError ? [`[agent:update] ${agentId}: a rollback (row ${row.id}) was interrupted by a Rev4a restart; the agent stays stopped instead of starting another OpenClaw version on the restored data. Use Roll back in its OPENCLAW VERSION section if it is offered (it needs the pre-update backup and its previous version).`] : []);
      const checksVersion = status === 'rolling_back' && !running && !missing;
      assert.equal(listings, checksVersion ? 1 : 0);
      assert.deepEqual(versionReads, checksVersion ? [{
        container: { id: 'container-id', name: 'agent-name', imageId: 'image-id', running: false },
        correctImages: true,
      }] : []);

      for (const active of [older, row].filter(Boolean)) {
        assert.deepEqual(read.get(active.id), {
          ...active,
          status: 'interrupted',
          // The row keeps the standard text: the panel matches it exactly to offer Roll back.
          error: `Rev4a restarted while this step was running: ${active.status}`,
          updated_at: markTime,
          finished_at: markTime,
        });
      }
      console.log(`ok   ${description}`);
    }

    await check('interrupted rollback leaves the outgoing version stopped, keeps the standard row text and logs the guidance', { status: 'rolling_back', expectsError: true, olderStatus: 'backing_up' });
    await check('interrupted rollback starts a stopped container rebuilt on the previous version', { status: 'rolling_back', version: fromVersion, expectsStart: true });
    await check('interrupted rollback leaves an unreadable version stopped', { status: 'rolling_back', version: null, expectsError: true });
    await check('interrupted rollback leaves a container stopped when the version lookup throws', { status: 'rolling_back', lookupFails: true, expectsError: true });
    await check('missing versions on both the update row and the container do not match', { status: 'rolling_back', previousVersion: null, version: null, expectsError: true });
    await check('interrupted rollback leaves a running container alone', { status: 'rolling_back', running: true });
    await check('interrupted rollback skips a missing container', { status: 'rolling_back', missing: true });
    await check('interrupted backup starts the stopped container using the newest active row', { status: 'backing_up', expectsStart: true, olderStatus: 'rolling_back' });
    await check('interrupted migration starts the stopped container', { status: 'migrating', expectsStart: true });
    await check('no active rows cause no container operations');
    console.log('\n10 passed');
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
