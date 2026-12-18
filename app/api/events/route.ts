import { NextResponse, type NextRequest } from 'next/server';
import { openDb } from '@/lib/db';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { recentEvents } from '@/lib/agent-sessions-db';
import { CONTAINER_NAME_RE } from '@/lib/agent-names';
import { isEventGroup } from '@/lib/patterns/eventGroups';

function cursorInteger(value: string | null): number | undefined {
  if (value === null || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  const { searchParams } = new URL(request.url);
  const parsed = Number.parseInt(searchParams.get('limit') ?? '50', 10);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 500) : 50;
  const group = searchParams.get('group') ?? undefined;
  const container = searchParams.get('container') ?? undefined;
  if (group !== undefined && !isEventGroup(group)) {
    return NextResponse.json({ error: 'Invalid group. Use errors, sessions, or system.' }, { status: 400 });
  }
  if (container !== undefined && !CONTAINER_NAME_RE.test(container)) {
    return NextResponse.json({ error: 'Invalid container name.' }, { status: 400 });
  }
  const beforeTs = searchParams.get('before_ts');
  const beforeId = searchParams.get('before_id');
  const ts = cursorInteger(beforeTs);
  const id = cursorInteger(beforeId);
  const before = ts !== undefined && id !== undefined ? { ts, id } : undefined;
  if ((beforeTs !== null || beforeId !== null) && !before) {
    return NextResponse.json({ error: 'before_ts and before_id must both be safe integers.' }, { status: 400 });
  }
  try {
    const extended = group !== undefined || container !== undefined || before !== undefined;
    // openDb() creates events.db on a fresh install before opening it read-only, so a filtered
    // read before the daemon's first write answers [] like the plain read, never a 500.
    const db = openDb();
    try {
      return NextResponse.json(recentEvents(db, extended ? { limit, group, container, before } : { limit }));
    } finally {
      db.close();
    }
  } catch (e: unknown) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
