/**
 * Cold backup of an agent's volume.
 *
 * The agent is stopped, a detached helper container archives the volume, the archive
 * is read back, and the agent is started again if it was running. A backup taken while
 * OpenClaw runs can copy its SQLite files mid-write; this one cannot.
 *
 * The helper container is the job: `rev4a-backup-<agentId>`, labelled with the agent,
 * the archive name, the kind and whether the agent was running. A host-side record
 * retains the restart intent once the helper is removed. `reconcileColdBackups()`
 * picks up both at startup.
 *
 * The archive is written as `<file>.partial` and renamed only after `tar -tzf` has read
 * all of it back and found `.openclaw/openclaw.json`, so a listed backup is complete.
 * Design: plans/COLD-BACKUP-PLAN.md.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'util';
import { dockerFetch } from '@/lib/docker-socket';
import { isValidAgentId } from '@/lib/container';
import { runDocker } from '@/lib/agent-images';
import { EARLIER_POWER_COMMAND_ERROR, POWER_HOLD_MAX_MS, hasPendingPowerCommand, powerCommandsSettled, runPowerCommand, stopAgentContainer } from '@/lib/agent-power';
import { BACKUPS_DIR, ensureBackupsDir } from '@/lib/rev4a-paths';
import { BACKUP_VOLUME, dirHasBackup, removeDirFile } from '@/lib/backups';
import { helperOwnerEnv, isDockerNotFound } from '@/lib/backups-volume';
import { HELPER_PREFIX, LABEL_AGENT, LABEL_KIND } from '@/lib/backup-helper';
import { currentBusyReason } from '@/lib/agent-busy';

const execFileAsync = promisify(execFile);

/** Kept for importers of the old name; the archives are in BACKUPS_DIR now. */
export { BACKUP_VOLUME };
const LABEL_FILE = 'rev4a.backup.file';
const LABEL_PREV = 'rev4a.backup.prev-state';
const LABEL_LEAVE_STOPPED = 'rev4a.backup.leave-stopped';
const LABEL_CONTAINER = 'rev4a.backup.agent-container';
const LABEL_LAUNCH = 'rev4a.backup.launch';
const LABEL_STARTED = 'rev4a.backup.started-at';
const LABEL_ROLLBACK_MARK = 'rev4a.backup.rollback-mark';
const HELD_AFTER_BACKUP = 'The backup ended, but the agent was not restarted:';
/** GNU tar counts checkpoints in records of 10 240 bytes of the uncompressed stream. */
const TAR_RECORD_BYTES = 10_240;
const CHECKPOINT_RECORDS = 2_000;
const WATCH_MS = 3_000;
const HELPER_INSPECT_MS = 5_000;
const CANCEL_TIMEOUT_MS = 60_000;
const CANCEL_RESPONSE_MS = 120_000;
const POWER_SETTLE_MS = 60_000;
const STOP_RUNNING_WINDOW_MS = 5 * 60_000;
const RECOVERY_RETRY_MS = 120_000;
const RESTART_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const COLD_BACKUP_PROGRESS_LIMITS = { stallMs: 10 * 60_000, timeoutMs: 6 * 60 * 60_000 };
export const COLD_BACKUP_START_GUIDANCE = 'Once Docker is reachable and no backup of this agent is running, start the agent from its panel.';

export type ColdBackupKind = 'manual' | 'preupdate' | 'prerecreate';

export interface ColdBackupState {
  agentId: string;
  helperId: string;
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
export class ColdBackupChangedError extends Error {
  constructor() { super('The backup changed; reload the page'); }
}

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
  State?: { Running?: boolean; ExitCode?: number; Restarting?: boolean; Status?: string; FinishedAt?: string };
  Config?: { Cmd?: string[]; Labels?: Record<string, string> };
}

type HelperRead =
  | { kind: 'absent' }
  | { kind: 'replaced' }
  | { kind: 'unknown'; error: unknown }
  | { kind: 'running'; helper: HelperInspect }
  | { kind: 'exited'; helper: HelperInspect };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const remainingMs = (deadline: number) => Math.max(0, Math.floor(deadline - performance.now()));

function dockerRead<T>(url: string, timeoutMs = HELPER_INSPECT_MS): Promise<T> {
  const ms = Math.max(1, timeoutMs);
  return dockerFetch<T>('GET', url, ms, AbortSignal.timeout(ms));
}

/** Only a Docker 404 confirms absence. A same-name replacement never belongs to the old job. */
async function readHelper(nameOrId: string, expectedId?: string, timeoutMs = HELPER_INSPECT_MS): Promise<HelperRead> {
  try {
    const helper = await dockerRead<HelperInspect>(`/containers/${encodeURIComponent(nameOrId)}/json`, timeoutMs);
    if (!helper?.Id) throw new Error('Docker did not return the backup helper identity');
    if (expectedId !== undefined && helper.Id !== expectedId) return { kind: 'replaced' };
    if (typeof helper.State?.Running !== 'boolean') throw new Error('Docker did not return the backup helper state');
    return { kind: helper.State.Running || helper.State.Restarting ? 'running' : 'exited', helper };
  } catch (error) {
    return isDockerNotFound(error) ? { kind: 'absent' } : { kind: 'unknown', error };
  }
}

async function readAgentHelper(agentId: string, expectedId?: string, timeoutMs?: number): Promise<HelperRead> {
  const read = await readHelper(helperName(agentId), expectedId, timeoutMs);
  if ('helper' in read && read.helper.Config?.Labels?.[LABEL_AGENT] !== agentId) {
    return { kind: 'unknown', error: new Error('The container using the backup helper name has different ownership') };
  }
  return read;
}

async function retryDockerRead<T>(read: (timeoutMs: number) => Promise<T>): Promise<T> {
  const deadline = performance.now() + RECOVERY_RETRY_MS;
  let delay = 1_000;
  for (;;) {
    try { return await read(Math.min(HELPER_INSPECT_MS, remainingMs(deadline))); }
    catch (error) {
      const remaining = remainingMs(deadline);
      if (!remaining) throw error;
      await pause(Math.min(delay, remaining));
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

async function helperLog(helperId: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', '400', helperId], {
      encoding: 'utf-8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`;
  } catch {
    return null;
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
    helperId: helper.Id,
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

interface FinalResult {
  state: ColdBackupState;
  cancelled: boolean;
}

// Route bundles and instrumentation must see the same reservations and observations.
const globalBackup = globalThis as typeof globalThis & {
  __rev4aColdBackup?: {
    finished: Map<string, { id: string; result: FinalResult }>;
    finalizing: Map<string, { id: string; promise: Promise<FinalResult | undefined> }>;
    launching: Set<string>;
    restarting: Set<string>;
    owners: Map<string, string>;
    watching: Map<string, string>;
    volatileRestarts: Map<string, RestartRecord>;
    stopRunningSince: Map<string, number>;
  };
};
const { finished, finalizing, launching, restarting, owners, watching, volatileRestarts, stopRunningSince } = globalBackup.__rev4aColdBackup ??= {
  finished: new Map(), finalizing: new Map(), launching: new Set(), restarting: new Set(), owners: new Map(), watching: new Map(), volatileRestarts: new Map(), stopRunningSince: new Map(),
};

interface RestartRecord {
  helperId: string;
  agentId: string;
  createdAt: number;
  containerId?: string;
  settleUntil?: number;
  stopUnconfirmed?: boolean;
  /** The agent ran with this unfinished rollback on record when the backup stopped it. */
  rollbackMark?: string;
  result?: FinalResult;
}

// A helper normally holds the restart intent. Persist it before removing that helper,
// including while a live lifecycle owner is preparing to take over the stopped agent.
const restartPrefix = '.rev4a-cold-restart-';
function restartPath(agentId: string): string {
  if (!isValidAgentId(agentId)) throw new Error('Invalid agent id');
  return path.join(BACKUPS_DIR, restartPrefix + agentId);
}

function readRestart(agentId: string): RestartRecord | undefined {
  let record: RestartRecord;
  try {
    record = volatileRestarts.get(agentId) ?? JSON.parse(fs.readFileSync(restartPath(agentId), 'utf8'));
    if (typeof record?.helperId !== 'string' || !record.helperId || record.agentId !== agentId || !Number.isFinite(record.createdAt)
      || (record.containerId !== undefined && typeof record.containerId !== 'string')
      || (record.settleUntil !== undefined && !Number.isFinite(record.settleUntil))
      || (record.stopUnconfirmed !== undefined && typeof record.stopUnconfirmed !== 'boolean')
      || (record.rollbackMark !== undefined && typeof record.rollbackMark !== 'string')
      || (record.result && (record.result.state?.agentId !== agentId || typeof record.result.state.file !== 'string'))) {
      throw new Error('Invalid cold backup restart record');
    }
  } catch (error) {
    stopRunningSince.delete(agentId);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    const file = restartPath(agentId);
    console.warn(`[cold-backup] ${agentId}: corrupt restart record, previous power state unknown: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`);
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); }
    catch (renameError) {
      console.warn(`[cold-backup] ${agentId}: could not rename the corrupt restart record: ${errorText(renameError)}`);
    }
    return;
  }
  if (Date.now() - record.createdAt > RESTART_MAX_AGE_MS) {
    console.warn(`[cold-backup] ${agentId}: discarded a restart record older than 7 days. ${COLD_BACKUP_START_GUIDANCE}`);
    removeColdBackupRestart(agentId);
    return;
  }
  return record;
}

function saveRestart(agentId: string, record: RestartRecord): void {
  const file = restartPath(agentId);
  const temporary = path.join(BACKUPS_DIR, `.tmp-cold-restart-${randomUUID()}`);
  try {
    ensureBackupsDir();
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flush: true });
    fs.renameSync(temporary, file);
    volatileRestarts.delete(agentId);
  } catch (error) {
    volatileRestarts.set(agentId, record);
    try { fs.unlinkSync(temporary); } catch { /* The write may have failed before creating it. */ }
    console.warn(`[cold-backup] ${agentId}: could not save the restart record: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`);
  }
}

/** Remove the persisted restart intent when an agent is deleted or its volume is replaced. */
export function removeColdBackupRestart(agentId: string): void {
  try { fs.unlinkSync(restartPath(agentId)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  volatileRestarts.delete(agentId);
  stopRunningSince.delete(agentId);
}

function clearRestart(agentId: string, helperId: string): void {
  if (readRestart(agentId)?.helperId === helperId) removeColdBackupRestart(agentId);
}

/** Hand off to volume mutation, or relinquish power recovery to the watcher after failure. */
export function releaseColdBackup(agentId: string, helperId: string, recoverPower = false): void {
  if (owners.get(agentId) !== helperId) return;
  try {
    if (!recoverPower) clearRestart(agentId, helperId);
  } finally { owners.delete(agentId); }
  if (recoverPower && (readRestart(agentId)?.helperId === helperId || !finished.has(agentId))) {
    if (finished.get(agentId)?.id === helperId) finished.delete(agentId);
    watch(agentId, helperId);
  } else if (watching.get(agentId) === helperId) {
    watching.delete(agentId);
  }
}

/** Used by the synchronous lifecycle admission check after any asynchronous Docker probe. */
export function isColdBackupClaimed(agentId: string): boolean {
  return launching.has(agentId) || finalizing.has(agentId) || restarting.has(agentId) || owners.has(agentId) || watching.has(agentId);
}

/** Includes launch and cleanup, and fails closed when Docker cannot establish safety. */
export function isColdBackupRunning(agentId: string, ownedHelperId?: string, readPolicy?: 'retry' | 'rebuild'): Promise<boolean> {
  return hasUnfinishedBackup(agentId, false, ownedHelperId, readPolicy);
}

async function hasUnfinishedBackup(agentId: string, ownsRestart: boolean, ownedHelperId?: string, readPolicy?: 'retry' | 'rebuild'): Promise<boolean> {
  const ownsHelper = () => !!ownedHelperId && owners.get(agentId) === ownedHelperId;
  const busy = () => launching.has(agentId) || finalizing.has(agentId) || (!ownsRestart && restarting.has(agentId))
    || (!ownsHelper() && (owners.has(agentId) || watching.has(agentId)));
  if (busy()) return true;
  // Admission only needs to know whether the name exists, regardless of its owner's labels.
  const readName = (ms?: number) => readHelper(helperName(agentId), undefined, ms);
  const read = readPolicy ? await retryDockerRead(async (ms) => {
    const result = await readName(ms);
    if (result.kind === 'unknown') throw result.error;
    return result;
  }).catch((error: unknown) => ({ kind: 'unknown' as const, error })) : await readName();
  if (busy() || (read.kind !== 'absent' && !(read.kind === 'unknown' && readPolicy === 'rebuild'))) return true;
  try {
    const restart = readRestart(agentId);
    return !!restart && (!ownsHelper() || ownedHelperId !== restart.helperId);
  } catch {
    return true;
  }
}

/** Keep admission closed from the final helper check through the recovery start. */
export async function withColdBackupRestart<T>(
  agentId: string, containerId: string, start: () => Promise<T>, checkAdmission?: () => void,
): Promise<T> {
  if (restarting.has(agentId) || owners.has(agentId)) throw new Error('Another backup operation owns this agent');
  restarting.add(agentId);
  let restartId: string | undefined;
  try {
    if (await hasUnfinishedBackup(agentId, true)) throw new Error('A backup of this agent may still be running');
    checkAdmission?.();
    // Older interrupted rows can reach recovery after their helper has already gone.
    // Keep admission closed across a process restart while their Docker start is in flight.
    const helperId = `restart-${randomUUID()}`;
    saveRestart(agentId, { agentId, containerId, helperId, createdAt: Date.now(), settleUntil: Date.now() + 60_000 + POWER_SETTLE_MS });
    restartId = helperId;
    const result = await start();
    clearRestart(agentId, helperId);
    restartId = undefined;
    return result;
  } finally {
    restarting.delete(agentId);
    if (restartId) watch(agentId, restartId);
  }
}

interface ContainerInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  State?: { Running?: boolean; Restarting?: boolean; ExitCode?: number };
}

async function findAgentContainer(agentId: string): Promise<{ id: string; name: string } | null> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${agentId}`] }));
  const list = await dockerRead<{ Id?: string; Names?: string[] }[]>(`/containers/json?all=true&filters=${filters}`);
  if (!Array.isArray(list)) throw new Error('Docker did not return the agent container list');
  if (!list.length) return null;
  const name = list[0]?.Names?.[0]?.replace(/^\//, '');
  const id = list[0]?.Id;
  if (!id || !name) throw new Error('Docker did not return the agent container identity');
  return { id, name };
}

async function restorePower(agentId: string, record: RestartRecord, checkRollbackHold = true): Promise<FinalResult | undefined> {
  if (owners.get(agentId) === record.helperId) return record.result;
  const pendingPowerError = () => new Error(`${EARLIER_POWER_COMMAND_ERROR} ${COLD_BACKUP_START_GUIDANCE}`);
  if (!hasPendingPowerCommand(agentId) && record.settleUntil && record.settleUntil > Date.now()) {
    // Keep the persisted grace period for a command whose registry was lost on server restart.
    await pause(Math.min(60_000 + POWER_SETTLE_MS, record.settleUntil - Date.now()));
  }
  const replacement = await readAgentHelper(agentId);
  if (replacement.kind !== 'absent') {
    stopRunningSince.delete(agentId);
    throw new Error('Could not confirm the backup helper is gone');
  }
  // An outstanding Stop can change the state even after a successful fallback Kill.
  if (!(await powerCommandsSettled(agentId, { maxWaitMs: POWER_SETTLE_MS }))) {
    throw pendingPowerError();
  }
  if (readRestart(agentId)?.helperId !== record.helperId) return record.result;
  const container = record.containerId ?? (await findAgentContainer(agentId).catch(error => {
    stopRunningSince.delete(agentId);
    throw error;
  }))?.id;
  const url = `/containers/${encodeURIComponent(container ?? '')}/json`;
  const current = container ? await dockerRead<ContainerInspect>(url).catch(error => {
    if (isDockerNotFound(error)) return 'absent' as const;
    stopRunningSince.delete(agentId);
    throw error;
  }) : 'absent';
  if (!container || current === 'absent') {
    console.warn(`[cold-backup] ${agentId}: discarded a restart record because the previous agent container no longer exists`);
    clearRestart(agentId, record.helperId);
    return record.result;
  }
  if (typeof current?.State?.Running !== 'boolean') {
    stopRunningSince.delete(agentId);
    throw new Error('Could not confirm the agent power state');
  }
  if (current.State.Running && record.stopUnconfirmed) {
    const now = performance.now();
    const since = stopRunningSince.get(agentId) ?? now;
    if (now - since < STOP_RUNNING_WINDOW_MS) {
      stopRunningSince.set(agentId, since);
      throw new Error('Docker has yet to confirm the timed-out agent stop. Backup restart recovery is still pending');
    }
    console.warn(`[cold-backup] ${agentId}: cleared an unconfirmed stop after five minutes of running observations`);
  }
  stopRunningSince.delete(agentId);
  if (!current.State.Running) {
    if (!current.Id) throw new Error('Docker did not return the container ID for backup recovery');
    // Older restart records can contain the name. Verify the agent label before using its ID.
    if (current.Id !== container && (await findAgentContainer(agentId))?.id !== current.Id) {
      throw new Error('The previous container no longer belongs to this agent');
    }
    if ((await readAgentHelper(agentId)).kind !== 'absent') throw new Error('Could not confirm the backup helper is gone before restarting the agent');
    let reason: string | null = null;
    if (checkRollbackHold) {
      const { rollbackHoldReason, runningRollbackMark } = await import('@/lib/agent-update');
      reason = await rollbackHoldReason(agentId, current);
      // Same mark: the agent ran on this exact data until this backup stopped it, and no rollback was
      // tried since. If Docker cannot tell, this throws and the kept record is retried.
      if (reason && record.rollbackMark && await runningRollbackMark(agentId) === record.rollbackMark) reason = null;
    }
    if (readRestart(agentId)?.helperId !== record.helperId) return record.result;
    if (reason) {
      clearRestart(agentId, record.helperId);
      console.warn(`[cold-backup] ${agentId}: ${reason}`);
      const message = `${HELD_AFTER_BACKUP} ${reason}`;
      return record.result && { ...record.result, state: { ...record.result.state, status: 'failed', error: message } };
    }
    const powerUrl = `/containers/${encodeURIComponent(current.Id)}/json`;
    saveRestart(agentId, { ...record, containerId: current.Id, stopUnconfirmed: false, settleUntil: Date.now() + 60_000 + POWER_SETTLE_MS });
    let startError: unknown;
    try { await runPowerCommand(agentId, ['start', current.Id], { softTimeoutMs: 60_000 }); }
    catch (error) {
      // A timed-out start can still succeed. Keep the restart record if it is still pending.
      startError = error;
      if (/^docker start timed out$/i.test(errorText(error)) && !(await settleColdBackupStart(agentId, error, POWER_SETTLE_MS))) {
        throw pendingPowerError();
      }
    }
    try {
      const after = await dockerRead<ContainerInspect>(powerUrl);
      if (!after?.State?.Running) throw startError ?? new Error('The previous container is not running');
    } catch (error) {
      const message = `The backup ended, but the agent did not restart: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`;
      console.warn(`[cold-backup] ${agentId}: ${message}`);
      clearRestart(agentId, record.helperId);
      return record.result && { ...record.result, state: { ...record.result.state, status: 'failed', error: message } };
    }
  }
  clearRestart(agentId, record.helperId);
  return record.result;
}

async function resumeRestart(agentId: string, record: RestartRecord): Promise<FinalResult | undefined> {
  const state = record.result?.state;
  if (state && state.status !== 'succeeded' && state.file && dirHasBackup(state.file)) {
    // Docker may have finished the rename just before Rev4a lost the removal reply.
    record = { ...record, result: { state: { ...state, status: 'succeeded', error: null, percent: 100 }, cancelled: false } };
  } else if (state && state.status !== 'succeeded') {
    await removePartial(state.file);
  }
  return restorePower(agentId, record);
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

/** Hold the caller's power reservation while Docker settles a timed-out start. */
export async function settleColdBackupStart(agentId: string, error: unknown, maxWaitMs = POWER_HOLD_MAX_MS): Promise<boolean> {
  if (!/^docker start timed out$/i.test(errorText(error))) return false;
  return powerCommandsSettled(agentId, { maxWaitMs });
}

async function removePartial(file: string): Promise<void> {
  if (!file) return;
  try {
    if (removeDirFile(`${file}.partial`) === 'denied') {
      // Only an unfinished file is eligible for the legacy root-owned partial fallback.
      await runDocker(
        ['run', '--rm', '-v', `${BACKUPS_DIR}:/backup`, '-e', `FILE=${file}`, 'alpine', 'sh', '-c', 'rm -f "/backup/$FILE.partial"'],
        { timeoutMs: 60_000 },
      );
    }
  } catch (error) {
    console.warn(`[cold-backup] could not remove ${file}.partial: ${errorText(error)}`);
  }
}

function finalize(agentId: string, helperId: string, run: () => Promise<FinalResult | undefined>): Promise<FinalResult | undefined> {
  const inFlight = finalizing.get(agentId);
  if (inFlight) {
    if (inFlight.id !== helperId) return Promise.reject(new Error('The backup job disappeared'));
    return inFlight.promise;
  }
  const last = finished.get(agentId);
  if (last?.id === helperId) return Promise.resolve(last.result);
  const promise = Promise.resolve().then(run).then((result) => {
    if (result) finished.set(agentId, { id: helperId, result });
    if (owners.get(agentId) !== helperId && watching.get(agentId) === helperId) watching.delete(agentId);
    return result;
  }).finally(() => finalizing.delete(agentId));
  finalizing.set(agentId, { id: helperId, promise });
  return promise;
}

/** Remove only the container observed by this operation. A timeout does not prove removal. */
async function removeHelper(helperId: string, deadline: number): Promise<void> {
  const remaining = remainingMs(deadline);
  if (remaining > 0) {
    try {
      await runDocker(['rm', '-f', helperId], { timeoutMs: Math.min(30_000, remaining) });
      return;
    } catch { /* The daemon may have removed it even if the CLI timed out. */ }
  }
  while (remainingMs(deadline) > 0) {
    const current = await readHelper(helperId, helperId, Math.min(HELPER_INSPECT_MS, remainingMs(deadline)));
    if (current.kind === 'absent') return;
    await pause(Math.min(1_000, remainingMs(deadline)));
  }
  throw new Error(`Docker did not confirm removal of the cold backup helper within 60 seconds. ${COLD_BACKUP_START_GUIDANCE}`);
}

function finishJob(
  agentId: string,
  helper: HelperInspect,
  { cancelled = false, deadline = performance.now() + CANCEL_TIMEOUT_MS, stopMayBeInFlight = false, restorePreviousPower = true, checkRollbackHold = true } = {},
): Promise<FinalResult | undefined> {
  return finalize(agentId, helper.Id, async () => {
    const labels = helper.Config?.Labels ?? {};
    const file = labels[LABEL_FILE] ?? '';
    const parsed = parseLog((cancelled ? '' : await helperLog(helper.Id)) ?? '');
    const resultFor = (complete: boolean): FinalResult => {
      const state = stateFrom(agentId, helper, parsed, complete ? 'succeeded' : 'failed');
      if (cancelled && !complete) state.error = 'cancelled';
      state.finishedAtMs ??= Date.now();
      return { state, cancelled: cancelled && !complete };
    };
    const completeBeforeRemoval = (helper.State?.ExitCode === 0 && parsed.archiveBytes !== null) || (file !== '' && dirHasBackup(file));
    const previousRecord = readRestart(agentId);
    const prior = previousRecord?.helperId === helper.Id ? previousRecord : undefined;
    const settlePower = prior?.stopUnconfirmed ?? stopMayBeInFlight;
    let willRestart = restorePreviousPower && labels[LABEL_PREV] === 'running';
    if (willRestart && !prior && !settlePower && helper.State?.Status === 'created') {
      // Create precedes Stop. Recover an already stopped agent, but do not infer a pending Stop.
      const container = labels[LABEL_CONTAINER] ?? (await findAgentContainer(agentId))?.id;
      const current = container ? await readHelper(container) : { kind: 'absent' as const };
      if (current.kind === 'unknown') throw current.error;
      willRestart = current.kind === 'exited';
    }
    const settleUntil = willRestart && settlePower
      ? prior?.settleUntil ?? Date.now() + POWER_SETTLE_MS : undefined;
    let record = {
      agentId, helperId: helper.Id, createdAt: prior?.createdAt ?? Date.now(), containerId: labels[LABEL_CONTAINER],
      settleUntil, stopUnconfirmed: settlePower, rollbackMark: labels[LABEL_ROLLBACK_MARK], result: resultFor(completeBeforeRemoval),
    };
    // Persist before Docker can remove the only copy of the previous running state.
    const recordsPower = willRestart && (!previousRecord || prior);
    if (recordsPower) saveRestart(agentId, record);
    await removeHelper(helper.Id, deadline);
    // The helper may have renamed the file between our inspection and its removal.
    if (!completeBeforeRemoval && file && dirHasBackup(file)) {
      record = { ...record, result: resultFor(true) };
      if (recordsPower) saveRestart(agentId, record);
    }
    if (record.result.state.status !== 'succeeded') await removePartial(file);
    if (previousRecord && !prior) watch(agentId, previousRecord.helperId);
    return recordsPower ? restorePower(agentId, record, checkRollbackHold) : record.result;
  }).catch(error => {
    watch(agentId, helper.Id);
    throw error;
  });
}

/** Old helpers have a silent read-back phase. Their script is fixed when Docker creates them. */
function reportsVerification(helper: HelperInspect): boolean {
  return helper.Config?.Cmd?.some((arg) => arg.includes('REV4A verifying')) ?? false;
}

async function observeColdBackup(agentId: string, expectedId?: string, readMs = HELPER_INSPECT_MS) {
  if (launching.has(agentId)) throw new Error('The backup helper is being prepared');
  const read = await readAgentHelper(agentId, expectedId, readMs);
  if (launching.has(agentId)) throw new Error('The backup helper is being prepared');
  // A concurrent Cancel may have finished the inspected helper while the read was in flight.
  const inFlight = finalizing.get(agentId);
  if (inFlight && (!expectedId || inFlight.id === expectedId)) return { state: (await inFlight.promise)?.state ?? null, helperId: inFlight.id };
  if (read.kind === 'unknown') {
    stopRunningSince.delete(agentId);
    throw read.error;
  }
  if (read.kind === 'replaced') {
    stopRunningSince.delete(agentId);
    if (readRestart(agentId)?.helperId === expectedId) throw new Error('Another helper is using the backup name during restart recovery');
    return { state: null };
  }
  const last = finished.get(agentId);
  if (read.kind === 'absent') {
    const restart = readRestart(agentId);
    if (restart && !restarting.has(agentId) && owners.get(agentId) !== restart.helperId) {
      if (expectedId && restart.helperId !== expectedId) return { state: null };
      const result = await finalize(agentId, restart.helperId, () => resumeRestart(agentId, restart));
      return { state: result?.state ?? null, helperId: restart.helperId };
    }
    return { state: !expectedId || last?.id === expectedId ? last?.result.state ?? null : null, helperId: last?.id };
  }
  const { helper } = read;
  if (last?.id === helper.Id) return { state: last.result.state, helperId: helper.Id };
  if (read.kind === 'exited') {
    const result = await finishJob(agentId, helper);
    return { state: result?.state ?? null, helperId: helper.Id };
  }
  const log = await helperLog(helper.Id);
  const progress = parseLog(log ?? '');
  return {
    state: stateFrom(agentId, helper, progress, 'running'), verifyCheckpoint: progress.verifyCheckpoint,
    reportsVerification: reportsVerification(helper), helperId: helper.Id,
    progressRead: log !== null,
    leaveStopped: helper.Config?.Labels?.[LABEL_LEAVE_STOPPED] === 'true',
  };
}

/** Current or last cold backup of an agent; finishes the job when its helper has exited. */
export async function coldBackupStatus(agentId: string): Promise<ColdBackupState | null> {
  return (await observeColdBackup(agentId)).state;
}

function watch(agentId: string, helperId: string, repairLegacy = false): void {
  if (watching.get(agentId) === helperId) return;
  watching.set(agentId, helperId);
  let delay = WATCH_MS;
  let unknownSince: number | undefined;
  let deadlineExpired = false;
  const tick = async () => {
    if (watching.get(agentId) !== helperId) return;
    try {
      const observed = await observeColdBackup(agentId, helperId);
      if (observed.state?.status !== 'running') {
        if (observed.state?.error) console.warn(`[cold-backup] ${agentId}: ${observed.state.error}`);
        if (watching.get(agentId) === helperId) watching.delete(agentId);
        return;
      }
      if (repairLegacy && observed.reportsVerification === false && observed.state.kind !== 'manual') {
        await cancelLegacyBackupOfRunningAgent(agentId, helperId);
        repairLegacy = false;
      }
      // The watcher enforces the same limits for manual and abandoned lifecycle helpers.
      if (owners.get(agentId) !== helperId) {
        if (!deadlineExpired) {
          try {
            await waitForColdBackup(agentId, { expectedHelperId: helperId, startedAtMs: observed.state.startedAtMs });
          } catch (error) {
            deadlineExpired = true;
            console.warn(`[cold-backup] ${agentId}: backup wait ended: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`);
          }
        }
        if (deadlineExpired && await cancelColdBackup(agentId, helperId, true)) {
          console.warn(`[cold-backup] ${agentId}: cancelled the unfinished backup`);
        }
      }
      unknownSince = undefined;
      delay = WATCH_MS;
    } catch (error) {
      unknownSince ??= performance.now();
      delay = Math.min(delay * 2, 30_000);
      if (performance.now() - unknownSince >= RECOVERY_RETRY_MS) {
        console.warn(`[cold-backup] ${agentId}: could not confirm or finish the backup: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`);
        // Keep checking at the capped interval while the backup claim blocks mutations.
        unknownSince = undefined;
      }
    }
    if (watching.get(agentId) === helperId) setTimeout(() => { void tick(); }, delay);
  };
  if (repairLegacy) void tick();
  else setTimeout(() => { void tick(); }, WATCH_MS);
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`;
}

/** Create a detached backup helper and return its immutable Docker identity. */
export async function startColdBackup(
  agentId: string,
  opts: {
    kind: ColdBackupKind; label?: string; leaveStopped?: boolean;
    onStopOutcome?: (outcome: 'stopped' | 'killed' | 'unconfirmed') => void;
  },
): Promise<{ file: string; helperId: string }> {
  if (!isValidAgentId(agentId)) throw new Error('Invalid agent id');
  const busy = () => new ColdBackupBusyError('A backup of this agent is already running');
  if (isColdBackupClaimed(agentId)) throw busy();
  if (!opts.leaveStopped) {
    const refused = currentBusyReason(agentId, { includePreparing: true });
    if (refused) throw new ColdBackupBusyError(refused);
  }
  launching.add(agentId);
  try {
    const current = await readAgentHelper(agentId);
    if (current.kind === 'running') throw busy();
    if (current.kind === 'unknown') throw new ColdBackupBusyError(`Could not confirm whether a backup of this agent is running: ${errorText(current.error)}`);
    if (current.kind === 'exited') {
      const result = await finishJob(agentId, current.helper);
      if (result?.state.error?.includes(COLD_BACKUP_START_GUIDANCE)) throw new Error(result.state.error);
    } else {
      const restart = readRestart(agentId);
      if (restart) {
        const result = await finalize(agentId, restart.helperId, () => resumeRestart(agentId, restart));
        if (result?.state.error?.includes(COLD_BACKUP_START_GUIDANCE)) throw new Error(result.state.error);
      }
    }

    const target = await findAgentContainer(agentId);
    if (!target) throw new Error(`No container found with AGENT_ID '${agentId}'`);
    const { id: containerId, name } = target;
    const url = `/containers/${encodeURIComponent(containerId)}/json`;
    const container = await dockerRead<ContainerInspect>(url);
    if (container?.Id !== containerId || !container.Image || typeof container.State?.Running !== 'boolean') throw new Error(`Container '${name}' could not be inspected`);
    const volume = `agent-${agentId}-data`;
    const vol = await dockerRead<{ Name?: string }>(`/volumes/${volume}`).catch((error) => {
      if (!isDockerNotFound(error)) throw error;
      return null;
    });
    if (vol?.Name !== volume) throw new Error(`No persistent volume found for agent '${agentId}'`);

    const label = (opts.label ?? '').replace(/[^A-Za-z0-9._-]/g, '');
    const file = opts.kind === 'preupdate'
      ? `agent-${agentId}-preupdate-${label || 'unknown'}-${timestamp()}.tar.gz`
      : opts.kind === 'prerecreate'
        ? `agent-${agentId}-prerecreate-${timestamp()}.tar.gz`
        : `agent-${agentId}-cold-${timestamp()}.tar.gz`;
    const wasRunning = container.State.Running || container.State.Restarting === true;
    // Lifecycle jobs (leaveStopped) decide about the restart themselves. If Docker cannot tell whether a
    // rollback is writing, this refuses the backup while the agent still runs.
    const mark = container.State.Running && !container.State.Restarting && !opts.leaveStopped
      ? await (await import('@/lib/agent-update')).runningRollbackMark(agentId) : null;
    const launch = randomUUID();
    let helperId: string | undefined;
    let stopAttempted = false;
    let stopMayBeInFlight = false;
    ensureBackupsDir();
    try {
      // Create before stopping the agent: a timed-out create can leave a container,
      // but only a separate start by its immutable ID can make it read the volume.
      await runDocker([
        'create', '--name', helperName(agentId),
        '--label', `${LABEL_AGENT}=${agentId}`,
        '--label', `${LABEL_FILE}=${file}`,
        '--label', `${LABEL_KIND}=${opts.kind}`,
        '--label', `${LABEL_PREV}=${wasRunning ? 'running' : 'stopped'}`,
        '--label', `${LABEL_LEAVE_STOPPED}=${opts.leaveStopped === true}`,
        '--label', `${LABEL_CONTAINER}=${containerId}`,
        '--label', `${LABEL_LAUNCH}=${launch}`,
        '--label', `${LABEL_STARTED}=${Date.now()}`,
        ...(mark ? ['--label', `${LABEL_ROLLBACK_MARK}=${mark}`] : []),
        '-e', `FILE=${file}`,
        '-e', `HOSTDIR=${BACKUPS_DIR}`,
        ...helperOwnerEnv(),
        '-v', `${volume}:/source:ro`,
        '-v', `${BACKUPS_DIR}:/backup`,
        '--entrypoint', 'sh',
        container.Image,
        '-c', SCRIPT,
      ], { timeoutMs: 60_000, onStdout: (line) => { if (line.trim()) helperId = line.trim(); } });
      if (!helperId) throw new Error('Docker did not return the created backup helper ID');

      if (wasRunning) {
        stopAttempted = true;
        stopMayBeInFlight = true;
        const { killed } = await stopAgentContainer(agentId, containerId);
        // A successful Kill does not settle a separate Stop that is still in flight.
        stopMayBeInFlight = killed && hasPendingPowerCommand(agentId);
        if (opts.onStopOutcome) {
          const after = killed ? null : await dockerRead<ContainerInspect>(url).catch(() => null);
          try {
            opts.onStopOutcome(killed || after?.State?.ExitCode === 137 ? 'killed'
              : after?.State?.Running === false && after.State.Restarting !== true ? 'stopped' : 'unconfirmed');
          } catch (error) {
            console.warn(`[cold-backup] stop outcome observer failed: ${errorText(error)}`);
          }
        }
      }
      await runDocker(['start', helperId], { timeoutMs: 60_000 });
    } catch (error) {
      const read = await readHelper(helperId ?? helperName(agentId), helperId);
      const owned = 'helper' in read && (helperId || read.helper.Config?.Labels?.[LABEL_LAUNCH] === launch);
      if ('helper' in read && !owned) throw busy();
      if (owned && 'helper' in read) helperId = read.helper.Id;
      if (!helperId && !('helper' in read)) {
        void reconcileFailedCreate(agentId, launch);
      }
      if (helperId) {
        try {
          // A timed-out start may be in flight even if inspect still says 'created'.
          const helper = 'helper' in read ? read.helper : {
            Id: helperId, Config: { Labels: { [LABEL_FILE]: file, [LABEL_PREV]: wasRunning ? 'running' : 'stopped', [LABEL_CONTAINER]: containerId, ...(mark ? { [LABEL_ROLLBACK_MARK]: mark } : {}) } },
          };
          const result = await finishJob(agentId, helper, { cancelled: true, stopMayBeInFlight, restorePreviousPower: stopAttempted });
          if (result?.state.error?.includes(COLD_BACKUP_START_GUIDANCE)) throw new Error(result.state.error);
        } catch (cleanupError) {
          watch(agentId, helperId);
          const detail = errorText(cleanupError);
          const recovery = detail.includes(COLD_BACKUP_START_GUIDANCE) ? detail : `${detail}. ${COLD_BACKUP_START_GUIDANCE}`;
          throw new Error(`Could not start the backup: ${errorText(error)}. Backup cleanup could not be confirmed: ${recovery}`);
        }
      }
      const msg = errorText(error);
      if (!helperId && /container name .*already in use/i.test(msg)) throw busy();
      const mountHint = /mount|bind|not shared|invalid volume|permission denied|denied/i.test(msg)
        ? ` The data folder ${BACKUPS_DIR} could not be mounted into the backup container: check that Docker can access it (snap Docker, Docker Desktop shared paths, SELinux and user-namespace remapping can block it; see Troubleshooting in docs/REV4A.md).`
        : '';
      throw new Error(`Could not start the backup: ${msg}.${mountHint}`);
    }

    finished.delete(agentId);
    if (opts.leaveStopped) owners.set(agentId, helperId);
    watch(agentId, helperId);
    return { file, helperId };
  } finally {
    launching.delete(agentId);
  }
}

/** A late docker create can leave an inert container after the CLI has timed out. */
async function reconcileFailedCreate(agentId: string, launch: string): Promise<void> {
  try {
    const helper = await retryDockerRead(async (ms) => {
      const read = await readHelper(helperName(agentId), undefined, ms);
      if (read.kind === 'unknown') throw read.error;
      if (!('helper' in read)) throw new Error('The timed-out create did not leave a backup helper');
      return read.helper;
    });
    if (helper.Config?.Labels?.[LABEL_LAUNCH] === launch) {
      await finishJob(agentId, helper, { cancelled: true, restorePreviousPower: false });
    }
  } catch { /* No helper from this launch could be confirmed. */ }
}

/** Cancel only the observed helper, or the helper originally selected by the caller. */
export async function cancelColdBackup(agentId: string, expectedHelperId?: string, automatic = false): Promise<boolean> {
  const deadline = performance.now() + CANCEL_TIMEOUT_MS;
  const signal = AbortSignal.timeout(CANCEL_RESPONSE_MS);
  return untilAborted(cancelBackup(agentId, expectedHelperId, deadline, automatic), signal, () => {
    throw new Error(`Docker did not finish backup cleanup within 120 seconds. ${COLD_BACKUP_START_GUIDANCE}`);
  });
}

async function cancelBackup(agentId: string, expectedHelperId: string | undefined, deadline: number, automatic: boolean): Promise<boolean> {
  if (expectedHelperId === undefined && launching.has(agentId)) return false;
  const pending = finalizing.get(agentId);
  const read = await readAgentHelper(agentId, expectedHelperId);
  if (read.kind === 'replaced') throw new ColdBackupChangedError();
  if (launching.has(agentId)) return false;
  const inFlight = pending ?? finalizing.get(agentId);
  let result: FinalResult | undefined;
  const joinsFinalization = inFlight && (expectedHelperId === undefined || expectedHelperId === inFlight.id);
  if (joinsFinalization) {
    result = await inFlight.promise;
  } else {
    if (read.kind === 'unknown') throw new Error(`Could not confirm the backup helper state: ${errorText(read.error)}. ${COLD_BACKUP_START_GUIDANCE}`);
    if (!('helper' in read)) return false;
    const cancelled = read.kind === 'running';
    // Removing the backup helper proves nothing about a rollback helper, so every Cancel
    // (explicit or automatic) rechecks the rollback hold before restoring the previous power state.
    result = await finishJob(agentId, read.helper, { cancelled, deadline, checkRollbackHold: true });
  }
  // Only the person who pressed Cancel needs this; lifecycle jobs report their own outcome.
  if (!automatic && result?.state.kind === 'manual' && result.state.error?.startsWith(HELD_AFTER_BACKUP)) throw new Error(result.state.error);
  if (result?.state.error?.includes(COLD_BACKUP_START_GUIDANCE)) throw new Error(result.state.error);
  return !joinsFinalization && (result?.cancelled ?? false);
}

/** Give Docker time to recover before deciding what an interrupted owner can start. */
export async function recoverColdBackup(
  agentId: string, expectedFile?: string | null, interruptedJob?: { kind: ColdBackupKind; startedAtMs: number },
): Promise<void> {
  const observed = await retryDockerRead(async (ms) => {
    const read = await readAgentHelper(agentId, undefined, ms);
    if (read.kind === 'unknown') throw read.error;
    return read;
  });
  if ('helper' in observed && expectedFile !== undefined) {
    const labels = observed.helper.Config?.Labels ?? {};
    const startedAt = Number(labels[LABEL_STARTED]);
    const matches = expectedFile !== null ? labels[LABEL_FILE] === expectedFile
      : interruptedJob && labels[LABEL_KIND] === interruptedJob.kind
        && Number.isFinite(startedAt) && startedAt > interruptedJob.startedAtMs;
    if (!matches) throw new Error('A different backup of this agent is present');
  }
  const expectedHelperId = 'helper' in observed ? observed.helper.Id : undefined;
  if (expectedHelperId) {
    // The 6-hour ceiling counts from the helper's own start, not from this recovery.
    const helperStarted = 'helper' in observed ? Number(observed.helper.Config?.Labels?.[LABEL_STARTED]) : NaN;
    const startedAtMs = Number.isFinite(helperStarted) && helperStarted > 0 ? helperStarted : null;
    try { await waitForColdBackup(agentId, { ...COLD_BACKUP_PROGRESS_LIMITS, expectedHelperId, startedAtMs }); }
    catch (error) {
      if (await cancelColdBackup(agentId, expectedHelperId, true)) {
        console.warn(`[cold-backup] ${agentId}: stopped an interrupted backup: ${errorText(error)}`);
      }
    }
  } else {
    await observeColdBackup(agentId);
  }
  if (await isColdBackupRunning(agentId, undefined, 'retry')) throw new Error('A backup of this agent may still be running');
}

/** Stall window while the helper is still measuring the volume (no checkpoint output yet). */
const MEASURING_STALL_MS = 30 * 60_000;

/** Allow an in-flight cleanup to settle after its caller's response deadline. */
async function untilAborted<T, F>(operation: Promise<T>, signal: AbortSignal, fallback: () => F): Promise<T | F> {
  let onAbort: () => void = () => {};
  const expired = new Promise<F>((resolve, reject) => {
    onAbort = () => {
      try { resolve(fallback()); } catch (error) { reject(error); }
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([operation, expired]); }
  finally { signal.removeEventListener('abort', onAbort); }
}

const WAIT_EXPIRED = Symbol('cold backup wait expired');

async function observeBefore(agentId: string, expectedId: string | undefined, deadline: number) {
  const ms = remainingMs(deadline);
  if (!ms) return WAIT_EXPIRED;
  return untilAborted(
    observeColdBackup(agentId, expectedId, Math.min(HELPER_INSPECT_MS, ms)).catch(() => undefined),
    AbortSignal.timeout(ms),
    (): typeof WAIT_EXPIRED => WAIT_EXPIRED,
  );
}

/** Wait for one job, using checkpoint progress and an absolute ceiling. */
export async function waitForColdBackup(
  agentId: string,
  opts: { expectedHelperId?: string; startedAtMs?: number | null; onProgress?: (state: ColdBackupState) => void; pollMs?: number; timeoutMs?: number; stallMs?: number } = {},
): Promise<ColdBackupState> {
  const started = performance.now();
  const timeoutMs = opts.timeoutMs ?? COLD_BACKUP_PROGRESS_LIMITS.timeoutMs;
  const stallMs = opts.stallMs ?? (opts.timeoutMs === undefined ? COLD_BACKUP_PROGRESS_LIMITS.stallMs : undefined);
  const elapsed = opts.startedAtMs == null ? 0 : Math.max(0, Date.now() - opts.startedAtMs);
  const ceiling = started + timeoutMs - elapsed;
  let deadline = Math.min(ceiling, started + (stallMs ? Math.max(stallMs, MEASURING_STALL_MS) : timeoutMs));
  let lastProgressAt = started;
  let lastReadAt = started;
  let marker = { doneBytes: 0, verifyCheckpoint: 0, phase: undefined as ColdBackupState['phase'], totalBytes: null as number | null };
  let legacyHelper = false;
  let helperId = opts.expectedHelperId;
  let window = MEASURING_STALL_MS;
  for (;;) {
    const observation = await observeBefore(agentId, helperId, deadline);
    const now = performance.now();
    if (observation === WAIT_EXPIRED || now >= deadline) {
      if (now - lastReadAt >= Math.max(60_000, Math.min(window, timeoutMs))) {
        throw new Error(`Docker did not answer for ${Math.floor((now - lastReadAt) / 60_000)} minutes`);
      }
      if (deadline < ceiling) throw new Error(`The cold backup made no progress for ${window / 60_000} minutes`);
      const duration = stallMs ? `${timeoutMs / 3_600_000} hours` : `${Math.round(timeoutMs / 60_000)} minutes`;
      throw new Error(`The cold backup did not finish within ${duration}`);
    }

    const state = observation?.state;
    if (observation && !state) throw new Error('The backup job disappeared');
    if (observation && observation.progressRead !== false) lastReadAt = now;
    helperId ??= observation?.helperId;
    if (state && state.status !== 'running') return state;
    if (state) opts.onProgress?.(state);
    if (observation?.reportsVerification !== undefined) legacyHelper = !observation.reportsVerification;
    if (stallMs && !legacyHelper) {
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
      const measuring = marker.totalBytes === null && marker.doneBytes === 0 && marker.verifyCheckpoint === 0 && marker.phase === undefined;
      window = measuring ? Math.max(stallMs, MEASURING_STALL_MS) : stallMs;
      deadline = Math.min(ceiling, lastProgressAt + window);
    } else {
      deadline = ceiling;
    }
    await pause(Math.min(opts.pollMs ?? 2_000, remainingMs(deadline)));
  }
}

async function listHelpers(timeoutMs = HELPER_INSPECT_MS): Promise<{ agentId: string; helperId: string }[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL_AGENT] }));
  const list = await dockerRead<{ Id?: string; Labels?: Record<string, string> }[]>(`/containers/json?all=true&filters=${filters}`, timeoutMs);
  if (!Array.isArray(list)) throw new Error('Docker did not return the backup helper list');
  return list.flatMap(({ Id, Labels }) => {
    const agentId = Labels?.[LABEL_AGENT];
    return Id && agentId && isValidAgentId(agentId) ? [{ agentId, helperId: Id }] : [];
  });
}

/** Agent ids with a backup helper, running or exited. */
export async function listColdBackupHelpers(): Promise<string[]> {
  return (await listHelpers()).map(({ agentId }) => agentId);
}

/** Agent ids with a running backup helper in a container list the caller already has. For display only. */
export function runningColdBackupsIn(containers: readonly { State?: string; Labels?: Record<string, string> | null }[]): string[] {
  return containers.flatMap(({ State, Labels }) => {
    const agentId = State === 'running' ? Labels?.[LABEL_AGENT] : undefined;
    return agentId && isValidAgentId(agentId) ? [agentId] : [];
  });
}

/** At startup, schedule independent recovery for every exact Docker helper and pending restart. */
export async function reconcileColdBackups(): Promise<void> {
  let delay = 1_000;
  for (;;) {
    scanRestartRecords();
    try {
      const helpers = await listHelpers();
      for (const { agentId, helperId } of helpers) watch(agentId, helperId, true);
      return;
    } catch (error) {
      if (delay === 1_000) console.warn(`[cold-backup] could not list backup helpers; will retry: ${errorText(error)}`);
      await pause(delay);
      delay = Math.min(delay * 2, 5 * 60_000);
    }
  }
}

function scanRestartRecords(): void {
  let entries: string[];
  try { entries = fs.readdirSync(BACKUPS_DIR); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[cold-backup] could not scan restart records: ${errorText(error)}`);
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(restartPrefix) || /\.corrupt-\d+$/.test(entry)) continue;
    const agentId = entry.slice(restartPrefix.length);
    if (!isValidAgentId(agentId) || watching.has(agentId)) continue;
    try {
      const record = readRestart(agentId);
      if (record) watch(agentId, record.helperId, true);
    } catch (error) {
      console.warn(`[cold-backup] ${agentId}: could not read restart recovery: ${errorText(error)}. ${COLD_BACKUP_START_GUIDANCE}`);
    }
  }
}

/** A previous release could restart the agent while its timed-out backup still read the volume. */
async function cancelLegacyBackupOfRunningAgent(agentId: string, helperId: string): Promise<void> {
  const container = await findAgentContainer(agentId);
  if (!container) return;
  const agent = await dockerRead<ContainerInspect>(`/containers/${encodeURIComponent(container.id)}/json`);
  if (!agent?.State?.Running) return;
  if (await cancelColdBackup(agentId, helperId)) {
    console.warn(`[cold-backup] ${agentId}: cancelled a backup from the previous release because the agent had already restarted`);
  }
}
