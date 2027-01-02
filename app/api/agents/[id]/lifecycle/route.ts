import { NextResponse } from 'next/server';
import { invalidateAgentReads } from '@/lib/agent-read-cache';
import { isValidAgentId, isLifecycleCoolingDown, markLifecycleCooldown } from '@/lib/container';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { agentBusyReason } from '@/lib/agent-busy';
import { reapplyWhenReady } from '@/lib/credentials/delivery';
import { currentAgentPortsListen } from '@/lib/agent-ports-server';
import { agentPortContainerState, publishesDifferently } from '@/lib/agent-ports';
import { startAgentRecreate, recreateErrorBody, recreateErrorStatus } from '@/lib/agent-recreate';
import { rollbackHoldReason } from '@/lib/agent-update';
import { AgentOperationBusyError, runAgentOperation } from '@/lib/agent-operation';
import { EARLIER_POWER_COMMAND_ERROR, inspectRoutePower, PowerCommandTimeout, powerCommandTimeoutMessage, powerCommandsSettled, resolvePowerContainer, runPowerCommand, stopAgentContainer, waitForPowerCommandCompletion } from '@/lib/agent-power';

export const dynamic = 'force-dynamic';

const ALLOWED_ACTIONS = new Set(['start', 'stop', 'restart', 'restart_if_running']);

/**
 * POST /api/agents/[id]/lifecycle
 * Start, stop, or restart a container by AGENT_ID.
 * Body: { action: "start" | "stop" | "restart" | "restart_if_running", ports?: "as_is" | "move" }
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied as any;

  try {
    const { id } = await params;
    if (!id) return NextResponse.json({ error: 'Agent ID required' }, { status: 400 });
    if (!isValidAgentId(id)) return NextResponse.json({ error: 'Invalid agent id' }, { status: 400 });
    const busy = await agentBusyReason(id);
    if (busy) return NextResponse.json({ error: busy }, { status: 409 });

    const container = await resolvePowerContainer(id);
    if (!container) {
      return NextResponse.json({ error: `No container found with AGENT_ID '${id}'` }, { status: 404 });
    }
    const { id: containerId, name: containerName } = container;

    // Parse and validate action
    let body: { action?: string; ports?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const requestedAction = body?.action;
    if (typeof requestedAction !== 'string' || !ALLOWED_ACTIONS.has(requestedAction)) {
      return NextResponse.json({ error: 'action must be one of: start, stop, restart, restart_if_running' }, { status: 400 });
    }
    if (body.ports !== undefined && body.ports !== 'as_is' && body.ports !== 'move') {
      return NextResponse.json({ error: 'ports must be one of: as_is, move' }, { status: 400 });
    }

    const guardedRestart = requestedAction === 'restart_if_running';
    if (guardedRestart && body.ports !== undefined) {
      return NextResponse.json({ error: 'restart_if_running does not accept ports' }, { status: 400 });
    }
    const action = guardedRestart ? 'restart' : requestedAction;

    // Rate-limit: reject if a lifecycle op was performed < 3s ago
    if (isLifecycleCoolingDown(id)) {
      return NextResponse.json({ error: 'Rate limited — wait a few seconds', status: 'cooling_down' }, { status: 429 });
    }

    // Check current state to avoid unnecessary operations
    let initial: Awaited<ReturnType<typeof inspectRoutePower>>;
    try {
      initial = await inspectRoutePower(containerId);
    } catch {
      return NextResponse.json({ error: `Container ${containerName} not found` }, { status: 404 });
    }
    const currentState = agentPortContainerState(initial.State);

    const busyAfterInspect = await agentBusyReason(id);
    if (busyAfterInspect) return NextResponse.json({ error: busyAfterInspect }, { status: 409 });

    // No-op for redundant actions
    if (action === 'start' && currentState === 'running') {
      markLifecycleCooldown(id);
      return NextResponse.json({ status: 'running', containerName, message: 'Already running' });
    }
    if (action === 'stop' && currentState === 'stopped' && initial.State?.Restarting !== true) {
      markLifecycleCooldown(id);
      return NextResponse.json({ status: 'stopped', containerName, message: 'Already stopped' });
    }

    if (!guardedRestart && currentState === 'stopped' && (action === 'start' || action === 'restart')) {
      const setting = currentAgentPortsListen();
      if (publishesDifferently(initial.HostConfig?.PortBindings, setting.hostIp)) {
        if (!body.ports) {
          const reason = await rollbackHoldReason(id, { ...initial, Id: containerId, Name: containerName });
          if (reason) return NextResponse.json({ error: reason, code: 'rollback_hold' }, { status: 409 });
          return NextResponse.json({
            error: "This agent's ports do not match the Remote access setting.",
            code: 'ports_differ', setting: setting.mode,
          }, { status: 409 });
        }
        if (body.ports === 'move') {
          if (isLifecycleCoolingDown(id)) {
            return NextResponse.json({ error: 'Rate limited — wait a few seconds', status: 'cooling_down' }, { status: 429 });
          }
          markLifecycleCooldown(id);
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
      // Asking consumes no cooldown. Recheck after the final async busy probe.
      if (isLifecycleCoolingDown(id)) {
        return NextResponse.json({ error: 'Rate limited — wait a few seconds', status: 'cooling_down' }, { status: 429 });
      }
      if (action !== 'stop') {
        const reason = await rollbackHoldReason(id, async () => ({ ...await inspectRoutePower(containerId), Id: containerId, Name: containerName }));
        if (reason) return NextResponse.json({ error: reason, code: 'rollback_hold' }, { status: 409 });
      }
      if (!guardedRestart) markLifecycleCooldown(id);

      if (action !== 'stop' && !(await powerCommandsSettled(id, { maxWaitMs: 600_000 }))) {
        throw new Error(EARLIER_POWER_COMMAND_ERROR);
      }
      if (guardedRestart) {
        // The inventory and initial inspect are not authoritative. Check after any earlier
        // power command has settled, while holding the same operation claim as stop.
        initial = await inspectRoutePower(containerId);
        if (initial.State?.Status === 'paused') {
          return NextResponse.json({ skipped: 'paused', containerName });
        }
        // Only a container that is really running: not paused, not restarting (agentPortContainerState
        // counts paused as running for the ports prompt, which is not what this guard means).
        if (initial.State?.Running !== true || initial.State?.Status !== 'running' || initial.State?.Restarting === true) {
          return NextResponse.json({ skipped: 'not_running', containerName });
        }
        markLifecycleCooldown(id);
      }
      let timedOut = false;
      const unconfirmed = () => NextResponse.json({ error: powerCommandTimeoutMessage(id, action) }, { status: 504 });
      const afterPower = () => {
        if (process.env.REV4A_DOMAIN?.trim()) {
          void import('@/lib/domain-sync').then(({ syncDomainRoutes }) => syncDomainRoutes())
            .catch(() => console.warn('[lifecycle] Could not start the Caddy sync'));
        }

        // A plain start or restart does not go through applyRuntimeConfig, so the agent's
        // credentials are brought in line here, in the background once its Gateway is ready:
        // a secret edited while it was stopped and a removal left pending both land now.
        if (action !== 'stop') {
          void reapplyWhenReady(containerName).catch((e) => console.warn(`[lifecycle] credential re-apply after ${action} failed on ${containerName}:`, (e as Error).message));
          void import('@/lib/rules-delivery')
            .then(({ ensureRulesDeliveryWhenReady }) => ensureRulesDeliveryWhenReady(containerName, id))
            .catch(() => console.warn('[rules-delivery] could not queue rules delivery after start or restart'));
          // An agent stopped during the dashboard's startup pass picks up new defaults now.
          void import('@/lib/openclaw-defaults')
            .then(({ ensureOpenClawDefaultsWhenReady }) => ensureOpenClawDefaultsWhenReady(containerName, id))
            .catch(() => console.warn('[openclaw-defaults] could not queue defaults after start or restart'));
        }
      };
      try {
        if (action === 'stop') await stopAgentContainer(id, containerId);
        else await runPowerCommand(id, [action, containerId], { softTimeoutMs: 30_000 });
      } catch (error) {
        if (!(error instanceof PowerCommandTimeout)) throw error;
        invalidateAgentReads(containerName);
        if (!(await waitForPowerCommandCompletion(error))) {
          // The command may still succeed after this answer: credentials and routes follow it then.
          error.completion.then(() => { invalidateAgentReads(containerName); afterPower(); }, () => {});
          return unconfirmed();
        }
        timedOut = true;
      }

      // The CLI reported success, at once or within the reply wait: credentials and routes follow it
      // even when the confirming read below fails or does not show the requested state.
      invalidateAgentReads(containerName);
      afterPower();
      const final = await inspectRoutePower(containerId).catch(error => {
        if (!timedOut) throw error;
      });
      if (timedOut) {
        const state = final?.State;
        const power = agentPortContainerState(state);
        const restarted = initial.State?.StartedAt && state?.StartedAt && state.StartedAt !== initial.State.StartedAt;
        const reached = action === 'stop' ? state?.Restarting !== true && (power === 'stopped' || state?.Running === false)
          : power === 'running' && state?.Restarting !== true && (action !== 'restart' || restarted);
        if (!reached) return unconfirmed();
      }

      return NextResponse.json({ status: final?.State?.Status, containerName });
    });

  } catch (e: unknown) {
    const msg = (e as Error).message || String(e);
    return NextResponse.json({ error: msg }, { status: e instanceof AgentOperationBusyError ? 409 : 500 });
  }
}
