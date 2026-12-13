import { NextResponse } from 'next/server';
import { isValidAgentId } from '@/lib/container';
import { agentBusyReason, claimCpuLimit, releaseCpuLimit } from '@/lib/agent-busy';
import { parseCpuLimitRequest } from '@/lib/agent-cpu-limit';
import { applyCpuLimit, checkCpuLimitCores, cpuLimitErrorStatus, cpuLimitInfo, displayCoreCount, inspectCpuLimit } from '@/lib/agent-cpu-limit-server';
import { EditRefusedError, startAgentEdit } from '@/lib/agent-edit';
import { requireAuthJWT } from '@/lib/rev4a-auth';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };

function missing(id: string) {
  return NextResponse.json({ error: `No container found with AGENT_ID '${id}'` }, { status: 404 });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  const { id } = await params;
  if (!isValidAgentId(id)) return NextResponse.json({ error: 'Invalid agent id' }, { status: 400 });
  try {
    const [container, hostCores] = await Promise.all([inspectCpuLimit(id), displayCoreCount()]);
    return container ? NextResponse.json(cpuLimitInfo(container, hostCores), { headers: NO_STORE }) : missing(id);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  const { id } = await params;
  if (!isValidAgentId(id)) return NextResponse.json({ error: 'Invalid agent id' }, { status: 400 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  let limitCores: number | null;
  let hostCores: number | null;
  try {
    limitCores = parseCpuLimitRequest(body);
    hostCores = await checkCpuLimitCores(limitCores);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: cpuLimitErrorStatus(e) });
  }

  try {
    const busy = await agentBusyReason(id);
    if (busy) return NextResponse.json({ error: busy }, { status: 409 });
    const refused = claimCpuLimit(id);
    if (refused) return NextResponse.json({ error: refused }, { status: 409 });
    try {
      const container = await inspectCpuLimit(id);
      if (!container) return missing(id);
      const current = cpuLimitInfo(container, hostCores);
      if (limitCores === current.limitCores) return NextResponse.json(current, { headers: NO_STORE });
      if (limitCores !== null) {
        await applyCpuLimit(container, limitCores);
        return NextResponse.json({ ...current, limitCores }, { headers: NO_STORE });
      }
    } finally {
      releaseCpuLimit(id);
    }

    // Drop the live claim before the edit takes its own and rebuilds without the cap.
    const rowId = await startAgentEdit(id, { cpuLimitCores: limitCores });
    return NextResponse.json({ started: true, id: rowId }, { status: 202, headers: NO_STORE });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: e instanceof EditRefusedError ? 409 : 500 });
  }
}
