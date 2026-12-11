#!/usr/bin/env node
// Run with node scripts/bench-agent-live.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { RUNNING_SESSIONS_SQL } from '../lib/agent-live.ts';
import sessionSchema from '../lib/agent-sessions.js';

const CONTAINERS = 200;
const ROWS_PER_CONTAINER = 2_000;
const OPEN_PER_CONTAINER = 1_800;
const RUNS = 5;
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const OLD_RUNNING_SESSIONS_SQL = `
  WITH latest AS (
    SELECT container, MAX(COALESCE(updated_at, started_at)) AS lastActivityAt,
           MAX(last_seen_at) AS seenAt
      FROM agent_sessions
     WHERE gone_at IS NULL
     GROUP BY container
  )
  SELECT latest.container,
         COUNT(s.session_key) AS running,
         COUNT(*) FILTER (WHERE s.kind = 'subagent' OR s.session_key LIKE 'agent:%:subagent:%') AS subagents,
         latest.lastActivityAt,
         latest.seenAt
    FROM latest
    LEFT JOIN agent_sessions s
      ON s.container = latest.container AND s.gone_at IS NULL AND s.status = 'running'
     AND s.last_seen_at >= latest.seenAt - ${10 * MIN}
   GROUP BY latest.container`;

function measureRollup(db, sql) {
  const times = [];
  let rows;
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    rows = db.prepare(sql).all();
    times.push(performance.now() - start);
  }
  const first = times[0];
  const median = times.sort((a, b) => a - b)[Math.floor(RUNS / 2)];
  return { rows, first, median };
}

const dir = mkdtempSync(join(tmpdir(), 'rev4a-agent-live-'));
let db;
try {
  db = new Database(join(dir, 'events.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(sessionSchema.CREATE_TABLES_SQL);
  const insert = db.prepare(`INSERT INTO agent_sessions
    (container, session_key, kind, status, started_at, updated_at, last_seen_at, gone_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (let agent = 0; agent < CONTAINERS; agent++) {
      const container = `container-${agent}`;
      for (let row = 0; row < ROWS_PER_CONTAINER; row++) {
        const subagent = row % 2 === 0;
        const key = `agent:main:${subagent ? 'subagent' : 'dashboard'}:${row}`;
        const seenAt = row < 20 ? NOW - row * 30_000 : NOW - DAY - row * MIN;
        insert.run(container, key, subagent ? 'subagent' : 'dashboard', row % 5 === 0 ? 'running' : 'done',
          seenAt - MIN, row % 3 === 0 ? null : seenAt, seenAt, row < OPEN_PER_CONTAINER ? null : NOW);
      }
    }
  })();
  const sqlite = db.prepare('SELECT sqlite_version() AS version').get().version;
  const old = measureRollup(db, OLD_RUNNING_SESSIONS_SQL);
  const start = performance.now();
  db.exec(sessionSchema.LIVE_INDEXES_SQL);
  const indexMs = performance.now() - start;
  const updated = measureRollup(db, RUNNING_SESSIONS_SQL);
  assert.equal(old.rows.length, CONTAINERS);
  assert.deepEqual(updated.rows, old.rows);

  const ms = (value) => `${value.toFixed(2)} ms`;
  console.log(`Node ${process.version}, SQLite ${sqlite}`);
  console.log(`Fixture: ${CONTAINERS * ROWS_PER_CONTAINER} rows (${CONTAINERS * OPEN_PER_CONTAINER} open), ${CONTAINERS} containers, WAL`);
  console.log(`Old rollup: ${ms(old.first)} first, ${ms(old.median)} median of ${RUNS}`);
  console.log(`One-time index build: ${ms(indexMs)}`);
  console.log(`New rollup: ${ms(updated.first)} first, ${ms(updated.median)} median of ${RUNS}`);
  console.log(`Median speedup: ${(old.median / updated.median).toFixed(1)}x, identical results`);
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
