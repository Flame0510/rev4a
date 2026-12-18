#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Resolve extensionless TypeScript imports the way the app bundler does.
register('data:text/javascript,' + encodeURIComponent(`
import { existsSync } from 'node:fs';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    for (const extension of ['.ts', '.js']) {
      const url = new URL(specifier + extension, context.parentURL);
      if (existsSync(url)) return next(url.href, context);
    }
  }
  return next(specifier, context);
}
`));

const Database = createRequire(import.meta.url)('better-sqlite3');
const { recentEvents } = await import('../lib/agent-sessions-db.ts');
const { EVENT_GROUPS, eventGroup } = await import('../lib/patterns/eventGroups.ts');
const TS = 1_800_000_000_000;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rev4a-events-test-'));
  const file = join(dir, 'events.db');
  const db = new Database(file);
  let reader;
  t.after(() => {
    reader?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, session_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT);
    CREATE TABLE agent_sessions (container TEXT, session_key TEXT, label TEXT, agent_name TEXT, PRIMARY KEY (container, session_key));
    INSERT INTO agent_sessions VALUES ('alpha', 'run', 'Alpha run', 'Alpha');
    INSERT INTO agent_sessions VALUES ('beta', 'run', 'Beta run', 'Beta');
  `);
  const insert = db.prepare('INSERT INTO events (ts, session_id, type, data) VALUES (?, ?, ?, ?)');
  const add = (type, options = {}) => Number(insert.run(
    options.ts ?? TS, options.session ?? 'run', type,
    options.data ?? JSON.stringify({ container: options.container ?? 'alpha' }),
  ).lastInsertRowid);
  return { db, add, openReadOnly() {
    reader = new Database(file, { readonly: true });
    return reader;
  } };
}

test('three filtered pages preserve timestamp ties and leave no gaps or duplicate ids', (t) => {
  const { add, openReadOnly } = fixture(t);
  const expected = [];
  for (let i = 0; i < 75; i++) {
    expected.unshift(add('session_failed', { ts: TS + Math.floor(i / 36) }));
    add('session_failed', { container: 'beta' });
    add('session_started');
    add('agent_deleted', { session: 'system:agents' });
    add('session_failed', { session: 'system:legacy' });
    add('session_failed', { data: 'invalid JSON' });
  }

  const db = openReadOnly();
  const opts = { limit: 30, group: 'errors', container: 'alpha' };
  const first = recentEvents(db, opts);
  const newer = add('session_failed', { ts: TS + 10 });
  const second = recentEvents(db, { ...opts, before: first.at(-1) });
  const third = recentEvents(db, { ...opts, before: second.at(-1) });
  const all = [...first, ...second, ...third];
  assert.deepEqual([first.length, second.length, third.length], [30, 30, 15]);
  assert.equal(first.at(-1).ts, second[0].ts);
  assert.equal(second.at(-1).ts, third[0].ts);
  assert.deepEqual(all.map((row) => row.id), expected);
  assert.equal(new Set(all.map((row) => row.id)).size, expected.length);
  assert.ok(all.every((row) => row.container === 'alpha' && row.session_label === 'Alpha run' && row.agent_name === 'Alpha'));
  assert.equal(recentEvents(db, opts)[0].id, newer);
});

test('legacy newest-first results and ascending stream reads retain their exact shape and order', (t) => {
  const { db, add } = fixture(t);
  add('session_started', { ts: TS + 1 });
  add('session_ended', { container: 'beta' });
  add('session_ended', { data: 'invalid JSON' });
  const container = "CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.container') END";
  const legacyQuery = `SELECT e.*, s.label AS session_label, s.agent_name AS agent_name, ${container} AS container
    FROM events e LEFT JOIN agent_sessions s ON s.session_key = e.session_id AND s.container = ${container}
    WHERE e.id > ? ORDER BY e.ts DESC, e.id DESC LIMIT ?`;
  assert.equal(JSON.stringify(recentEvents(db, { limit: 3 })), JSON.stringify(db.prepare(legacyQuery).all(0, 3)));
  assert.deepEqual(recentEvents(db, { limit: 10, afterId: 1, ascending: true }).map((row) => row.id), [2, 3]);
});

test('the SQL and UI each assign every event to exactly one group, with errors first', (t) => {
  const { db, add } = fixture(t);
  const cases = [
    ['session_failed', 'errors'], ['session_aborted', 'errors'], ['fail', 'errors'], ['spawn_timeout', 'errors'],
    ['unexpected_ERROR', 'errors'], ['upstream_failure', 'errors', 'system:agents'],
    ['system_anomaly', 'system', 'system'], ['agent_created', 'system'], ['agent_deleted', 'system'],
    ['other', 'system', 'system'], ['other', 'system', 'system:legacy'],
    ['session_started', 'sessions'], ['subagent_spawned', 'sessions'], ['session_ended', 'sessions'],
    ['spawn', 'sessions'], ['complete', 'sessions'], ['other', 'sessions', 'systems'],
  ];
  const byGroup = new Map(EVENT_GROUPS.map((group) => [group, []]));
  for (const [type, group, session] of cases) {
    assert.equal(eventGroup(type, session), group);
    byGroup.get(group).unshift(add(type, { session }));
  }
  for (const [group, ids] of byGroup) {
    assert.deepEqual(recentEvents(db, { group, limit: 30 }).map((row) => row.id), ids);
  }
  assert.deepEqual(recentEvents(db, { group: 'system', container: 'alpha', limit: 30 }).map((row) => row.type),
    ['agent_deleted', 'agent_created']);
});

test('filtered reads still find containers on an older database without the session table', (t) => {
  const { db, add } = fixture(t);
  db.exec('DROP TABLE agent_sessions');
  const id = add('session_started');
  const [row] = recentEvents(db, { container: 'alpha', limit: 30 });
  assert.equal(row.id, id);
  assert.equal(row.container, 'alpha');
  assert.equal(row.session_label, null);
  assert.equal(recentEvents(db, { limit: 30 })[0].container, null);
});
