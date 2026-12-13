/**
 * Recreating an agent container on a given image while keeping everything else: the
 * persistent volume, the AGENT_*, MODEL_*, OPENCLAW_* and TZ environment, the AGENT_ID
 * and routing labels, the published ports and the network.
 *
 * Shared by Update, Rollback, Recreate and Edit. The caller picks the image and
 * takes care of backups.
 *
 * Arguments go to `docker` as an argv array, and environment values reach it through
 * its own environment (`-e KEY`), so the gateway token never sits in the process table.
 */
import { dockerFetch } from '@/lib/docker-socket';
import { inspectImageId, runDocker, resolveRecreateImage } from '@/lib/agent-images';
import { hostPortsFromArgs, portArgsFromBindings } from '@/lib/agent-ports';
import { getHostPortHolders, describeHolder, agentPortsHostIp, assertPortArgsHostIps } from '@/lib/agent-ports-server';
import { getMountFlags, applyRuntimeConfig } from '@/lib/agent-setup';
import { isValidAgentId } from '@/lib/container';
import { KEEP_LIFECYCLE_BACKUPS, pruneBackups } from '@/lib/backups-volume';
import { COLD_BACKUP_START_GUIDANCE, cancelColdBackup, coldBackupStatus, isColdBackupRunning, recoverColdBackup, releaseColdBackup, settleColdBackupStart, startColdBackup, waitForColdBackup, withColdBackupRestart } from '@/lib/cold-backup';
import { waitForGatewayReady } from '@/lib/agent-readiness';
import { patchRev4aProvider } from '@/app/api/gateway/sync';
import { activeRecreateAgentIds, insertRecreate, isRecreateActive, latestRecreate, markInterruptedRecreates, updateRecreateRow, type AgentRecreateRow } from '@/lib/agent-recreate-state';
import { agentBusyReason, currentBusyReason } from '@/lib/agent-busy';
import { rebuildLimitArgs } from '@/lib/agent-memory-limit';
import type { CpuHostConfig } from '@/lib/agent-cpu-limit';
import { removeAgentContainer } from '@/lib/agent-stop';

const KEEP_ENV_PREFIXES = ['AGENT_', 'MODEL_', 'OPENCLAW_', 'TZ='];
const KEEP_LABEL_PREFIXES = ['AGENT_ID', 'traefik.', 'description', 'maintainer'];

/**
 * Removes the gateway token from Docker error text: the plain value and its JSON-escaped form
 * (both only from 8 characters, so a short token cannot garble ordinary words), and any
 * `OPENCLAW_GATEWAY_TOKEN=<value>` assignment. Same rule as lib/redact-secret.ts, kept here
 * without an import (see the dynamic import note in recreateAgentContainer).
 */
export function redactGatewayToken(text: string, token: string | undefined): string {
  let out = text;
  if (token && token.length >= 8) {
    for (const form of new Set([token, JSON.stringify(token).slice(1, -1)])) out = out.split(form).join('***');
  }
  return out.replace(/(OPENCLAW_GATEWAY_TOKEN=)[^\s'"]+/g, '$1***');
}

/** How long the recreated gateway may take to report ready. */
const RECREATE_READY_TIMEOUT_MS = 5 * 60 * 1000;

export interface AgentContainerInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: { Image?: string; Env?: string[]; Labels?: Record<string, string> };
  State?: { Running?: boolean; Restarting?: boolean; Status?: string };
  HostConfig?: CpuHostConfig & {
    NetworkMode?: string;
    PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | null>;
    /** Memory limit in bytes; 0 or absent means none. */
    Memory?: number;
    /** Memory + swap in bytes; 0 or absent means none, -1 unlimited swap. */
    MemorySwap?: number;
  };
  NetworkSettings?: { Networks?: Record<string, unknown>; Ports?: Record<string, unknown> };
}

/** The container carrying `AGENT_ID=<agentId>`, inspected; null when there is none. */
export async function inspectAgentContainer(agentId: string, signal?: AbortSignal | 'startup-recovery'): Promise<AgentContainerInspect | null> {
  if (signal === 'startup-recovery') return inspectAgentForRecovery(agentId);
  const filters = encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${agentId}`] }));
  const list = await dockerFetch<{ Id?: string }[]>('GET', `/containers/json?all=true&filters=${filters}`, undefined, signal);
  const id = Array.isArray(list) ? list[0]?.Id : undefined;
  if (!id) return null;
  const info = await dockerFetch<AgentContainerInspect & { Id?: string }>('GET', `/containers/${id}/json`, undefined, signal);
  return typeof info?.Id === 'string' ? info : null;
}

/**
 * Start the container and confirm it really came back. A container can report
 * `running` while its network endpoint failed to attach — the state a failed port bind
 * leaves behind — which would otherwise pass as a successful start.
 */
export async function startAndVerifyContainer(
  agentId: string, name: string, afterBackup = false, expectedId?: string, checkRollbackHold = false,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { EARLIER_POWER_COMMAND_ERROR, POWER_HOLD_MAX_MS, powerCommandsSettled, runPowerCommand } = await import('@/lib/agent-power');
  if (!(await powerCommandsSettled(agentId, { maxWaitMs: POWER_HOLD_MAX_MS }))) {
    return { ok: false, error: EARLIER_POWER_COMMAND_ERROR };
  }
  let container: AgentContainerInspect | null;
  try {
    container = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000));
  } catch (e) {
    // Never start by name without reading the container first: a same-name replacement could be started.
    return { ok: false, error: `Docker did not answer before the start (${shortDockerError(e)}); try again` };
  }
  // A caller that read the container already (backup recovery) starts that container and no other.
  if (!container?.Id || container.Name?.replace(/^\//, '') !== name || (expectedId !== undefined && container.Id !== expectedId)) {
    return { ok: false, error: 'the original container disappeared before it could be started' };
  }
  if (checkRollbackHold) {
    const { rollbackHoldReason } = await import('@/lib/agent-update');
    const reason = await rollbackHoldReason(agentId, container);
    if (reason) return { ok: false, error: reason };
  }
  try {
    await runPowerCommand(agentId, ['start', container.Id], { softTimeoutMs: 60_000 });
  } catch (e) {
    if (!afterBackup || !(await settleColdBackupStart(agentId, e))) return { ok: false, error: shortDockerError(e) };
  }
  const after = await dockerFetch<AgentContainerInspect>(
    'GET', `/containers/${encodeURIComponent(container.Id)}/json`, 10_000, AbortSignal.timeout(10_000),
  ).catch(() => null);
  if (!after?.State?.Running) return { ok: false, error: 'the container is not running' };
  if (Object.keys(after.NetworkSettings?.Networks ?? {}).length === 0) {
    return { ok: false, error: 'the container came up without a network (one of its ports is taken by another container)' };
  }
  return { ok: true };
}

/** Recover an interrupted lifecycle job without starting the agent during its backup. */
export async function startAndVerifyContainerAfterBackup(
  agentId: string, name: string, expectedFile?: string | null, interruptedJob?: Parameters<typeof recoverColdBackup>[2],
): ReturnType<typeof startAndVerifyContainer> {
  try {
    await recoverColdBackup(agentId, expectedFile, interruptedJob);
    const current = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000));
    if (!current?.Id || current.Name?.replace(/^\//, '') !== name) return { ok: false, error: 'the original container disappeared during backup recovery' };
    if (current.State?.Running) return { ok: true };
    return await withColdBackupRestart(agentId, current.Id, () => startAndVerifyContainer(agentId, name, true, current.Id, true), () => {
      const busy = currentBusyReason(agentId, { ownsBackupRecovery: true, includePreparing: true });
      if (busy) throw new Error(busy);
    });
  } catch (e) {
    return { ok: false, error: `could not safely finish the cold backup: ${shortError(e)}. ${COLD_BACKUP_START_GUIDANCE}` };
  }
}

/** Docker may still be coming up when the interrupted rows are marked. */
async function inspectAgentForRecovery(agentId: string): Promise<AgentContainerInspect | null> {
  const deadline = performance.now() + 120_000;
  let delay = 1_000;
  for (;;) {
    try {
      return await inspectAgentContainer(agentId, AbortSignal.timeout(Math.max(1, Math.min(10_000, Math.floor(deadline - performance.now())))));
    } catch (error) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

/** A docker failure carries a whole stack trace; the first line is the useful part. */
function shortDockerError(e: unknown): string {
  const message = (e as Error)?.message ?? String(e);
  return message.split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? message;
}

/**
 * The image the retry runs: the exact build the caller asked for. With its id recorded before
 * the first run, that id itself: a tag can be moved by a download (or removed by retention)
 * at any moment, and re-creating a missing tag could overwrite a newer build published
 * meanwhile, so the retry neither trusts nor writes tags. Without a recorded id (the first
 * lookup was inconclusive) the caller's reference, unchanged. Never the outgoing container's
 * image. When the recorded id is gone, nothing is started.
 */
async function imageForRecreateRetry(image: string, requestedId: string | null): Promise<string> {
  if (!requestedId) return image;
  // Inconclusive (undefined): try the id anyway; a missing id makes `docker run` fail, it never boots another build.
  const availableId = await inspectImageId(requestedId).catch(() => undefined);
  if (availableId !== null) return requestedId;
  throw new Error(`Cannot retry the agent start: the requested image ${image} (${requestedId}) is no longer available locally`);
}

/** Whether the agent is meant to be up: a container in a restart loop is, between two attempts too. */
export function isAgentPoweredOn(container: AgentContainerInspect | null | undefined): boolean {
  return container?.State?.Running === true || container?.State?.Restarting === true;
}

interface RebuildOptions {
  env?: Record<string, string>; portArgs?: string[]; memoryLimitMb?: number | null; cpuLimitCores?: number | null;
  gracefulStop?: boolean; onWarning?: (message: string) => void; backupHelperId?: string; keepPowerState?: boolean;
  plan?: RebuildPlan;
}

/** What the new container carries over from the old one. Only read, nothing is changed. */
export interface RebuildPlan {
  network: string;
  env: Record<string, string>;
  labelArgs: string[];
  resourceArgs: string[];
}

/**
 * REV4A_AGENT_PORTS_LISTEN, when set, wins over each binding's old HostIp; unset keeps them (SEC-22 LC-01).
 * Not part of the plan: a setting changed to loopback while the data is replaced must apply.
 */
function rebuildPortArgs(container: AgentContainerInspect, opts: RebuildOptions): string[] {
  return opts.portArgs ?? portArgsFromBindings(container.HostConfig?.PortBindings, agentPortsHostIp());
}

async function planRebuild(agentId: string, container: AgentContainerInspect, opts: RebuildOptions): Promise<RebuildPlan> {
  // A running container carries its attached networks; a container whose network
  // endpoint was lost (or one inspected while detached) reports none, so the mode it
  // was created with is the fallback. 'default' is docker's alias for the default bridge.
  const network = Object.keys(container.NetworkSettings?.Networks ?? {})[0]
    ?? (container.HostConfig?.NetworkMode && container.HostConfig.NetworkMode !== 'default'
      ? container.HostConfig.NetworkMode
      : container.HostConfig?.NetworkMode === 'default' ? 'bridge' : undefined);
  if (!network) throw new Error('Cannot determine the network: the container has none attached');

  const env: Record<string, string> = {};
  for (const entry of container.Config?.Env ?? []) {
    if (!KEEP_ENV_PREFIXES.some((p) => entry.startsWith(p))) continue;
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  const labelArgs = Object.entries(container.Config?.Labels ?? {})
    .filter(([k]) => KEEP_LABEL_PREFIXES.some((p) => k === p || k.startsWith(p)))
    .flatMap(([k, v]) => ['-l', `${k}=${v}`]);

  // Before anything slower: this answer needs no Docker. checkRebuildPorts asks again.
  assertPortArgsHostIps(rebuildPortArgs(container, opts));

  const hostConfig = container.HostConfig;
  const carriesBandwidth = opts.cpuLimitCores === undefined && ((hostConfig?.NanoCpus ?? 0) > 0 || (hostConfig?.CpuQuota ?? 0) > 0);
  let cpuHostCores: number | undefined;
  if (carriesBandwidth || hostConfig?.CpusetCpus || opts.cpuLimitCores != null) {
    // Docker Desktop's engine may have fewer CPUs than the machine running Rev4a. Asked through the CLI,
    // the same engine the `docker run` below goes to (the API socket can point at another one).
    let ncpuOut = '';
    await runDocker(['info', '--format', '{{.NCPU}}'], { timeoutMs: 10_000, onStdout: (line) => { ncpuOut += line; } })
      .catch((e: Error) => { throw new Error(`Cannot verify CPU settings for the rebuild: ${shortDockerError(e)}`); });
    const NCPU = Number(ncpuOut.trim());
    if (typeof NCPU !== 'number' || !Number.isSafeInteger(NCPU) || NCPU < 1) {
      throw new Error('Cannot verify CPU settings for the rebuild: Docker did not report its core count');
    }
    cpuHostCores = NCPU;
  }
  const resourceArgs = rebuildLimitArgs(hostConfig, {
    ...opts,
    cpuHostCores,
    onWarning: opts.onWarning ?? ((message) => console.warn(`[agent:recreate] ${agentId}: ${message}`)),
  });
  return { network, env, labelArgs, resourceArgs };
}

/**
 * Refuse what would fail `docker run` after the old container is gone: a lost address or a taken port.
 * `early` is the check before the agent's data is replaced, `late` the one after it: the agent can
 * then only be rolled back again, and the texts say so.
 */
async function checkRebuildPorts(container: AgentContainerInspect, portArgs: string[], stage?: 'early' | 'late'): Promise<void> {
  try {
    assertPortArgsHostIps(portArgs);
  } catch (e) {
    throw stage === 'late' ? new Error((e as Error).message.replace('Nothing was changed.', 'The agent stays stopped.')) : e;
  }

  // Refuse on a port clash before anything is removed: the old container is the
  // fallback the caller restarts, so a recreate refused here leaves the agent up. A
  // clash cannot be recovered from by retrying, so it must not reach `docker run`.
  const wanted = hostPortsFromArgs(portArgs);
  if (wanted.length) {
    const held = await getHostPortHolders({ excludeContainerId: container.Id, portArgs, ...(stage === 'early' ? { strict: true } : {}) });
    const conflicts = wanted.filter((p) => held.has(p));
    if (conflicts.length) {
      const holders = [...new Set(conflicts.map((p) => describeHolder(held.get(p)!)))];
      const many = conflicts.length > 1;
      throw new Error(
        `${many ? 'Ports' : 'Port'} ${conflicts.join(', ')} ${many ? 'are' : 'is'} already published by ${holders.join(', ')}. `
        + (stage === 'late'
          ? 'The agent stays stopped. Free the port, then use Roll back again.'
          : 'Change this agent\'s port range in the Edit panel, then retry: nothing was changed.'),
      );
    }
  }
}

/**
 * Everything that can refuse a rebuild, for a caller that replaces the agent's data before it:
 * run this first and hand the plan to recreateAgentContainer. A slow Docker or a taken port then
 * stops the job while the agent is still untouched.
 */
export async function prepareAgentRebuild(agentId: string, container: AgentContainerInspect): Promise<RebuildPlan> {
  await globalThis.__rev4aWaitForBackgroundPower?.(agentId);
  const plan = await planRebuild(agentId, container, {});
  // A network removed in Docker would fail `docker run`. `container:<name>` is not a network to look up.
  if (!plan.network.startsWith('container:')) {
    await runDocker(['network', 'inspect', '--format', '{{.Name}}', plan.network], { timeoutMs: 10_000 })
      .catch((e: Error) => { throw new Error(`Cannot verify the agent's Docker network ${plan.network}: ${shortDockerError(e)}`); });
  }
  await checkRebuildPorts(container, rebuildPortArgs(container, {}), 'early');
  return plan;
}

/**
 * Remove the container and run a new one on `image` with the same parameters. The new
 * container is named after the agent id, as the create route names it. `opts.env`
 * overrides single environment values (the edit route renames the agent this way),
 * `opts.portArgs` replaces the port bindings carried over from the inspect.
 * `opts.memoryLimitMb` overrides the memory limit: undefined carries the container's own
 * (HostConfig.Memory and MemorySwap — without this a limit would be lost at every
 * update, rollback, recreate and edit; a restore keeps the container), a number sets that limit with the swap equal to
 * it, null rebuilds without any limit (the only way to remove one: `docker update`
 * cannot). `opts.cpuLimitCores` carries, removes or replaces the CPU cap with the same
 * override semantics. `opts.keepPowerState` creates the new container without starting it when the
 * agent is off; without it the agent is always started. `opts.plan` is the answer of
 * prepareAgentRebuild, used instead of reading the settings again. Returns whether it was started.
 */
export async function recreateAgentContainer(
  agentId: string,
  container: AgentContainerInspect,
  image: string,
  opts: RebuildOptions = {},
): Promise<{ started: boolean }> {
  const { network, labelArgs, resourceArgs, env: carriedEnv } = opts.plan ?? await planRebuild(agentId, container, opts);
  const env = { ...carriedEnv };
  const portArgs = rebuildPortArgs(container, opts);

  const oldName = (container.Name ?? '').replace(/^\//, '') || agentId;
  // Read the outgoing agent's own token while Docker still has its container. This is
  // best effort and can overlap the image lookup without delaying the final port check.
  // The import is dynamic on purpose: the recreate tests load this module with a fixed
  // dependency map, and a failed load must fall back to the copied env, not break recreate.
  // The reader has a hard deadline (READ_TOKEN_DEADLINE_MS in lib/agent-token.ts).
  const tokenRead = import('@/lib/agent-token')
    .then(({ readContainerTokenFile }) => readContainerTokenFile(container.Id || oldName))
    .catch(() => null);

  // The exact build requested, recorded before the port check so that check stays the last
  // step before the old container is removed (a slow lookup must not widen the window in
  // which another job can take a port).
  let requestedImageId: string | null = null;
  try {
    requestedImageId = await inspectImageId(image);
  } catch {
    // An inconclusive read leaves the caller's reference as the retry choice.
  }
  const fileToken = await tokenRead;
  if (fileToken !== null && fileToken !== env.OPENCLAW_GATEWAY_TOKEN) {
    env.OPENCLAW_GATEWAY_TOKEN = fileToken;
  }
  Object.assign(env, opts.env ?? {});

  // Wait before removing the old container or starting a replacement, including a retry.
  await globalThis.__rev4aWaitForBackgroundPower?.(agentId);

  // Asked again with a plan too: a port can be taken while the caller replaces the data.
  await checkRebuildPorts(container, portArgs, opts.plan && 'late');

  // Update and Rollback retain their previous removal policy. Only the claimed
  // Edit (including memory-limit removal) and Recreate jobs opt into this stop.
  const checkBackup = async (removed = false) => {
    // After removal, retry but finish the rebuild if Docker still cannot answer the read.
    if (opts.backupHelperId && await isColdBackupRunning(agentId, opts.backupHelperId, removed ? 'rebuild' : 'retry')) {
      throw new Error(`Could not confirm the backup helper is gone. ${COLD_BACKUP_START_GUIDANCE}`);
    }
  };
  await checkBackup();

  // Read this same container again, right before its removal: a slow Start or Stop may have landed
  // since the caller read it. Without a clear answer stop here, with the old container untouched:
  // a guess could start an agent that is off, or leave off one that is on.
  let start = true;
  if (opts.keepPowerState) {
    const now = await dockerFetch<AgentContainerInspect>('GET', `/containers/${container.Id}/json`, undefined, AbortSignal.timeout(10_000)).catch(() => null);
    if (!now || now.Id !== container.Id || typeof now.State?.Running !== 'boolean') {
      throw new Error('Docker did not say whether the agent is running. Nothing was changed: try again.');
    }
    start = isAgentPoweredOn(now);
  }
  if (opts.gracefulStop) await removeAgentContainer(agentId, container.Id, opts.onWarning);
  else await runDocker(['rm', '-f', oldName], { timeoutMs: 60_000 });

  const runArgs = (img: string, retry = false): string[] => [
    // `create` leaves a stopped agent stopped. Starting it and stopping it again would run its
    // Gateway and its due cron jobs. A port or network Docker cannot set up then shows at Start.
    ...(start ? ['run', '-d'] : ['create']),
    // The retry starts only a local image: never a pull of a missing tag from a registry.
    ...(retry ? ['--pull=never'] : []),
    // tini as PID 1 collects orphaned processes (zombies) — see the create route. An
    // existing agent gets it here, the next time it is recreated, updated or edited.
    '--init',
    '--name', agentId,
    '--network', network,
    '--restart', 'unless-stopped',
    '--add-host', 'host.docker.internal:host-gateway',
    '-v', `agent-${agentId}-data:/root`,
    ...getMountFlags(),
    ...resourceArgs,
    ...labelArgs,
    ...portArgs,
    img,
  ];

  // Docker's own error text can reach both the retry warning and the job result. The token
  // reaches docker only as `-e KEY`, so this is a second line of defence.
  const runReplacement = (img: string, retry = false) =>
    runDocker(runArgs(img, retry), { timeoutMs: 120_000, env }).catch((error: unknown) => {
      const message = (error as Error)?.message;
      if (typeof message !== 'string') throw error;
      const redacted = redactGatewayToken(message, env.OPENCLAW_GATEWAY_TOKEN);
      if (redacted !== message) throw new Error(redacted);
      throw error;
    });

  await checkBackup(true);
  try {
    await runReplacement(image);
  } catch (first) {
    // A failed `docker run` here would leave the agent down (the old container is
    // already gone), so try once more. The usual cause is the image tag disappearing
    // between the caller resolving it and this run (retention untags in the
    // background) or a transient daemon error. The retry runs the exact build requested
    // (imageForRecreateRetry): never the outgoing container's image, never a tag that may
    // have moved. A second failure propagates.
    console.warn(`[agent:recreate] docker run failed for ${agentId}, retrying:`, (first as Error).message);
    await runDocker(['rm', '-f', agentId], { timeoutMs: 60_000 }).catch(() => {});
    let retryImage: string;
    try {
      retryImage = await imageForRecreateRetry(image, requestedImageId);
    } catch (choice) {
      // The first cleanup above may have failed: never leave a half-created container.
      await runDocker(['rm', '-f', agentId], { timeoutMs: 60_000 }).catch(() => {});
      throw choice;
    }
    await checkBackup(true);
    try {
      await runReplacement(retryImage, true);
    } catch (second) {
      // `docker run` creates the container before its network step, so a failed start
      // leaves a container behind — one that reports `running` with no network and
      // would be picked up as if it were the agent. Remove it, so the state the caller
      // reports matches reality.
      await runDocker(['rm', '-f', agentId], { timeoutMs: 60_000 }).catch(() => {});
      throw second;
    }
  }
  return { started: start };
}

// ── The recreate action ──────────────────────────────────────────────────────

export class RecreateRefusedError extends Error {
  constructor(message: string, readonly code?: 'rollback_hold') {
    super(message);
  }
}

/** Shared by explicit Recreate and the lifecycle Move and start choice. */
export function recreateErrorStatus(error: unknown): number {
  return error instanceof RecreateRefusedError ? 409
    : /No container|not available locally|Cannot tell which image/.test((error as Error).message) ? 404 : 500;
}

export function recreateErrorBody(error: unknown): { error: string; code?: 'rollback_hold' } {
  const message = (error as Error).message;
  return error instanceof RecreateRefusedError && error.code ? { error: message, code: error.code } : { error: message };
}

/** Recreate jobs running in this process, so a second start for the same agent is refused. */
const running = new Set<string>();

/**
 * Start a recreate: a cold backup (the agent stops for it), then the container is
 * rebuilt on the current build of its OpenClaw version, and the gateway is waited for. Returns once
 * the job has started; the steps continue in the background and land in
 * `agent_recreates`, so a reload or a Rev4a restart never loses track of it.
 */
export async function startAgentRecreate(agentId: string): Promise<number> {
  if (!isValidAgentId(agentId)) throw new RecreateRefusedError('Invalid agent id');
  if (running.has(agentId)) throw new RecreateRefusedError('A recreate of this agent is already running');
  // Claimed synchronously, before the first await: two requests arriving together must
  // not both get past the guards (the second would later clear the first one's guard).
  running.add(agentId);
  try {
    // One source for every long operation: an update, recreate, restore, edit or backup.
    const busy = await agentBusyReason(agentId, { lifecycleClaim: running });
    if (busy) throw new RecreateRefusedError(busy);

    const container = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000));
    if (!container) throw new RecreateRefusedError(`No container found with AGENT_ID '${agentId}'`);

    // The job's own claim must be excluded here too, or every Recreate refuses itself.
    const busyAfterReads = await agentBusyReason(agentId, { lifecycleClaim: running });
    if (busyAfterReads) throw new RecreateRefusedError(busyAfterReads);
    {
      // rollbackHoldReason decides what counts as running (a crash-looping container does not).
      const { rollbackHoldReason } = await import('@/lib/agent-update');
      const reason = await rollbackHoldReason(agentId, container);
      if (reason) throw new RecreateRefusedError(reason, 'rollback_hold');
    }

    // Refuse before any state is written when the image cannot be resolved.
    const image = await resolveRecreateImage(container);
    const busyAfterImage = await agentBusyReason(agentId, { lifecycleClaim: running });
    if (busyAfterImage) throw new RecreateRefusedError(busyAfterImage);

    const wasRunning = container.State?.Running === true;
    // Persisted in the same INSERT as the active row: a Rev4a restart mid-job must know whether
    // to start the old container, and there is no moment where the row exists without it.
    const id = insertRecreate(agentId, image, wasRunning);
    void runRecreate(id, agentId, image, wasRunning, container.Id).finally(() => {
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
      throw new RecreateRefusedError((e as Error).message);
    }
    throw e;
  }
}

async function runRecreate(id: number, agentId: string, image: string, wasRunning: boolean, originalContainerId?: string): Promise<void> {
  let stoppedByBackup = false;
  let backupPending = false;
  let completedBackupFile: string | undefined;
  let failed = false;
  let helperId: string | undefined;
  let warning: string | null = null;
  // Best effort: a failed write of the warning must not change what Recreate does next.
  const onWarning = (message: string) => {
    warning = warning ? `${warning}. ${message}` : message;
    try { updateRecreateRow(id, { error: warning }); } catch (e) { console.warn(`[agent:recreate] could not save the warning: ${String((e as Error | null)?.message ?? e)}`); }
  };
  try {
    const started = await startColdBackup(agentId, {
      kind: 'prerecreate', leaveStopped: true,
      onStopOutcome: (outcome) => {
        if (outcome === 'stopped') return;
        const message = `${outcome === 'killed' ? 'The cold backup stop required SIGKILL (exit 137 or kill fallback)' : 'Could not confirm graceful shutdown after the cold backup stop'}. The Gateway owner lease may remain active until it expires.`;
        console.warn(`[agent:recreate] ${agentId}: ${message}`);
        onWarning(message);
      },
    });
    const { file } = started;
    helperId = started.helperId;
    stoppedByBackup = true;
    backupPending = true;
    updateRecreateRow(id, { backup_file: file });
    const backup = await waitForColdBackup(agentId, { expectedHelperId: helperId });
    backupPending = false;
    if (backup.status !== 'succeeded') throw new Error(`The pre-recreate backup failed: ${backup.error ?? 'unknown error'}`);

    updateRecreateRow(id, { status: 'recreating' });
    if (await isColdBackupRunning(agentId, helperId, 'retry')) throw new Error('Could not confirm the backup helper is gone before recreating the agent');
    completedBackupFile = file;
    const container = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000));
    if (!container) throw new Error('The agent container disappeared during the recreate');
    await recreateAgentContainer(agentId, container, image, { gracefulStop: true, onWarning, backupHelperId: helperId });
    if (helperId) releaseColdBackup(agentId, helperId);
    stoppedByBackup = false;

    if (!(await waitForGatewayReady(agentId, RECREATE_READY_TIMEOUT_MS))) {
      throw new Error(`The gateway did not finish starting within ${RECREATE_READY_TIMEOUT_MS / 60_000} minutes`);
    }
    await applyRuntimeConfig(agentId);
    try {
      await patchRev4aProvider(agentId);
    } catch (e) {
      // Loaded here: the lib tests load this file with a closed list of stubbed dependencies.
      const { configErrorSummary } = await import('@/lib/redact-secret');
      console.error('[agent:recreate] provider patch failed:', configErrorSummary(e));
    }

    updateRecreateRow(id, { status: 'done', error: warning });
  } catch (e) {
    if (backupPending) {
      try { await cancelColdBackup(agentId, helperId); } catch (cancelError) {
        const error = `${shortError(e)}; the agent was left stopped because backup cleanup failed: ${shortError(cancelError)}. When no backup of this agent is running any more (cancel it from the agent panel if it is), start the agent from its panel.`;
        updateRecreateRow(id, { status: 'failed', error: [error, warning].filter(Boolean).join('; ') });
        return;
      }
    }
    // Restore only the job's original running state. In particular, a failed Move
    // from a stopped agent must never start its old, potentially public bindings.
    // A replacement left by a failed run is not the old container to recover.
    if (stoppedByBackup && wasRunning) {
      const container = await inspectAgentContainer(agentId, AbortSignal.timeout(10_000)).catch(() => null);
      const name = container?.Name?.replace(/^\//, '');
      if (!name || container?.Id !== originalContainerId || await isColdBackupRunning(agentId, helperId)) {
        warning = [warning, 'Could not confirm a safe restart of the previous container.', COLD_BACKUP_START_GUIDANCE].filter(Boolean).join(' ');
      } else if (!container?.State?.Running) {
        const started = await startAndVerifyContainer(agentId, name, true);
        if (!started.ok) warning = [warning, started.error, COLD_BACKUP_START_GUIDANCE].filter(Boolean).join(' ');
        else if (helperId) releaseColdBackup(agentId, helperId);
      }
    }
    updateRecreateRow(id, { status: 'failed', error: [shortError(e), warning].filter(Boolean).join('; ') });
    failed = true;
  } finally {
    if (helperId) releaseColdBackup(agentId, helperId, true);
  }

  if (completedBackupFile) {
    try {
      // A failed rebuild may have stopped on this very doubt: ask again before deleting anything.
      if (failed && await isColdBackupRunning(agentId, helperId)) return;
      const removed = await prunePrerecreateBackups(agentId, failed ? completedBackupFile : undefined);
      if (removed.length) console.log(`[agent:recreate] removed old prerecreate backups: ${removed.join(', ')}`);
    } catch (e) {
      console.warn('[agent:recreate] backup cleanup failed:', shortError(e));
    }
  }
}

/** The useful part of an error for the panel: a `docker` failure carries a whole stack trace. */
function shortError(e: unknown): string {
  const message = (e as Error)?.message ?? String(e);
  const lines = message.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[0] ?? message;
}

export interface AgentRecreateView {
  id: number;
  agentId: string;
  status: AgentRecreateRow['status'];
  image: string | null;
  backupFile: string | null;
  /** Cold backup progress while `backing_up`. */
  backupPercent: number | null;
  error: string | null;
  startedAtMs: number;
  finishedAtMs: number | null;
}

/** The latest recreate of an agent, with live backup progress. */
export async function agentRecreateView(agentId: string): Promise<AgentRecreateView | null> {
  const row = latestRecreate(agentId);
  if (!row) return null;
  const backupPercent = row.status === 'backing_up' ? (await coldBackupStatus(agentId).catch(() => null))?.percent ?? null : null;
  return {
    id: row.id,
    agentId: row.agent_id,
    status: row.status,
    image: row.image,
    backupFile: row.backup_file,
    backupPercent,
    error: row.error,
    startedAtMs: row.started_at,
    finishedAtMs: row.finished_at,
  };
}

/**
 * At startup, no recreate job can be running: rows still active were cut off by the
 * restart. They become `interrupted`; an agent the backup had stopped is started
 * again, best-effort — but never while its backup helper is still archiving the
 * volume, or the archive would be inconsistent. Startup is not held for that: each
 * agent is finished in the background.
 */
export async function recoverInterruptedRecreates(): Promise<number> {
  const ids = activeRecreateAgentIds();
  if (ids.size === 0) return 0;
  // Read before the rows are marked: a job admitted on a stopped agent (Move and start) must leave it stopped.
  const jobs = new Map([...ids].map((agentId) => [agentId, latestRecreate(agentId)]));
  const interrupted = markInterruptedRecreates();
  for (const agentId of ids) {
    const job = jobs.get(agentId) ?? null;
    void finishInterruptedRecreate(agentId, job).catch((error) =>
      console.warn(`[agent:recreate] ${agentId}: recovery failed: ${shortError(error)}. ${COLD_BACKUP_START_GUIDANCE}`));
  }
  return interrupted;
}

async function finishInterruptedRecreate(agentId: string, job: ReturnType<typeof latestRecreate>): Promise<void> {
  if (job?.was_running === 0) {
    console.warn(`[agent:recreate] ${agentId}: recreate interrupted by a restart; the agent was stopped before it, so it stays stopped`);
    return;
  }
  const container = await inspectAgentForRecovery(agentId);
  const name = container?.Name?.replace(/^\//, '');
  if (!name) throw new Error('The previous agent container could not be found');
  if (container?.State?.Running) return;
  const started = await startAndVerifyContainerAfterBackup(agentId, name, job?.backup_file ?? null,
    job ? { kind: 'prerecreate', startedAtMs: job.started_at } : undefined);
  if (!started.ok) console.warn(`[agent:recreate] ${agentId} did not come back after an interrupted recreate: ${started.error}. ${COLD_BACKUP_START_GUIDANCE}`);
}

// ── Prerecreate retention ────────────────────────────────────────────────────

/** Keep the newest prerecreate archives and, after a failed job, the archive it made. */
export async function prunePrerecreateBackups(agentId: string, keepFile?: string): Promise<string[]> {
  return pruneBackups(agentId, 'prerecreate', KEEP_LIFECYCLE_BACKUPS, undefined, keepFile);
}
