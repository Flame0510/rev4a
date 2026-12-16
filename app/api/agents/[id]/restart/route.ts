import { NextResponse } from 'next/server';
import { isValidAgentId } from '@/lib/container';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { agentBusyReason } from '@/lib/agent-busy';
import { reapplyWhenReady } from '@/lib/credentials/delivery';
import { currentAgentPortsListen } from '@/lib/agent-ports-server';
import { agentPortContainerState, publishesDifferently } from '@/lib/agent-ports';
import { startAgentRecreate, recreateErrorBody, recreateErrorStatus } from '@/lib/agent-recreate';
import { rollbackHoldReason } from '@/lib/agent-update';
import { invalidateAgentReads } from '@/lib/agent-read-cache';
import { AgentOperationBusyError, runAgentOperation } from '@/lib/agent-operation';
import { EARLIER_POWER_COMMAND_ERROR, inspectRoutePower, PowerCommandTimeout, powerCommandTimeoutMessage, powerCommandsSettled, resolvePowerContainer, runPowerCommand, waitForPowerCommandCompletion } from '@/lib/agent-power';

export const dynamic = 'force-dynamic';

/**
 * POST /api/agents/[id]/restart
 * A stopped mismatch requires the same explicit ports choice as lifecycle Start.
 * Running restart retains its existing response and does not read the setting.
 */
export async function POST(request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  try {
    const { id } = await params;
    if (!id) return NextResponse.json({ error: 'Agent name required' }, { status: 400 });
    if (!isValidAgentId(id)) return NextResponse.json({ error: 'Invalid agent id' }, { status: 400 });

    const container = await resolvePowerContainer(id);
    if (!container) {
      return NextResponse.json({ error: `No container found with AGENT_ID '${id}'` }, { status: 404 });
    }
    const { id: containerId, name: containerName } = container;

    // A restart during an update, recreate, restore, edit or backup would cut it in half.
    const busy = await agentBusyReason(id);
    if (busy) return NextResponse.json({ error: busy }, { status: 409 });

    let body: { ports?: unknown } | null;
    try {
      const text = await request.text();
      body = text ? JSON.parse(text) : {};
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (body?.ports !== undefined && body.ports !== 'as_is' && body.ports !== 'move') {
      return NextResponse.json({ error: 'ports must be one of: as_is, move' }, { status: 400 });
    }
    let inspect: Awaited<ReturnType<typeof inspectRoutePower>>;
    try {
      inspect = await inspectRoutePower(containerId);
    } catch {
      return NextResponse.json({ error: `Container ${containerName} not found` }, { status: 404 });
    }
    const busyAfterInspect = await agentBusyReason(id);
    if (busyAfterInspect) return NextResponse.json({ error: busyAfterInspect }, { status: 409 });
    if (agentPortContainerState(inspect.State) === 'stopped') {
      const setting = currentAgentPortsListen();
      if (publishesDifferently(inspect.HostConfig?.PortBindings, setting.hostIp)) {
        if (!body?.ports) {
          const reason = await rollbackHoldReason(id, { ...inspect, Id: containerId, Name: containerName });
          if (reason) return NextResponse.json({ error: reason, code: 'rollback_hold' }, { status: 409 });
          return NextResponse.json({
            error: "This agent's ports do not match the Remote access setting.",
            code: 'ports_differ', setting: setting.mode,
          }, { status: 409 });
        }
        if (body.ports === 'move') {
          try {
            const rowId = await startAgentRecreate(id);
            return NextResponse.json({ started: true, id: rowId }, { status: 202 });
          } catch (e) {
            return NextResponse.json(recreateErrorBody(e), { status: recreateErrorStatus(e) });
          }
        }
      }
    }

    return await runAgentOperation(id, async () => {
      const reason = await rollbackHoldReason(id, async () => ({ ...await inspectRoutePower(containerId), Id: containerId, Name: containerName }));
      if (reason) return NextResponse.json({ error: reason, code: 'rollback_hold' }, { status: 409 });
      if (!(await powerCommandsSettled(id, { maxWaitMs: 600_000 }))) {
        throw new Error(EARLIER_POWER_COMMAND_ERROR);
      }
      const afterRestart = () => {
        invalidateAgentReads(containerName);
        if (process.env.REV4A_DOMAIN?.trim()) {
          void import('@/lib/domain-sync').then(({ syncDomainRoutes }) => syncDomainRoutes())
            .catch(() => console.warn('[restart] Could not start the Caddy sync'));
        }
        void reapplyWhenReady(containerName).catch((e) => console.warn(`[restart] credential re-apply failed on ${containerName}:`, (e as Error).message));
        void import('@/lib/rules-delivery')
          .then(({ ensureRulesDeliveryWhenReady }) => ensureRulesDeliveryWhenReady(containerName, id))
          .catch(() => console.warn('[rules-delivery] could not queue rules delivery after restart'));
      };
      try {
        await runPowerCommand(id, ['restart', containerId], { softTimeoutMs: 30_000 });
      } catch (error) {
        if (!(error instanceof PowerCommandTimeout)) throw error;
        invalidateAgentReads(containerName);
        const unconfirmed = () => {
          // The restart may still succeed after this answer: credentials and routes follow it then.
          error.completion.then(afterRestart, () => {});
          return NextResponse.json({ error: powerCommandTimeoutMessage(id, 'restart') }, { status: 504 });
        };
        if (!(await waitForPowerCommandCompletion(error))) return unconfirmed();
        // The CLI reported success within the reply wait: credentials and routes follow it even when
        // the confirming read fails or shows no new start.
        afterRestart();
        const final = await inspectRoutePower(containerId).catch(() => undefined);
        // A crash-looping container reports Running and Restarting together: not a confirmed restart.
        if (agentPortContainerState(final?.State) !== 'running' || final?.State?.Restarting === true || !inspect.State?.StartedAt
          || !final?.State?.StartedAt || final.State.StartedAt === inspect.State.StartedAt) {
          return NextResponse.json({ error: powerCommandTimeoutMessage(id, 'restart') }, { status: 504 });
        }
        return NextResponse.json({ success: true });
      }

      afterRestart();
      return NextResponse.json({ success: true });
    });
  } catch (e: unknown) {
    return NextResponse.json({ error: (e as Error).message }, { status: e instanceof AgentOperationBusyError ? 409 : 500 });
  }
}

