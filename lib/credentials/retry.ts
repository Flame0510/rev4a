import { probeGateway } from '../agent-readiness';
import { listFailedEnabledAssignments, listLiveForAgent, type CredentialAssignment } from './assignments';
import { enableAssignment, GATEWAY_NOT_READY_ERROR } from './delivery';
import { CONFIG_PATCH_PENDING_ERROR, hasUnresolvedCredentialSibling } from './native';
import { getProfile } from './vault';
import { CLOUDFLARE_PROVIDER_ID } from './cloudflare-profile';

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
  listFailedEnabledAssignments: typeof listFailedEnabledAssignments;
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
  return /\b(?:failed — command output hidden|timed out|was killed|exit(?:ed with code)? 137|ECONNREFUSED|ECONNRESET|socket hang up)\b/i.exec(error)?.[0];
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
  listFailedEnabledAssignments,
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
      const rows = deps.listFailedEnabledAssignments();
      const stillFailed = new Set(rows.map(assignmentKey));
      for (const key of state.keys()) {
        if (!stillFailed.has(key)) state.delete(key);
      }

      for (const { profileId, agentId } of selectRetryCandidates(rows, Date.now(), state)) {
        if (stopped) break;
        // One agent's failure never stops the pass for the others.
        try {
          if (deps.providerOf(profileId) === CLOUDFLARE_PROVIDER_ID) continue;
          if (await deps.probeGateway(agentId).catch(() => 'error') !== 'ready') continue;
          if (stopped) break;

          // Checked now and again under the agent lock (stillEligible), since an earlier
          // attempt, the probe or the lock wait may have taken a while.
          const eligibleRow = (): CredentialAssignment | undefined => {
            const current = deps.listLiveForAgent(agentId);
            const found = current.find((assignment) => assignment.profileId === profileId);
            if (!found || !hasTransientFailure(found)) return undefined;
            if (hasUnresolvedCredentialSibling(found, current, deps.providerOf)) return undefined;
            return found;
          };
          const row = eligibleRow();
          if (!row) continue;

          let seenBeforeAttempt = row.lastError;
          let failure: string | undefined;
          try {
            const result = await deps.enableAssignment(profileId, agentId, row.mode, {
              onlyIfEnabled: true,
              stillEligible: () => {
                const current = eligibleRow();
                if (!current) return false;
                seenBeforeAttempt = current.lastError;
                return true;
              },
            });
            if (result.skipped) continue; // not an attempt: nothing ran
            if (result.status === 'error') failure = result.error ?? '';
          } catch (error) {
            failure = error instanceof Error ? error.message : '';
          }

          const key = assignmentKey(row);
          const previous = state.get(key);
          const attempts = (previous?.attempts ?? 0) + 1;
          const reason = failure === undefined ? 'ok' : transientCredentialReason(failure);
          // Some refusals leave the old transient error in the database. Keep a
          // terminal entry until the assignment is cleared so it cannot loop.
          const retry = {
            attempts,
            nextAt: reason === undefined ? Infinity : Date.now() + BACKOFF_MINUTES[attempts - 1] * MINUTE_MS,
            error: reason ?? 'error details hidden',
            // The refreshed row is the last observed error until the result can be read.
            seen: seenBeforeAttempt ?? previous?.seen ?? '',
          };
          state.set(key, retry);
          try {
            // A later different error reopens a parked row. A failed read must keep the attempt.
            retry.seen = deps.listLiveForAgent(agentId).find((assignment) => assignment.profileId === profileId)?.lastError ?? '';
          } catch { /* keep the last known value */ }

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
