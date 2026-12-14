/**
 * Whether an agent is in the middle of a long operation that nothing else may touch:
 * an edit (lib/agent-edit.ts), a restore (lib/agent-restore.ts), a recreate
 * (lib/agent-recreate.ts), an update (lib/agent-update.ts), a cold backup
 * (lib/cold-backup.ts), a subscription login (lib/subscription-login.ts for ChatGPT,
 * lib/subscription-claude.ts for Claude) or a subscription disconnect (lib/subscription-actions.ts),
 * or a live resource limit being applied, or still being created. The routes that
 * change an agent answer 409 with this reason.
 */
import { isColdBackupClaimed, isColdBackupRunning } from '@/lib/cold-backup';
import { isUpdateActive } from '@/lib/agent-update-state';
import { isRecreateActive } from '@/lib/agent-recreate-state';
import { isRestoreActive } from '@/lib/agent-restore-state';
import { isEditActive } from '@/lib/agent-edit-state';
import { isLoginActive } from '@/lib/subscription-login';
import { actionBusyReason } from '@/lib/subscription-actions';

/**
 * A running Claude login is registered by lib/subscription-claude.ts on globalThis. Asking
 * through that function keeps this module free of the Docker and job machinery of every
 * provider, and lets those tests that load this file with a fixed set of dependencies keep
 * working: an unknown module here would mean a new dependency in every busy check.
 */
function claudeLoginActive(agentId: string): boolean {
  const hook = (globalThis as unknown as { __rev4aClaudeLoginActive?: (id: string) => boolean }).__rev4aClaudeLoginActive;
  return typeof hook === 'function' ? hook(agentId) : false;
}

// In-process claims held during lifecycle commands and live resource changes. On globalThis
// so every route bundle sees the same claims, including power commands past their soft timeout.
const g = globalThis as unknown as {
  __rev4aMemoryLimitClaims?: Set<string>;
  __rev4aCpuLimitClaims?: Set<string>;
  __rev4aLifecycleClaims?: Set<ReadonlySet<string>>;
  __rev4aCreatingAgents?: Set<string>;
};
const memoryLimitClaims: Set<string> = (g.__rev4aMemoryLimitClaims ??= new Set<string>());
const cpuLimitClaims: Set<string> = (g.__rev4aCpuLimitClaims ??= new Set<string>());
const lifecycleClaims = (g.__rev4aLifecycleClaims ??= new Set<ReadonlySet<string>>());
const creatingAgents: Set<string> = (g.__rev4aCreatingAgents ??= new Set<string>());
const CPU_LIMIT_BUSY = 'A CPU limit change for this agent is being applied';

/** Keep lifecycle admission closed until the holder releases its own claim. */
export function holdAgentOperation(agentId: string): () => void {
  const claim = new Set([agentId]);
  lifecycleClaims.add(claim);
  return () => { lifecycleClaims.delete(claim); };
}

/**
 * Claims an agent from just before its `docker run` until Create has finished or rolled back. In memory
 * only: after a Rev4a restart nothing is creating it any more, so it can be deleted.
 */
export function holdAgentCreate(agentId: string): () => void {
  creatingAgents.add(agentId);
  return () => { creatingAgents.delete(agentId); };
}

/** Takes the claim; false when another operation already owns this agent. */
export function claimMemoryLimit(agentId: string): boolean {
  return claimResourceLimit(agentId, memoryLimitClaims) === null;
}

export function releaseMemoryLimit(agentId: string): void {
  memoryLimitClaims.delete(agentId);
}

/** Returns the reason for refusal, or null once the live change owns the agent. */
export function claimCpuLimit(agentId: string): string | null {
  return claimResourceLimit(agentId, cpuLimitClaims);
}

/** Synchronous check and claim so another request cannot enter between them. */
function claimResourceLimit(agentId: string, claims: Set<string>): string | null {
  const busy = currentBusyReason(agentId, { includePreparing: true });
  if (busy) return busy;
  claims.add(agentId);
  return null;
}

export function releaseCpuLimit(agentId: string): void {
  cpuLimitClaims.delete(agentId);
}

/**
 * Which login the caller is starting itself, so the placeholder job it just registered does not
 * count as busy: `true` skips both (the historical meaning), a provider id only that provider.
 */
export type IgnoreLogin = boolean | 'openai' | 'anthropic';

/** `true` skips both logins (the historical meaning); a provider id only that provider's. */
function ignoreLoginSkips(ignore: IgnoreLogin | undefined, provider: 'openai' | 'anthropic'): boolean {
  return ignore === true || ignore === provider;
}

/** Synchronous owners, also revalidated inside the short lifecycle command reservation. */
export function currentBusyReason(agentId: string, opts?: {
  ignoreLogin?: IgnoreLogin; includePreparing?: boolean; ownsBackupRecovery?: boolean; lifecycleClaim?: ReadonlySet<string>;
}): string | null {
  if (!opts?.ownsBackupRecovery && isColdBackupClaimed(agentId)) return 'A backup of this agent is running';
  if (memoryLimitClaims.has(agentId)) return 'A memory limit change for this agent is being applied';
  if (cpuLimitClaims.has(agentId)) return CPU_LIMIT_BUSY;
  if (isUpdateActive(agentId)) return 'An update of this agent is running';
  if (isRecreateActive(agentId)) return 'A recreate of this agent is running';
  if (isRestoreActive(agentId)) return 'A restore of this agent is running';
  if (isEditActive(agentId)) return 'An edit of this agent is running';
  // The generic claim comes after the named jobs, so a request during an Update still says "update".
  if (opts?.includePreparing) {
    if (creatingAgents.has(agentId)) return 'This agent is still being created. Wait for it to finish, then try again';
    for (const claim of lifecycleClaims) {
      if (claim.size === 0) lifecycleClaims.delete(claim);
      if (claim !== opts.lifecycleClaim && claim.has(agentId)) return 'A lifecycle operation for this agent is in progress';
    }
  }
  if (!ignoreLoginSkips(opts?.ignoreLogin, 'openai') && isLoginActive(agentId)) return 'A subscription login for this agent is running';
  if (!ignoreLoginSkips(opts?.ignoreLogin, 'anthropic') && claudeLoginActive(agentId)) return 'A subscription login for this agent is running';
  const sub = actionBusyReason(agentId);
  if (sub) return sub;
  return null;
}

/** `ignoreLogin`: for the login's own start, whose placeholder job would otherwise count as busy. */
export async function agentBusyReason(agentId: string, opts?: { ignoreLogin?: IgnoreLogin; lifecycleClaim?: ReadonlySet<string> }): Promise<string | null> {
  // Lifecycle starters add the id to their own set before this call and delete it on
  // every exit. Register it before awaiting Docker so a live resource change cannot slip
  // between the initial busy check and the snapshot or persisted job claim.
  if (opts?.lifecycleClaim) lifecycleClaims.add(opts.lifecycleClaim);
  const check = { ...opts, includePreparing: true };
  const before = currentBusyReason(agentId, check);
  if (before) return before;
  if (await isColdBackupRunning(agentId).catch(() => true)) return 'A backup of this agent is running';
  // A lifecycle job or sign-in may have claimed this agent while Docker answered.
  return currentBusyReason(agentId, check);
}

