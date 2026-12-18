/**
 * Subscriptions: which agents are signed in to a ChatGPT (Codex) account, and which of
 * them use a subscription model as their primary.
 *
 * OpenClaw's `auth.sharedStore` marker selects the OAuth profile store on the agent's volume.
 * `state-db` uses `~/.openclaw/state/openclaw.sqlite`. `legacy-main` or a missing marker uses
 * `openclaw-agent.sqlite` in the main agent directory.
 *
 * Status is read with ONE `docker exec node -e` inside the agent (STATUS_SCRIPT, about 0.5 s).
 * It prints the profile ids, emails, plan and expiry and the agent's model, never a token.
 * An `openclaw` CLI call boots every plugin (about 7 s), so the CLI is only the way to
 * list models, disconnect and write the model:
 *
 *   models list --provider openai --json     the models the account offers (fresh for 10 min)
 *   gateway call models.authLogout --params … --json   disconnect
 *   config patch --stdin                     one verified disconnect patch for the model refs
 *
 * Disconnect plans the patch from the fast status read, then verifies it from the config before
 * signing out. A config that cannot be read is never written over. Per-agent status is not cached: every row of the page reads its own agent.
 * The container list is cached 5 s (N parallel row reads share one `docker ps`) and the
 * email -> container map used to find a source agent per account 60 s.
 */
import { execFile } from 'child_process';
import { getAgentDisplayNames } from '@/lib/agent-names';
import { promisify } from 'util';
import { dockerExec, dockerExecNoFail, dockerExecWithInput, mapWithConcurrency } from '@/lib/docker-exec';
import { isValidAgentId } from '@/lib/container';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import { OPENCLAW_RELOAD_TIMEOUT_MS } from '@/lib/credentials/native';
import { KNOWN_VERSIONS, SUPPORTED_VERSIONS, parseOpenClawVersion } from '@/lib/agent-versions';
import { listLocalAgentImages } from '@/lib/agent-images';
import { dockerRequestJson } from '@/lib/docker-socket-path';
import {
  DEFAULT_SUBSCRIPTION_PROVIDER,
  SUBSCRIPTION_PROVIDERS,
  type SubscriptionProviderId,
} from '@/lib/subscription-providers';
import {
  parseAuthLogout,
  parseModelList,
  parseStatusJson,
  subscriptionProfileReferences,
  isSupportedLine,
  statusFailureReason,
  readWithRetry,
  STATUS_SCRIPT_SRC,
  STOP_CODEX_SCRIPT,
  revertSubscriptionModel,
  writeThenVerify,
  isSubscriptionModel,
  normalizeModel,
  subscriptionReadOnce,
  usageCacheAction,
  withSubscriptionGeneration,
  type AuthProfile,
  type SubscriptionModel,
  type SubscriptionRead,
  type AgentModelRef,
  type ModelPair,
  type SubscriptionProfileReference,
} from '@/lib/subscriptions-parse';

const execFileAsync = promisify(execFile);

/**
 * The default subscription provider (ChatGPT (Codex)), taken from the registry constant rather
 * than the first list entry: adding a provider before it must change nothing here. These two
 * stay exported because other modules import them; `getProviderList` lists every registry
 * provider that has a server implementation here.
 */
export const PROVIDER_ID = DEFAULT_SUBSCRIPTION_PROVIDER.id;
export const PROVIDER_NAME = DEFAULT_SUBSCRIPTION_PROVIDER.name;

/** The providers with a server implementation under `app/api/subscriptions/<id>/`, in display order. */
const IMPLEMENTED_PROVIDERS: readonly SubscriptionProviderId[] = [DEFAULT_SUBSCRIPTION_PROVIDER.id, 'anthropic'];

const CONFIG_PATH = '/root/.openclaw/openclaw.json';
const MODELS_TTL_MS = 10 * 60_000;
const MODELS_MAX_AGE_MS = 60 * 60_000;
const CLI_TIMEOUT_MS = 25_000;
const CONCURRENCY = 4;
const CONTAINERS_TTL_MS = 5_000;
const SOURCES_TTL_MS = 60_000;
const LOGOUT_TIMEOUT_S = 60;

/** An error that carries the HTTP status a route should answer with. */
export class SubscriptionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface AgentContainer {
  agentId: string;
  container: string;
  running: boolean;
  /** The agent's display name (its AGENT_NAME env, as on the Agents page); null when unset or unreadable. */
  displayName: string | null;
}

export interface AgentSubscription {
  agentId: string;
  name: string;
  /** The container name, shown as a small secondary line when it differs from the name. */
  container: string;
  running: boolean;
  connected: boolean;
  email: string | null;
  /** ChatGPT plan ("Plus", "Pro"), capitalised; null when unknown. */
  plan: string | null;
  expiresAt: string | null;
  /** All ChatGPT OAuth references, without choosing an inference account. Optional for older clients. */
  profileReferences?: SubscriptionProfileReference[];
  usesSubscription: boolean;
  primary: string | null;
  fallbacks: string[];
  error: string | null;
}

/** What `GET /api/subscriptions` returns at once: who the agents are, without asking any of them. */
export interface ProviderListView {
  id: string;
  name: string;
  agents: { agentId: string; name: string; container: string; running: boolean }[];
}

interface ContainersCache {
  at: number;
  rows: AgentContainer[];
}
const cg = globalThis as unknown as {
  __rev4aSubContainers?: ContainersCache;
  __rev4aSubContainersInflight?: Promise<AgentContainer[]>;
};

/**
 * Every agent container, through one `docker ps` and one `docker inspect`. A running container
 * wins over a stopped twin. Cached for 5 s, and concurrent callers share one read, so the N
 * parallel row reads of the page do not run N pairs. `fresh` skips the cache (a mutation about
 * to act on the container).
 */
export async function listAgentContainers(opts: { fresh?: boolean } = {}): Promise<AgentContainer[]> {
  const hit = cg.__rev4aSubContainers;
  if (!opts.fresh && hit && Date.now() - hit.at < CONTAINERS_TTL_MS) return hit.rows;
  if (!opts.fresh && cg.__rev4aSubContainersInflight) return cg.__rev4aSubContainersInflight;
  const p = readAgentContainers()
    .then((rows) => {
      cg.__rev4aSubContainers = { at: Date.now(), rows };
      return rows;
    })
    .finally(() => { if (cg.__rev4aSubContainersInflight === p) cg.__rev4aSubContainersInflight = undefined; });
  if (!opts.fresh) cg.__rev4aSubContainersInflight = p;
  return p;
}

async function readAgentContainers(): Promise<AgentContainer[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'docker',
      ['ps', '-a', '--filter', 'label=AGENT_ID', '--format', '{{.Label "AGENT_ID"}}\t{{.Names}}\t{{.State}}'],
      { encoding: 'utf8', timeout: 8000 },
    ));
  } catch (e) {
    throw new SubscriptionError(503, `Docker is unreachable: ${(e as Error).message.split('\n')[0]}`);
  }
  const byId = new Map<string, AgentContainer>();
  for (const line of stdout.trim().split('\n')) {
    const [id, name, state] = line.split('\t');
    if (!name?.trim()) continue;
    const agentId = id?.trim() || name.trim();
    const row = { agentId, container: name.trim(), running: state?.trim() === 'running', displayName: null as string | null };
    const prev = byId.get(agentId);
    if (!prev || (!prev.running && row.running)) byId.set(agentId, row);
  }
  const rows = [...byId.values()];
  // Display names live in each container's AGENT_NAME env (the Agents page reads the same).
  // One inspect for all; a failure only costs the names, the agents are still listed.
  if (rows.length) {
    try {
      const names = await getAgentDisplayNames(rows.map((r) => r.container));
      for (const r of rows) r.displayName = names.get(r.container) ?? null;
    } catch { /* names stay null */ }
  }
  return rows.sort((a, b) => (a.displayName || a.agentId).localeCompare(b.displayName || b.agentId));
}

export async function findAgentContainer(agentId: unknown, opts: { fresh?: boolean } = {}): Promise<AgentContainer> {
  if (typeof agentId !== 'string' || !isValidAgentId(agentId)) throw new SubscriptionError(400, 'Invalid agent id');
  const found = (await listAgentContainers(opts)).find((a) => a.agentId === agentId);
  if (!found) throw new SubscriptionError(404, `No container found with AGENT_ID '${agentId}'`);
  return found;
}

/** The supported majors, as "2026.9.x", from lib/agent-versions.json: a version added there updates the message. */
const supportedMajors = [...new Set(SUPPORTED_VERSIONS.map((v) => v.version.split('.').slice(0, 2).join('.') + '.x'))].join(' or ');

/** The one refusal for an agent whose state is not where a supported version keeps it (HTTP 409 wherever it is raised). */
export const UNSUPPORTED_AGENT_MESSAGE = `This agent is not on a supported OpenClaw version (${supportedMajors}). Update it first.`;

/** The message a failed fast read carries (HTTP 503 wherever it is raised). */
export const statusReadFailedMessage = (reason: string): string => `Could not read this agent's subscription status: ${reason}`;

// ---- fast status read -------------------------------------------------------------------

/**
 * Runs inside the agent container with `node -e` (argv form: a fixed constant, nothing is
 * interpolated). It opens the agent's state database read-only, reads the auth profile store
 * and `agents.defaults.model`, and prints ONE JSON line with only the fields the page needs.
 * `access`, `refresh` and `accountId` are never copied: the tokens do not leave the container.
 * It takes about 0.5 s; an `openclaw` CLI call boots every plugin and takes about 7 s.
 *
 * `{"unsupported":true}` means node:sqlite, the state database or its `config_machine_state`
 * table is missing. Other failures exit non-zero. An absent profile store gives no profiles.
 * A config that cannot be read gives `model: null` and `error`.
 */
export const STATUS_SCRIPT = STATUS_SCRIPT_SRC;

/** What one agent says about its subscription and its model. */
export interface AgentState {
  /** ChatGPT (OAuth) profiles only: an API-key `openai:` profile is the operator's own. */
  profiles: AuthProfile[];
  /** `agents.defaults.model`; null when the configuration could not be read. */
  model: AgentModelRef | null;
  list?: unknown[];
}

const isChatgptProfile = (p: { id: string; type: string | null }): boolean => p.id.startsWith(`${PROVIDER_ID}:`) && p.type === 'oauth';

/** The fast read's answer: the state, "not a supported OpenClaw version", or "could not read" with the reason. */
export type FastRead = { status: 'ok'; state: AgentState } | { status: 'unsupported' } | { status: 'failed'; reason: string };

const READ_TIMEOUT_MS = 12_000;
/** Pauses before the 2nd and 3rd attempt of a failed read. */
const RETRY_DELAYS_MS = [1_000, 2_000];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Every Docker call of the version check gives up after this: the check must never hold a row. */
const VERSION_CHECK_TIMEOUT_MS = 5_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Whether the container's image is on a supported OpenClaw line (major.minor: any 2026.9.x build
 * is the 2026.9 line). 'unknown' when the version cannot be told, which includes a Docker that
 * does not answer in time: the slow `openclaw --version` exec fallback is not used here.
 *
 * Exported for the other provider modules (Claude), whose reads do not use the profile table and
 * need this check to answer the same "not on a supported version" refusal.
 */
export async function runsSupportedVersion(container: string): Promise<'supported' | 'unsupported' | 'unknown'> {
  try {
    const info = await dockerRequestJson<{ Image?: string }>('GET', `/containers/${encodeURIComponent(container)}/json`, VERSION_CHECK_TIMEOUT_MS);
    if (!info?.Image) return 'unknown';
    const images = await withTimeout(listLocalAgentImages(), VERSION_CHECK_TIMEOUT_MS, 'Docker image list');
    let version = images.find((img) => img.id === info.Image)?.version ?? null;
    if (!version) {
      // An image that lost its tags still carries its version label.
      const image = await dockerRequestJson<{ Config?: { Labels?: Record<string, string> | null } | null }>(
        'GET', `/images/${encodeURIComponent(info.Image)}/json`, VERSION_CHECK_TIMEOUT_MS,
      );
      version = parseOpenClawVersion(image?.Config?.Labels?.['org.opencontainers.image.version']);
    }
    if (!version) return 'unknown';
    return isSupportedLine(version, KNOWN_VERSIONS.map((v) => v.version)) ? 'supported' : 'unsupported';
  } catch {
    return 'unknown';
  }
}

async function readStatusOnce(container: string, disconnect = false): Promise<FastRead> {
  let out: string;
  try {
    const args = ['node', '-e', STATUS_SCRIPT];
    if (disconnect) args.push('--', '--disconnect');
    out = await dockerExec(container, args, { timeoutMs: READ_TIMEOUT_MS });
  } catch (e) {
    return { status: 'failed', reason: statusFailureReason(e instanceof Error ? e.message : String(e)) };
  }
  // `docker exec` can exit 0 on the SIGTERM sent at the deadline: empty output is a cut-off read.
  if (!out.trim()) return { status: 'failed', reason: 'the read was cut off (timed out)' };
  const s = parseStatusJson(out);
  if (!s) return { status: 'failed', reason: 'the agent answered in an unexpected format' };
  if (s.unsupported) {
    // The status script can only see that SQLite or the required state database is missing.
    // A supported agent shows the same thing before its Gateway has created that database
    // (just created or recreated): the image's version tells the two apart.
    // A version that cannot be told is also "still starting" (retryable), never "unsupported".
    return (await runsSupportedVersion(container)) === 'unsupported'
      ? { status: 'unsupported' }
      : { status: 'failed', reason: 'the agent is still starting' };
  }
  return { status: 'ok', state: { profiles: s.profiles.filter(isChatgptProfile), model: s.error ? null : s.model, list: s.list } };
}

/**
 * The status read (about 0.5 s). A failed read is retried up to twice (after 1 s, then 2 s),
 * never an 'ok' or 'unsupported' answer; a timeout is retried once at most and a stopped
 * container not at all. Worst case: two timed-out reads plus a fast failure with both pauses,
 * about 27 s; a failure that is not a timeout costs at most 3 s of pauses. `retry: false` reads once.
 */
export async function readFastStatus(container: string, opts: { retry?: boolean; disconnect?: boolean } = {}): Promise<FastRead> {
  return readWithRetry(() => readStatusOnce(container, opts.disconnect), opts.retry === false ? [] : RETRY_DELAYS_MS, sleep);
}

/** The agent's state. Throws a SubscriptionError: 409 when the agent is not on a supported version, 503 when the read failed. */
export async function readAgentState(container: string, opts: { retry?: boolean; disconnect?: boolean } = {}): Promise<AgentState> {
  const r = await readFastStatus(container, opts);
  if (r.status === 'ok') return r.state;
  if (r.status === 'unsupported') throw new SubscriptionError(409, UNSUPPORTED_AGENT_MESSAGE);
  throw new SubscriptionError(503, statusReadFailedMessage(r.reason));
}

/** The ChatGPT sign-ins of one running agent. Throws when it cannot be read. */
export async function readProfiles(container: string, opts: { retry?: boolean } = {}): Promise<AuthProfile[]> {
  return (await readAgentState(container, opts)).profiles;
}

function sameModel(a: AgentModelRef, b: AgentModelRef): boolean {
  const x = normalizeModel(a);
  const y = normalizeModel(b);
  return x.primary === y.primary && x.fallbacks.join('\n') === y.fallbacks.join('\n');
}

/** The error for a model write whose read-back did not show the intended model. */
function modelWriteError(result: 'exec-failed' | 'mismatch'): SubscriptionError {
  return new SubscriptionError(502, result === 'exec-failed'
    ? 'The agent is still applying the change or refused it. Check again in a minute.'
    : 'The model change did not apply as expected. Check the agent panel.');
}

// ---- per-agent status and models --------------------------------------------------------

export interface SourceAgent {
  container: string;
  name: string;
}
interface SourcesCache {
  at: number;
  gen: number;
  sources: Map<string, SourceAgent>;
}

interface ModelsCache {
  at: number;
  gen: number;
  models: SubscriptionModel[];
  failedAt?: number;
}
interface ModelRead {
  models: SubscriptionModel[];
  readAt: number | null;
}
interface ModelsResponse extends ModelRead {
  error: string | null;
  pending: boolean;
}

const g = globalThis as unknown as {
  __rev4aSubGen?: number;
  __rev4aSubModels?: Map<string, ModelsCache>;
  __rev4aSubModelsInflight?: Map<string, SubscriptionRead<ModelRead>>;
  __rev4aSubMutating?: Set<string>;
  __rev4aSubSources?: SourcesCache;
  __rev4aSubSourcesInflight?: Promise<Map<string, SourceAgent>>;
};
const generation = (): number => (g.__rev4aSubGen ??= 0);
const modelsCache = (): Map<string, ModelsCache> => (g.__rev4aSubModels ??= new Map());
const modelsInflight = () => (g.__rev4aSubModelsInflight ??= new Map());

/**
 * Drop the cached model lists and the email -> container map: called after a connect or
 * disconnect (a different account may now be signed in). The generation counter keeps a read
 * that started before this call from writing its stale result back. Status itself is not
 * cached: the fast read is cheap. Both providers' usage caches use the same counter: a read that
 * started before this call never stores its result. A ChatGPT quota reading from an earlier
 * generation is still served (the quota belongs to the account); a Claude one is not.
 */
export function invalidateSubscriptions(): void {
  g.__rev4aSubGen = generation() + 1;
  modelsCache().clear();
  g.__rev4aSubSources = undefined;
  g.__rev4aSubSourcesInflight = undefined;
}

function emptyStatus(a: AgentContainer): AgentSubscription {
  return {
    agentId: a.agentId,
    name: a.displayName || a.agentId,
    container: a.container,
    running: a.running,
    connected: false,
    email: null,
    plan: null,
    expiresAt: null,
    profileReferences: [],
    usesSubscription: false,
    primary: null,
    fallbacks: [],
    error: null,
  };
}

async function readAgent(a: AgentContainer): Promise<AgentSubscription> {
  const out = emptyStatus(a);
  if (!a.running) return out;
  let state: AgentState;
  try {
    state = await readAgentState(a.container);
  } catch (e) {
    out.error = e instanceof SubscriptionError ? e.message : statusReadFailedMessage('the read failed');
    return out;
  }
  const oauth = state.profiles;
  out.profileReferences = subscriptionProfileReferences(oauth);
  out.connected = oauth.length > 0;
  const best = [...oauth].sort((x, y) => (y.expiresAt ?? '').localeCompare(x.expiresAt ?? ''))[0];
  out.email = best?.email ?? null;
  out.plan = best?.plan ?? null;
  out.expiresAt = best?.expiresAt ?? null;
  if (state.model !== null) {
    const m = normalizeModel(state.model);
    out.primary = m.primary;
    out.fallbacks = m.fallbacks;
    out.usesSubscription = isSubscriptionModel(m.primary);
  }
  return out;
}

/** One agent's state, read live (about 0.5 s): each row of the page and the agent panel ask for just their own. */
export async function getAgentStatus(agentId: unknown): Promise<AgentSubscription> {
  return readAgent(await findAgentContainer(agentId));
}

/** The agent list the page renders at once: docker ps and inspect only, no exec into any agent. */
export async function getProviderList(): Promise<ProviderListView[]> {
  const containers = await listAgentContainers();
  const agents = containers.map((a) => ({ agentId: a.agentId, name: a.displayName || a.agentId, container: a.container, running: a.running }));
  // One entry per registry provider that has a server implementation here, in registry order:
  // ChatGPT first, then Claude. The list is docker-only, so both accordions appear at once.
  return SUBSCRIPTION_PROVIDERS
    .filter((p) => IMPLEMENTED_PROVIDERS.includes(p.id))
    .map((p) => ({ id: p.id, name: p.name, agents }));
}

/** Share cache policy across providers and across scoped and unscoped reads. */
export function readSubscriptionModels(key: string, gen: number, load: () => Promise<SubscriptionModel[]>): Promise<ModelRead> {
  const entry = modelsCache().get(key);
  const hit = entry?.gen === gen && entry.models.length > 0 ? entry : undefined;
  const now = Date.now();
  const action = usageCacheAction(hit, now, false, MODELS_TTL_MS, MODELS_MAX_AGE_MS);
  const read = () => subscriptionReadOnce(modelsInflight(), `${key}\u0000${gen}`, async () => {
    if (generation() !== gen) return { models: [], readAt: null };
    try {
      const models = await load();
      const readAt = models.length > 0 ? Date.now() : null;
      if (generation() === gen) {
        // An empty catalogue is pending and must be tried again on the next read.
        if (readAt === null) modelsCache().delete(key);
        else modelsCache().set(key, { at: readAt, gen, models });
      }
      return { models, readAt };
    } catch (e) {
      if (action === 'stale' && hit && generation() === gen) hit.failedAt = Date.now();
      throw e;
    }
  });
  if (!hit || action === 'read') return read();
  if (action === 'stale' && (hit.failedAt === undefined || now - hit.failedAt >= MODELS_TTL_MS)) void read().catch(() => {});
  return Promise.resolve({ models: hit.models, readAt: hit.at });
}

function readAccountModels(container: string, email: string | null, gen: number): Promise<ModelRead> {
  return readSubscriptionModels(email || `openai-agent:${container}`, gen, async () => {
    const out = await dockerExec(
      container,
      // Reaches the Gateway: the token must be the one it runs with (see lib/gateway-cli.ts).
      gatewayCliArgv(['models', 'list', '--provider', PROVIDER_ID, '--json']),
      { timeoutMs: CLI_TIMEOUT_MS },
    );
    const models = parseModelList(out);
    if (!models) throw new Error('unreadable');
    return models;
  });
}

/** Read the catalogue of the account connected to this agent. */
export function getAgentSubscriptionModels(agentId: string): Promise<ModelsResponse> {
  return withSubscriptionGeneration(generation, async (gen) => {
    const agent = await getAgentStatus(agentId);
    if (agent.error) throw new SubscriptionError(agent.error === UNSUPPORTED_AGENT_MESSAGE ? 409 : 503, agent.error);
    if (!agent.connected) return { models: [], readAt: null, error: 'This agent is not connected.', pending: false };
    return mergeSubscriptionModels([readAccountModels(agent.container, agent.email, gen)]);
  });
}

async function discoverSources(): Promise<Map<string, SourceAgent>> {
  const gen = generation();
  const running = (await listAgentContainers()).filter((a) => a.running);
  const found = await mapWithConcurrency(running, CONCURRENCY, async (a) => {
    // One read per agent: a failing agent is skipped here anyway, and retries would stall the models and usage reads.
    const r = await readFastStatus(a.container, { retry: false });
    if (r.status !== 'ok') return [];
    return r.state.profiles.map((p) => ({ email: p.email ?? '', container: a.container, name: a.displayName || a.agentId }));
  });
  const sources = new Map<string, SourceAgent>();
  for (const list of found) {
    for (const s of list) if (!sources.has(s.email)) sources.set(s.email, { container: s.container, name: s.name });
  }
  if (generation() === gen) {
    g.__rev4aSubSources = { at: Date.now(), gen, sources };
  }
  return sources;
}

/**
 * One running connected agent per account email ('' for a profile without an email), from the
 * fast status read. Cached 60 s; a connect or disconnect drops it, and a read that started
 * before that is not stored. Concurrent callers share one discovery.
 */
export async function findAccountSources(): Promise<Map<string, SourceAgent>> {
  const hit = g.__rev4aSubSources;
  if (hit && hit.gen === generation() && Date.now() - hit.at < SOURCES_TTL_MS) return hit.sources;
  const pending = g.__rev4aSubSourcesInflight;
  if (pending) return pending;
  const p = discoverSources().finally(() => { if (g.__rev4aSubSourcesInflight === p) g.__rev4aSubSourcesInflight = undefined; });
  g.__rev4aSubSourcesInflight = p;
  return p;
}

/**
 * The models the connected accounts offer (one CLI read per distinct account, fresh for 10 min),
 * merged by model id. Finding a connected agent per account uses the cached fast discovery.
 * `pending` is true when an account is connected but its agent offers no model yet (OpenClaw is
 * still loading the ChatGPT catalogue after Connect): callers show it as loading and ask again.
 */
export function getSubscriptionModels(): Promise<ModelsResponse> {
  return withSubscriptionGeneration(generation, async (gen) => {
    const sources = await findAccountSources();
    return mergeSubscriptionModels([...sources].map(([email, src]) => readAccountModels(src.container, email, gen)));
  });
}

/** Report the oldest contributing read time when merging several accounts. */
export async function mergeSubscriptionModels(reads: Promise<ModelRead>[]): Promise<ModelsResponse> {
  let failed = false;
  let pending = false;
  let readAt: number | null = null;
  const merged = new Map<string, SubscriptionModel>();
  for (const result of await Promise.allSettled(reads)) {
    if (result.status === 'rejected') {
      failed = true;
      continue;
    }
    const list = result.value;
    if (list.models.length === 0) pending = true;
    const before = merged.size;
    for (const m of list.models) if (!merged.has(m.key)) merged.set(m.key, m);
    if (merged.size > before && list.readAt !== null) {
      readAt = readAt === null ? list.readAt : Math.min(readAt, list.readAt);
    }
  }
  return {
    models: [...merged.values()],
    readAt,
    error: failed && merged.size === 0 ? 'Could not read the model list from a connected agent.' : null,
    pending,
  };
}

// ---- mutations -------------------------------------------------------------------------

/** One subscription change per agent at a time: a double click must not run two CLI calls. */
export async function withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const set = (g.__rev4aSubMutating ??= new Set());
  if (set.has(agentId)) throw new SubscriptionError(409, 'Another subscription change for this agent is running');
  set.add(agentId);
  try {
    return await fn();
  } finally {
    set.delete(agentId);
  }
}

async function requireRunning(agentId: unknown): Promise<AgentContainer> {
  const a = await findAgentContainer(agentId, { fresh: true });
  if (!a.running) throw new SubscriptionError(409, 'The agent is stopped. Start it first.');
  return a;
}

/** Tracks only named steps and durations. Never pass provider output to the timing log. */
export function subscriptionTiming(operation: 'disconnect chatgpt' | 'disconnect claude' | 'login chatgpt' | 'login claude' | 'probe claude', agentId: string) {
  const startedAt = Date.now();
  const durations: Record<string, number> = {};
  return {
    mark(name: string, since = startedAt) {
      durations[name] = Date.now() - since;
    },
    async step<T>(name: string, run: () => Promise<T>): Promise<T> {
      const start = Date.now();
      try {
        return await run();
      } finally {
        durations[name] = Date.now() - start;
      }
    },
    finish(ok: boolean) {
      const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
      const steps = Object.entries(durations).map(([name, ms]) => ` ${name}=${seconds(ms)}`).join('');
      console.log(`[subscriptions] ${operation} agent=${agentId}${steps} total=${seconds(Date.now() - startedAt)} result=${ok ? 'ok' : 'failed'}`);
    },
  };
}

type SubscriptionTiming = ReturnType<typeof subscriptionTiming>;

interface AgentModelConfig {
  agents?: { defaults?: { model?: unknown; models?: unknown }; list?: unknown };
}

async function readModelConfig(container: string): Promise<AgentModelConfig> {
  const raw = await dockerExecNoFail(container, ['cat', CONFIG_PATH], { timeoutMs: 8000 });
  try {
    const config: unknown = JSON.parse(raw);
    if (config && typeof config === 'object' && !Array.isArray(config)) return config as AgentModelConfig;
  } catch { /* Empty or invalid config. */ }
  throw new SubscriptionError(502, 'Could not read the agent configuration.');
}

function agentList(list: unknown): Record<string, unknown>[] {
  return Array.isArray(list) ? list : [];
}

/** The caller holds the config lock across planning, writing and verifying. */
export async function writeSubscriptionConfig(
  container: string,
  patch: object,
  applied: (config: AgentModelConfig) => boolean,
  timing?: SubscriptionTiming,
): Promise<void> {
  const write = () => dockerExecWithInput(
    container,
    gatewayCliArgv(['config', 'patch', '--stdin']),
    JSON.stringify(patch),
    { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS },
  );
  const readBack = async () => applied(await readModelConfig(container));
  const result = await writeThenVerify(
    () => timing ? timing.step('patch', write) : write(),
    () => timing ? timing.step('readback', readBack) : readBack(),
  );
  // Route and model changes use the same 502 messages for these two outcomes.
  if (result !== 'ok') throw modelWriteError(result);
  globalThis.__rev4aInvalidateAgentRead?.('model-config', container);
}

function modelPatchValue({ primary, fallbacks }: ModelPair) {
  return primary === null ? { fallbacks } : { primary, fallbacks };
}

/** Plan both model changes from the same config snapshot. The list is replaced in full. */
export function planSubscriptionModelRevert(current: AgentModelRef, entries: unknown, prefix?: string) {
  const list = agentList(entries);
  const plan = revertSubscriptionModel(current, null, prefix);
  const main = list.find((entry) => entry?.id === 'main');
  const mainPlan = main && main.model !== undefined
    ? revertSubscriptionModel(main.model as AgentModelRef, plan.clear ? null : plan.primary, prefix)
    : null;
  const agents: NonNullable<AgentModelConfig['agents']> = {};
  if (plan.clear || plan.changed) {
    // A null model deletes the key. A model with only fallbacks retains its existing shape.
    agents.defaults = { model: plan.clear ? null : modelPatchValue(plan) };
  }
  if (main && mainPlan && (mainPlan.clear || mainPlan.changed)) {
    const next = { ...main };
    if (mainPlan.clear) delete next.model;
    else next.model = modelPatchValue(mainPlan);
    agents.list = list.map((entry) => entry === main ? next : entry);
  }
  return {
    agents,
    applied(config: AgentModelConfig): boolean {
      const defaults = config.agents?.defaults;
      if (plan.clear || plan.changed) {
        const defaultApplied = plan.clear
          ? !defaults || !Object.hasOwn(defaults, 'model')
          : sameModel(defaults?.model as AgentModelRef, plan);
        if (!defaultApplied) return false;
      }
      if (!mainPlan || !(mainPlan.clear || mainPlan.changed)) return true;
      const after = agentList(config.agents?.list).find((entry) => entry?.id === 'main');
      if (!after) return false;
      return mainPlan.clear ? !Object.hasOwn(after, 'model') : sameModel(after.model as AgentModelRef, mainPlan);
    },
  };
}

/** Read the sign-ins and the full list needed to plan the disconnect under the config lock. */
async function readDisconnectState(container: string): Promise<AgentState> {
  const state = await readAgentState(container, { disconnect: true });
  if (state.model === null || !state.list) throw new SubscriptionError(502, 'Could not read the agent configuration.');
  return state;
}

/** The caller holds the config lock. */
async function applyModelRevert(container: string, state: AgentState, prefix?: string, timing?: SubscriptionTiming): Promise<void> {
  const { agents, applied } = planSubscriptionModelRevert(state.model, state.list, prefix);
  if (agents.defaults || agents.list) await writeSubscriptionConfig(container, { agents }, applied, timing);
}

/** Revert a provider's model references before signing out of that provider. */
export async function revertAgentSubscriptionModels(container: string, prefix?: string): Promise<void> {
  await withAgentConfigLock(container, async () => {
    await applyModelRevert(container, await readDisconnectState(container), prefix);
  });
}

/**
 * Stop using the subscription model (in `agents.defaults.model` and in the `main` entry of
 * `agents.list`, which the model panel writes too), drop the `openai/*` fallbacks that remain,
 * then sign the agent out of every ChatGPT (OAuth) profile and check the profiles are gone.
 * An API-key `openai:` profile is left alone.
 */
export async function disconnectAgent(agentId: unknown): Promise<{ removed: number }> {
  const timing = subscriptionTiming('disconnect chatgpt', typeof agentId === 'string' && isValidAgentId(agentId) ? agentId : 'invalid');
  let ok = false;
  try {
    const a = await requireRunning(agentId);
    const result = await withAgentLock(a.agentId, async () => {
      const { profiles } = await withAgentConfigLock(a.container, async () => {
        const state = await timing.step('read', () => readDisconnectState(a.container));
        await applyModelRevert(a.container, state, undefined, timing);
        return state;
      });
      const profileIds = profiles.map((p) => p.id).filter((id) => /^openai:\S+$/.test(id));
      let removed = 0;
      if (profileIds.length > 0) {
        const args = gatewayCliArgv([
          'gateway', 'call', 'models.authLogout', '--params', JSON.stringify({ provider: 'openai', profileIds }), '--json',
          // The CLI's own default is shorter than the in-container limit below.
          '--timeout', String((LOGOUT_TIMEOUT_S - 5) * 1000),
        ]);
        // `timeout` inside the container: a host-side deadline leaves the process running there.
        const output = await timing.step('logout', () => dockerExec(a.container, ['timeout', String(LOGOUT_TIMEOUT_S), ...args], {
          timeoutMs: (LOGOUT_TIMEOUT_S + 10) * 1000,
        })).catch(() => '');
        const result = parseAuthLogout(output, profileIds);
        if (!result.ok) {
          invalidateSubscriptions();
          throw new SubscriptionError(502, 'The agent could not sign out. Try again.');
        }
        removed = result.removed.length;
      }
      invalidateSubscriptions();
      // Confirm that the sign-out reached the stored state.
      const after = await timing.step('verify', () => readAgentState(a.container)).catch(() => null);
      if (!after) throw new SubscriptionError(502, 'Could not read the subscription status from this agent.');
      if (after.profiles.length > 0) throw new SubscriptionError(502, 'The sign-out did not complete. Try again.');
      // The gateway keeps the Codex runtime (one app-server per session that used the subscription)
      // running after the sign-out: stop it. Best effort: a failure here leaves a signed-out agent.
      if (removed > 0) {
        await timing.step('stop', () => dockerExec(a.container, ['sh', '-c', STOP_CODEX_SCRIPT], { timeoutMs: 10_000 })).catch(() => undefined);
      }
      globalThis.__rev4aInvalidateAgentRead?.('model-config', a.container);
      return { removed };
    });
    ok = true;
    return result;
  } finally {
    timing.finish(ok);
  }
}

/** Counter bumped by every connect or disconnect: a cache fill that started before it is dropped. */
export function subscriptionGeneration(): number {
  return generation();
}
