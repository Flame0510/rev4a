import { NextResponse } from 'next/server';
import { currentBusyReason } from '@/lib/agent-busy';
import { DockerDownError, listAgentContainersCached } from '@/lib/agent-containers';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { AgentNotFoundError, isValidAgentListId, PinLimitError, readAgentListPrefs, setAgentPinned, writeAgentListSort } from '@/lib/rev4a-settings';

export const dynamic = 'force-dynamic';

declare global {
  // The latest pin or unpin request per agent, shared by every bundle of this route.
  var __rev4aPinRequestSeq: { next: number; latest: Map<string, number> } | undefined;
}

/** Numbers a pin or unpin request, so a pin still reading Docker cannot overwrite a newer request. */
function nextPinRequest(agentId: string): () => boolean {
  // One counter for every agent: a number is never reused, even after its entry is removed.
  const state = (globalThis.__rev4aPinRequestSeq ??= { next: 0, latest: new Map() });
  const seq = ++state.next;
  state.latest.set(agentId, seq);
  return () => {
    const latest = state.latest.get(agentId) === seq;
    if (latest) state.latest.delete(agentId);
    return latest;
  };
}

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
      const isLatest = nextPinRequest(body.agentId);
      if (!body.pinned) {
        isLatest();
        return NextResponse.json(setAgentPinned(REV4A_DATA, body.agentId, false));
      }

      let containers;
      try {
        containers = await listAgentContainersCached({ revalidate: true });
      } catch (e) {
        isLatest();
        throw e;
      }
      // A newer pin or unpin of this agent arrived while Docker answered: it wins, this one writes nothing.
      if (!isLatest()) return NextResponse.json(readAgentListPrefs(REV4A_DATA));
      const existingIds = new Set(containers.map(({ agentId }) => agentId));
      // A Recreate, Edit or Update replaces the container, so it is missing for a moment: an agent with any
      // operation running keeps its pin.
      const keepMissing = (id: string) => currentBusyReason(id, { includePreparing: true }) !== null;
      return NextResponse.json(setAgentPinned(REV4A_DATA, body.agentId, true, { existingIds, keepMissing }));
    }
  } catch (e) {
    if (e instanceof AgentNotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof DockerDownError) {
      return NextResponse.json({ error: 'Docker is not answering; try again' }, { status: 503 });
    }
    if (e instanceof PinLimitError) return NextResponse.json({ error: e.message }, { status: 400 });
    console.warn('[agents] Could not save agent list preferences:', e);
    return NextResponse.json({ error: 'Could not save agent list preferences' }, { status: 500 });
  }
  return NextResponse.json({ error: 'Send either { sort } or { agentId, pinned }' }, { status: 400 });
}
