import { randomBytes } from 'node:crypto';
import { dockerExec, dockerExecWithInput, mapWithConcurrency } from '@/lib/docker-exec';
import { isAgentConfigLocked, withAgentConfigLock } from '@/lib/agent-config-lock';
import { agentBusyReason, currentBusyReason } from '@/lib/agent-busy';
import { listAgentContainers as listAgentRows } from '@/lib/subscriptions';
import { waitForGatewayReady } from '@/lib/agent-readiness';
import { LABEL_AGENT } from '../backup-helper';
import { storedErrorText, TOKEN_MISMATCH, withoutCommandOutput, withoutInputCommandOutput } from '../command-error';
import { dockerRequestJson } from '../docker-socket-path';
import { writeRefusal } from './guard';
import { getSecret, getProfile, markSynced, markDesynced } from './vault';
import { getProvider } from './providers';
import { listAgentContainers as listAgentContainerInfo } from './detect';
import {
  getAssignment,
  listAllAssignments,
  listLiveForAgent,
  recordAssignment,
  removalRecordState,
  setAssignmentError,
  supersedeSiblings,
  type CredentialAssignment,
} from './assignments';
import {
  assertDeliverable,
  hasUnresolvedCredentialSibling,
  needsNativeRemoval,
  nativeProvider,
  NATIVE_TIMEOUT_MS,
  redact,
  runDisable,
  runEnable,
  UnsupportedNativeVersionError,
  type AssignmentMode,
  type NativeExec,
} from './native';
import { enableMongodb } from './mongodb';
import { ensureRev4aSkill } from '@/lib/rev4a-skills';
import { CLOUDFLARE_PROVIDER_ID } from './cloudflare-profile';
import {
  CLOUDFLARE_CHANGED_NOTICE, CLOUDFLARE_SKILL, cloudflareProxyProfileId, cloudflareProxyUrl,
  readCloudflareServer, removeCloudflareServer, setCloudflareServer, setCloudflareSkill,
} from './cloudflare';
import {
  discoverVercelTeam,
  githubDisable,
  githubEnable,
  removeStoreEntries,
  vercelDisable,
  vercelEnable,
} from './managed';

/** Containers written to at once. Writes are heavier than reads, so lower. */
const AGENT_WRITE_CONCURRENCY = 4;
const GITHUB_STARTUP_RETRY_FAILURE_PREFIX = 'GitHub credential re-apply failed. ';

export interface SyncResult {
  container: string;
  status: 'ok' | 'error';
  error?: string;
  /** Automatic delivery was skipped or its failed result had no assignment left to update. */
  skipped?: boolean;
  /** A successful switch can carry a delivery note or a warning. */
  warning?: string;
  /** Switch-off only: another credential of the same provider is delivered on the agent, so nothing was removed. */
  keptOther?: boolean;
  /** A retired GitHub profile may still hold the previous token until the agent restarts. Can accompany a switch-off error. */
  githubTokenRemains?: true;
}

// ── Container discovery ────────────────────────────────────────────────────

// Container names only, tolerant of docker failures (shared discovery lives in detect.ts).
// Async because discovery moved off `execSync`; the only caller is already async.
async function listAgentContainers(): Promise<string[]> {
  try {
    return (await listAgentContainerInfo()).map((c) => c.name).filter(Boolean);
  } catch {
    return [];
  }
}

// ── Native delivery: OpenClaw secret store + skill config ──────────────────

function rethrowWithoutCommandOutput(error: unknown, sanitize = withoutCommandOutput): never {
  const failure = error as (Error & { partialStdout?: string }) | null | undefined;
  if (failure?.name === 'AbortError') throw error;
  const sanitized: Error & { partialStdout?: string } = new Error(
    sanitize(failure?.message ?? String(error)),
  );
  if (failure?.partialStdout !== undefined) sanitized.partialStdout = failure.partialStdout;
  throw sanitized;
}

function execFor(container: string): NativeExec {
  return {
    run: (argv, env, opts) => dockerExec(container, argv, { ...opts, timeoutMs: opts?.timeoutMs ?? NATIVE_TIMEOUT_MS, ...(env ? { env } : {}) })
      .catch(rethrowWithoutCommandOutput),
    runWithInput: (argv, input, opts) => dockerExecWithInput(container, argv, input, { timeoutMs: opts?.timeoutMs ?? NATIVE_TIMEOUT_MS })
      .catch((error) => rethrowWithoutCommandOutput(error, (message) => withoutInputCommandOutput(container, message))),
  };
}

// ── Provider dispatch ───────────────────────────────────────────────────────

/**
 * Secret-store `env` entries an earlier native delivery wrote for a provider the
 * secret store can no longer carry (or never could). GitHub's names are dropped by
 * OpenClaw; Vercel's are ignored by the CLI. They are cleaned on enable and disable.
 */
const STALE_ENV_ENTRIES: Record<string, readonly string[]> = {
  'github-pat': ['GH_TOKEN', 'GITHUB_TOKEN'],
  vercel: ['VERCEL_TOKEN'],
};

/** Deliver one provider, including the two the secret store cannot carry (see managed.ts). */
async function applyEnable(
  exec: NativeExec,
  name: string,
  providerId: string,
  secret: Record<string, string>,
  opts: { userRequested?: boolean } = {},
): Promise<{ note?: string; githubTokenRemains?: true }> {
  if (providerId === 'github-pat') {
    const token = (secret.token ?? '').trim();
    if (!token) throw new Error('Missing token in the stored credential');
    await runEnable(exec, providerId, secret); // switch the bundled github skill on
    await removeStoreEntries(exec, STALE_ENV_ENTRIES['github-pat']);
    // 'unchanged' (the active identity already holds this token: no new profile, logged by
    // githubEnable) and 'applied' both leave the agent delivered.
    const delivery = await githubEnable(exec, token, name, { force: opts.userRequested === true });
    return delivery.result === 'applied' && delivery.previousTokenRemains ? { githubTokenRemains: true } : {};
  }
  if (providerId === 'vercel') {
    const token = (secret.token ?? '').trim();
    if (!token) throw new Error('Missing token in the stored credential');
    await assertDeliverable(exec, providerId); // same version floor as every other provider
    const team = await discoverVercelTeam(token);
    await vercelEnable(exec, token, team);
    await removeStoreEntries(exec, STALE_ENV_ENTRIES.vercel);
    return {};
  }
  if (providerId === 'mongodb') {
    // mongosh, the shared skill, the store entry and the skill entry, then a check that the
    // skill is really eligible (rolled back when it is not). See mongodb.ts.
    const { note, foreignVersion } = await enableMongodb(exec, secret, {
      ensureSkill: (name) => ensureRev4aSkill(name).then(() => undefined),
    });
    if (foreignVersion) console.log(`[credentials] ${name}: using the mongosh ${foreignVersion} not installed by Rev4a`);
    return { note };
  }
  await runEnable(exec, providerId, secret);
  return {};
}

/** Remove one provider. Every step is attempted; returns the failures (empty = fully removed). */
async function applyDisable(exec: NativeExec, providerId: string, values: readonly string[]): Promise<{ errors: string[]; githubTokenRemains?: true }> {
  if (providerId !== 'github-pat' && providerId !== 'vercel') return { errors: await runDisable(exec, providerId, values) };
  let previousTokenRemains = false;
  const errors: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try { await fn(); } catch (e) { errors.push(redact(`${what}: ${(e as Error).message}`, values)); }
  };
  if (providerId === 'github-pat') {
    await attempt('remove the GitHub identity', async () => {
      ({ previousTokenRemains } = await githubDisable(exec));
    });
    errors.push(...await runDisable(exec, providerId, values));
  } else {
    await attempt('remove the Vercel config', () => vercelDisable(exec));
  }
  await attempt('remove the leftover environment entries', () => removeStoreEntries(exec, STALE_ENV_ENTRIES[providerId]));
  return { errors, ...(previousTokenRemains ? { githubTokenRemains: true as const } : {}) };
}

/**
 * One change at a time per container, on the queue every writer of the agent's openclaw.json
 * shares (lib/agent-config-lock.ts): `openclaw config patch` is a read-modify-write of the
 * file, so two providers delivered to one agent at once — or a delivery racing a runtime
 * patch or a whole-file rewrite — would lose an update.
 */
const serialized = withAgentConfigLock;

const safeName = (c: string): string => c.replace(/[^a-zA-Z0-9_.-]/g, '');

/** The ordinary backup probe treats a failed Docker read as no backup. Require a known answer. */
async function startupRepairBusyReason(agentId: string): Promise<string | null> {
  const busy = currentBusyReason(agentId);
  if (busy) return busy;
  const filters = encodeURIComponent(JSON.stringify({
    label: [`${LABEL_AGENT}=${agentId}`],
    status: ['running', 'paused', 'restarting'],
  }));
  const timeoutMs = 8_000;
  const helpers = await dockerRequestJson('GET', `/containers/json?all=true&filters=${filters}`, timeoutMs, AbortSignal.timeout(timeoutMs));
  if (!Array.isArray(helpers)) throw new Error('Could not check for a running backup');
  if (helpers.length) return 'A backup of this agent is running';
  return currentBusyReason(agentId);
}

/**
 * Why a switch on or off must not run on this agent now (stopped, gone, or owned
 * by an update / recreate / restore / edit / backup), or null. `reapplyAssignments` does not
 * call this: the jobs run it themselves once they have finished. If Docker cannot be read,
 * user-requested writes keep their existing best-effort behaviour.
 */
export async function agentWriteRefusal(container: string, opts: { requireKnownOwnership?: boolean } = {}): Promise<string | null> {
  const name = safeName(container);
  try {
    const row = (await listAgentRows({ fresh: true })).find((a) => a.container === name);
    const busy = row
      ? await (opts.requireKnownOwnership ? startupRepairBusyReason(row.agentId) : agentBusyReason(row.agentId))
      : null;
    return writeRefusal({
      exists: !!row,
      running: !!row?.running,
      busy,
    });
  } catch {
    return opts.requireKnownOwnership ? 'Agent ownership could not be verified' : null;
  }
}

/** The string values of a stored secret, for masking: a Cloudflare row also carries a boolean flag. */
function stringValues(secret: Record<string, unknown>): string[] {
  return Object.values(secret).filter((v): v is string => typeof v === 'string' && v !== '');
}

function secretValues(profileId: string): string[] {
  try { return stringValues(getSecret(profileId)); } catch { return []; }
}

// Switch-off can arrive before a first switch-on has reached its database reservation.
const SWITCH_ON_ATTEMPTS = Symbol.for('rev4a.cloudflareSwitchOnAttempts');
const switchState = globalThis as typeof globalThis & { [SWITCH_ON_ATTEMPTS]?: Map<string, symbol> };
const switchOnAttempts = (switchState[SWITCH_ON_ATTEMPTS] ??= new Map());
// When each assignment was last switched off. A switch-on request that started before that
// moment (it may still be waiting for agent discovery) must not turn it back on.
const SWITCHED_OFF_AT = Symbol.for('rev4a.cloudflareSwitchedOffAt');
const offState = globalThis as typeof globalThis & { [SWITCHED_OFF_AT]?: Map<string, number> };
const switchedOffAt = (offState[SWITCHED_OFF_AT] ??= new Map());
function markCloudflareSwitchedOff(key: string): void {
  switchedOffAt.set(key, Date.now());
  switchOnAttempts.delete(key);
}

function cloudflareAssignmentEnabled(profileId: string, name: string): boolean {
  const assignment = getAssignment(profileId, name);
  return !!assignment?.enabled && !assignment.pendingRemoval;
}

function enableCloudflareAssignment(profileId: string, name: string, reapply = false, requestedAt?: number): Promise<SyncResult> {
  const key = `${profileId}:${name}`;
  const attempt = Symbol();
  if (!reapply && requestedAt !== undefined && (switchedOffAt.get(key) ?? 0) >= requestedAt) {
    return Promise.resolve({ container: name, status: 'ok', skipped: true });
  }
  if (!reapply) switchOnAttempts.set(key, attempt);
  return serialized(name, async (): Promise<SyncResult> => {
    const { commitCloudflareDelivery, getCloudflarePayload } = await import('./vault');
    const cloudflareOAuth: typeof import('./cloudflare-oauth') | null = await import('./cloudflare-oauth').catch(() => null);
    const exec = execFor(name);
    const skipped: SyncResult = { container: name, status: 'ok', skipped: true };
    const failure = (error: string): SyncResult => ({ container: name, status: 'error', error });
    const stillRequested = () => reapply || switchOnAttempts.get(key) === attempt;
    let expected: string | undefined;
    let live = false;
    // A first switch-on that published a new bearer but then failed must not leave it authorized.
    let published = false;
    const stillLive = () => stillRequested() && cloudflareAssignmentEnabled(profileId, name) &&
      getCloudflarePayload(profileId)?.agents[name] === expected;

    const failDelivery = (error: string): SyncResult => {
      const recorded = stillRequested() && (!live || commitCloudflareDelivery(profileId, name, expected, { error }));
      // Record the error first (it checks the bearer this run wrote), then withdraw that bearer.
      if (published && !reapply) {
        try {
          if (getCloudflarePayload(profileId)?.agents[name] === expected) cloudflareOAuth?.setCloudflareAssignmentHash(profileId, name);
        } catch { /* The recorded error still asks for a retry. */ }
      }
      return recorded ? failure(error) : skipped;
    };

    try {
      if (!stillRequested()) return skipped;
      const assignment = getAssignment(profileId, name);
      if (reapply && !assignment?.enabled) return skipped;
      if (assignment?.pendingRemoval) return failure('Finish removing Cloudflare from this agent before switching it on.');
      if (getProfile(profileId)?.oauth?.state !== 'connected') {
        return reapply ? skipped : failure('Connect this Cloudflare profile first.');
      }
      expected = getCloudflarePayload(profileId)?.agents[name];
      live = !!assignment?.enabled;
      if (listLiveForAgent(name).some((a) => a.profileId !== profileId && a.enabled && !a.pendingRemoval &&
          getProfile(a.profileId)?.providerId === CLOUDFLARE_PROVIDER_ID)) {
        return failDelivery('Switch off the other Cloudflare profile on this agent first.');
      }
      if (!reapply) {
        const refusal = await agentWriteRefusal(name);
        if (!stillRequested() || (live && !stillLive())) return skipped;
        if (refusal) return failDelivery(refusal);
      }
      const config = await readCloudflareServer(exec);
      if (!stillRequested() || (live && !stillLive())) return skipped;
      const owner = cloudflareProxyProfileId(config.url);
      if (config.exists && (!owner || (owner !== profileId && cloudflareAssignmentEnabled(owner, name)))) {
        return failDelivery(CLOUDFLARE_CHANGED_NOTICE);
      }
      await ensureRev4aSkill(CLOUDFLARE_SKILL);
      if (!stillRequested() || (live && !stillLive())) return skipped;
      if (getProfile(profileId)?.oauth?.state !== 'connected') {
        return reapply ? skipped : failure('Connect this Cloudflare profile first.');
      }
      if (!live) {
        const current = getAssignment(profileId, name);
        if (current?.pendingRemoval || current?.enabled || getCloudflarePayload(profileId)?.agents[name] !== expected) return skipped;
        recordAssignment(profileId, name, { enabled: true, ok: false, error: 'Cloudflare setup was interrupted. Try switching it on again.' });
        live = true;
      }

      const matches = reapply && config.url === cloudflareProxyUrl(profileId) && config.streamableHttp &&
        config.bearerAgentId === name && !!config.bearerHash && config.bearerHash === expected;
      if (!matches) {
        const digest = await setCloudflareServer(exec, profileId, name, randomBytes(32).toString('base64url'));
        if (!stillRequested() || !commitCloudflareDelivery(profileId, name, expected, { digest })) return skipped;
        expected = digest;
        published = true;
      }
      const skillEnabled = await setCloudflareSkill(exec, true);
      if (!skillEnabled) return failDelivery('Could not switch on Cloudflare for this agent. Try again.');
      if (!stillRequested() || !commitCloudflareDelivery(profileId, name, expected, { error: null })) return skipped;
    } catch {
      const error = 'Could not switch on Cloudflare for this agent. Try again.';
      try { return failDelivery(error); } catch { return stillRequested() ? failure(error) : skipped; }
    }
    try { markSynced(profileId, 'active'); } catch { /* The assignment is already enabled. */ }
    return { container: name, status: 'ok' };
  }).finally(() => {
    if (switchOnAttempts.get(key) === attempt) switchOnAttempts.delete(key);
  });
}

async function disableCloudflareAssignment(
  profileId: string, name: string, { held = false, intentOnly = false } = {},
): Promise<SyncResult> {
  markCloudflareSwitchedOff(`${profileId}:${name}`);
  const { CLOUDFLARE_REVOKE_WARNING, setCloudflareAssignmentHash } = await import('./cloudflare-oauth');
  const [{ CloudflareVaultKeyError }, { cutCloudflareAccess }] = await Promise.all([
    import('./cloudflare-encryption'), import('./cloudflare-proxy'),
  ]);
  const assignment = getAssignment(profileId, name);
  if (!needsNativeRemoval(assignment) && !held) return { container: name, status: 'ok' };
  let warning: string | undefined;
  try {
    setCloudflareAssignmentHash(profileId, name);
  } catch (error) {
    if (!(error instanceof CloudflareVaultKeyError)) throw error;
    // Keep the opaque grant recoverable while excluding this agent's old digest.
    const { excludeUnreadableCloudflareHash } = await import('./vault');
    excludeUnreadableCloudflareHash(profileId, name);
    warning = CLOUDFLARE_REVOKE_WARNING;
  }
  recordAssignment(profileId, name, { enabled: false, pendingRemoval: true, ok: true });
  cutCloudflareAccess(profileId, name);
  const result = await cleanCloudflareAssignment(profileId, name, { intentOnly });
  return warning ? { ...result, warning: [warning, result.warning].filter(Boolean).join(' ') } : result;
}

function cleanCloudflareAssignment(
  profileId: string, name: string, { intentOnly = false, reapply = false, deferBusy = false } = {},
): Promise<SyncResult> {
  if (deferBusy && isAgentConfigLocked(name)) return Promise.resolve({ container: name, status: 'ok', skipped: true });
  return serialized(name, async () => {
    const assignment = getAssignment(profileId, name);
    if (!assignment?.pendingRemoval) return { container: name, status: 'ok', skipped: true };
    let error = 'Could not switch off Cloudflare for this agent. Retry removal.';
    let keptOther = false;
    try {
      const refusal = reapply ? null : await agentWriteRefusal(name, { requireKnownOwnership: deferBusy });
      if (refusal) {
        error = refusal;
        throw new Error();
      }
      const current = intentOnly ? await readCloudflareServer(execFor(name), undefined, false) : undefined;
      if (intentOnly && cloudflareProxyProfileId(current?.url) !== profileId) {
        keptOther = true;
      } else {
        keptOther = await removeCloudflareServer(execFor(name), profileId, current) === 'foreign';
      }
      recordAssignment(profileId, name, { enabled: false, ok: true }, { updateOnly: true });
    } catch {
      try { recordAssignment(profileId, name, { enabled: false, pendingRemoval: true, ok: false, error }, { updateOnly: true }); }
      catch { /* Return the removal failure to the caller. */ }
      return { container: name, status: 'error', error };
    }
    try { markDesynced(profileId); } catch { /* The assignment is already disabled. */ }
    return keptOther ? { container: name, status: 'ok', keptOther, warning: CLOUDFLARE_CHANGED_NOTICE }
      : { container: name, status: 'ok' };
  });
}

/** The caller holds the profile lock. Revoke the grant before trying any agent writes. */
export async function disconnectCloudflareAssignments(profileId: string): Promise<{ warning?: string; pending: boolean }> {
  const [{ disconnectCloudflareLocked }, { listAssignments }] = await Promise.all([
    import('./cloudflare-oauth'), import('./assignments'),
  ]);
  for (const { agentId } of listAssignments(profileId)) markCloudflareSwitchedOff(`${profileId}:${agentId}`);
  for (const key of switchOnAttempts.keys()) {
    if (key.startsWith(profileId + ':')) switchOnAttempts.delete(key);
  }
  const revocationWarning = await disconnectCloudflareLocked(profileId);
  const results = await mapWithConcurrency(listAssignments(profileId).filter((a) => a.pendingRemoval),
    AGENT_WRITE_CONCURRENCY, (a) => cleanCloudflareAssignment(profileId, a.agentId, { deferBusy: true }));
  const pending = listAssignments(profileId).filter((a) => a.pendingRemoval).map((a) => a.agentId);
  const removalWarning = pending.length
    ? `Rev4a has cut agent access to Cloudflare. It removes the config from ${pending.join(', ')} when they are running.`
    : undefined;
  const warning = [...new Set([revocationWarning, removalWarning, ...results.map((r) => r.warning)].filter(Boolean))].join(' ');
  return { warning: warning || undefined, pending: pending.length > 0 };
}

export function detectCloudflareForAgent(name: string, signal?: AbortSignal) {
  return readCloudflareServer(execFor(name), signal, false);
}

/**
 * Switch a credential on for one agent: the provider's delivery (the secret store and skill
 * config, the GitHub identity, or the Vercel CLI files). It never touches the CLI logins the
 * agent or the user made (`~/.config/gh`, `~/.supabase/access-token`, …). Never throws.
 */
export async function enableAssignment(
  profileId: string,
  container: string,
  mode: AssignmentMode = 'env',
  opts: {
    onlyIfEnabled?: boolean;
    updateOnly?: boolean;
    /** Re-checked under the agent lock, right before delivery (automatic retries). */
    stillEligible?: () => boolean;
    /** When the user request began: a Cloudflare switch-off after this moment wins. */
    requestedAt?: number;
    /** The user switched this on or chose Redeliver: GitHub writes a fresh profile even for the same token. */
    userRequested?: boolean;
  } = {},
): Promise<SyncResult> {
  const name = safeName(container);
  if (!name) return { container, status: 'error', error: 'Invalid agent name' };
  const profile = getProfile(profileId);
  if (!profile) return { container: name, status: 'error', error: 'Credential not found' };
  if (mode !== 'env') {
    return { container: name, status: 'error', error: 'Protected mode is not available yet' };
  }
  if (profile.providerId === CLOUDFLARE_PROVIDER_ID) {
    if (opts.stillEligible || opts.updateOnly || opts.onlyIfEnabled) return { container: name, status: 'ok', skipped: true };
    return enableCloudflareAssignment(profileId, name, false, opts.requestedAt);
  }
  if (!nativeProvider(profile.providerId)) {
    return { container: name, status: 'error', error: `No native delivery for ${profile.providerId}` };
  }
  const refusal = await agentWriteRefusal(name);
  if (refusal) return { container: name, status: 'error', error: refusal };

  return serialized(name, async (): Promise<SyncResult> => {
    const skipped: SyncResult = { container: name, status: 'ok', skipped: true };
    // Automatic callers only: an agent whose ownership cannot be verified (Docker unreadable) is skipped too.
    if (opts.stillEligible && await agentWriteRefusal(name, { requireKnownOwnership: true })) return skipped;
    try {
      // Re-read intent after waiting for ownership and the agent lock.
      if (opts.stillEligible && !opts.stillEligible()) return skipped;
      if (opts.onlyIfEnabled && !getAssignment(profileId, name)?.enabled) return skipped;
    } catch (e) {
      if (opts.stillEligible) return skipped;
      throw e;
    }
    return deliverEnabledAssignment(name, profileId, profile.providerId, mode, {
      updateOnly: opts.updateOnly || !!opts.stillEligible,
      userRequested: opts.userRequested === true,
    });
  });
}

/** Deliver and record a switch-on under the agent's config lock. */
async function deliverEnabledAssignment(
  name: string,
  profileId: string,
  providerId: string,
  mode: AssignmentMode,
  opts: { retryingLegacyGithubError?: boolean; updateOnly?: boolean; userRequested?: boolean } = {},
): Promise<SyncResult> {
  const exec = execFor(name);
  let delivery: Awaited<ReturnType<typeof applyEnable>>;
  let values: string[] = [];
  try {
    const secret = getSecret(profileId);
    values = stringValues(secret);
    delivery = await applyEnable(exec, name, providerId, secret, { userRequested: opts.userRequested });
  } catch (e) {
    const message = (e as Error).message;
    const error = redact(opts.retryingLegacyGithubError ? GITHUB_STARTUP_RETRY_FAILURE_PREFIX + message : message, values);
    // Mask before cutting so the journal cannot expose a partial secret at the length limit.
    const logged = redact(storedErrorText(error), values).replace(/\s+/g, ' ');
    console.warn(`[credentials] switch-on failed on ${name} (${providerId}): ${logged}`);
    // An unsupported version refused delivery before writing anything. Preserve any
    // previous assignment, except when recording the repair of an existing enabled row.
    try {
      const recorded = !(e instanceof UnsupportedNativeVersionError) || opts.retryingLegacyGithubError
        ? recordAssignment(profileId, name, { enabled: true, mode, ok: false, error }, opts)
        : !opts.updateOnly || !!getAssignment(profileId, name);
      if (opts.updateOnly && !recorded) return { container: name, status: 'ok', skipped: true };
    } catch { /* keep the delivery result */ }
    try { markSynced(profileId, 'error'); } catch { /* keep the delivery result */ }
    return { container: name, status: 'error', error };
  }
  try {
    // Update-only callers never resurrect a deleted row; siblings are superseded before the
    // target is marked healthy, so a failed sibling write leaves the target eligible again.
    if (!opts.updateOnly || getAssignment(profileId, name)) {
      supersedeSiblings(profileId, providerId, name);
      if (recordAssignment(profileId, name, { enabled: true, mode, ok: true }, opts)) markSynced(profileId, 'active');
    }
  } catch (e) {
    console.warn(`[credentials] delivered to ${name} but could not record it:`, (e as Error).message);
  }
  return { container: name, status: 'ok', ...(delivery.note ? { warning: delivery.note } : {}),
    ...(delivery.githubTokenRemains ? { githubTokenRemains: true } : {}) };
}

/** Read under the agent lock. A failed switch-on may have left the previous secret in place. */
function findDeliveredSibling(name: string, profileId: string, providerId: string) {
  for (const assignment of listLiveForAgent(name)) {
    if (assignment.profileId === profileId || !assignment.enabled || assignment.syncedAt == null) continue;
    const profile = getProfile(assignment.profileId);
    if (profile?.providerId === providerId) return profile;
  }
  return null;
}

/**
 * Switch a credential off for one agent. A delivered sibling owns the provider's shared
 * entries, so only the assignment is cleared. Otherwise the native removal tries each step
 * and leaves a pending removal on failure for the next re-apply.
 */
export async function disableAssignment(
  profileId: string,
  container: string,
  // `held`: the page saw this profile in the container. Allow removal without an enabled row
  // if the latest assignments show no delivered sibling of the same provider.
  // `intentOnly`: clear only Rev4a's own setting (enabled = false), touch nothing in the container.
  // It is for a row whose agent holds ANOTHER credential of the same provider: a provider-wide
  // removal would delete that other credential.
  opts: { held?: boolean; intentOnly?: boolean } = {},
): Promise<SyncResult> {
  const name = safeName(container);
  if (!name) return { container, status: 'error', error: 'Invalid agent name' };
  const profile = getProfile(profileId);
  if (!profile) return { container: name, status: 'error', error: 'Credential not found' };
  if (profile.providerId === CLOUDFLARE_PROVIDER_ID) return disableCloudflareAssignment(profileId, name, opts);
  if (opts.intentOnly) {
    return serialized(name, async (): Promise<SyncResult> => {
      const cur = getAssignment(profileId, name);
      // A removal that is still pending has real work to do in the container: not an intent-only case.
      if (cur?.pendingRemoval) return { container: name, status: 'error', error: 'A removal is pending on this agent: retry it instead' };
      if (cur) {
        try { recordAssignment(profileId, name, { enabled: false, ok: true }); }
        catch (e) { return { container: name, status: 'error', error: (e as Error).message }; }
      }
      return { container: name, status: 'ok' };
    });
  }
  const refusal = await agentWriteRefusal(name);
  if (refusal) return { container: name, status: 'error', error: refusal };

  return serialized(name, async (): Promise<SyncResult> => {
    const existing = getAssignment(profileId, name);
    // A row that is itself switched on may hold the agent's entries, so it is removed as before even
    // when a sibling also claims delivery: when it is recorded as delivered (a lifecycle re-apply can
    // deliver both), or when the page saw it on the agent (a switch-on that timed out after landing).
    // A switch-off must not leave its token there (e.g. revoking a leaked token). A replaced row is
    // never enabled (supersedeSiblings), so a stale page's `held` cannot reach the removal.
    const selfMayHold = !!existing && existing.enabled && (existing.syncedAt != null || opts.held === true);
    const sibling = selfMayHold ? null : findDeliveredSibling(name, profileId, profile.providerId);
    if (sibling) {
      if (existing) {
        try { recordAssignment(profileId, name, { enabled: false, ok: true }, { updateOnly: true }); }
        catch (e) { return { container: name, status: 'error', error: (e as Error).message }; }
      }
      const service = getProvider(profile.providerId)?.label ?? profile.providerId;
      const label = sibling.label ? `${service} credential “${sibling.label}”` : `Another ${service} credential`;
      return { container: name, status: 'ok', keptOther: true, warning: `${label} is recorded as delivered to this agent, so nothing was removed; only Rev4a’s setting was cleared` };
    }
    if (existing && !needsNativeRemoval(existing) && !opts.held) return { container: name, status: 'ok' };

    const exec = execFor(name);
    let errors: string[] = [];
    let githubTokenRemains: true | undefined;
    if (existing || opts.held) {
      try {
        ({ errors, githubTokenRemains } = await applyDisable(exec, profile.providerId, secretValues(profileId)));
      } catch (e) {
        errors = [redact((e as Error).message, secretValues(profileId))];
      }
    }
    const removalState = removalRecordState(existing, opts.held === true, errors);
    if (removalState) {
      try {
        recordAssignment(profileId, name, removalState);
      } catch { /* keep the result */ }
    }
    const tokenNotice = githubTokenRemains ? { githubTokenRemains } : {};
    if (errors.length) return { container: name, status: 'error', error: `Removal failed: ${errors.join('; ')}`, ...tokenNotice };
    try { markDesynced(profileId); } catch { /* keep the result */ }
    return { container: name, status: 'ok', ...tokenNotice };
  });
}

/** Retry a pending removal under the agent's config lock. Returns whether it cleared. */
async function retryPendingRemoval(name: string, profileId: string, providerId: string): Promise<boolean> {
  let errors: string[] = [];
  if (!findDeliveredSibling(name, profileId, providerId)) {
    const exec = execFor(name);
    ({ errors } = await applyDisable(exec, providerId, secretValues(profileId)));
  }
  recordAssignment(profileId, name, errors.length
    ? { enabled: false, pendingRemoval: true, ok: false, error: `Removal failed: ${errors.join('; ')}` }
    : { enabled: false, ok: true });
  return errors.length === 0;
}

/**
 * Bring one agent in line with its assignments: enabled ones are delivered again, pending
 * removals are retried. Called in the background after create, recreate, update and edit
 * (the store and `openclaw.json` normally survive on the agent volume, so this is a
 * consistency pass). A failure is logged and kept in `last_error`; it never throws.
 */
export async function reapplyAssignments(container: string): Promise<void> {
  const name = safeName(container);
  if (!name) return;
  let assignments;
  try {
    assignments = listLiveForAgent(name);
  } catch (e) {
    console.warn(`[credentials] assignments unreadable for ${name}:`, (e as Error).message);
    return;
  }
  for (const listed of assignments) {
    try {
      if (getProfile(listed.profileId)?.providerId === CLOUDFLARE_PROVIDER_ID) {
        // A restored openclaw.json can carry an older bearer for the same URL.
        // Re-read intent under the agent lock before issuing a replacement.
        if (listed.pendingRemoval) await cleanCloudflareAssignment(listed.profileId, name, { reapply: true });
        else await enableCloudflareAssignment(listed.profileId, name, true);
        continue;
      }
    } catch {
      console.warn(`[credentials] re-apply failed on ${name} (${listed.profileId})`);
      continue;
    }
    // Decided inside the per-agent queue from a fresh read: a switch-off (or a re-enable)
    // made while this pass waited must win over the snapshot taken above.
    await serialized(name, async () => {
      const a = getAssignment(listed.profileId, name);
      if (!a || !needsNativeRemoval(a)) return;
      let values: string[] = [];
      try {
        const profile = getProfile(a.profileId);
        if (!profile || !nativeProvider(profile.providerId)) return;
        if (a.enabled) {
          if (a.mode !== 'env') return;
          const secret = getSecret(a.profileId);
          values = stringValues(secret);
          await applyEnable(execFor(name), name, profile.providerId, secret);
          // Update only: an agent deleted meanwhile must not get its row back.
          recordAssignment(a.profileId, name, { enabled: true, mode: a.mode, ok: true }, { updateOnly: true });
          return;
        }
        if (!(await retryPendingRemoval(name, a.profileId, profile.providerId))) {
          console.warn(`[credentials] removal still pending on ${name} (${a.profileId})`);
        }
      } catch (e) {
        const error = redact((e as Error).message, a.enabled ? values : secretValues(a.profileId));
        console.warn(`[credentials] re-apply failed on ${name} (${a.profileId}):`, error);
        try {
          recordAssignment(a.profileId, name, { enabled: a.enabled, mode: a.mode, ok: false, error, pendingRemoval: a.pendingRemoval }, { updateOnly: true });
        } catch { /* logged above */ }
      }
    }).catch((e) => console.warn(`[credentials] re-apply failed on ${name}:`, (e as Error).message));
  }
  // A restore can bring back the server for a deleted profile with no assignment row.
  await serialized(name, async () => {
    const exec = execFor(name);
    // Older agents may not support this probe. Leave their config alone on read errors.
    const config = await readCloudflareServer(exec, undefined, false).catch(() => null);
    const owner = cloudflareProxyProfileId(config?.url);
    if (!config || !owner) return;
    if (getProfile(owner)?.providerId === CLOUDFLARE_PROVIDER_ID && cloudflareAssignmentEnabled(owner, name)) return;
    await removeCloudflareServer(exec, owner, config);
  }).catch(() => console.warn(`[credentials] Cloudflare proxy cleanup failed on ${name}`));
}

/** How long the startup repair waits for one agent's Gateway before leaving it for the next start. */
const REPAIR_READY_TIMEOUT_MS = 2 * 60_000;

interface CredentialStartupRepairs {
  timedOut: CredentialAssignment[];
  mismatchedEnables: CredentialAssignment[];
  pendingRemovals: CredentialAssignment[];
}

const CREDENTIAL_EXEC_TIMEOUT = /timed out or was killed|exit 137/i;
const LEGACY_GITHUB_DELIVERY_ERROR = /^(?:docker exec [^\s:]+: )?failed — command output hidden$/;

/** Group only rows affected by known startup-repair cases. */
export function selectCredentialStartupRepairs(
  assignments: readonly CredentialAssignment[],
  providerOf: (profileId: string) => string | undefined,
): Map<string, CredentialStartupRepairs> {
  const byAgent = new Map<string, CredentialStartupRepairs>();
  for (const a of assignments) {
    const error = a.lastError ?? '';
    const timedOut = a.enabled && CREDENTIAL_EXEC_TIMEOUT.test(error);
    const legacyGithub = a.enabled && LEGACY_GITHUB_DELIVERY_ERROR.test(error);
    const mismatch = TOKEN_MISMATCH.test(error) && needsNativeRemoval(a);
    if (!timedOut && !legacyGithub && !mismatch) continue;
    const provider = providerOf(a.profileId);
    if (provider === CLOUDFLARE_PROVIDER_ID) continue;
    // The old GitHub error gets one repair, even if its new error contains a retry marker.
    if (error.startsWith(GITHUB_STARTUP_RETRY_FAILURE_PREFIX) && provider === 'github-pat') continue;
    let kind: keyof CredentialStartupRepairs;
    if (timedOut || (legacyGithub && provider === 'github-pat')) kind = 'timedOut';
    else {
      if (!mismatch || !provider || !nativeProvider(provider)) continue;
      kind = a.enabled ? 'mismatchedEnables' : 'pendingRemovals';
    }
    let repairs = byAgent.get(a.agentId);
    if (!repairs) {
      repairs = { timedOut: [], mismatchedEnables: [], pendingRemovals: [] };
      byAgent.set(a.agentId, repairs);
    }
    repairs[kind].push(a);
  }
  return byAgent;
}

/** For one agent, repairing either of two timed-out switch-ons of the same provider would supersede the other. */
export function selectUnambiguousCredentialEnables(
  rows: readonly CredentialAssignment[],
  providerOf: (profileId: string) => string,
): CredentialAssignment[] {
  const perProvider = new Map<string, number>();
  for (const a of rows) {
    const provider = providerOf(a.profileId);
    perProvider.set(provider, (perProvider.get(provider) ?? 0) + 1);
  }
  return rows.filter((a) => perProvider.get(providerOf(a.profileId)) === 1);
}

type StartupRepairOutcome = 'repaired' | 'failed' | 'skipped';

async function withStartupRepairLock(name: string, repair: () => Promise<StartupRepairOutcome>): Promise<StartupRepairOutcome> {
  const refused = async () => {
    if (!(await agentWriteRefusal(name, { requireKnownOwnership: true }))) return false;
    console.warn(`[rev4a] Credentials not repaired on ${name}: agent is busy, unavailable, or ownership could not be verified`);
    return true;
  };
  if (await refused()) return 'skipped';
  return serialized(name, async () => {
    if (await refused()) return 'skipped';
    return repair();
  });
}

async function repairMismatchedRemoval(name: string, profileId: string): Promise<StartupRepairOutcome> {
  return withStartupRepairLock(name, async () => {
    // A switch or lifecycle retry may have resolved this while startup waited for the lock.
    const a = getAssignment(profileId, name);
    if (!a || a.enabled || !a.pendingRemoval || !TOKEN_MISMATCH.test(a.lastError ?? '')) return 'skipped';
    const profile = getProfile(profileId);
    if (!profile || !nativeProvider(profile.providerId)) return 'failed';
    // The removal is provider-wide. A switched-on sibling of the same service that was never
    // recorded as delivered and failed for another reason (or whose service cannot be read) may own
    // the entries: leave it to the user. A sibling that failed on the same token mismatch is this
    // pass's own next switch-on (removals run first), so the user's latest choice wins.
    for (const sibling of listLiveForAgent(name)) {
      if (!sibling.enabled || sibling.profileId === profileId) continue;
      const siblingProvider = getProfile(sibling.profileId)?.providerId;
      if (!siblingProvider || (siblingProvider === profile.providerId && sibling.syncedAt == null
        && !TOKEN_MISMATCH.test(sibling.lastError ?? ''))) {
        console.warn(`[rev4a] Credential removal not retried on ${name}: another credential of the same service is switched on; finish it in Credentials`);
        return 'skipped';
      }
    }
    const cleared = await retryPendingRemoval(name, profileId, profile.providerId);
    return cleared ? 'repaired' : 'failed';
  });
}

async function repairMismatchedEnable(name: string, profileId: string): Promise<StartupRepairOutcome> {
  return withStartupRepairLock(name, async () => {
    const a = getAssignment(profileId, name);
    if (!a?.enabled || !TOKEN_MISMATCH.test(a.lastError ?? '')) return 'skipped';
    const profile = getProfile(profileId);
    if (a.mode !== 'env' || !profile || !nativeProvider(profile.providerId)) return 'failed';
    for (const sibling of listLiveForAgent(name)) {
      // A pending removal of the same service is ambiguous too: a switch-on would supersede it.
      if ((!sibling.enabled && !sibling.pendingRemoval) || sibling.profileId === profileId) continue;
      const siblingProvider = getProfile(sibling.profileId)?.providerId;
      if (!siblingProvider) return 'failed';
      if (siblingProvider === profile.providerId) {
        console.warn(`[rev4a] Credentials not re-applied on ${name}: another credential of the same service is switched on; choose in Credentials`);
        return 'skipped';
      }
    }
    const result = await deliverEnabledAssignment(name, profileId, profile.providerId, a.mode, { updateOnly: true });
    return result.status === 'ok' && getAssignment(profileId, name)?.lastError === null ? 'repaired' : 'failed';
  });
}

async function repairLegacyGithubError(name: string, profileId: string): Promise<StartupRepairOutcome> {
  return withStartupRepairLock(name, async () => {
    const a = getAssignment(profileId, name);
    if (!a?.enabled || a.pendingRemoval || !LEGACY_GITHUB_DELIVERY_ERROR.test(a.lastError ?? '')) return 'skipped';
    if (a.mode !== 'env' || getProfile(profileId)?.providerId !== 'github-pat') return 'failed';
    if (hasUnresolvedCredentialSibling(a, listLiveForAgent(name), (id) => getProfile(id)?.providerId)) {
      console.warn(`[rev4a] Credentials not re-applied on ${name}: another credential of the same service needs attention in Credentials`);
      return 'skipped';
    }
    const result = await deliverEnabledAssignment(name, profileId, 'github-pat', a.mode, {
      retryingLegacyGithubError: true, updateOnly: true,
    });
    return result.status === 'ok' && getAssignment(profileId, name)?.lastError === null ? 'repaired' : 'failed';
  });
}

/**
 * Repair assignments affected by a slow command or a rotated Gateway token.
 * Runs in the background after startup sync. Stopped agents are already retried by
 * reapplyWhenReady at their next start. Success clears last_error or the pending mark.
 */
export async function repairCredentialTimeoutsAtStartup(): Promise<void> {
  const providerOf = (id: string): string | undefined => {
    try { return getProfile(id)?.providerId; } catch { return undefined; }
  };
  // One read for retry selection; most starts find nothing and return before Docker.
  const byAgent = selectCredentialStartupRepairs(listAllAssignments(), providerOf);
  if (!byAgent.size) return;
  const agents = await listAgentRows({ fresh: true });
  for (const agent of agents) {
    if (!agent.running) continue;
    const repairs = byAgent.get(agent.container);
    if (!repairs) continue;
    const { timedOut, mismatchedEnables, pendingRemovals } = repairs;
    const providerKey = (id: string) => providerOf(id) ?? id;
    const timeoutEnables = selectUnambiguousCredentialEnables(timedOut, providerKey);
    if (timeoutEnables.length < timedOut.length) {
      console.warn(`[rev4a] Credentials not re-applied on ${agent.container}: two credentials of the same service timed out; switch on the one to keep in Credentials`);
    }
    // Preserve the timeout repair's priority. It may supersede the mismatched switch-on.
    const timeoutProviders = new Set(mismatchedEnables.length ? timedOut.map((a) => providerKey(a.profileId)) : []);
    const mismatchEnables = mismatchedEnables.filter((a) => !timeoutProviders.has(providerKey(a.profileId)));
    if (mismatchEnables.length < mismatchedEnables.length) {
      // Name the timeout repair only when one of that service will really run.
      const repairedProviders = new Set(timeoutEnables.map((a) => providerKey(a.profileId)));
      const handedOff = mismatchedEnables.some((a) => repairedProviders.has(providerKey(a.profileId)));
      console.warn(handedOff
        ? `[rev4a] Credential with a token mismatch left to the timeout repair on ${agent.container}`
        : `[rev4a] Credentials not re-applied on ${agent.container}: another credential of the same service is switched on; choose in Credentials`);
    }
    // A Gateway still starting would turn the repair into a connection error. Wait once per agent.
    if (!timeoutEnables.length && !mismatchEnables.length && !pendingRemovals.length) continue;
    const ready = await waitForGatewayReady(agent.container, REPAIR_READY_TIMEOUT_MS);
    if (timeoutEnables.length) {
      if (ready) await repairTimedOutCredentials(agent.container, timeoutEnables);
      else console.warn(`[rev4a] Credentials re-apply after a timeout skipped: ${agent.container} (Gateway not ready; retried at the next start)`);
    }
    if (mismatchEnables.length || pendingRemovals.length) {
      let failed = !ready;
      let repaired = false;
      if (ready) {
        for (const a of [...pendingRemovals, ...mismatchEnables]) {
          try {
            const repair = a.enabled ? repairMismatchedEnable : repairMismatchedRemoval;
            const outcome = await repair(agent.container, a.profileId);
            if (outcome === 'failed') failed = true;
            if (outcome === 'repaired') repaired = true;
          } catch { failed = true; }
        }
      }
      // No exception text: it may originate from the vault or an agent command.
      if (failed) console.warn(`[rev4a] Credentials after a token mismatch are still failing: ${agent.container}`);
      else if (repaired) console.log(`[rev4a] Credentials repaired after a token mismatch: ${agent.container}`);
    }
  }
}

async function repairTimedOutCredentials(container: string, affected: readonly CredentialAssignment[]): Promise<void> {
  try {
    // Only the affected switch-on, through the same delivery as the Switch: on success it
    // supersedes the other credential of that provider, so the agent ends with exactly the
    // one the user chose (a full re-apply would deliver both, in table order).
    let failed = false;
    let repaired = false;
    for (const a of affected) {
      if (LEGACY_GITHUB_DELIVERY_ERROR.test(a.lastError ?? '')) {
        const outcome = await repairLegacyGithubError(container, a.profileId);
        if (outcome === 'failed') failed = true;
        if (outcome === 'repaired') repaired = true;
      } else {
        const r = await enableAssignment(a.profileId, container, a.mode, {
          onlyIfEnabled: true,
          updateOnly: true,
          stillEligible: () => {
            const row = getAssignment(a.profileId, container);
            if (!row?.enabled || row.pendingRemoval) return false;
            // A same-provider removal still pending is the user's choice: never clear it by superseding.
            // (Failed or mismatched siblings keep the existing startup rules above.)
            const provider = getProfile(a.profileId)?.providerId;
            return !listLiveForAgent(container).some((o) => o.profileId !== a.profileId && o.pendingRemoval
              && getProfile(o.profileId)?.providerId === provider);
          },
        });
        if (r.status === 'error') failed = true;
        else if (!r.skipped) repaired = true;
      }
    }
    if (failed) console.warn(`[rev4a] Credentials re-apply after a timeout failed: ${container}`);
    else if (repaired) console.log(`[rev4a] Credentials re-applied after a timeout: ${container}`);
  } catch {
    // No exception text: it may originate from the vault or an agent command.
    console.warn(`[rev4a] Credentials re-apply after a timeout failed: ${container}`);
  }
}

/** True only when the container is known to be running (an unreadable answer counts as not running). */
async function agentIsRunning(name: string): Promise<boolean> {
  try {
    return !!(await listAgentRows({ fresh: true })).find((a) => a.container === name)?.running;
  } catch {
    return false;
  }
}

/** How long a start, restart or update waits for the Gateway before giving up on the re-apply. */
const REAPPLY_READY_TIMEOUT_MS = 10 * 60_000;

export const GATEWAY_NOT_READY_ERROR = 'Gateway not ready — credentials not re-applied';

/**
 * Re-apply an agent's credentials once its Gateway answers /startupz, waiting up to ten
 * minutes (a slow host, an emulated image). If it never gets ready the enabled assignments
 * carry `last_error` "Gateway not ready — credentials not re-applied", so the Credentials page
 * says so instead of the re-apply failing silently. Never throws.
 */
export async function reapplyWhenReady(container: string, timeoutMs = REAPPLY_READY_TIMEOUT_MS): Promise<void> {
  const name = safeName(container);
  if (!name) return;
  try {
    if (await waitForGatewayReady(name, timeoutMs)) {
      await reapplyAssignments(name);
      return;
    }
    // Nothing to say about an agent that was stopped while we waited: its start re-applies.
    if (!(await agentIsRunning(name))) return;
    let affected = false;
    for (const a of listLiveForAgent(name)) {
      if (!a.enabled) continue;
      affected = true;
      // Only the message: a row already delivered stays delivered (synced_at is kept).
      try { setAssignmentError(a.profileId, name, GATEWAY_NOT_READY_ERROR); } catch { /* logged below */ }
    }
    if (affected) console.warn(`[credentials] ${name}: ${GATEWAY_NOT_READY_ERROR}`);
  } catch (e) {
    console.warn(`[credentials] re-apply after start failed on ${name}:`, (e as Error).message);
  }
}

/**
 * Enable a credential on the given containers (every agent when none are given).
 * This is what the legacy sync route now means. The profile's status and audit entry are
 * written per container by {@link enableAssignment}. The route is always an explicit request,
 * so it delivers like the dashboard Switch: a GitHub token the agent already holds is
 * written again, never skipped.
 */
export async function syncProfileToAgents(
  profileId: string,
  providerId: string,
  containers?: string[],
): Promise<SyncResult[]> {
  if (!getProvider(providerId)) throw new Error(`Unknown provider: ${providerId}`);
  const targets = [...new Set(containers ?? await listAgentContainers())].map(safeName).filter(Boolean);
  return mapWithConcurrency(targets, AGENT_WRITE_CONCURRENCY, (c) => enableAssignment(profileId, c, undefined, { userRequested: true }));
}
