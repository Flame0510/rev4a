import { probeGateway } from '../agent-readiness';
import { listAllAssignments, listLiveForAgent, type CredentialAssignment } from './assignments';
import { enableAssignment, GATEWAY_NOT_READY_ERROR } from './delivery';
import { CONFIG_PATCH_PENDING_ERROR } from './native';
import { getProfile } from './vault';

const MINUTE_MS = 60_000;
const BACKOFF_MINUTES = [2, 5, 10, 20, 40, 60];
const MAX_ATTEMPTS = BACKOFF_MINUTES.length;

interface RetryState {
  attempts: number;
  nextAt: number;
  error: string;
  /** `last_error` as stored right after this attempt. */
  seen: string;
}

type RetryDeps = {
  listAllAssignments: typeof listAllAssignments;
  listLiveForAgent: typeof listLiveForAgent;
  providerOf: (profileId: string) => string | undefined;
  probeGateway: typeof probeGateway;
  enableAssignment: typeof enableAssignment;
};

const assignmentKey = (row: CredentialAssignment): string => `${row.profileId}|${row.agentId}`;

/** Use only known phrases in logs. The rest of the message can contain command output. */
function transientCredentialReason(error: string): string | undefined {
  if (error.toLowerCase().includes(GATEWAY_NOT_READY_ERROR.toLowerCase())) return GATEWAY_NOT_READY_ERROR;
  if (/\bgateway call failed:[^\r\n]*\btimeout\b/i.test(error)) return 'Gateway call failed: timeout';
  if (/^busy:/i.test(error)) return 'Busy: agent operation in progress';
  if (/^not running\b/i.test(error)) return 'Not running';
  // native.ts's own messages for a Gateway that is slow to reload: the textbook transient case.
  if (error.includes(CONFIG_PATCH_PENDING_ERROR)) return 'The agent is still applying the change';
  if (/\bsecrets reload could not be confirmed\b/i.test(error)) return 'The secrets reload could not be confirmed';
  return /\b(?:failed — command output hidden|timed out|was killed|exit 137|ECONNREFUSED|ECONNRESET|socket hang up)\b/i.exec(error)?.[0];
}

export function isTransientCredentialError(error: string): boolean {
  return transientCredentialReason(error) !== undefined;
}

function hasTransientFailure(row: CredentialAssignment): boolean {
  return row.enabled && !row.pendingRemoval && !!row.lastError && isTransientCredentialError(row.lastError);
}

export function selectRetryCandidates(
  rows: readonly CredentialAssignment[],
  now: number,
  state: ReadonlyMap<string, RetryState>,
): CredentialAssignment[] {
  return rows.filter((row) => {
    if (!hasTransientFailure(row)) return false;
    const retry = state.get(assignmentKey(row));
    if (!retry) return true;
    if (retry.attempts >= MAX_ATTEMPTS) return false;
    // A terminal refusal parks the row; a different (transient) error recorded since reopens it.
    if (retry.nextAt === Infinity) return retry.seen !== row.lastError;
    return retry.nextAt <= now;
  });
}

let stopRetry: (() => void) | undefined;
let checking = false;

export function startCredentialRetry(deps: RetryDeps = {
  listAllAssignments,
  listLiveForAgent,
  providerOf: (profileId) => getProfile(profileId)?.providerId,
  probeGateway,
  enableAssignment,
}): void {
  if (stopRetry) return;
  const state = new Map<string, RetryState>();
  let stopped = false;

  const pass = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const rows = deps.listAllAssignments();
      const stillFailed = new Set(rows.filter((row) => row.enabled && row.lastError).map(assignmentKey));
      for (const key of state.keys()) {
        if (!stillFailed.has(key)) state.delete(key);
      }

      for (const { profileId, agentId } of selectRetryCandidates(rows, Date.now(), state)) {
        if (stopped) break;
        // One agent's failure never stops the pass for the others.
        try {
          if (await deps.probeGateway(agentId).catch(() => 'error') !== 'ready') continue;
          if (stopped) break;

          // Checked now and again under the agent lock (stillEligible), since an earlier
          // attempt, the probe or the lock wait may have taken a while.
          const eligibleRow = (): CredentialAssignment | undefined => {
            const current = deps.listLiveForAgent(agentId);
            const found = current.find((assignment) => assignment.profileId === profileId);
            if (!found || !hasTransientFailure(found)) return undefined;
            // A successful delivery supersedes siblings. Leave a choice between
            // failed profiles of the same provider, or a pending removal, to the user.
            const peers = current.filter((assignment) => assignment !== found
              && (assignment.pendingRemoval || hasTransientFailure(assignment)));
            if (peers.length) {
              const provider = deps.providerOf(profileId);
              if (provider && peers.some((peer) => deps.providerOf(peer.profileId) === provider)) return undefined;
            }
            return found;
          };
          const row = eligibleRow();
          if (!row) continue;

          let failure: string | undefined;
          try {
            const result = await deps.enableAssignment(profileId, agentId, row.mode, {
              onlyIfEnabled: true,
              stillEligible: () => eligibleRow() !== undefined,
            });
            if (result.skipped) continue; // not an attempt: nothing ran
            if (result.status === 'error') failure = result.error ?? '';
          } catch (error) {
            failure = error instanceof Error ? error.message : '';
          }

          const key = assignmentKey(row);
          const attempts = (state.get(key)?.attempts ?? 0) + 1;
          const reason = failure === undefined ? 'ok' : transientCredentialReason(failure);
          // Some refusals leave the old transient error in the database. Keep a
          // terminal entry until the assignment is cleared so it cannot loop.
          const retry = {
            attempts,
            nextAt: reason === undefined ? Infinity : Date.now() + BACKOFF_MINUTES[attempts - 1] * MINUTE_MS,
            error: reason ?? 'error details hidden',
            // What is stored now: a later different error (a new failure) reopens a parked row.
          seen: deps.listLiveForAgent(agentId).find((assignment) => assignment.profileId === profileId)?.lastError ?? '',
          };
          state.set(key, retry);

          const target = `${agentId} (${profileId})`;
          const message = `[credentials] retry ${attempts}/${MAX_ATTEMPTS} on ${target}: ${retry.error}`;
          if (failure === undefined) console.log(message);
          else {
            console.warn(message);
            if (reason === undefined || attempts === MAX_ATTEMPTS) {
              console.warn(`[credentials] giving up retry on ${target}`);
            }
          }
        } catch {
          console.warn(`[credentials] retry check failed on ${agentId}`);
        }
      }
    } catch {
      console.warn('[credentials] Could not check assignments for retry');
    } finally {
      checking = false;
    }
  };

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const startTimer = setTimeout(() => {
    pollTimer = setInterval(() => { void pass(); }, 2 * MINUTE_MS);
    pollTimer.unref();
    void pass();
  }, 3 * MINUTE_MS);
  startTimer.unref();
  stopRetry = () => {
    stopped = true;
    clearTimeout(startTimer);
    clearInterval(pollTimer);
  };
}

export function stopCredentialRetry(): void {
  stopRetry?.();
  stopRetry = undefined;
}
