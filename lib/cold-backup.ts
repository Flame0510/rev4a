/**
 * Cold backup of an agent's volume.
 *
 * The agent is stopped, a detached helper container archives the volume, the archive
 * is read back, and the agent is started again if it was running. A backup taken while
 * OpenClaw runs can copy its SQLite files mid-write; this one cannot.
 *
 * The helper container is the job: `rev4a-backup-<agentId>`, labelled with the agent,
 * the archive name, the kind and whether the agent was running. Everything needed to
 * finish or clean up a job lives in Docker, not in Rev4a's memory, so a job survives a
 * Rev4a restart: `reconcileColdBackups()` picks helpers up again at startup, and
 * finishing is idempotent.
 *
 * The archive is written as `<file>.partial` and renamed only after `tar -tzf` has read
 * all of it back and found `.openclaw/openclaw.json`, so a listed backup is complete.
 * Design: plans/COLD-BACKUP-PLAN.md.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { dockerFetch } from '@/lib/docker-socket';
import { dockerRequestJson } from '@/lib/docker-socket-path';
import { isValidAgentId } from '@/lib/container';
import { runDocker } from '@/lib/agent-images';
import { BACKUPS_DIR, ensureBackupsDir } from '@/lib/rev4a-paths';
import { BACKUP_VOLUME, removeDirFile } from '@/lib/backups';
import { helperOwnerEnv, isDockerNotFound } from '@/lib/backups-volume';
import { HELPER_PREFIX, LABEL_AGENT, LABEL_KIND } from '@/lib/backup-helper';

const execFileAsync = promisify(execFile);

/** Kept for importers of the old name; the archives are in BACKUPS_DIR now. */
export { BACKUP_VOLUME };
const LABEL_FILE = 'rev4a.backup.file';
const LABEL_PREV = 'rev4a.backup.prev-state';
const LABEL_STARTED = 'rev4a.backup.started-at';
/** GNU tar counts checkpoints in records of 10 240 bytes of the uncompressed stream. */
const TAR_RECORD_BYTES = 10_240;
const CHECKPOINT_RECORDS = 2_000;
const WATCH_MS = 3_000;
const HELPER_INSPECT_MS = 5_000;
const CANCEL_TIMEOUT_MS = 60_000;

export type ColdBackupKind = 'manual' | 'preupdate' | 'prerecreate';

export interface ColdBackupState {
  agentId: string;
  status: 'running' | 'succeeded' | 'failed';
  file: string;
  kind: ColdBackupKind;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  /** Uncompressed bytes to archive, from `du`; null until measured. */
  totalBytes: number | null;
  /** Uncompressed bytes archived so far. */
  doneBytes: number | null;
  phase?: 'archiving' | 'verifying';
  percent: number | null;
  /** Archive size once complete. */
  archiveBytes: number | null;
  error: string | null;
}

export class ColdBackupBusyError extends Error {}

const helperName = (agentId: string) => `${HELPER_PREFIX}${agentId}`;

/**
 * The helper script, run by `sh` inside the agent's own image, which carries GNU tar,
 * coreutils and gzip. `FILE` comes in through the environment, never through the
 * script text. Machine-readable lines start with `REV4A `.
 */
const SCRIPT = [
  'set -u',
  // A bind mount can succeed and still be unwritable (SELinux, user-namespace remapping): say so up front
  // instead of ending in "tar failed". HOSTDIR is the folder's path on the host, for the message only.
  'if ! touch "/backup/.rev4a-w.$$" 2>/dev/null; then echo "REV4A error the backups folder ${HOSTDIR:-} is not writable from the container (see Troubleshooting in docs/REV4A.md: SELinux, user-namespace remapping, Docker sharing)"; exit 6; fi',
  'rm -f "/backup/.rev4a-w.$$"',
  'P="/backup/$FILE.partial"',
  'rm -f "$P"',
  'TOTAL=$(du -sb --exclude=.npm/_cacache /source 2>/dev/null | cut -f1)',
  'echo "REV4A total ${TOTAL:-0}"',
  'AVAIL=$(( $(df -Pk /backup | awk \'NR==2 {print $4}\') * 1024 ))',
  'NEED=$(( ${TOTAL:-0} * 6 / 10 ))',
  'if [ "$AVAIL" -lt "$NEED" ]; then echo "REV4A error not enough space in the backups folder: about $NEED bytes needed, $AVAIL free"; exit 3; fi',
  `if ! tar -czf "$P" --exclude=.npm/_cacache --checkpoint=${CHECKPOINT_RECORDS} --checkpoint-action=echo='REV4A progress %u' -C /source . ; then rm -f "$P"; echo "REV4A error tar failed"; exit 4; fi`,
  'echo "REV4A verifying"',
  `if ! tar -tzf "$P" --checkpoint=${CHECKPOINT_RECORDS} --checkpoint-action=echo='REV4A verify %u' > /tmp/rev4a-list || ! grep -qx "./.openclaw/openclaw.json" /tmp/rev4a-list; then rm -f "$P"; echo "REV4A error verification failed: the archive does not read back or holds no .openclaw/openclaw.json"; exit 5; fi`,
  // The helper runs as root: give the archive to Rev4a's own user (OWNER=uid:gid) so Rev4a can list and
  // delete it with plain file calls, and keep it private (600).
  'mv "$P" "/backup/$FILE"',
  'if [ -n "${OWNER:-}" ]; then chown "$OWNER" "/backup/$FILE" || true; fi',
  'chmod 600 "/backup/$FILE"',
  'echo "REV4A done $(stat -c %s "/backup/$FILE")"',
].join('\n');

interface HelperInspect {
  Id: string;
  State?: { Running?: boolean; ExitCode?: number; StartedAt?: string; FinishedAt?: string };
  Config?: { Cmd?: string[]; Labels?: Record<string, string> };
}

async function inspectBackupContainer(nameOrId: string, timeoutMs = HELPER_INSPECT_MS): Promise<HelperInspect | null> {
  try {
    const info = await dockerFetch<HelperInspect>('GET', `/containers/${encodeURIComponent(nameOrId)}/json`, timeoutMs, AbortSignal.timeout(timeoutMs));
    if (!info?.Id || typeof info.State?.Running !== 'boolean') throw new Error('Docker did not return the backup helper state');
    return info;
  } catch (e) {
    if (isDockerNotFound(e)) return null;
    throw e;
  }
}

function inspectHelper(agentId: string): Promise<HelperInspect | null> {
  return inspectBackupContainer(helperName(agentId)).catch(() => null);
}

/** Whether a cold backup of this agent is running (its helper exists). */
export async function isColdBackupRunning(agentId: string, requireConfirmation = false): Promise<boolean> {
  const helper = await (requireConfirmation ? inspectBackupContainer(helperName(agentId)) : inspectHelper(agentId));
  return !!helper?.State?.Running;
}

async function helperLog(helperId: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', '400', helperId], {
      encoding: 'utf-8',
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`;
  } catch {
    return '';
  }
}

function parseLog(log: string) {
  let totalBytes: number | null = null;
  let doneBytes: number | null = null;
  let verifyCheckpoint: number | null = null;
  let phase: ColdBackupState['phase'];
  let archiveBytes: number | null = null;
  let error: string | null = null;
  for (const raw of log.split('\n')) {
    const at = raw.indexOf('REV4A ');
    if (at === -1) continue;
    const [kind, ...rest] = raw.slice(at + 6).trim().split(' ');
    const value = rest.join(' ');
    if (kind === 'total') {
      totalBytes = Number(value) || null;
      phase ??= 'archiving';
    } else if (kind === 'progress') {
      doneBytes = (Number(value) || 0) * TAR_RECORD_BYTES;
      phase ??= 'archiving';
    } else if (kind === 'verifying' || kind === 'verify') {
      phase = 'verifying';
      if (kind === 'verify') verifyCheckpoint = Number(value) || null;
    } else if (kind === 'done') archiveBytes = Number(value) || null;
    else if (kind === 'error') error = value;
  }
  const percent = totalBytes && doneBytes !== null ? Math.min(99, Math.round((doneBytes / totalBytes) * 100)) : null;
  return { totalBytes, doneBytes, verifyCheckpoint, phase, archiveBytes, error, percent };
}

function stateFrom(agentId: string, helper: HelperInspect, parsed: ReturnType<typeof parseLog>, status: ColdBackupState['status']): ColdBackupState {
  const labels = helper.Config?.Labels ?? {};
  const finished = helper.State?.FinishedAt && !helper.State.FinishedAt.startsWith('0001') ? Date.parse(helper.State.FinishedAt) : null;
  return {
    agentId,
    status,
    file: labels[LABEL_FILE] ?? '',
    kind: labels[LABEL_KIND] === 'preupdate' ? 'preupdate' : labels[LABEL_KIND] === 'prerecreate' ? 'prerecreate' : 'manual',
    startedAtMs: Number(labels[LABEL_STARTED]) || null,
    finishedAtMs: status === 'running' ? null : finished,
    totalBytes: parsed.totalBytes,
    doneBytes: parsed.doneBytes,
    phase: parsed.phase,
    percent: status === 'succeeded' ? 100 : parsed.percent,
    archiveBytes: parsed.archiveBytes,
    error: status === 'failed' ? parsed.error ?? `backup helper exited with code ${helper.State?.ExitCode ?? '?'}` : null,
  };
}

/** Results of jobs finished since this process started, for status reads after the helper is gone. */
const finished = new Map<string, ColdBackupState>();
/** Finishing in flight, so concurrent status reads finish a job once. */
const finishing = new Map<string, Promise<ColdBackupState>>();
const cancelling = new Map<string, Promise<boolean>>();
const watching = new Set<string>();

async function startAgentIfItWasRunning(labels: Record<string, string>, agentId: string): Promise<void> {
  if (labels[LABEL_PREV] !== 'running') return;
  const container = await agentContainerName(agentId);
  if (container) await runDocker(['start', container], { timeoutMs: 60_000 }).catch(() => {});
}

async function removePartial(file: string): Promise<void> {
  if (!file) return;
  // The directory is Rev4a's own, so unlinking a root-written partial works; a helper
  // container is the fallback only when fs is refused.
  if (removeDirFile(`${file}.partial`) !== 'denied') return;
  await runDocker(
    ['run', '--rm', '-v', `${BACKUPS_DIR}:/backup`, '-e', `FILE=${file}`, 'alpine', 'sh', '-c', 'rm -f "/backup/$FILE.partial"'],
    { timeoutMs: 60_000 },
  );
}

/** Finish an exited job: record its result, start the agent if it was running, remove the helper. */
async function finishJob(agentId: string, helper: HelperInspect): Promise<ColdBackupState> {
  const inFlight = finishing.get(agentId);
  if (inFlight) return inFlight;
  const job = (async () => {
    const log = await helperLog(helper.Id);
    const ok = helper.State?.ExitCode === 0 && /REV4A done \d+/.test(log);
    const state = stateFrom(agentId, helper, parseLog(log), ok ? 'succeeded' : 'failed');
    const labels = helper.Config?.Labels ?? {};
    if (!ok) await removePartial(state.file).catch((e) => console.warn(`[cold-backup] ${agentId}: could not remove the partial archive: ${e.message}`));
    await startAgentIfItWasRunning(labels, agentId);
    await runDocker(['rm', '-f', helper.Id], { timeoutMs: 30_000 }).catch(() => {});
    finished.set(agentId, state);
    return state;
  })();
  finishing.set(agentId, job);
  try {
    return await job;
  } finally {
    finishing.delete(agentId);
  }
}

/** Current or last cold backup of an agent; finishes the job when its helper has exited. */
export async function coldBackupStatus(agentId: string): Promise<ColdBackupState | null> {
  return (await observeColdBackup(agentId)).state;
}

/** Old helpers have a silent read-back phase. Their script is fixed when Docker creates them. */
function reportsVerification(helper: HelperInspect): boolean {
  return helper.Config?.Cmd?.some((arg) => arg.includes('REV4A verifying')) ?? false;
}

async function observeColdBackup(agentId: string, requireConfirmation = false) {
  const helper = await (requireConfirmation ? inspectBackupContainer(helperName(agentId)) : inspectHelper(agentId));
  const cancellation = cancelling.get(agentId);
  if (cancellation) {
    // Keep polling if cancellation fails and the helper still exists.
    try { if (await cancellation) return { state: finished.get(agentId) ?? null }; } catch { /* read the helper below */ }
  }
  if (!helper) return { state: await (finishing.get(agentId) ?? finished.get(agentId) ?? null) };
  if (!helper.State?.Running) return { state: await finishJob(agentId, helper) };
  const progress = parseLog(await helperLog(helper.Id));
  return {
    state: stateFrom(agentId, helper, progress, 'running'), verifyCheckpoint: progress.verifyCheckpoint,
    reportsVerification: reportsVerification(helper), helperId: helper.Id,
  };
}

/** Polls a running job until it finishes, so the agent restarts even when nobody reads its status. */
function watch(agentId: string): void {
  if (watching.has(agentId)) return;
  watching.add(agentId);
  const tick = async () => {
    const state = await coldBackupStatus(agentId).catch(() => null);
    if (state?.status === 'running') {
      setTimeout(() => { void tick(); }, WATCH_MS);
    } else {
      watching.delete(agentId);
    }
  };
  setTimeout(() => { void tick(); }, WATCH_MS);
}

interface ContainerInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  State?: { Running?: boolean; ExitCode?: number };
}

async function agentContainerName(agentId: string): Promise<string | null> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${agentId}`] }));
  const list = await dockerFetch<{ Names?: string[] }[]>('GET', `/containers/json?all=true&filters=${filters}`).catch(() => null);
  const name = Array.isArray(list) ? list[0]?.Names?.[0] : undefined;
  return name ? name.replace(/^\//, '') : null;
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`;
}

/**
 * Start a cold backup. Returns once the helper runs; the archive is written in the
 * background. `label` goes into the file name (the OpenClaw version, for a pre-update
 * backup): `agent-<id>-preupdate-<label>-<ts>.tar.gz` or `agent-<id>-cold-<ts>.tar.gz`.
 * Throws `ColdBackupBusyError` when a backup of this agent is already running.
 */
export async function startColdBackup(
  agentId: string,
  /** `leaveStopped`: do not start the agent afterwards — the Update action recreates it next. */
  opts: {
    kind: ColdBackupKind; label?: string; leaveStopped?: boolean;
    /** Observe the existing backup stop; only Recreate needs its lease warning. */
    onStopOutcome?: (outcome: 'stopped' | 'killed' | 'unconfirmed') => void;
  },
): Promise<{ file: string }> {
  if (!isValidAgentId(agentId)) throw new Error('Invalid agent id');
  if (await inspectHelper(agentId)) {
    const current = await coldBackupStatus(agentId);
    if (current?.status === 'running') throw new ColdBackupBusyError('A backup of this agent is already running');
  }

  const name = await agentContainerName(agentId);
  if (!name) throw new Error(`No container found with AGENT_ID '${agentId}'`);
  const container = await dockerFetch<ContainerInspect>('GET', `/containers/${encodeURIComponent(name)}/json`);
  if (!container?.Image) throw new Error(`Container '${name}' could not be inspected`);
  const volume = `agent-${agentId}-data`;
  const vol = await dockerFetch<{ Name?: string }>('GET', `/volumes/${volume}`).catch(() => null);
  if (vol?.Name !== volume) throw new Error(`No persistent volume found for agent '${agentId}'`);

  const label = (opts.label ?? '').replace(/[^A-Za-z0-9._-]/g, '');
  const file = opts.kind === 'preupdate'
    ? `agent-${agentId}-preupdate-${label || 'unknown'}-${timestamp()}.tar.gz`
    : opts.kind === 'prerecreate'
      ? `agent-${agentId}-prerecreate-${timestamp()}.tar.gz`
      : `agent-${agentId}-cold-${timestamp()}.tar.gz`;

  const wasRunning = container.State?.Running === true;
  if (wasRunning) {
    let killed = false;
    await runDocker(['stop', '-t', '30', name], { timeoutMs: 45_000 })
      .catch(async () => { await runDocker(['kill', name], { timeoutMs: 15_000 }); killed = true; });
    if (opts.onStopOutcome) {
      // Observation only: keep the backup's shutdown policy and other callers intact.
      const after = killed ? null : await dockerRequestJson<ContainerInspect>(
        'GET', `/containers/${encodeURIComponent(container.Id ?? name)}/json`, 5_000, AbortSignal.timeout(5_000),
      ).catch(() => null);
      // A failing observer must never interrupt the backup: the agent is already stopped here and
      // only the code below restarts it.
      try {
        opts.onStopOutcome(killed || after?.State?.ExitCode === 137 ? 'killed'
          : after?.State?.Running === false ? 'stopped' : 'unconfirmed');
      } catch (e) {
        console.warn(`[cold-backup] stop outcome observer failed: ${String((e as Error | null)?.message ?? e)}`);
      }
    }
  }

  ensureBackupsDir();
  try {
    await runDocker([
      'run', '-d', '--name', helperName(agentId),
      '--label', `${LABEL_AGENT}=${agentId}`,
      '--label', `${LABEL_FILE}=${file}`,
      '--label', `${LABEL_KIND}=${opts.kind}`,
      '--label', `${LABEL_PREV}=${wasRunning && !opts.leaveStopped ? 'running' : 'stopped'}`,
      '--label', `${LABEL_STARTED}=${Date.now()}`,
      '-e', `FILE=${file}`,
      '-e', `HOSTDIR=${BACKUPS_DIR}`,
      ...helperOwnerEnv(),
      '-v', `${volume}:/source:ro`,
      '-v', `${BACKUPS_DIR}:/backup`,
      '--entrypoint', 'sh',
      container.Image,
      '-c', SCRIPT,
    ], { timeoutMs: 60_000 });
  } catch (e) {
    await runDocker(['rm', '-f', helperName(agentId)], { timeoutMs: 30_000 }).catch(() => {});
    if (wasRunning) await runDocker(['start', name], { timeoutMs: 60_000 }).catch(() => {});
    const msg = (e as Error).message;
    const mountHint = /mount|bind|not shared|invalid volume|permission denied|denied/i.test(msg)
      ? ` The data folder ${BACKUPS_DIR} could not be mounted into the backup container: check that Docker can access it (snap Docker, Docker Desktop shared paths, SELinux and user-namespace remapping can block it; see Troubleshooting in docs/REV4A.md).`
      : '';
    throw new Error(`Could not start the backup: ${msg}.${mountHint}`);
  }

  finished.delete(agentId);
  watch(agentId);
  return { file };
}

async function waitForHelperRemoval(helperId: string, deadline: number): Promise<void> {
  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('Docker did not confirm removal of the cold backup helper within 60 seconds');
    const current = await inspectBackupContainer(helperId, Math.min(HELPER_INSPECT_MS, remaining)).catch(() => undefined);
    if (current === null) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, Math.max(0, deadline - performance.now()))));
  }
}

/** Cancel a running backup: the partial archive is removed and the agent restarted if it was running. */
export async function cancelColdBackup(agentId: string, expectedHelperId?: string): Promise<boolean> {
  const inFlight = cancelling.get(agentId);
  if (inFlight) return inFlight;
  const job = (async () => {
    const deadline = performance.now() + CANCEL_TIMEOUT_MS;
    const helper = await inspectBackupContainer(helperName(agentId));
    if (!helper || (expectedHelperId && helper.Id !== expectedHelperId)) return false;
    if (!helper.State?.Running) {
      await finishJob(agentId, helper);
      await waitForHelperRemoval(helper.Id, deadline);
      return false;
    }

    try {
      await runDocker(['rm', '-f', helper.Id], { timeoutMs: 30_000 });
    } catch {
      // Docker may have accepted the removal even if the CLI timed out. Only
      // a successful removal or a confirmed 404 permits the agent to start.
      await waitForHelperRemoval(helper.Id, deadline);
    }

    const labels = helper.Config?.Labels ?? {};
    // The helper is confirmed gone: a leftover .partial is harmless to the agent, so a failed
    // removal is logged and never keeps the agent down.
    try {
      await removePartial(labels[LABEL_FILE] ?? '');
    } catch (e) {
      console.warn(`[cold-backup] ${agentId}: could not remove the partial archive ${labels[LABEL_FILE] ?? ''}.partial: ${(e as Error).message}`);
    }
    await startAgentIfItWasRunning(labels, agentId);
    finished.set(agentId, { ...stateFrom(agentId, helper, parseLog(''), 'failed'), error: 'cancelled', finishedAtMs: Date.now() });
    return true;
  })();
  cancelling.set(agentId, job);
  try {
    return await job;
  } finally {
    cancelling.delete(agentId);
  }
}

/** Stall window while the helper is still measuring the volume (no checkpoint output yet). */
const MEASURING_STALL_MS = 30 * 60_000;

/** Wait for a job to finish, reporting progress. Resolves with the final state. */
export async function waitForColdBackup(
  agentId: string,
  opts: { onProgress?: (state: ColdBackupState) => void; pollMs?: number; timeoutMs?: number; stallMs?: number } = {},
): Promise<ColdBackupState> {
  const started = performance.now();
  let lastProgressAt = started;
  let marker = { doneBytes: 0, verifyCheckpoint: 0, phase: undefined as ColdBackupState['phase'], totalBytes: null as number | null };
  let legacyHelper = false;
  for (;;) {
    // A transient Docker read failure provides no progress evidence. Retain the
    // last observation and keep the deadlines running for lifecycle waits.
    const observation = opts.stallMs ? await observeColdBackup(agentId, true).catch(() => undefined)
      : await observeColdBackup(agentId);
    const state = observation?.state;
    if (observation && !state) throw new Error('The backup job disappeared');
    if (state && state.status !== 'running') return state;
    if (state) opts.onProgress?.(state);

    const now = performance.now();
    if (opts.timeoutMs && now - started >= opts.timeoutMs) {
      const duration = opts.stallMs ? `${opts.timeoutMs / 3_600_000} hours` : `${Math.round(opts.timeoutMs / 60_000)} minutes`;
      throw new Error(`The cold backup did not finish within ${duration}`);
    }
    if (observation?.reportsVerification !== undefined) legacyHelper = !observation.reportsVerification;
    if (opts.stallMs && !legacyHelper) {
      // A quiet du gets the initial window. Dropped logs and a rolling log tail
      // must not erase a checkpoint or take the helper back to an earlier phase.
      const next = {
        doneBytes: Math.max(marker.doneBytes, state?.doneBytes ?? 0),
        verifyCheckpoint: Math.max(marker.verifyCheckpoint, observation?.verifyCheckpoint ?? 0),
        phase: marker.phase === 'verifying' ? marker.phase : state?.phase ?? marker.phase,
        totalBytes: state?.totalBytes ?? marker.totalBytes,
      };
      if (next.doneBytes !== marker.doneBytes || next.verifyCheckpoint !== marker.verifyCheckpoint
        || next.phase !== marker.phase || next.totalBytes !== marker.totalBytes) {
        lastProgressAt = now;
        marker = next;
      }
      // Measuring the volume (du) prints nothing until it ends: give it a longer window.
      const measuring = marker.totalBytes === null && marker.doneBytes === 0 && marker.verifyCheckpoint === 0 && marker.phase === undefined;
      const window = measuring ? Math.max(opts.stallMs, MEASURING_STALL_MS) : opts.stallMs;
      if (now - lastProgressAt >= window) {
        throw new Error(`The cold backup made no progress for ${window / 60_000} minutes`);
      }
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 2_000));
  }
}

/** Agent ids with a backup helper, running or exited. */
export async function listColdBackupHelpers(): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL_AGENT] }));
  const list = await dockerFetch<{ Labels?: Record<string, string> }[]>('GET', `/containers/json?all=true&filters=${filters}`).catch(() => null);
  return (Array.isArray(list) ? list : []).map((c) => c.Labels?.[LABEL_AGENT] ?? '').filter(Boolean);
}

/** Agent ids with a cold backup currently running (helper container still running). */
export async function listRunningColdBackups(): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL_AGENT], status: ['running'] }));
  const list = await dockerFetch<{ Labels?: Record<string, string> }[]>('GET', `/containers/json?all=true&filters=${filters}`).catch(() => null);
  return (Array.isArray(list) ? list : []).map((c) => c.Labels?.[LABEL_AGENT] ?? '').filter(Boolean);
}

/** At startup: finish helpers that exited while Rev4a was down, and watch the ones still running. */
export async function reconcileColdBackups(): Promise<void> {
  for (const agentId of await listColdBackupHelpers()) {
    const observation = await observeColdBackup(agentId).catch(() => null);
    if (observation?.state?.status !== 'running') continue;
    watch(agentId);
    if (observation.reportsVerification === false && observation.state.kind !== 'manual' && observation.helperId) {
      void cancelLegacyBackupOfRunningAgent(agentId, observation.helperId).catch((e) => {
        console.warn(`[cold-backup] ${agentId}: could not reconcile the previous release's backup helper: ${e.message}`);
      });
    }
  }
}

/** A previous release could restart the agent while its timed-out backup still read the volume. */
async function cancelLegacyBackupOfRunningAgent(agentId: string, helperId: string): Promise<void> {
  const name = await agentContainerName(agentId);
  if (!name) return;
  const agent = await dockerFetch<ContainerInspect>('GET', `/containers/${encodeURIComponent(name)}/json`, HELPER_INSPECT_MS, AbortSignal.timeout(HELPER_INSPECT_MS));
  if (!agent?.State?.Running) return;
  if (await cancelColdBackup(agentId, helperId)) {
    console.warn(`[cold-backup] ${agentId}: cancelled a backup from the previous release because the agent had already restarted`);
  }
}
