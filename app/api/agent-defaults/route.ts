import { NextResponse } from 'next/server';
import { parseCpuLimitRequest } from '@/lib/agent-cpu-limit';
import { checkCpuLimitCores, cpuLimitErrorStatus, displayCoreCount } from '@/lib/agent-cpu-limit-server';
import { readAgentDefaults, writeAgentDefaults, type AgentDefaults } from '@/lib/agent-defaults';
import { parseLimitMb } from '@/lib/agent-memory-limit';
import { requireAuthJWT } from '@/lib/rev4a-auth';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  return NextResponse.json({ ...readAgentDefaults(), hostCores: await displayCoreCount() }, { headers: NO_STORE });
}

export async function PUT(request: Request) {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  let body: { memoryLimitMb?: unknown; cpuLimitCores?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || (!('memoryLimitMb' in body) && !('cpuLimitCores' in body))) {
    return NextResponse.json({ error: 'Send memoryLimitMb, cpuLimitCores, or both' }, { status: 400 });
  }
  const patch: Partial<AgentDefaults> = {};
  let hostCores: number | null;
  try {
    if ('memoryLimitMb' in body) patch.memoryLimitMb = parseLimitMb(body.memoryLimitMb);
    if ('cpuLimitCores' in body) patch.cpuLimitCores = parseCpuLimitRequest(body, null, 'cpuLimitCores');
    hostCores = await checkCpuLimitCores(patch.cpuLimitCores ?? null);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: cpuLimitErrorStatus(e) });
  }
  try {
    return NextResponse.json({ ...writeAgentDefaults(patch), hostCores }, { headers: NO_STORE });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
