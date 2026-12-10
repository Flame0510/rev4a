import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { NextResponse, type NextRequest } from 'next/server';
import { isSpendFromToday, localDayStartMs, readRunningSessions, readSpendToday, type AgentsLive } from '@/lib/agent-live';
import { COSTS_DB_PATH } from '@/lib/costs-db';
import { DB_PATH } from '@/lib/db';
import { ASSISTANT_AGENT, UNKNOWN_AGENT } from '@/lib/proxy-usage.js';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { readTimezone } from '@/lib/rev4a-settings';

export const dynamic = 'force-dynamic';

const SNAPSHOT_CACHE_MS = 5_000;
let cached: { at: number; snapshot: AgentsLive } | undefined;

function readSource<T>(path: string, source: string, read: (db: Database.Database) => T): T | null {
  try {
    if (!existsSync(path)) return null;
    const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 200 });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn(`[agents/live-summary] Could not read ${source}`, error);
    return null;
  }
}

function readSnapshot(asOf: number): AgentsLive {
  const { timezone } = readTimezone(REV4A_DATA);
  const dayStart = localDayStartMs(asOf, timezone);
  // openDb bootstraps the schema, and openCostsDb requires the daemon's cost tables.
  // The live rollup only needs the two source tables, including on a proxy-only install.
  const costs = readSource(COSTS_DB_PATH, 'proxy usage', (db) => readSpendToday(db, dayStart));
  if (costs) {
    // These are proxy metering buckets, even if a container happens to use either label.
    delete costs[ASSISTANT_AGENT];
    delete costs[UNKNOWN_AGENT];
  }
  return {
    asOf,
    timezone,
    dayStart,
    costs,
    sessions: readSource(DB_PATH, 'sessions', readRunningSessions),
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;

  const now = Date.now();
  if (!cached || now < cached.at || now - cached.at >= SNAPSHOT_CACHE_MS || !isSpendFromToday(cached.snapshot, now)) {
    cached = { at: now, snapshot: readSnapshot(now) };
  }
  return NextResponse.json(cached.snapshot, {
    headers: {
      'Cache-Control': 'no-store',
      'X-Rev4a-Snapshot-Age': String(Math.max(0, Date.now() - cached.at)),
    },
  });
}
