import { NextResponse } from 'next/server';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { isValidAgentListId, PinLimitError, readAgentListPrefs, setAgentPinned, writeAgentListSort } from '@/lib/rev4a-settings';

export const dynamic = 'force-dynamic';

/** GET/PUT /api/settings/agent-list — the Agents page sort mode and pinned agents (settings.json `agentList`). */

export async function GET(request: Request): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  return NextResponse.json(readAgentListPrefs(REV4A_DATA), { headers: { 'Cache-Control': 'no-store' } });
}

export async function PUT(request: Request): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Send either { sort } or { agentId, pinned }' }, { status: 400 });
  }

  const keys = Object.keys(body);
  try {
    if (keys.length === 1 && 'sort' in body) {
      if (body.sort !== 'name' && body.sort !== 'status') {
        return NextResponse.json({ error: 'sort must be name or status' }, { status: 400 });
      }
      return NextResponse.json(writeAgentListSort(REV4A_DATA, body.sort));
    }
    if (keys.length === 2 && 'agentId' in body && 'pinned' in body) {
      if (!isValidAgentListId(body.agentId) || typeof body.pinned !== 'boolean') {
        return NextResponse.json({ error: 'agentId must be valid and pinned must be a boolean' }, { status: 400 });
      }
      return NextResponse.json(setAgentPinned(REV4A_DATA, body.agentId, body.pinned));
    }
  } catch (e) {
    if (e instanceof PinLimitError) return NextResponse.json({ error: e.message }, { status: 400 });
    console.warn('[agents] Could not save agent list preferences:', e);
    return NextResponse.json({ error: 'Could not save agent list preferences' }, { status: 500 });
  }
  return NextResponse.json({ error: 'Send either { sort } or { agentId, pinned }' }, { status: 400 });
}
