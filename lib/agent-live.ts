import type Database from 'better-sqlite3';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SESSION_FRESH_MS = 10 * 60 * 1000;
export const LIVE_SNAPSHOT_FRESH_MS = 60_000;

export type AgentSpend = { today: number };
export type AgentRunningSessions = {
  running: number;
  subagents: number;
  lastActivityAt: number | null;
  seenAt: number | null;
};
export type AgentsLive = {
  asOf: number;
  timezone: string;
  dayStart: number;
  costs: Record<string, AgentSpend> | null;
  sessions: Record<string, AgentRunningSessions> | null;
};

function dayFormatter(timeZone: string): Intl.DateTimeFormat {
  const options = { calendar: 'iso8601', year: 'numeric', month: 'numeric', day: 'numeric' } as const;
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' });
  }
}

/** Find when the local calendar date began, including days whose first clock reading skips midnight. */
export function localDayStartMs(nowMs: number, timeZone: string): number {
  const formatter = dayFormatter(timeZone);
  const today = formatter.format(nowMs);
  let before = Math.floor(nowMs) - 2 * DAY_MS;
  let start = Math.floor(nowMs);
  while (start - before > 1) {
    const middle = Math.floor((before + start) / 2);
    if (formatter.format(middle) === today) start = middle;
    else before = middle;
  }
  return start;
}

export const SPEND_TODAY_SQL = `
  SELECT agent, SUM(cost) AS today
    FROM proxy_usage_hourly
   WHERE hour >= ?
   GROUP BY agent`;

// Seek to the first open container and then past each container's rows to the next.
// The empty string is the lower bound for the non-NULL TEXT container key.
// The open-row indexes also supply both maxima and the running rows in the freshness range.
export const RUNNING_SESSIONS_SQL = `
  WITH RECURSIVE containers(container) AS (
    SELECT (
      SELECT container FROM agent_sessions INDEXED BY idx_agent_sessions_open_seen
       WHERE gone_at IS NULL AND container >= ''
       ORDER BY container LIMIT 1
    )
    UNION ALL
    SELECT (
      SELECT container FROM agent_sessions INDEXED BY idx_agent_sessions_open_seen
       WHERE gone_at IS NULL AND container > containers.container
       ORDER BY container LIMIT 1
    )
      FROM containers
     WHERE containers.container IS NOT NULL
  ),
  latest AS MATERIALIZED (
    SELECT containers.container,
           (SELECT COALESCE(updated_at, started_at)
              FROM agent_sessions INDEXED BY idx_agent_sessions_open_activity
             WHERE gone_at IS NULL AND container = containers.container
             ORDER BY COALESCE(updated_at, started_at) DESC LIMIT 1) AS lastActivityAt,
           (SELECT last_seen_at FROM agent_sessions INDEXED BY idx_agent_sessions_open_seen
             WHERE gone_at IS NULL AND container = containers.container
             ORDER BY last_seen_at DESC LIMIT 1) AS seenAt
      FROM containers
     WHERE containers.container IS NOT NULL
  )
  SELECT latest.container,
         COUNT(s.session_key) AS running,
         COUNT(*) FILTER (WHERE s.kind = 'subagent' OR s.session_key LIKE 'agent:%:subagent:%') AS subagents,
         latest.lastActivityAt,
         latest.seenAt
    FROM latest
    LEFT JOIN agent_sessions s INDEXED BY idx_agent_sessions_open_status_seen
      ON s.container = latest.container AND s.gone_at IS NULL AND s.status = 'running'
     AND s.last_seen_at >= latest.seenAt - ${SESSION_FRESH_MS}
   GROUP BY latest.container`;

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function readSpendToday(db: Database.Database | null, dayStartMs: number): AgentsLive['costs'] {
  if (!db || !hasTable(db, 'proxy_usage_hourly')) return null;
  const hour = Math.floor(dayStartMs / HOUR_MS) * (HOUR_MS / 1000);
  const rows = db.prepare(SPEND_TODAY_SQL).all(hour) as (AgentSpend & { agent: string })[];
  return Object.fromEntries(rows.map(({ agent, today }) => [agent, { today }]));
}

// The rollup without the open-row indexes (the query before PERF-15). Roll up only rows with
// gone_at IS NULL. A row can remain after an incomplete listing or a cron run, so compare its
// observation time with the latest for its own container.
export const UNINDEXED_RUNNING_SESSIONS_SQL = `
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
     AND s.last_seen_at >= latest.seenAt - ${SESSION_FRESH_MS}
   GROUP BY latest.container`;

export function spendTodayFor(
  costs: AgentsLive['costs'] | undefined, agentId: string, containerName: string,
): number | undefined {
  if (!costs) return undefined;
  const byId = Object.hasOwn(costs, agentId) ? costs[agentId].today : undefined;
  if (agentId === containerName || !Object.hasOwn(costs, containerName)) return byId;
  return (byId ?? 0) + costs[containerName].today;
}

export function readRunningSessions(db: Database.Database | null): AgentsLive['sessions'] {
  if (!db || !hasTable(db, 'agent_sessions')) return null;
  let statement: Database.Statement;
  try {
    statement = db.prepare(RUNNING_SESSIONS_SQL);
  } catch (error) {
    // The indexes are missing: the writer has not built them yet, or the build failed (a full disk).
    // The grouped query is faster than the seeks without their indexes.
    if (!(error instanceof Error) || !error.message.startsWith('no such index: idx_agent_sessions_open_')) {
      throw error;
    }
    statement = db.prepare(UNINDEXED_RUNNING_SESSIONS_SQL);
  }
  // The collector stores the activity timestamps and its own last_seen_at in Unix milliseconds.
  const rows = statement.all() as
    (AgentRunningSessions & { container: string })[];
  return Object.fromEntries(rows.map(({ container, ...sessions }) => [container, sessions]));
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', useGrouping: false });

export function formatSpendToday(today: number | null | undefined, showZero = true): string | null {
  if (today === null) return null;
  if (typeof today !== 'number' || !Number.isFinite(today) || today <= 0) {
    return showZero ? '$0.00 today' : null;
  }
  if (today < 0.01) return '<$0.01 today';
  return `${usd.format(today)} today`;
}

function relativeAge(at: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatRunningSessions(
  running: boolean,
  sessions: AgentRunningSessions | null,
  nowMs: number,
): { text: string; title?: string; active: boolean } | null {
  if (!running) return null;
  const seenAt = sessions?.seenAt;
  const hasSeenAt = typeof seenAt === 'number' && Number.isFinite(seenAt);
  if (!sessions || !hasSeenAt || nowMs - seenAt > SESSION_FRESH_MS) {
    return {
      text: '–',
      title: hasSeenAt ? `Session data last updated ${relativeAge(seenAt, nowMs)}` : 'Session data not updated yet',
      active: false,
    };
  }
  if (sessions.running === 0) {
    const lastActivityAt = sessions.lastActivityAt;
    return {
      text: 'idle',
      title: typeof lastActivityAt === 'number' && Number.isFinite(lastActivityAt)
        ? `Last activity ${relativeAge(lastActivityAt, nowMs)}`
        : 'Last activity unknown',
      active: false,
    };
  }
  const subagents = sessions.subagents > 0 ? ` · ${sessions.subagents} sub` : '';
  return { text: `● ${sessions.running} running${subagents}`, active: true };
}

export function formatAgentsLiveTitle(snapshot: AgentsLive, nowMs: number): string {
  return `Updated ${relativeAge(snapshot.asOf, nowMs)} · sessions can lag by a few minutes · estimated USD for calls metered by the Rev4a proxy since midnight (${snapshot.timezone}), excluding subscription calls`;
}

export function isSpendFromToday(snapshot: AgentsLive, nowMs: number): boolean {
  const formatter = dayFormatter(snapshot.timezone);
  return formatter.format(snapshot.asOf) === formatter.format(nowMs);
}
