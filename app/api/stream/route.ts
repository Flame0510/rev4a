import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { type NextRequest } from 'next/server';
import { DB_PATH } from '@/lib/db';
import { COSTS_DB_PATH, openCostsDb } from '@/lib/costs-db';
import Database from 'better-sqlite3';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import {
  costsDbSignatures, fillCostsFromCostsDb, listSessions, liveEventsAfter, sessionsChanged, sessionsVersion, type Session,
} from '@/lib/agent-sessions-db';
import { dashboardCosts, readDashboardCosts, readDashboardSpendToday, utcDate } from '@/lib/agent-costs';
import { LIVE_EVENTS, type StreamMessage } from '@/lib/types';

export const dynamic = 'force-dynamic';

const POLL_MS = 5000;
const REFRESH_MS = 60_000;

type ReadHandle = { db: Database.Database; identity: string };

type Snapshot = {
  key: string;
  computedAt: number;
  validThrough: number;
  sessions: Session[];
  total: number;
  hashes?: Map<string, string>;
  costsFailed?: true;
};

const snapshots = new Map<string, Snapshot>();

function fileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : '';
}

function openReadHandle(path: string, open: () => Database.Database | null): ReadHandle | null {
  const identity = fileIdentity(path);
  const db = open();
  if (!db) return null;
  try {
    if (identity === fileIdentity(path)) return { db, identity };
    throw new Error('Database file replaced while opening');
  } catch (e) {
    db.close();
    throw e;
  }
}

function sessionsSnapshot(db: Database.Database, costsDb: Database.Database | null, key: string, now: number): Snapshot {
  for (const [cacheKey, entry] of snapshots) {
    if (now - entry.computedAt >= POLL_MS || now > entry.validThrough) snapshots.delete(cacheKey);
  }
  const shared = snapshots.get(key);
  if (shared) return shared;

  // Keep the count, rows and parent links in the same events.db read snapshot.
  const listed = db.transaction(() => listSessions(db, { now, stream: true }))();
  if (listed.error) throw new Error('Could not read the sessions');
  const snapshot: Snapshot = {
    key,
    computedAt: now,
    validThrough: listed.validThrough ?? Infinity,
    sessions: listed.sessions,
    total: listed.total,
  };
  try {
    snapshot.sessions = fillCostsFromCostsDb(costsDb, listed.sessions, true);
  } catch {
    // The events database read succeeded. Send the unpriced list and retry enrichment next poll.
    snapshot.costsFailed = true;
    return snapshot;
  }
  snapshots.set(key, snapshot);
  return snapshot;
}

function rowHashes(snapshot: Snapshot): Map<string, string> {
  return snapshot.hashes ??= new Map(snapshot.sessions.map((session) => [
    session.uid, createHash('sha256').update(JSON.stringify(session)).digest('base64'),
  ]));
}

function sessionsFrame(current: Snapshot, previous?: Snapshot): StreamMessage | undefined {
  const { sessions, total } = current;
  if (previous) {
    const before = rowHashes(previous);
    const after = rowHashes(current);
    const upsert = sessions.filter(({ uid }) => before.get(uid) !== after.get(uid));
    const remove = [...before.keys()].filter((uid) => !after.has(uid));
    if (!upsert.length && !remove.length && total === previous.total) return;
    if (upsert.length + remove.length <= sessions.length / 2) {
      return { type: 'sessions-delta', upsert, remove, total };
    }
  }
  return { type: 'sessions', data: sessions, total };
}

/** `?after=<id>`: the last event id the client holds. Anything but one safe non-negative integer is ignored. */
function eventCursor(values: string[]): number | null {
  if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
  const id = Number(values[0]);
  return Number.isSafeInteger(id) ? id : null;
}

export async function GET(request: NextRequest): Promise<Response> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  const { searchParams } = new URL(request.url);
  const delta = searchParams.get('delta') === '1';
  // Null until the first successful read, which sends the newest rows as the starting tail.
  let lastEventId = eventCursor(searchParams.getAll('after'));
  const generations = searchParams.getAll('generation');
  let lastGeneration = delta && generations.length === 1 && /^[a-f0-9]{64}$/.test(generations[0])
    ? generations[0] : null;
  let lastEventsIdentity: string | null = null;
  let lastSessionsVersion: number | null = null;
  let lastCostSignature = '';
  // Delta streams repeat the last spend they read when costs.db cannot be read, instead of $0.
  let lastToday = 0;
  let lastTodayDate = '';
  let lastSnapshot: Snapshot | undefined;
  let events: ReadHandle | null = null;
  let costs: ReadHandle | null = null;
  let costsSchema: number;
  let reopenAt = 0;
  const encoder = new TextEncoder();

  const closeEvents = () => {
    try { events?.db.close(); } catch { /* Retry with a new handle. */ }
    events = null;
  };
  const closeCosts = () => {
    try { costs?.db.close(); } catch { /* Retry with a new handle. */ }
    costs = null;
  };
  const closeDatabases = () => {
    closeEvents();
    closeCosts();
  };

  let cleanup: () => void;
  const stream = new ReadableStream({
    start(controller) {
      const send = (data: StreamMessage) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      const poll = () => {
        try {
          const now = Date.now();
          if (now >= reopenAt) {
            closeDatabases();
            reopenAt = now + REFRESH_MS;
          }
          // Legacy clients used to open fresh handles on every tick. Delta streams detect a
          // replacement on reconnect or when the shared events/sessions handle rotates.
          if (!delta && events && events.identity !== fileIdentity(DB_PATH)) closeEvents();
          events ??= openReadHandle(DB_PATH, () => new Database(DB_PATH, { readonly: true }));
          if (!events) return;
          const db = events.db;
          const generation = delta ? createHash('sha256').update(events.identity).digest('hex') : null;
          const replaced = (lastGeneration !== null && lastGeneration !== generation) ||
            (lastEventsIdentity !== null && lastEventsIdentity !== events.identity);
          let eventsFailed = false;
          let newEvents: ReturnType<typeof liveEventsAfter> | undefined;
          try {
            newEvents = liveEventsAfter(db, replaced ? null : lastEventId, LIVE_EVENTS, delta);
          } catch {
            eventsFailed = true;
          }

          let version = 0;
          let eventsSchema: number | undefined;
          let versionFailed = false;
          try {
            version = sessionsVersion(db, true);
            eventsSchema = db.pragma('schema_version', { simple: true }) as number;
          } catch {
            versionFailed = true;
            eventsFailed = true;
          }

          let signatures = { legacy: '', delta: '' };
          try {
            // Revalidate the daemon's tables after DDL, just as a fresh open would.
            if (costs && ((!delta && costs.identity !== fileIdentity(COSTS_DB_PATH)) ||
                costs.db.pragma('schema_version', { simple: true }) !== costsSchema)) closeCosts();
            if (!costs) {
              costs = openReadHandle(COSTS_DB_PATH, openCostsDb);
              if (costs) costsSchema = costs.db.pragma('schema_version', { simple: true }) as number;
            }
            if (costs) signatures = costsDbSignatures(costs.db);
          } catch {
            closeCosts();
          }

          let frame: StreamMessage | undefined;
          try {
            const key = JSON.stringify([
              events.identity, eventsSchema, costs?.identity, costs ? costsSchema : null, version, signatures.delta,
            ]);
            // A shared snapshot can predate our last poll. Refresh before the next poll could exceed 60 s.
            const needsDeltaSnapshot = !lastSnapshot || lastSnapshot.key !== key || now > lastSnapshot.validThrough ||
              now - lastSnapshot.computedAt > REFRESH_MS - POLL_MS || lastSnapshot.costsFailed;
            const needsLegacySnapshot = sessionsChanged(lastSessionsVersion, version) || lastCostSignature !== signatures.legacy;
            if (delta ? !versionFailed && needsDeltaSnapshot : needsLegacySnapshot) {
              const snapshot = sessionsSnapshot(db, costs?.db ?? null, key, now);
              if (snapshot.costsFailed) closeCosts();
              frame = sessionsFrame(snapshot, delta ? lastSnapshot : undefined);
              if (delta) {
                lastSnapshot = snapshot;
              } else {
                // The base route tracks the sampled meta version even when the sessions table is absent.
                lastSessionsVersion = version;
                lastCostSignature = signatures.legacy;
              }
            }
          } catch {
            eventsFailed = true;
          }

          let today = delta && lastTodayDate === utcDate(now) ? lastToday : 0;
          try {
            if (costs) {
              today = delta ? readDashboardSpendToday(costs.db, utcDate(now)).cost : readDashboardCosts(costs.db, now).today;
              lastToday = today;
              lastTodayDate = utcDate(now);
            } else if (!delta) {
              // The legacy spend read had its own open, which could succeed after the sessions open failed.
              today = dashboardCosts()?.today ?? 0;
            }
          } catch {
            closeCosts();
          }
          if (newEvents) {
            const { rows, cursor, snapshot } = newEvents;
            if (rows.length || snapshot) {
              send({ type: 'events', data: rows,
                ...(generation ? { cursor, generation } : {}),
                ...(snapshot ? { reset: true, snapshot } : {}),
              });
            }
            // Commit the checkpoint only after enqueue; quiet polls keep the same watermark.
            lastEventId = cursor;
            lastGeneration = generation;
            lastEventsIdentity = events.identity;
          }
          if (frame) send(frame);
          send({ type: 'costs', data: { today } });
          if (eventsFailed) closeEvents();
        } catch {
          closeDatabases();
        }
      };

      const interval = setInterval(poll, POLL_MS);
      const abort = () => {
        cleanup();
        controller.close();
      };
      cleanup = () => {
        clearInterval(interval);
        request.signal.removeEventListener('abort', abort);
        closeDatabases();
      };
      if (request.signal.aborted) abort();
      else {
        request.signal.addEventListener('abort', abort, { once: true });
        poll();
      }
    },
    cancel() { cleanup(); },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
