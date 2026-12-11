import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import sessionSchema from '../lib/agent-sessions.js';
import proxySchema from '../lib/proxy-usage.js';
import {
  formatAgentsLiveTitle, formatRunningSessions, formatSpendToday, isSpendFromToday,
  localDayStartMs, readRunningSessions, readSpendToday, RUNNING_SESSIONS_SQL, spendTodayFor, SPEND_TODAY_SQL,
} from '../lib/agent-live.ts';

const NOW = Date.parse('2026-03-29T12:00:00Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

// The rollup before PERF-15, kept as the equivalence oracle.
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

test('spend joins the agent ID and container name without counting an alias twice', () => {
  const costs = { id: { today: 1.25 }, container: { today: 2.5 }, zero: { today: 0 } };
  assert.equal(spendTodayFor(costs, 'id', 'container'), 3.75);
  assert.equal(spendTodayFor(costs, 'container', 'container'), 2.5);
  assert.equal(spendTodayFor(costs, 'id', 'missing'), 1.25);
  assert.equal(spendTodayFor(costs, 'missing', 'container'), 2.5);
  assert.equal(spendTodayFor(costs, 'missing', 'zero'), 0);
  assert.equal(spendTodayFor(costs, 'missing', 'constructor'), undefined);
  assert.equal(spendTodayFor(null, 'id', 'container'), undefined);
  assert.equal(spendTodayFor(undefined, 'id', 'container'), undefined);
});

function database(t, schema) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  if (schema) db.exec(schema);
  return db;
}

test('local midnight uses the offset at midnight, even on a DST day', () => {
  const cases = [
    ['Europe/Rome', '2026-01-15T12:00:00Z', '2026-01-14T23:00:00Z'],
    ['Europe/Rome', '2026-03-29T12:00:00Z', '2026-03-28T23:00:00Z'],
    ['Europe/Rome', '2026-10-25T12:00:00Z', '2026-10-24T22:00:00Z'],
    ['Asia/Kathmandu', '2026-03-29T12:00:00Z', '2026-03-28T18:15:00Z'],
    ['America/Sao_Paulo', '2018-11-04T12:00:00Z', '2018-11-04T03:00:00Z'],
    ['UTC', '2026-03-29T12:00:00Z', '2026-03-29T00:00:00Z'],
    ['Invalid/Zone', '2026-03-29T12:00:00Z', '2026-03-29T00:00:00Z'],
  ];
  for (const [zone, now, start] of cases) {
    assert.equal(localDayStartMs(Date.parse(now), zone), Date.parse(start), `${zone} at ${now}`);
  }
});

test('absent sources return null and empty tables return empty maps', (t) => {
  const empty = database(t);
  assert.equal(readSpendToday(null, NOW), null);
  assert.equal(readRunningSessions(null), null);
  assert.equal(readSpendToday(empty, NOW), null);
  assert.equal(readRunningSessions(empty), null);
  empty.exec(proxySchema.CREATE_TABLE_SQL);
  empty.exec(sessionSchema.CREATE_TABLES_SQL + sessionSchema.LIVE_INDEXES_SQL);
  assert.deepEqual(readSpendToday(empty, NOW), {});
  assert.deepEqual(readRunningSessions(empty), {});
});

test('spend sums buckets per agent starting at the hour containing local midnight', (t) => {
  const db = database(t, proxySchema.CREATE_TABLE_SQL);
  const start = localDayStartMs(NOW, 'Asia/Kathmandu');
  const firstHour = proxySchema.hourBucket(start);
  const insert = db.prepare("INSERT INTO proxy_usage_hourly (hour, agent, provider, model, cost) VALUES (?, ?, 'provider', ?, ?)");
  insert.run(firstHour - proxySchema.HOUR_S, 'a', 'one', 19);
  insert.run(firstHour, 'a', 'one', 0.001);
  insert.run(firstHour, 'a', 'two', 0.004);
  insert.run(firstHour + proxySchema.HOUR_S, 'a', 'one', 0.03125);
  insert.run(firstHour, 'b', 'one', 0.0625);
  insert.run(firstHour, '__proto__', 'one', 0.125);
  const costs = readSpendToday(db, start);
  assert.deepEqual(costs, { a: { today: 0.03625 }, b: { today: 0.0625 }, ['__proto__']: { today: 0.125 } });
});

test('running, subagent, idle and stale containers use the collector timestamps in milliseconds', (t) => {
  const db = database(t, sessionSchema.CREATE_TABLES_SQL);
  const insert = db.prepare(`INSERT INTO agent_sessions
    (container, session_key, kind, status, started_at, updated_at, last_seen_at, gone_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('one', 'main', 'main', 'running', NOW - 10 * DAY, NOW - 9 * DAY, NOW - MIN, null);
  insert.run('one', 'sub', 'subagent', 'running', NOW - 3000, NOW - 2000, NOW - 200, null);
  insert.run('one', 'cron-run', 'cron_run', 'running', NOW - 2500, NOW - 1100, NOW - 300, null);
  insert.run('one', 'agent:main:subagent:child', 'other', 'running', NOW - DAY, null, NOW - 100 - 10 * MIN, null);
  insert.run('one', 'old-cron-run', 'cron_run', 'running', NOW - DAY, null, NOW - 101 - 10 * MIN, null);
  insert.run('one', 'unseen', 'subagent', 'running', NOW - DAY, null, null, null);
  insert.run('one', 'done', 'subagent', 'done', NOW - 6000, NOW - 5000, NOW - 100, null);
  insert.run('one', 'gone', 'subagent', 'running', NOW, NOW, NOW, NOW);
  insert.run('idle', 'main', 'main', 'done', NOW - 9 * DAY, null, NOW - MIN, null);
  insert.run('stale', 'main', 'main', 'running', NOW - DAY, null, null, null);
  insert.run('old-container', 'main', 'main', 'running', NOW - DAY, null, NOW - DAY, null);
  const expected = {
    one: { running: 4, subagents: 2, lastActivityAt: NOW - 1100, seenAt: NOW - 100 },
    idle: { running: 0, subagents: 0, lastActivityAt: NOW - 9 * DAY, seenAt: NOW - MIN },
    stale: { running: 0, subagents: 0, lastActivityAt: NOW - DAY, seenAt: null },
    'old-container': { running: 1, subagents: 0, lastActivityAt: NOW - DAY, seenAt: NOW - DAY },
  };
  assert.deepEqual(readRunningSessions(db), expected, 'read before the upgrade builds the indexes');
  db.exec(sessionSchema.CREATE_TABLES_SQL + sessionSchema.LIVE_INDEXES_SQL);
  assert.deepEqual(readRunningSessions(db), expected, 'read after the upgrade builds the indexes');
});

test('the indexed session rollup matches the old SQL on seeded randomized fixtures', (t) => {
  const db = database(t, sessionSchema.CREATE_TABLES_SQL + sessionSchema.LIVE_INDEXES_SQL);
  const insert = db.prepare(`INSERT INTO agent_sessions
    (container, session_key, kind, status, started_at, updated_at, last_seen_at, gone_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const oldRollup = db.prepare(OLD_RUNNING_SESSIONS_SQL);
  const timestamps = [null, NOW - DAY, NOW - 10 * MIN - 1, NOW - 10 * MIN, NOW - 10 * MIN + 1, NOW];
  const kinds = [null, 'main', 'subagent', 'cron_run'];
  const statuses = [null, '', 'running', 'done', 'failed'];
  const containers = ['', 'Agent', 'agent', 'agent-2', '__proto__'];

  for (const seed of [7, 42, 12345, 654321]) {
    let state = seed;
    const pick = (values) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return values[Math.floor(state / 2 ** 32 * values.length)];
    };
    db.transaction(() => {
      db.exec('DELETE FROM agent_sessions');
      for (let i = 0; i < 500; i++) {
        const key = pick(['agent:main:main:', 'agent:main:subagent:', 'AGENT:main:SUBAGENT:']) + i;
        const goneAt = pick([null, null, null, NOW]);
        insert.run(pick(containers), key, pick(kinds), pick(statuses),
          pick(timestamps), pick(timestamps), pick(timestamps), goneAt);
      }
      insert.run('gone-only', 'gone', 'subagent', 'running', NOW, NOW, NOW, NOW);
      insert.run('all-null', 'agent:main:subagent:unseen', null, 'running', null, null, null, null);
      insert.run('boundary', 'latest', 'main', 'done', NOW, NOW - 1, NOW, null);
      insert.run('boundary', 'latest-tied', null, null, NOW - 1, null, NOW, null);
      insert.run('boundary', 'agent:main:subagent:exact', null, 'running', null, null, NOW - 10 * MIN, null);
      insert.run('boundary', 'just-outside', 'subagent', 'running', null, null, NOW - 10 * MIN - 1, null);
      insert.run('boundary', 'gone', 'subagent', 'running', NOW + 1, NOW + 1, NOW + 1, NOW);
    })();

    const expected = Object.fromEntries(oldRollup.all().map(({ container, ...sessions }) => [container, sessions]));
    const actual = readRunningSessions(db);
    assert.deepEqual(actual, expected, `seed ${seed}`);
    assert.deepEqual(actual.boundary, { running: 1, subagents: 1, lastActivityAt: NOW - 1, seenAt: NOW });
    assert.deepEqual(actual['all-null'], { running: 0, subagents: 0, lastActivityAt: null, seenAt: null });
    assert.ok(!Object.hasOwn(actual, 'gone-only'));
  }
});

test('display formatting covers spend, session freshness, stopped agents and the snapshot age', (t) => {
  for (const [value, expected] of [
    [0, '$0.00 today'], [0.004, '<$0.01 today'], [0.005, '<$0.01 today'],
    [0.01, '$0.01 today'], [12.345, '$12.35 today'], [null, null], [NaN, '$0.00 today'],
    [undefined, '$0.00 today'], [-1, '$0.00 today'], [Infinity, '$0.00 today'],
  ]) {
    assert.equal(formatSpendToday(value), expected);
  }
  assert.equal(formatSpendToday(0, false), null);
  assert.equal(formatSpendToday(NaN, false), null);
  assert.equal(formatSpendToday(0.004, false), '<$0.01 today');
  const recent = { running: 2, subagents: 1, lastActivityAt: NOW - 3 * MIN, seenAt: NOW - 10 * MIN };
  assert.deepEqual(formatRunningSessions(true, recent, NOW), { text: '● 2 running · 1 sub', active: true });
  assert.deepEqual(formatRunningSessions(true, { ...recent, subagents: 0 }, NOW), { text: '● 2 running', active: true });
  assert.deepEqual(formatRunningSessions(true, { ...recent, running: 0, subagents: 0 }, NOW), {
    text: 'idle', title: 'Last activity 3m ago', active: false,
  });
  const expired = formatRunningSessions(true, recent, NOW + 1);
  assert.deepEqual(expired, {
    text: '–', title: 'Session data last updated 10m ago', active: false,
  });
  assert.deepEqual(formatRunningSessions(true, { ...recent, seenAt: null }, NOW), {
    text: '–', title: 'Session data not updated yet', active: false,
  });
  const invalid = formatRunningSessions(true, { ...recent, seenAt: NaN }, NOW);
  assert.deepEqual(invalid, { text: '–', title: 'Session data not updated yet', active: false });
  assert.equal(formatRunningSessions(true, null, NOW).text, '–');
  assert.equal(formatRunningSessions(false, recent, NOW), null);
  const snapshot = { asOf: NOW, timezone: 'Europe/Rome', dayStart: localDayStartMs(NOW, 'Europe/Rome'), costs: {}, sessions: null };
  assert.equal(formatAgentsLiveTitle(snapshot, NOW + MIN),
    'Updated 1m ago · sessions can lag by a few minutes · estimated USD for calls metered by the Rev4a proxy since midnight (Europe/Rome), excluding subscription calls');
  assert.equal(isSpendFromToday(snapshot, Date.parse('2026-03-29T21:59:59Z')), true);
  assert.equal(isSpendFromToday(snapshot, Date.parse('2026-03-29T22:00:00Z')), false);
  t.diagnostic(`spend (NaN, undefined, negative): ${[NaN, undefined, -1].map((value) => formatSpendToday(value)).join(', ')}`);
  t.diagnostic(`sessions (exactly 10m, 10m + 1 ms, NaN): ${formatRunningSessions(true, recent, NOW).text}; ${expired.text} (${expired.title}); ${invalid.text} (${invalid.title})`);
});

test('both rollups use index ranges on large tables', (t) => {
  const events = database(t, sessionSchema.CREATE_TABLES_SQL + sessionSchema.LIVE_INDEXES_SQL);
  const costs = database(t, proxySchema.CREATE_TABLE_SQL);
  const insertSession = events.prepare(`INSERT INTO agent_sessions
    (container, session_key, kind, status, updated_at, last_seen_at, gone_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertCost = costs.prepare("INSERT INTO proxy_usage_hourly (hour, agent, provider, model, cost) VALUES (?, ?, 'provider', 'model', 0.125)");
  const cutoff = proxySchema.hourBucket(localDayStartMs(NOW, 'UTC'));

  events.transaction(() => {
    for (let i = 0; i < 200_000; i++) {
      const current = i % 100 < 10;
      insertSession.run(`container-${Math.floor(i / 10_000)}`, `session-${i}`, i % 2 ? 'main' : 'subagent',
        i % 100 < 2 ? 'running' : 'done', NOW - (i % 100) * DAY, current ? NOW : NOW - DAY, current ? null : NOW - DAY);
    }
  })();
  costs.transaction(() => {
    for (let i = 0; i < 100_000; i++) {
      const hour = cutoff + (11 - Math.floor(i / 20)) * proxySchema.HOUR_S;
      insertCost.run(hour, `agent-${i % 20}`);
    }
  })();

  const plan = (db, sql, ...parameters) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters).map((row) => row.detail);
  const sessionPlan = plan(events, RUNNING_SESSIONS_SQL);
  const costPlan = plan(costs, SPEND_TODAY_SQL, cutoff);
  const sessionDetails = sessionPlan.join('\n');
  assert.doesNotMatch(sessionDetails, /\bSCAN (agent_sessions|s)\b|USE TEMP B-TREE FOR ORDER BY/);
  assert.equal(sessionDetails.match(/SEARCH agent_sessions USING (?:COVERING )?INDEX idx_agent_sessions_open_seen \(container>\?\)/g)?.length, 2);
  assert.match(sessionDetails, /SEARCH agent_sessions USING (?:COVERING )?INDEX idx_agent_sessions_open_seen \(container=\?\)/);
  assert.match(sessionDetails, /SEARCH agent_sessions USING (?:COVERING )?INDEX idx_agent_sessions_open_activity \(container=\?\)/);
  assert.match(sessionDetails, /SEARCH s USING (?:COVERING )?INDEX idx_agent_sessions_open_status_seen \(container=\? AND status=\? AND last_seen_at>\?\)/);
  assert.match(costPlan.join('\n'), /SEARCH proxy_usage_hourly USING INDEX .* \(hour>\?\)/);

  let start = performance.now();
  const sessions = readRunningSessions(events);
  const sessionMs = performance.now() - start;
  const dayStart = localDayStartMs(NOW, 'UTC');
  start = performance.now();
  const spend = readSpendToday(costs, dayStart);
  const costMs = performance.now() - start;
  assert.equal(Object.keys(sessions).length, 20);
  assert.equal(sessions['container-0'].running, 200);
  assert.equal(Object.keys(spend).length, 20);
  assert.equal(spend['agent-0'].today, 1.5);
  assert.ok(sessionMs < 2_000, `Session rollup took ${sessionMs.toFixed(2)} ms`);
  assert.ok(costMs < 1_000, `Spend rollup took ${costMs.toFixed(2)} ms`);
  t.diagnostic(`sessions plan: ${sessionPlan.join(' | ')}`);
  t.diagnostic(`spend plan: ${costPlan.join(' | ')}`);
  t.diagnostic(`first in-memory reads: 200,000 session rows in ${sessionMs.toFixed(2)} ms, 100,000 proxy rows in ${costMs.toFixed(2)} ms`);
});
