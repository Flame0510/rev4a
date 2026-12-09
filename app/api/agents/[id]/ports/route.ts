import { NextResponse, type NextRequest } from 'next/server';
import { findAgentContainer, hostnameFromHostHeader } from '@/lib/agent-devices';
import { agentPortsStatus } from '@/lib/agent-ports-status';
import type { PortBindings } from '@/lib/agent-ports';
import { dockerRequestJson } from '@/lib/docker-socket-path';
import { canRouteAgent, type DomainAgentState } from '@/lib/domain';
import { domainIsConfigured } from '@/lib/domain-urls';
import { isDevContainerPort } from '@/lib/domain-public-ports';
import { updateDomainPortSignIn } from '@/lib/caddy';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { requireAuthJWT } from '@/lib/rev4a-auth';

export const dynamic = 'force-dynamic';

function missingAgent(id: string) {
  return NextResponse.json({ error: `No agent '${id}'` }, { status: 404 });
}

async function readPortRows(request: NextRequest, id: string, signal: AbortSignal) {
  const readDocker = <T,>(method: string, path: string) => dockerRequestJson<T>(method, path, 0, signal);
  const agent = await findAgentContainer(id, readDocker);
  if (!agent) return null;
  const inspect = await readDocker<{
    State?: DomainAgentState;
    HostConfig?: { PortBindings?: PortBindings };
    NetworkSettings?: { Ports?: PortBindings };
  }>('GET', `/containers/${encodeURIComponent(agent.name)}/json`);
  const running = canRouteAgent({ ...inspect.State, Running: inspect.State?.Running ?? agent.running });
  const activeBindings = running ? inspect.NetworkSettings?.Ports ?? null : null;
  const bindings = activeBindings ?? inspect.HostConfig?.PortBindings;
  const hostname = hostnameFromHostHeader(request.headers.get('host'));
  return agentPortsStatus(id, agent.name, running, bindings, hostname, signal, activeBindings);
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as NextResponse;
  const { id } = await params;
  const deadline = AbortSignal.timeout(5_000);
  const signal = AbortSignal.any([request.signal, deadline]);
  try {
    const ports = await readPortRows(request, id, signal);
    if (!ports) return missingAgent(id);
    return NextResponse.json({ ports }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    if (deadline.aborted) return NextResponse.json({ error: 'Reading agent ports timed out' }, { status: 504 });
    return NextResponse.json({ error: `Could not read agent ports: ${(e as Error).message}` }, { status: 503 });
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as NextResponse;
  if (!domainIsConfigured()) return NextResponse.json({ error: 'Domain mode is not configured' }, { status: 409 });
  const body: { containerPort?: unknown; requireSignIn?: unknown } | null = await request.json().catch(() => null);
  if (!isDevContainerPort(body?.containerPort) || typeof body.requireSignIn !== 'boolean') {
    return NextResponse.json({ error: 'Expected a container port from 3001 to 3009 and a boolean requireSignIn' }, { status: 400 });
  }
  const { id } = await params;
  try {
    const result = await updateDomainPortSignIn({
      dataDir: REV4A_DATA, agentId: id, containerPort: body.containerPort, requireSignIn: body.requireSignIn,
      // Only an open needs the agent: a close must be recorded even while Docker is unreachable,
      // so the daemon cannot keep a public route alive once Docker answers again.
      agentExists: body.requireSignIn ? undefined : async () => {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
        return Boolean(await findAgentContainer(id, (method, path) => dockerRequestJson(method, path, 0, signal)));
      },
    });
    if (!result) return missingAgent(id);
    if (result.paused) {
      const error = body.requireSignIn
        ? 'Sign-in is saved but Caddy sync is paused until Rev4a restarts; the port may stay public until then.'
        : 'Sign-in was restored but Caddy sync is paused until Rev4a restarts; the port may be public until then.';
      return NextResponse.json({ error }, { status: 409 });
    }
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.restoreFailed ? 500 : 502 });
  } catch (e) {
    return NextResponse.json({ error: `Could not change dev port sign-in: ${(e as Error).message}` }, { status: 503 });
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
  const ports = await Promise.race([
    readPortRows(request, id, signal).catch(() => null),
    new Promise<null>(resolve => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    }),
  ]);
  return NextResponse.json(ports ? { ports } : { ok: true, ports: null }, { headers: { 'Cache-Control': 'no-store' } });
}
