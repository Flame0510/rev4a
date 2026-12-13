/**
 * Editing an agent's display name, ports or resource limits that require a rebuild.
 *
 * The container is rebuilt on its current image build when the local listing
 * identifies it, with the new environment value (`AGENT_NAME`), port bindings
 * and with any requested resource limit changes. The rebuild keeps the persistent volume.
 * A stopped agent stays stopped: its new container is created and not started.
 * The job is recorded in `agent_edits` and runs in the background, so a
 * page reload or a Rev4a restart never loses track of it and a second edit (or a backup)
 * cannot start on top of the first (lib/agent-busy.ts answers 409 while one runs).
 */
import { isValidAgentId } from '@/lib/container';
import { portArgsFromBindings, validatePortInput } from '@/lib/agent-ports';
import { agentPortsHostIp, getUsedHostPorts } from '@/lib/agent-ports-server';
import { resolveEditImage } from '@/lib/agent-images';
import { inspectAgentContainer, isAgentPoweredOn, recreateAgentContainer, startAndVerifyContainer } from '@/lib/agent-recreate';
import { agentBusyReason } from '@/lib/agent-busy';
import { waitForGatewayReady } from '@/lib/agent-readiness';
import { applyRuntimeConfig } from '@/lib/agent-setup';
import { patchRev4aProvider } from '@/app/api/gateway/sync';
import { activeEditAgentIds, insertEdit, isEditActive, latestEdit, markInterruptedEdits, updateEditRow, type AgentEditRow } from '@/lib/agent-edit-state';

const EDIT_READY_TIMEOUT_MS = 5 * 60 * 1000;

export class EditRefusedError extends Error {}

/**
 * Port bindings for a range, validated with the same rules and messages as agent
 * creation. An existing Caddy route permits reuse only for the same TCP mapping.
 */
async function parsePortArgs(portRange: string, container: NonNullable<Awaited<ReturnType<typeof inspectAgentContainer>>>): Promise<string[]> {
  const result = validatePortInput(portRange);
  if (!result.valid) throw new EditRefusedError(result.error);
  // A range replaces the ports, not their exposure: keep the Control UI's current addresses
  // unless the operator explicitly set REV4A_AGENT_PORTS_LISTEN. Reuse recreate's HostIp rules.
  const controlBindings = container.HostConfig?.PortBindings?.['3000/tcp'];
  const hostPort = result.start === result.end ? String(result.start) : `${result.start}-${result.end}`;
  const containerPort = result.start === result.end ? '3000/tcp' : `3000-${3000 + result.end - result.start}/tcp`;
  const bindings = controlBindings ?? [];
  const portArgs = portArgsFromBindings({
    [containerPort]: (bindings.length ? bindings : [{}]).map((b) => ({ HostIp: b.HostIp, HostPort: hostPort })),
  }, agentPortsHostIp());
  const used = await getUsedHostPorts({ excludeContainerId: container.Id, portArgs });
  const available = validatePortInput(portRange, used);
  if (!available.valid) throw new EditRefusedError(available.error);
  return portArgs;
}

/** Edit jobs running in this process, so a second start for the same agent is refused. */
const running = new Set<string>();

export interface EditOptions {
  displayName?: string;
  portRange?: string;
  /** Rebuild the container without its memory limit (`docker update` cannot remove one). */
  removeMemoryLimit?: boolean;
  /** Replace the CPU cap, or remove it with null. */
  cpuLimitCores?: number | null;
}

/** Start an edit. Returns once the job is recorded; the rebuild continues in the background. */
export async function startAgentEdit(agentId: string, opts: EditOptions): Promise<number> {
  if (!isValidAgentId(agentId)) throw new EditRefusedError('Invalid agent id');

  const displayName = opts.displayName === undefined ? undefined : (opts.displayName.trim() || null);
  if (opts.displayName !== undefined && !displayName) throw new EditRefusedError('Display name must not be empty');
  if (!displayName && !opts.portRange && !opts.removeMemoryLimit && opts.cpuLimitCores === undefined) throw new EditRefusedError('No fields to update');
  const portRange = opts.portRange?.trim() || null;

  if (running.has(agentId) || isEditActive(agentId)) throw new EditRefusedError('An edit of this agent is already running');
  // Claimed synchronously, before the first await, so two requests cannot both pass.
  running.add(agentId);
  try {
    // One source for every long operation: an update, recreate, restore, edit or backup.
    const busy = await agentBusyReason(agentId, { lifecycleClaim: running });
    if (busy) throw new EditRefusedError(busy);

    const container = await inspectAgentContainer(agentId);
    if (!container) throw new EditRefusedError(`No container found with AGENT_ID '${agentId}'`);
    {
      // rollbackHoldReason decides what counts as running (a crash-looping container does not).
      const { editRecoveryBlockReason } = await import('@/lib/agent-update');
      const reason = await editRecoveryBlockReason(agentId, container);
      if (reason) throw new EditRefusedError(reason);
    }
    // A bad range is refused before any state is written, and before the container is
    // removed — the only failure mode that could leave the agent without one.
    const portArgs = opts.portRange ? await parsePortArgs(opts.portRange, container) : undefined;

    const id = insertEdit(agentId, displayName ?? null, portRange, !!opts.removeMemoryLimit, isAgentPoweredOn(container));
    void runEdit(id, agentId, container, displayName ?? null, portArgs, !!opts.removeMemoryLimit, opts.cpuLimitCores).finally(() => {
      running.delete(agentId);
      if (process.env.REV4A_DOMAIN?.trim()) {
        void import('@/lib/domain-sync').then(({ syncDomainRoutes }) => syncDomainRoutes())
          .catch(() => console.warn('[domain] Could not load Caddy sync.'));
      }
    });
    return id;
  } catch (e) {
    running.delete(agentId);
    if (e && typeof e === 'object' && (e as { code?: unknown }).code === 'REV4A_AGENT_JOB_BUSY') {
      throw new EditRefusedError((e as Error).message);
    }
    throw e;
  }
}

async function runEdit(id: number, agentId: string, container: NonNullable<Awaited<ReturnType<typeof inspectAgentContainer>>>, displayName: string | null, portArgs?: string[], removeMemoryLimit = false, cpuLimitCores?: number | null): Promise<void> {
  let warning: string | null = null;
  try {
    const image = await resolveEditImage(container);

    const { started } = await recreateAgentContainer(agentId, container, image, {
      keepPowerState: true,
      env: displayName ? { AGENT_NAME: displayName } : undefined,
      portArgs,
      // null rebuilds without any memory flag; undefined carries the container's own limit.
      memoryLimitMb: removeMemoryLimit ? null : undefined,
      cpuLimitCores,
      gracefulStop: true,
      onWarning: (message) => {
        warning = warning ? `${warning}. ${message}` : message;
        // A warning write must not interrupt the replacement after removing the old container.
        try { updateEditRow(id, { error: warning }); } catch (e) { console.warn('[agent:edit] Could not save the warning:', (e as Error).message); }
      },
    });

    // Nothing to wait for or to patch while it is off: the config is on the volume, and the next
    // Start brings the credentials in line.
    if (!started) {
      updateEditRow(id, { status: 'done', error: warning });
      return;
    }

    if (!(await waitForGatewayReady(agentId, EDIT_READY_TIMEOUT_MS))) {
      throw new Error(`The gateway did not finish starting within ${EDIT_READY_TIMEOUT_MS / 60_000} minutes`);
    }
    await applyRuntimeConfig(agentId);
    try {
      await patchRev4aProvider(agentId);
    } catch (e) {
      // Loaded here: the lib tests load this file with a closed list of stubbed dependencies.
      const { configErrorSummary } = await import('@/lib/redact-secret');
      console.error('[agent:edit] provider patch failed:', configErrorSummary(e));
    }

    updateEditRow(id, { status: 'done', error: warning });
  } catch (e) {
    updateEditRow(id, { status: 'failed', error: [(e as Error)?.message ?? String(e), warning].filter(Boolean).join('; ') });
  }
}

export interface AgentEditView {
  id: number;
  agentId: string;
  status: AgentEditRow['status'];
  displayName: string | null;
  portRange: string | null;
  memoryLimitRemoved: boolean;
  /** Whether the agent was on when the edit started; null for edits by older releases. */
  wasRunning: boolean | null;
  error: string | null;
  startedAtMs: number;
  finishedAtMs: number | null;
}

/** The latest edit of an agent, so the panel can resume after a reload. */
export function agentEditView(agentId: string): AgentEditView | null {
  const row = latestEdit(agentId);
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    status: row.status,
    displayName: row.display_name,
    portRange: row.port_range,
    memoryLimitRemoved: row.memory_limit_removed === 1,
    wasRunning: row.was_running == null ? null : row.was_running === 1,
    error: row.error,
    startedAtMs: row.started_at,
    finishedAtMs: row.finished_at,
  };
}

/**
 * At startup no edit job can be running: rows still active were cut off by the restart.
 * They become `interrupted`; a container left stopped is started again, best-effort, unless the
 * agent was already stopped when the edit began.
 */
export async function recoverInterruptedEdits(): Promise<number> {
  const ids = activeEditAgentIds();
  if (ids.size === 0) return 0;
  const interrupted = markInterruptedEdits();
  for (const agentId of ids) {
    // NULL on a row from an older release: start it, as that release would have.
    if (latestEdit(agentId)?.was_running === 0) continue;
    // Bounded: startup awaits this loop.
    const container = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000)).catch(() => null);
    const name = container?.Name?.replace(/^\//, '');
    if (!container || !name || isAgentPoweredOn(container)) continue;
    const { editRecoveryBlockReason } = await import('@/lib/agent-update');
    const { AgentOperationBusyError, runAgentOperation } = await import('@/lib/agent-operation');
    const started = await runAgentOperation(agentId, async () => {
      const reason = await editRecoveryBlockReason(agentId, container);
      if (reason) return { ok: false as const, error: reason };
      return startAndVerifyContainer(agentId, name, false, container.Id);
    }).catch((error: unknown) => {
      if (!(error instanceof AgentOperationBusyError)) throw error;
      return { ok: false as const, error: error.message };
    });
    if (!started.ok) console.warn(`[agent:edit] ${agentId} did not come back after an interrupted edit: ${started.error}`);
  }
  return interrupted;
}
