/**
 * Agent Gateway Sync
 *
 * Syncs the models.providers.rev4a config block to all agent containers
 * without touching model references (primary/fallback).
 *
 * Import and call:
 *   await syncAllAgents()    — sync all containers with AGENT_ID label
 *
 * A single-container `syncAgent()` used to be exported too. Nothing called it —
 * the create route asks for the block with `rev4aProviderBlock()` and puts it in its
 * own write of openclaw.json — so it was removed.
 */
import { execFile } from 'child_process';
import { removeCopiedRev4aProfilesLocked } from '@/lib/agent-rev4a-profile';
import { setAsideLegacyAuthFile } from '@/lib/agent-legacy-auth';
import { promisify } from 'util';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { dockerExec, dockerExecWithInput, mapWithConcurrency } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readProviderKeys } from './provider/keys';
import { bundledCatalogueStatus, loadOfferedModels, type ModelConfigEntry } from '@/lib/model-catalogue';
import { singleFileFromTar } from '@/lib/container-file';
import { ContainerConfigError, writeContainerFileAtomicAsync } from '@/lib/container-file-write';
import { detectProviderGatewayUrl } from '@/lib/docker-utils';
import { isKnownVersion, modelInputFor, parseOpenClawVersion } from '@/lib/agent-versions';
import { activeUpdateAgentIds, isUpdateActive } from '@/lib/agent-update-state';
import { activeRecreateAgentIds, isRecreateActive } from '@/lib/agent-recreate-state';
import { activeRestoreAgentIds, isRestoreActive } from '@/lib/agent-restore-state';
import { activeEditAgentIds, isEditActive } from '@/lib/agent-edit-state';
import { isLoginActive } from '@/lib/subscription-login';
import { isColdBackupClaimed, isColdBackupRunning } from '@/lib/cold-backup';
import { getAgentDisplayNames } from '@/lib/agent-names';
import { priceAt, type ModelCost } from '@/lib/model-pricing';
import { AGENT_HEADER } from '@/lib/proxy-usage';
import { deriveAgentProxyToken } from '@/lib/agent-proxy-token';
import { configErrorSummary } from '@/lib/redact-secret';
import { configHasValues } from '@/lib/config-values';

const PROVIDER_GATEWAY_BASE_URL = detectProviderGatewayUrl();
const execFileAsync = promisify(execFile);
const FORCE_KILL_GRACE_MS = 5_000;

type DockerCliOptions = { timeout: number; maxBuffer?: number };
type DockerCliError = { code?: string | number | null; stderr?: string | Buffer; killed?: boolean };

function runDockerCli(args: string[], options: DockerCliOptions & { encoding: 'buffer' }): Promise<Buffer>;
function runDockerCli(args: string[], options: DockerCliOptions): Promise<string>;
async function runDockerCli(
  args: string[],
  options: DockerCliOptions & { encoding?: 'buffer' },
): Promise<string | Buffer> {
  const pending = execFileAsync('docker', args, { encoding: 'utf-8', ...options });
  const { child } = pending;
  // Keep waiting for the client to exit before proceeding, especially for writes.
  const forceKill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, options.timeout + FORCE_KILL_GRACE_MS);
  forceKill.unref?.();
  try {
    const { stdout, stderr } = await pending;
    // A client that handles SIGTERM can exit 0 with empty or partial output.
    if (child.killed) throw { killed: true, stderr };
    return stdout;
  } catch (e) {
    const err = e as DockerCliError;
    if ((child.killed || err.killed) && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw Object.assign(new Error('Docker command timed out'), { code: 'ETIMEDOUT', stderr: err.stderr });
    }
    throw e;
  } finally {
    clearTimeout(forceKill);
  }
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Convert internal modality string (e.g. "text+image+file->text") to
 * OpenClaw `input` array. Filters out values not in the allowed set
 * (text | image | video | audio).
 */
/**
 * Model `input` values an agent's OpenClaw version accepts. The list is per version
 * (lib/agent-versions.json): a value the running Gateway does not know invalidates the
 * whole generated catalogue ("model catalog load issue"), and the accepted set grows
 * between releases.
 */
function modalityToInput(modality: string, version?: string | null): string[] {
  const allowed = new Set(modelInputFor(version));
  const arrowIdx = modality.indexOf('->');
  const left = arrowIdx >= 0 ? modality.slice(0, arrowIdx) : modality;
  return left.split('+').map((s) => s.trim()).filter((s) => allowed.has(s));
}

/** Where the image entrypoint records the version an agent last started on. */
const LAST_VERSION_PATH = '/root/.openclaw/.last-version';

/**
 * The OpenClaw version a container runs, for its model `input` list. Best-effort:
 * the image tag when it names a version, else the `.last-version` file the
 * entrypoint writes (through `docker exec` when running, `docker cp` when stopped).
 * Null when no known version can be resolved. The caller uses the model inputs
 * common to all known versions.
 */
async function containerVersion(name: string): Promise<string | null> {
  try {
    const stdout = await runDockerCli(['inspect', '--format', '{{.Config.Image}}', name], { timeout: 5000 });
    const fromTag = parseOpenClawVersion(stdout.trim());
    if (fromTag && isKnownVersion(fromTag)) return fromTag;
  } catch { /* no such container or no image: fall through */ }
  try {
    const raw = await dockerExec(name, ['cat', LAST_VERSION_PATH], {
      timeoutMs: 5000, maxBuffer: 64 * 1024, rejectOnHostTimeout: true,
    });
    const running = parseOpenClawVersion(raw);
    if (running && isKnownVersion(running)) return running;
  } catch { /* not running or no file: try the stopped path */ }
  try {
    const stdout = await runDockerCli(['cp', `${name}:${LAST_VERSION_PATH}`, '-'], {
      timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'buffer',
    });
    const file = singleFileFromTar(stdout);
    const stopped = parseOpenClawVersion(file.body.toString('utf-8'));
    if (stopped && isKnownVersion(stopped)) return stopped;
  } catch { /* nothing to read */ }
  return null;
}

/** One model of the `rev4a` block, as OpenClaw's `models.providers.*.models[]` takes it. */
export interface Rev4aModelEntry { id: string; name: string; input?: string[]; cost?: ModelCost }

/**
 * `cost` is what makes OpenClaw price every call itself (per call, session and day, the
 * cache split out): the rates in force now, from model-pricing.json. A model without a
 * price gets none, and OpenClaw counts its calls as "missing cost" instead of $0. A
 * vendor priced by time of day is re-synced at each change of rate
 * (lib/price-schedule-sync.ts); OpenClaw keeps the cost it recorded at call time.
 */
function getActiveRev4aModels(version?: string | null): Rev4aModelEntry[] {
  const now = new Date();
  return loadOfferedModels()
    .map((m) => {
      const entry: Rev4aModelEntry = { id: m.id, name: m.name };
      if (m.modality) entry.input = modalityToInput(m.modality, version);
      const cost = priceAt(m.id, now);
      if (cost) entry.cost = cost;
      return entry;
    });
}

/** A readable cause from Docker container discovery, which does not read agent files. */
function dockerDiscoveryError(e: unknown): string {
  const err = e as DockerCliError;
  const firstLine = err.stderr?.toString().trim().split(/\r\n?|\n/, 1)[0].replace(/\t/g, ' ');
  if (firstLine) return firstLine;
  if (err.code === 'ETIMEDOUT') return 'Docker command timed out';
  if (err.code === 'ENOENT') return 'Docker CLI not found';
  return err.code == null ? 'Docker command failed' : String(err.code);
}

/** A container carrying an AGENT_ID label, and whether it is running. */
interface AgentContainer { name: string; running: boolean; agentId: string }

/**
 * AGENT_IDs whose volume is being archived by a cold backup (lib/cold-backup.ts). Their
 * config must not change while tar reads the volume; the next sync catches them up.
 */
async function agentsUnderBackup(): Promise<Set<string>> {
  try {
    const stdout = await runDockerCli(
      ['ps', '--filter', 'label=rev4a.backup.agent', '--format', '{{.Label "rev4a.backup.agent"}}'],
      { timeout: 5000 },
    );
    const raw = stdout.trim();
    return new Set(raw ? raw.split('\n').map((s) => s.trim()).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

/**
 * Every container carrying an AGENT_ID label, running or stopped.
 *
 * Throws when Docker cannot be asked. It used to catch that and return `[]`,
 * which made "the Docker daemon is not running" indistinguishable from "there are
 * no agents": a model toggle made while Docker was stopped synced to nobody and
 * still reported success. An empty list now means only the second.
 *
 * Stopped agents are included on purpose. This used to run `docker ps` without
 * `-a`, so a catalogue change made while an agent was stopped skipped it, and
 * starting it later brought back the old catalogue until someone ran Sync All.
 */
async function getAgentContainers(): Promise<AgentContainer[]> {
  let raw: string;
  try {
    const stdout = await runDockerCli(
      ['ps', '-a', '--filter', 'label=AGENT_ID', '--format', '{{.Names}}\t{{.State}}\t{{.Label "AGENT_ID"}}'],
      { timeout: 5000, maxBuffer: 64 * 1024 },
    );
    raw = stdout.trim();
  } catch (e) {
    throw new Error(dockerDiscoveryError(e));
  }
  if (!raw) return [];
  return raw.split('\n')
    .map((line) => {
      const [name, state, agentId] = line.split('\t');
      return { name: (name ?? '').trim(), running: (state ?? '').trim() === 'running', agentId: (agentId ?? '').trim() };
    })
    .filter((c) => c.name);
}

/**
 * Why Docker cannot be asked right now, or undefined when it can.
 *
 * For callers that must decide *before* committing a change whether its sync can
 * happen at all. A model toggle made while Docker was unreachable used to be saved
 * and then reach no container, leaving the Gateway's checkboxes out of step with
 * what the agents hold; checking first lets it be refused cleanly instead.
 */
export async function dockerUnreachableReason(): Promise<string | undefined> {
  try {
    await getAgentContainers();
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}


/** True for a parseable, non-empty JSON object (the only shape an intact openclaw.json has). */
function isJsonObject(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf-8'));
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

async function readCopiedConfig(target: string, maxBuffer = 1024 * 1024): Promise<{ body: Buffer; mode: number }> {
  const stdout = await runDockerCli(['cp', target, '-'], {
    timeout: 8000, maxBuffer, encoding: 'buffer',
  });
  return singleFileFromTar(stdout);
}

/**
 * Read and parse a container's JSON config, running or stopped.
 *
 * Throws on any failure. It used to return `{}`, and the caller wrote that back
 * with only the provider block added — so a single timed-out read replaced an
 * agent's whole config (agents, gateway, channels) with `{ models: { providers:
 * { rev4a } } }`. An empty object is refused for the same reason. Also returns
 * the original bytes and mode so a failed stopped-container write can be restored.
 */
async function readContainerJson(container: AgentContainer, remotePath: string): Promise<{ config: Record<string, unknown>; raw: Buffer; mode: number }> {
  let raw: Buffer;
  let mode = 0o600;
  if (container.running) {
    raw = Buffer.from(await dockerExec(container.name, ['cat', remotePath], {
      timeoutMs: 8000, maxBuffer: 512 * 1024, rejectOnHostTimeout: true,
    }));
  } else {
    const file = await readCopiedConfig(`${container.name}:${remotePath}`);
    raw = file.body;
    mode = file.mode;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf-8'));
  } catch {
    // Not the parser's message: V8 quotes a slice of the input, this file holds
    // tokens, and the error ends up in the sync summary shown in the browser.
    throw new ContainerConfigError(`${remotePath} is not valid JSON; refusing to overwrite it`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new ContainerConfigError(`${remotePath} is empty or not a JSON object; refusing to overwrite it`);
  }
  return { config: parsed as Record<string, unknown>, raw, mode };
}

/**
 * Write a container's JSON config, running or stopped.
 *
 * Running: atomically replace the file through `docker exec` for hot reload.
 * Stopped: stage with the original mode, copy to the volume and verify the bytes.
 */
async function writeContainerJson(
  container: AgentContainer,
  remotePath: string,
  { config, raw, mode }: Awaited<ReturnType<typeof readContainerJson>>,
): Promise<void> {
  const jsonStr = JSON.stringify(config, null, 2);
  if (container.running) {
    await writeContainerFileAtomicAsync(container.name, remotePath, jsonStr, { timeoutMs: 10000 });
    return;
  }
  const target = `${container.name}:${remotePath}`;
  const bytes = Buffer.from(jsonStr, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-sync-'));
  const staged = path.join(dir, path.basename(remotePath));
  const stage = (file: string, body: Buffer) => {
    fs.writeFileSync(file, body, { mode: 0o600 });
    fs.chmodSync(file, mode);
  };
  const copy = (file: string) => runDockerCli(['cp', file, target], { timeout: 10000 });
  // The file as it is now, or null when it cannot be read back (timeout, container gone).
  const current = async (): Promise<Buffer | null> => {
    try {
      // Allow for both the new catalogue's size and the tar envelope.
      const { body } = await readCopiedConfig(target, Math.max(1024 * 1024, bytes.length, raw.length) + 64 * 1024);
      return body;
    } catch {
      return null;
    }
  };
  try {
    stage(staged, bytes);
    try {
      await copy(staged);
    } catch {
      // A failed copy can still have modified the target: the read-back below decides.
    }
    const after = await current();
    if (after?.equals(bytes)) return;
    // Restore only a file this write is known to have damaged. A copy that failed before touching
    // the file leaves the original in place, and an unreadable file gives no proof of damage: a
    // second, non-atomic copy in either case could tear a file that was intact (BUG-44).
    if (after === null) throw new ContainerConfigError(`${remotePath} could not be read back after the write; nothing restored`);
    if (after.equals(raw)) throw new ContainerConfigError(`${remotePath} write did not apply; the previous file is unchanged`);
    // A complete JSON object that is neither version is not damage: the agent was started during the
    // sync and OpenClaw rewrote its config. Restoring the old bytes would discard that newer file.
    if (isJsonObject(after)) throw new ContainerConfigError(`${remotePath} changed during the write; left as it is, run Sync All Agents again`);

    try {
      const previous = `${staged}.previous`;
      stage(previous, raw);
      await copy(previous);
    } catch {
      // Read back even if the restore command failed: the old bytes may be in place.
    }
    const result = (await current())?.equals(raw) ? 'restored the previous file' : 'restore failed';
    throw new ContainerConfigError(`${remotePath} read-back after write did not match; ${result}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


/* ------------------------------------------------------------------ */
/*  Sync functions                                                     */
/* ------------------------------------------------------------------ */

/**
 * Build the models.providers.rev4a config object from local state.
 * Shared between the create route and syncAllAgents — single source of truth
 * for the provider block injected into every agent container.
 */
export interface Rev4aProviderConfig {
  baseUrl: string;
  apiKey: string;
  /**
   * 'api-key': the key above wins over a stored auth profile. OpenClaw's Doctor copies a plain
   * provider key into auth profile `rev4a:default` (every supported release), and a stored profile
   * is otherwise tried first, so a rotated key or a restore onto another agent would keep sending
   * the copy. Accepted by every supported release (2026.9.3 to 2026.12.3) and by 2026.12.10.
   */
  auth: 'api-key';
  api: string;
  /** Compatibility identity header for older Rev4a readers; token identity takes precedence. */
  headers: Record<string, string>;
  models: Rev4aModelEntry[];
}

/**
 * `agentId` binds the API credential to the container's identity. Without one the generic
 * block keeps the shared key and no header (legacy, metered as 'unknown').
 */
export function buildRev4aProviderConfig(version?: string | null, agentId?: string | null): Rev4aProviderConfig {
  const providerKeys = readProviderKeys();
  const rev4aApiKey = providerKeys['rev4a'] || '';
  const activeModels = getActiveRev4aModels(version);
  return {
    baseUrl: PROVIDER_GATEWAY_BASE_URL,
    apiKey: agentId == null ? rev4aApiKey : deriveAgentProxyToken(rev4aApiKey, agentId),
    auth: 'api-key',
    api: 'openai-completions',
    headers: agentId ? { [AGENT_HEADER]: agentId } : {},
    models: activeModels,
  };
}

/**
 * The AGENT_ID label used for the token and compatibility header; the container name
 * only when there is no label (or Docker cannot say).
 */
async function containerAgentId(name: string): Promise<string> {
  try {
    const stdout = await runDockerCli(['inspect', '--format', '{{index .Config.Labels "AGENT_ID"}}', name], { timeout: 5000 });
    const label = stdout.trim();
    if (label && label !== '<no value>') return label;
  } catch { /* fall back to the name */ }
  return name;
}

/**
 * The `models.providers.rev4a` block for one container, with its OpenClaw version. Null without a
 * Gateway key (a subscription-only install): there is no block to write, and the derived per-agent
 * key cannot be made.
 *
 * Throws instead of building when the catalogue could not be read: an unreadable
 * catalogue is not an empty one, and patching it in would strip every model from
 * the agent. `syncAllAgents()` refuses for the same reason.
 *
 * Call it inside the config lock hold that writes the block: built earlier, it could replace a
 * newer key or catalogue that a fleet sync wrote while the caller waited for the lock.
 */
export async function rev4aProviderBlock(
  container: string,
): Promise<{ rev4a: Rev4aProviderConfig; version: string | null } | null> {
  // Read the catalogue, then check: the status reports the LAST read, and in a module instance
  // that has not read it yet it still says 'ok' (BUG-46). Read before the Docker lookups below,
  // so an unreadable catalogue is refused at once instead of after their timeouts.
  loadOfferedModels();
  const unreadable = () => new Error('models.config.json could not be read; models.providers.rev4a left unchanged');
  if (bundledCatalogueStatus() === 'unavailable') throw unreadable();
  if (!readProviderKeys()['rev4a']) return null;
  // The agent's own version: an older release rejects `input` values it does not know.
  const version = await containerVersion(container);
  const agentId = await containerAgentId(container);
  const rev4a = buildRev4aProviderConfig(version, agentId);
  // The build reads the catalogue again; check that read too.
  if (bundledCatalogueStatus() === 'unavailable') throw unreadable();
  return { rev4a, version };
}

/**
 * A patch that timed out can still land some seconds later: the CLI hands it to the Gateway, which
 * finishes it after the CLI has been killed (seen on a loaded host).
 */
const LANDED_RECHECK_MS = 2_000;
const LANDED_READS = 5;

/** Whether openclaw.json carries `patch`. The caller holds the agent's config lock; an unreadable file is a no. */
async function configPatchLandedLocked(container: string, patch: object): Promise<boolean> {
  const sent: unknown = JSON.parse(JSON.stringify(patch)); // as it went in: without undefined fields
  for (let attempt = 0; attempt < LANDED_READS; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, LANDED_RECHECK_MS));
    try {
      const raw = await dockerExec(container, ['cat', '/root/.openclaw/openclaw.json'], {
        timeoutMs: 15_000, rejectOnHostTimeout: true,
      });
      if (configHasValues(JSON.parse(raw), sent)) return true;
    } catch { /* unreadable: not known to have landed */ }
  }
  return false;
}

/**
 * Write `models.providers.rev4a` into one running container; see {@link rev4aProviderBlock} for
 * when there is nothing to write or it refuses.
 *
 * Async, and queued behind every other writer of this agent's openclaw.json
 * (lib/agent-config-lock.ts): `config patch` is a read-modify-write of the file.
 *
 * No gateway restart: `config patch` reports "Change will apply without restarting
 * the gateway" for a models-only patch, and the Gateway watches openclaw.json with
 * gateway.reload defaulting to hybrid.
 */
export async function patchRev4aProvider(container: string): Promise<void> {
  await withAgentConfigLock(container, async () => {
    const block = await rev4aProviderBlock(container);
    if (!block) return;
    const patch = { models: { providers: { rev4a: block.rev4a } } };
    // Through dockerExecWithInput: the patch goes in on stdin, and the in-container timeout
    // wrapper kills `config patch` at its deadline, so a slow patch cannot keep writing after
    // the lock has moved on to the next writer.
    try {
      await dockerExecWithInput(container, gatewayCliArgv(['config', 'patch', '--stdin']), JSON.stringify(patch), { timeoutMs: 15000 });
    } catch (e) {
      // On a busy host the CLI can time out after its write: only a block that is not there is a failure.
      const landed = configErrorSummary(e) === 'Error (timed out)' && await configPatchLandedLocked(container, patch);
      if (!landed) throw new Error(String((e as Error).message || e).split('\n')[0]);
    }
    globalThis.__rev4aInvalidateAgentRead?.('model-config', container);
    // `auth: 'api-key'` already makes the key just written win; also drop the stale copy
    // OpenClaw's Doctor may keep in an auth profile (logged, never fatal).
    await removeCopiedRev4aProfilesLocked(container, block.version);
  });
}

/** What a sync did, container by container. */
export interface SyncOutcome {
  /**
   * True only when every agent container received the catalogue. Zero agents is
   * ok — there is nothing to sync, which is the normal state on first run.
   */
  ok: boolean;
  /** Models written into each container. */
  activeModels: number;
  /** Agent containers found. */
  total: number;
  synced: string[];
  /** Of `synced`, the ones not running (stopped, paused, created): written with `docker cp`. Applied when started, or resumed. */
  stopped: string[];
  failed: { container: string; error: string }[];
  /** Docker could not list containers at all, so nothing was attempted. */
  dockerError?: string;
  /** The catalogue block could not be built, so nothing was attempted. */
  configError?: string;
  /** One line for a person. Built here so every caller says the same thing. */
  summary: string;
}

/** ", 2 of them not running" — those apply the change later, which is worth saying. */
function stoppedNote(outcome: SyncOutcome): string {
  return outcome.stopped.length ? `, ${outcome.stopped.length} of them not running` : '';
}

const AGENT_OPERATION_RUNNING = 'an update or recreate of this agent is running; it applies Rev4a config itself when it ends';
const AGENT_WAITING_FOR_SYNC = 'an edit, restore or subscription sign-in of this agent is running; Rev4a syncs it again when that ends';
const AGENT_BACKUP_RUNNING = 'a cold backup of this agent is running, or Docker could not tell whether it ended; sync again once it finishes';

/**
 * An update or recreate replaces the container and writes the Rev4a provider block itself when it
 * ends: the sync skips that agent. An edit writes the block only when the agent is on, and a restore writes the block only
 * once the restored Gateway is ready; a subscription sign-in runs OpenClaw's own CLI, which rewrites openclaw.json outside
 * the per-agent config lock: the sync skips those agents too and runs again once they end
 * (`syncWhenFree`). A power action or a limit change does not write openclaw.json and is not skipped.
 */
function selfApplyingJob(agentId: string): boolean {
  return isUpdateActive(agentId) || isRecreateActive(agentId);
}

/** A running Claude sign-in is registered by lib/subscription-claude.ts on globalThis (as in lib/agent-busy.ts). */
function claudeLoginActive(agentId: string): boolean {
  const hook = (globalThis as unknown as { __rev4aClaudeLoginActive?: (id: string) => boolean }).__rev4aClaudeLoginActive;
  return typeof hook === 'function' ? hook(agentId) : false;
}

function waitsForSync(agentId: string): boolean {
  try {
    return isEditActive(agentId) || isRestoreActive(agentId) || isLoginActive(agentId) || claudeLoginActive(agentId);
  } catch {
    return true;
  }
}

const SYNC_RETRY_POLL_MS = 15_000;
// A sign-in ends within about 17 minutes; a restore can run longer. Past this, Sync All is needed.
const SYNC_RETRY_MAX_MS = 2 * 60 * 60_000;

interface SyncRetryState {
  /** agent id -> when the sync first skipped it */
  agents: Map<string, number>;
  timer?: ReturnType<typeof setInterval>;
}

const syncRetry = (): SyncRetryState => {
  const g = globalThis as unknown as { __rev4aSyncWhenFree?: SyncRetryState };
  return (g.__rev4aSyncWhenFree ??= { agents: new Map() });
};

/** Run one fleet sync once a skipped edit, restore or sign-in ends, checked every 15 s. */
function syncWhenFree(agentId: string): void {
  const retry = syncRetry();
  if (!retry.agents.has(agentId)) retry.agents.set(agentId, Date.now());
  if (retry.timer) return;
  retry.timer = setInterval(() => {
    const now = Date.now();
    let due = false;
    for (const [id, since] of retry.agents) {
      if (!waitsForSync(id)) {
        retry.agents.delete(id);
        due = true;
      } else if (now - since > SYNC_RETRY_MAX_MS) {
        retry.agents.delete(id);
        console.warn(`[rev4a] Provider sync for ${id} stopped waiting after 2 hours; run Sync All Agents once its edit, restore or sign-in ends`);
      }
    }
    if (retry.agents.size === 0 && retry.timer) {
      clearInterval(retry.timer);
      retry.timer = undefined;
    }
    if (due) void syncAllAgents().catch(() => { /* reported by the next sync */ });
  }, SYNC_RETRY_POLL_MS);
  (retry.timer as { unref?: () => void }).unref?.();
}

function queueActiveEdits(): void {
  try {
    for (const agentId of activeEditAgentIds()) syncWhenFree(agentId);
  } catch { /* no operation state readable: nothing to queue on that account */ }
}

function assertAgentAvailable(agentId: string, underBackup: boolean): void {
  if (selfApplyingJob(agentId)) {
    throw new ContainerConfigError(AGENT_OPERATION_RUNNING);
  }
  if (waitsForSync(agentId)) {
    syncWhenFree(agentId);
    throw new ContainerConfigError(AGENT_WAITING_FOR_SYNC);
  }
  if (underBackup || isColdBackupClaimed(agentId)) {
    throw new ContainerConfigError(AGENT_BACKUP_RUNNING);
  }
}

function hasColdBackup(agentId: string): Promise<boolean> {
  return isColdBackupRunning(agentId).catch(() => true);
}

interface FleetSyncState {
  active?: Promise<SyncOutcome>;
  queued?: Promise<SyncOutcome>;
}

// Instrumentation and the Gateway routes can be bundled separately by Next.
const g = globalThis as typeof globalThis & { __rev4aFleetSync?: FleetSyncState };
const fleetSync = (g.__rev4aFleetSync ??= {});

function startFleetSync(): Promise<SyncOutcome> {
  const active = runFleetSync().finally(() => {
    if (!fleetSync.queued) fleetSync.active = undefined;
  });
  fleetSync.active = active;
  return active;
}

function startQueuedSync(): Promise<SyncOutcome> {
  fleetSync.queued = undefined;
  return startFleetSync();
}

/**
 * Run one fleet sync at a time. Calls made during a run share the next run,
 * which starts after their changes have been saved, even if the current run fails.
 */
export function syncAllAgents(): Promise<SyncOutcome> {
  if (!fleetSync.active) return startFleetSync();
  return (fleetSync.queued ??= fleetSync.active.then(startQueuedSync, startQueuedSync));
}

/**
 * Push the offered catalogue into every agent container, and say exactly what
 * happened.
 *
 * Returns an outcome instead of throwing: callers run this *after* committing a
 * change — a key saved, a model toggled — and a failed propagation must not be
 * reported as a failed save, because the save stands. The old signature returned
 * loose strings that no caller inspected, so a sync that reached no container
 * surfaced as success.
 */
async function runFleetSync(): Promise<SyncOutcome> {
  const rev4aProviderConfig = buildRev4aProviderConfig();
  const outcome: SyncOutcome = {
    ok: false,
    activeModels: rev4aProviderConfig.models.length,
    total: 0,
    synced: [],
    stopped: [],
    failed: [],
    summary: '',
  };

  if (!rev4aProviderConfig.apiKey) {
    try {
      if ((await getAgentContainers()).length === 0) {
        outcome.ok = true;
        outcome.summary = 'No agent containers to sync.';
        return outcome;
      }
    } catch {
      // Docker being unreachable cannot prove there are no agents: keep reporting
      // the missing key below, rather than replacing it with a Docker error.
    }
    outcome.configError = 'Gateway key not found in provider-keys.json (add a "rev4a" entry)';
    outcome.summary = `Not applied to any agent: ${outcome.configError}.`;
    return outcome;
  }

  // A catalogue that could not be read is not an empty catalogue: pushing it would
  // strip every model from every agent.
  if (bundledCatalogueStatus() === 'unavailable') {
    outcome.configError = 'models.config.json could not be read, so there is no catalogue to push';
    outcome.summary = `Not applied to any agent: ${outcome.configError}.`;
    return outcome;
  }

  // Capture job state before yielding to Docker, while startup recoveries have yet
  // to clear interrupted jobs. Any active job can replace the container or config.
  let busyAgents = new Set<string>();
  let waitingAgents = new Set<string>();
  try {
    busyAgents = new Set([
      ...activeUpdateAgentIds(),
      ...activeRecreateAgentIds(),
    ]);
    waitingAgents = new Set([...activeRestoreAgentIds(), ...activeEditAgentIds()]);
  } catch {
    // No operation state readable: nothing to skip on that account.
  }
  // An edit removes its container before the new one exists, so the list below can miss the agent:
  // queue the edits by id, now and once more for one that started while Docker answered.
  queueActiveEdits();
  let containers: AgentContainer[];
  try {
    containers = await getAgentContainers();
  } catch (e) {
    outcome.dockerError = (e as Error).message;
    outcome.summary = `Not applied to any agent: Docker is unreachable (${outcome.dockerError}).`;
    return outcome;
  }

  outcome.total = containers.length;
  queueActiveEdits();
  const underBackup = await agentsUnderBackup();
  const errors = await mapWithConcurrency(containers, 3, async (container) => {
    const agentId = container.agentId || container.name;
    if (busyAgents.has(agentId)) return AGENT_OPERATION_RUNNING;
    if (waitingAgents.has(agentId)) {
      syncWhenFree(agentId);
      return AGENT_WAITING_FOR_SYNC;
    }
    if (underBackup.has(agentId)) return AGENT_BACKUP_RUNNING;
    try {
      // Per agent: the `input` list follows the version that agent runs, so an agent on
      // an older supported release never receives a modality value it would reject.
      // Read + rewrite of the whole file: one hold of the agent's config lock around both.
      await withAgentConfigLock(container.name, async () => {
        assertAgentAvailable(agentId, false);
        const version = await containerVersion(container.name);
        await syncContainer(container, agentId, buildRev4aProviderConfig(version, agentId), version);
      });
      return undefined;
    } catch (e: unknown) {
      return e instanceof ContainerConfigError && !('stderr' in e) ? e.message : configErrorSummary(e);
    }
  });
  containers.forEach((container, index) => {
    const error = errors[index];
    if (error === undefined) {
      outcome.synced.push(container.name);
      if (!container.running) outcome.stopped.push(container.name);
    } else {
      outcome.failed.push({ container: container.name, error });
    }
  });

  outcome.ok = outcome.failed.length === 0;
  if (outcome.total === 0) {
    outcome.summary = 'No agent containers to sync.';
  } else if (outcome.ok) {
    outcome.summary = `Synced ${outcome.synced.length} of ${outcome.total} agent(s)${stoppedNote(outcome)}.`;
  } else {
    // The agent's display name first, the container in parentheses; a failed lookup keeps the container name.
    const display = await getAgentDisplayNames(outcome.failed.map((f) => f.container)).catch(() => new Map<string, string>());
    const names = outcome.failed.map((f) => {
      const n = display.get(f.container);
      return `${n && n !== f.container ? `${n} (${f.container})` : f.container} (${f.error})`;
    }).join(', ');
    outcome.summary = `Synced ${outcome.synced.length} of ${outcome.total} agent(s)${stoppedNote(outcome)}. Not applied to: ${names}.`;
  }
  return outcome;
}

/**
 * Internal: write models.providers.rev4a into one container's openclaw.json.
 */
async function syncContainer(
  container: AgentContainer,
  agentId: string,
  rev4aProviderConfig: Rev4aProviderConfig,
  version: string | null,
): Promise<void> {
  const remotePath = '/root/.openclaw/openclaw.json';
  assertAgentAvailable(agentId, await hasColdBackup(agentId));
  // Read first. If this throws, the container is reported as failed and nothing
  // below runs — in particular nothing is written.
  const snapshot = await readContainerJson(container, remotePath);
  const { config } = snapshot;

  // Write/overwrite models.providers.rev4a — do NOT touch agents.*
  const models = (config.models as Record<string, unknown>) || {};
  if (!models.providers) models.providers = {};
  (models.providers as Record<string, unknown>)['rev4a'] = rev4aProviderConfig;
  config.models = models;

  // The Gateway watches openclaw.json and hot-applies model changes under its
  // default hybrid reload policy.
  assertAgentAvailable(agentId, await hasColdBackup(agentId));
  await writeContainerJson(container, remotePath, snapshot);
  globalThis.__rev4aInvalidateAgentRead?.('model-config', container.name);
  // Drop the stale copy of the key OpenClaw's Doctor may keep in an auth profile: `auth: 'api-key'`
  // above already makes the written key win. Repairs agents that carry one; logged, never fatal.
  if (container.running) await removeCopiedRev4aProfilesLocked(container.name, version);
  // Only the versions Rev4a knows (supported or retired) keep logins in SQLite: on any other the file may be the live store.
  if (container.running && version !== null) await setAsideLegacyAuthFile(container.name);
}
