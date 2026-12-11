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
  /** A successful switch can carry a delivery note or a warning about leftover files. */
  warning?: string;
  /** Switch-off only: another credential of the same provider is delivered on the agent, so nothing was removed. */
  keptOther?: boolean;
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

// ── Exec helpers ───────────────────────────────────────────────────────────

/**
 * Run a shell snippet inside a container.
 *
 * Goes through the injected exec, which spawns docker with an argv array and no
 * host shell in between, so `script` reaches `sh -c` inside the container
 * verbatim. That matters: were the command assembled as one string for a host
 * shell, a `$(...)` or a backtick anywhere in it — including inside a secret
 * interpolated into it — would execute on the host, as the user running the
 * dashboard, before docker was ever invoked.
 *
 * Secrets must still never be interpolated into `script`. Pass them via `env` and
 * reference them as "$KEY": parameter expansion does not re-parse the value for
 * command substitution. Only the name reaches argv, as `docker exec -e KEY`;
 * docker forwards the value from its own environment, so it appears neither in
 * the host process table nor in any rejection built from that argv.
 */
async function containerExec(
  exec: NativeExec,
  script: string,
  timeoutMs = 30000,
  env?: Record<string, string>,
): Promise<void> {
  await exec.run(['sh', '-c', script], env, { timeoutMs });
}

/** Printed after the file, so its absence proves the read was cut short. */
const READ_COMPLETE = '\x04';

/**
 * Read a file from a container.
 *
 * Returns '' when the file is genuinely absent or empty, and null when the read
 * did not complete. Callers that write the file back MUST treat null as "do not
 * write": to the rewrite path an unfinished read is indistinguishable from an
 * empty file, and the branch that finds no block to edit would rewrite the whole file.
 *
 * A try/catch alone does not separate the two, which is the trap this function
 * was already caught in. `docker exec` exits 0 on the SIGTERM a timeout sends,
 * so a read killed halfway *resolves* with whatever it had printed — no
 * rejection to catch. `detect.ts` relies on that same behaviour deliberately for
 * its probe sentinel; here it has to be defended against, and by the same means:
 * a terminator written last. Present, the content is whole; absent, the process
 * died before the end and nothing may be concluded from what arrived.
 *
 * `;` rather than `|| true`: when the file really is missing `cat` fails, the
 * terminator is still printed, and the caller correctly gets '' — an agent from the
 * `custom` template starts without a TOOLS.md until OpenClaw writes one.
 */
async function containerRead(exec: NativeExec, path: string): Promise<string | null> {
  try {
    const raw = await exec.run(['sh', '-c', `cat ${path} 2>/dev/null; printf '\\4'`], undefined, {
      timeoutMs: 5000,
      maxBuffer: 512 * 1024,
    });
    if (!raw.endsWith(READ_COMPLETE)) return null;
    return raw.slice(0, -READ_COMPLETE.length);
  } catch {
    return null;
  }
}

function b64(s: string): string {
  return Buffer.from(s, 'utf-8').toString('base64');
}


// ── TOOLS.md integration block: removal only ─────────────────────────────
// Rev4a no longer writes this block; earlier releases did, and a successful switch-on
// removes the row they left for the provider (cleanLegacy below).

const MARKER_START = '<!-- REV4A:INTEGRATIONS:START -->';
const MARKER_END = '<!-- REV4A:INTEGRATIONS:END -->';
const TOOLS_MD_PATH = '/root/.openclaw/workspace/TOOLS.md';

interface IntegrationEntry {
  tool: string;
  status: string;
  note: string;
}

const PROVIDER_ENTRIES: Record<string, IntegrationEntry> = {
  'github-pat': {
    tool: 'gh',
    status: '✓ ready',
    note: 'GitHub CLI — `gh api`, `gh repo clone`, `gh pr create`, `gh issue list`',
  },
  vercel: {
    tool: 'vercel',
    status: '✓ ready',
    note: 'Vercel CLI — `vercel list`, `vercel deploy`, `vercel env pull`',
  },
  supabase: {
    tool: 'supabase',
    status: '✓ ready',
    note: 'Supabase CLI — `supabase login`, `supabase db push/pull`, `supabase functions deploy`, `supabase projects list`',
  },
  trello: {
    tool: 'trello',
    status: '✓ ready',
    note: 'Trello REST API — boards, lists, cards. See Authentication below',
  },
  notion: {
    tool: 'notion',
    status: '✓ ready',
    note: 'Notion REST API — pages, databases, blocks. See Authentication below',
  },
};

/**
 * How to authenticate, for the providers with no CLI to do it for them.
 *
 * These are kept out of the table on purpose. A table cell is one line, and
 * these instructions have several steps — open a file, read named fields,
 * assemble a request. The field-name mismatch is the reason they exist at all:
 * the file Rev4a writes calls it `apiKey`, and Trello's API expects `key`.
 *
 * Only the entries for providers actually synced to a container are emitted, so
 * an agent with only CLI-backed credentials carries none of this.
 */
const AUTH_NOTES: Record<string, string> = {
  trello: [
    '**Trello** — read `~/.config/trello/config.json`: it holds `apiKey` and `token`.',
    'Pass them as query parameters, where `apiKey` becomes `key`:',
    '`https://api.trello.com/1/members/me?key=<apiKey>&token=<token>`',
  ].join('\n'),
  notion: [
    '**Notion** — read `~/.config/notion/config.json`: it holds `token`.',
    'Send `Authorization: Bearer <token>` and `Notion-Version: 2026-03-11` on every request.',
  ].join('\n'),
};

function entryRow(entry: IntegrationEntry): string {
  return `| \`${entry.tool}\` | ${entry.status} | ${entry.note} |`;
}

function buildBlock(integrations: IntegrationEntry[]): string {
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

  const rows = integrations.map((e) => entryRow(e)).join('\n');
  // Emitted only for the providers present that need it; absent entirely when
  // every synced credential is CLI-backed.
  const notes = integrations.map((e) => AUTH_NOTES[e.tool]).filter(Boolean);
  const auth = notes.length ? `\n\n### Authentication\n\n${notes.join('\n\n')}` : '';
  return `${MARKER_START}
## Active Integrations

> Managed by Rev4a — do not edit this section manually. Last synced: ${ts}

| Tool | Status | Notes |
|---|---|---|
${rows}${auth}

${MARKER_END}`;
}

/**
 * Helper: extract rows as pure string lines from the block content (between markers).
 */
function extractRows(existing: string, si: number, ei: number): string[] {
  const between = existing.slice(si + MARKER_START.length, ei);
  const content = between.trim();
  return content.split('\n').filter((l) => l.trim().startsWith('|'));
}

/**
 * Helper: convert raw row strings back to IntegrationEntry for buildBlock.
 */
function rowsToEntries(rows: string[]): IntegrationEntry[] {
  return rows
    .map((r) => {
      const parts = r.split('|').map((s) => s.trim());
      const toolPart = parts[1] ?? '';
      const toolName = toolPart.replace(/^`|`$/g, '');
      return Object.values(PROVIDER_ENTRIES).find((e) => e.tool === toolName);
    })
    .filter(Boolean) as IntegrationEntry[];
}

/**
 * Write through a temporary file, then rename over the target.
 *
 * `> file` truncates before the first byte arrives, so an exec killed mid-write
 * leaves nothing behind — verified: a redirect interrupted after 1s left a 31
 * byte file at 0, while this form left it untouched. TOOLS.md carries the
 * agent's own instructions and is not regenerable, so the window matters here
 * even though it is small. `mv` on the same filesystem is atomic: the target is
 * either the old content or the new one, never a prefix of either.
 *
 * `lib/channelManager.ts` writes `openclaw.json` the same way.
 */
function writeAtomically(content: string, path: string): string {
  const tmp = `${path}.rev4a.tmp`;
  return `echo ${JSON.stringify(b64(content))} | base64 -d > ${tmp} && mv ${tmp} ${path}`;
}

/**
 * Remove a single provider's row from the TOOLS.md integration block inside an agent
 * container (docker exec only). Throws when TOOLS.md cannot be read, so a removal that did
 * not happen is never reported as done.
 */
async function removeProviderRow(exec: NativeExec, providerId: string): Promise<void> {
  const entry = PROVIDER_ENTRIES[providerId];
  if (!entry) return;

  const existing = await containerRead(exec, TOOLS_MD_PATH);
  // A failed read must not lead to a write (an unreadable file is not an empty one).
  if (existing === null) throw new Error('TOOLS.md could not be read');
  const si = existing.indexOf(MARKER_START);
  const ei = existing.indexOf(MARKER_END);
  if (si === -1 || ei === -1 || ei <= si) return; // No block to edit

  const rows = extractRows(existing, si, ei).filter((r) => !r.includes(`\`${entry.tool}\``));
  const entries = rowsToEntries(rows);
  const newBlock = entries.length ? buildBlock(entries) : '';
  const patched = existing.slice(0, si) + newBlock + existing.slice(ei + MARKER_END.length);
  await containerExec(exec, writeAtomically(patched, TOOLS_MD_PATH));
}

// ── Old-way artefacts (written by earlier releases) ──────────────────────

/**
 * Remove the files an earlier release wrote for one provider in one container, and its
 * TOOLS.md row. Never throws: returns what failed, as short messages, so the caller can say
 * the removal was only partial instead of reporting success.
 */
async function cleanLegacy(exec: NativeExec, providerId: string): Promise<string[]> {
  const warnings: string[] = [];

  const script: Record<string, string> = {
    'github-pat': 'rm -rf /root/.config/gh /root/.local/share/gh 2>/dev/null; exit 0',
    // No `vercel` entry: the CLI's own files ARE the native delivery now
    // (managed.ts). The removal happens in vercelDisable, only on switch-off —
    // removing them here would delete the files an enable just wrote.
    supabase: 'rm -f /root/.supabase/access-token 2>/dev/null; exit 0',
    trello: 'rm -rf /root/.config/trello',
    notion: 'rm -rf /root/.config/notion',
  };
  if (script[providerId]) {
    try { await containerExec(exec, script[providerId], 10000); }
    catch { warnings.push('the old CLI files could not be removed'); }
  }
  try { await removeProviderRow(exec, providerId); }
  catch { warnings.push('the TOOLS.md row could not be removed'); }
  return warnings;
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
async function applyEnable(exec: NativeExec, name: string, providerId: string, secret: Record<string, string>): Promise<string | undefined> {
  if (providerId === 'github-pat') {
    const token = (secret.token ?? '').trim();
    if (!token) throw new Error('Missing token in the stored credential');
    await runEnable(exec, providerId, secret); // switch the bundled github skill on
    await removeStoreEntries(exec, STALE_ENV_ENTRIES['github-pat']);
    await githubEnable(exec, token, name);
    return;
  }
  if (providerId === 'vercel') {
    const token = (secret.token ?? '').trim();
    if (!token) throw new Error('Missing token in the stored credential');
    await assertDeliverable(exec, providerId); // same version floor as every other provider
    const team = await discoverVercelTeam(token);
    await vercelEnable(exec, token, team);
    await removeStoreEntries(exec, STALE_ENV_ENTRIES.vercel);
    return;
  }
  if (providerId === 'mongodb') {
    // mongosh, the shared skill, the store entry and the skill entry, then a check that the
    // skill is really eligible (rolled back when it is not). See mongodb.ts.
    const { note, foreignVersion } = await enableMongodb(exec, secret, {
      ensureSkill: (name) => ensureRev4aSkill(name).then(() => undefined),
    });
    if (foreignVersion) console.log(`[credentials] ${name}: using the mongosh ${foreignVersion} not installed by Rev4a`);
    return note;
  }
  await runEnable(exec, providerId, secret);
  return undefined;
}

/** Remove one provider. Every step is attempted; returns the failures (empty = fully removed). */
async function applyDisable(exec: NativeExec, providerId: string, values: readonly string[]): Promise<string[]> {
  if (providerId !== 'github-pat' && providerId !== 'vercel') return runDisable(exec, providerId, values);
  const errors: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try { await fn(); } catch (e) { errors.push(redact(`${what}: ${(e as Error).message}`, values)); }
  };
  if (providerId === 'github-pat') {
    await attempt('remove the GitHub identity', () => githubDisable(exec));
    errors.push(...await runDisable(exec, providerId, values));
  } else {
    await attempt('remove the Vercel config', () => vercelDisable(exec));
  }
  await attempt('remove the leftover environment entries', () => removeStoreEntries(exec, STALE_ENV_ENTRIES[providerId]));
  return errors;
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
 * config, the GitHub identity, or the Vercel CLI files). Only once that worked are the files
 * and the TOOLS.md row an earlier release wrote for this provider removed, so an agent whose
 * delivery fails keeps what it had. Never throws.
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
    });
  });
}

/** Deliver and record a switch-on under the agent's config lock. */
async function deliverEnabledAssignment(
  name: string,
  profileId: string,
  providerId: string,
  mode: AssignmentMode,
  opts: { retryingLegacyGithubError?: boolean; updateOnly?: boolean } = {},
): Promise<SyncResult> {
  const exec = execFor(name);
  let note: string | undefined;
  let values: string[] = [];
  try {
    const secret = getSecret(profileId);
    values = stringValues(secret);
    note = await applyEnable(exec, name, providerId, secret);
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
  // Migration: only this provider, only this agent. Idempotent.
  const warnings = await cleanLegacy(exec, providerId);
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
  const warning = warnings.length
    ? `${note ? `${note}. Also: ` : 'Switched on, but '}${warnings.join(' and ')}`
    : note;
  return warning
    ? { container: name, status: 'ok', warning }
    : { container: name, status: 'ok' };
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
      const label = sibling.label ? `“${sibling.label}”` : 'another credential of this service';
      return { container: name, status: 'ok', keptOther: true, warning: `${label} is recorded as delivered to this agent, so nothing was removed; only Rev4a’s setting was cleared` };
    }
    if (existing && !needsNativeRemoval(existing) && !opts.held) return { container: name, status: 'ok' };

    const exec = execFor(name);
    let errors: string[] = [];
    if (existing || opts.held) {
      try {
        errors = await applyDisable(exec, profile.providerId, secretValues(profileId));
      } catch (e) {
        errors = [redact((e as Error).message, secretValues(profileId))];
      }
    }
    const warnings = await cleanLegacy(exec, profile.providerId);

    const removalState = removalRecordState(existing, opts.held === true, errors);
    if (removalState) {
      try {
        recordAssignment(profileId, name, removalState);
      } catch { /* keep the result */ }
    }
    if (errors.length) return { container: name, status: 'error', error: `Removal failed: ${errors.join('; ')}` };
    try { markDesynced(profileId); } catch { /* keep the result */ }
    return warnings.length
      ? { container: name, status: 'ok', warning: `Switched off, but ${warnings.join(' and ')}` }
      : { container: name, status: 'ok' };
  });
}

/** Retry a pending removal under the agent's config lock. Returns whether it cleared. */
async function retryPendingRemoval(name: string, profileId: string, providerId: string): Promise<boolean> {
  let errors: string[] = [];
  if (!findDeliveredSibling(name, profileId, providerId)) {
    const exec = execFor(name);
    errors = await applyDisable(exec, providerId, secretValues(profileId));
    if (!errors.length) await cleanLegacy(exec, providerId);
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
 * written per container by {@link enableAssignment}.
 */
export async function syncProfileToAgents(
  profileId: string,
  providerId: string,
  containers?: string[],
): Promise<SyncResult[]> {
  if (!getProvider(providerId)) throw new Error(`Unknown provider: ${providerId}`);
  const targets = [...new Set(containers ?? await listAgentContainers())].map(safeName).filter(Boolean);
  return mapWithConcurrency(targets, AGENT_WRITE_CONCURRENCY, (c) => enableAssignment(profileId, c));
}
