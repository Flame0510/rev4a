import { isDeepStrictEqual } from 'node:util';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { probeGateway, waitForGatewayReady } from '@/lib/agent-readiness';
import { dockerExec, dockerExecWithInput } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';

export const SYSTEM_RULES_GLOB = '.rev4a/*.md';
export const RULES_HOOK = 'bootstrap-extra-files';
export const RULES_PLUGIN = 'agent-guidance';
export const RULES_DIRECTORY = '/root/.openclaw/workspace/.rev4a';
const RULES_FILENAME = 'AGENTS.md';
const RULES_MARKER = '/root/.rev4a/rules-delivery.json';
const OPENCLAW_EXECUTABLE = 'openclaw';
const MAX_RULES_BYTES = 16_384;
const READ_TIMEOUT_MS = 15_000;
const CLI_TIMEOUT_MS = 60_000;
const PASS_INTERVAL_MS = 30 * 60_000;
const BUSY_RETRY_MS = 15_000;
const BUSY_RETRIES = 40;
/**
 * Handoffs tried for one rules text before the hook stays until the text changes or the dashboard restarts. A container
 * restart does not reset the count: the failure may be what restarted it.
 */
const MAX_FAILURES = 3;
/**
 * Free memory needed under the agent's own limit, or the kernel could kill the Gateway. Measured on 2026.12.3 with a
 * 2 GiB limit: one `openclaw` command takes up to 250 MB, and a first handoff peaks near 660 MB, because the Gateway
 * grows while it loads the plugin and the daemon's own reads can overlap.
 */
const HANDOFF_MEMORY_BYTES = 768 * 1024 * 1024;
const COMMAND_MEMORY_BYTES = 512 * 1024 * 1024;
/** The daemon reads every agent when the dashboard starts. Let that finish before adding commands. */
const FIRST_PASS_DELAY_MS = 2 * 60_000;

interface HookEntry { enabled?: unknown; paths?: unknown; patterns?: unknown; files?: unknown }
interface PluginEntry { enabled?: unknown; config?: { directory?: unknown } }
interface RulesMarker { sha256: string; pid1Start: string }

interface RulesSnapshot {
  /** A rules-related part of the config comes from another file through `$include`. */
  included?: boolean;
  manifest: boolean;
  file: { sha256: string | null; bytes: number; regular: boolean; nlink: number; ctimeMs: number; blank: boolean } | null;
  pid1Start: string | null;
  pid1StartedMs: number | null;
  /** Bytes left under the container's memory limit; null without a readable limit. */
  freeMemoryBytes: number | null;
  marker: RulesMarker | null;
  hook?: HookEntry;
  entry?: PluginEntry | null;
  pluginsEnabled?: unknown;
  allow?: unknown;
  deny?: unknown;
  agentIds: string[];
}

// Read the mounted file and the saved config together. Only the rules-related keys leave the container.
const READ_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const directory = ${JSON.stringify(RULES_DIRECTORY)};
const limit = ${MAX_RULES_BYTES};
const filePath = path.join(directory, ${JSON.stringify(RULES_FILENAME)});
const configPath = '/root/.openclaw/openclaw.json';

function manifestPresent() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.resolve(dir, ${JSON.stringify(OPENCLAW_EXECUTABLE)});
    let executable;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      executable = fs.realpathSync(candidate);
      if (!fs.statSync(executable).isFile()) continue;
    } catch { continue; }
    return fs.existsSync(path.join(path.dirname(executable), 'dist/extensions/agent-guidance/openclaw.plugin.json'));
  }
  return false;
}

function readRules() {
  try {
    if (!fs.lstatSync(directory).isDirectory()) return null;
    const stat = fs.lstatSync(filePath);
    const file = {
      sha256: null, bytes: stat.size, regular: stat.isFile(), nlink: stat.nlink, ctimeMs: stat.ctimeMs, blank: true,
    };
    if (!file.regular || file.nlink !== 1 || file.bytes === 0 || file.bytes > limit) return file;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1
        || opened.ctimeMs !== stat.ctimeMs || opened.size !== stat.size) return null;
      const buffer = Buffer.alloc(limit + 1);
      const bytes = fs.readSync(fd, buffer);
      if (bytes !== file.bytes || fs.fstatSync(fd).ctimeMs !== file.ctimeMs) return null;
      const content = buffer.subarray(0, bytes);
      file.sha256 = createHash('sha256').update(content).digest('hex');
      file.blank = content.toString('utf8').trim() === '';
      return file;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function readConfig() {
  const reader = '/usr/local/lib/rev4a/openclaw-config.js';
  if (fs.existsSync(reader)) return require(reader).readOpenClawConfig(configPath);
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function hasInclude(value) {
  return value !== null && typeof value === 'object'
    && (Object.hasOwn(value, '$include') || Object.values(value).some(hasInclude));
}

function readPid1() {
  let ticks;
  let bootId;
  try {
    const stat = fs.readFileSync('/proc/1/stat', 'utf8');
    // The executable name in parentheses can itself include spaces or parentheses.
    ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch { /* Without a process identity the hook is the safe carrier. */ }
  if (!bootId || !/^\\d+$/.test(ticks)) return { pid1Start: null, pid1StartedMs: null };
  let startedMs = null;
  try {
    const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const epoch = fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\\d+)$/m);
    // btime has second resolution. Use the resulting lower bound for the ctime comparison.
    if (hz > 0 && epoch) startedMs = Number(epoch[1]) * 1000 + Number(ticks) / hz * 1000;
  } catch { /* The marker remains usable without an epoch timestamp. */ }
  return { pid1Start: bootId + ':' + ticks, pid1StartedMs: startedMs };
}

function readFreeMemory() {
  try {
    const v2 = fs.existsSync('/sys/fs/cgroup/memory.max');
    const read = name => fs.readFileSync('/sys/fs/cgroup/' + (v2 ? '' : 'memory/') + name, 'utf8').trim();
    const max = read(v2 ? 'memory.max' : 'memory.limit_in_bytes');
    // cgroup v1 writes "no limit" as a number near 2^63.
    if (!/^\\d+$/.test(max) || Number(max) > Number.MAX_SAFE_INTEGER) return null;
    const stat = read('memory.stat');
    // The kernel drops file cache before it kills a process.
    const cache = (v2 ? ['inactive_file', 'active_file'] : ['total_inactive_file', 'total_active_file'])
      .reduce((sum, key) => sum + Number(stat.match(new RegExp('^' + key + ' ([0-9]+)$', 'm'))?.[1] ?? 0), 0);
    const free = Number(max) - Number(read(v2 ? 'memory.current' : 'memory.usage_in_bytes')) + cache;
    return Number.isFinite(free) ? free : null;
  } catch { return null; }
}

try {
  const config = readConfig();
  const rawHook = config.hooks?.internal?.entries?.[${JSON.stringify(RULES_HOOK)}];
  const plugins = config.plugins;
  const agents = config.agents;
  let marker = null;
  try {
    const value = JSON.parse(fs.readFileSync(${JSON.stringify(RULES_MARKER)}, 'utf8'));
    if (typeof value?.sha256 === 'string' && typeof value.pid1Start === 'string') {
      marker = { sha256: value.sha256, pid1Start: value.pid1Start };
    }
  } catch { /* Missing or unreadable marker means reload. */ }
  const agentIds = [
    ...Object.keys(agents?.entries ?? {}),
    ...(Array.isArray(agents?.list) ? agents.list.map(row => row?.id) : []),
  ].filter(id => typeof id === 'string' && id.length > 0);
  process.stdout.write(JSON.stringify({
    manifest: manifestPresent(), file: readRules(), ...readPid1(), freeMemoryBytes: readFreeMemory(), marker,
    included: Object.hasOwn(config, '$include') || [config.hooks, plugins, agents].some(hasInclude) || undefined,
    hook: rawHook && { enabled: rawHook.enabled, paths: rawHook.paths, patterns: rawHook.patterns, files: rawHook.files },
    entry: plugins?.entries?.[${JSON.stringify(RULES_PLUGIN)}],
    pluginsEnabled: plugins?.enabled, allow: plugins?.allow, deny: plugins?.deny, agentIds,
  }));
} catch { process.exitCode = 1; }
`;

const WRITE_MARKER_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const target = ${JSON.stringify(RULES_MARKER)};
const dir = path.dirname(target);
const temp = path.join(dir, 'rules-delivery-' + randomUUID() + '.tmp');
try {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(temp, process.argv[1], { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, target);
} catch {
  try { fs.unlinkSync(temp); } catch {}
  process.exitCode = 1;
}
`;

export function isRev4aRulesPlugin(entry: PluginEntry | null | undefined): boolean {
  return entry?.config?.directory === RULES_DIRECTORY;
}

function pathsFor(hook: HookEntry | undefined): string[] {
  return Array.isArray(hook?.paths) ? hook.paths : [];
}

/** The list OpenClaw really uses: the first one that is not empty. Writing `paths` hides the other two. */
function effectivePaths(hook: HookEntry | undefined): string[] {
  return [hook?.paths, hook?.patterns, hook?.files]
    .map(list => (Array.isArray(list) ? list.filter(path => typeof path === 'string' && path.trim() !== '') : []))
    .find(list => list.length > 0) ?? [];
}

/** The hook's `paths` with the rules added and every file the operator loads today kept. */
export function pathsWithRules(hook: HookEntry | undefined): string[] {
  const paths = effectivePaths(hook);
  return paths.includes(SYSTEM_RULES_GLOB) ? paths : [...paths, SYSTEM_RULES_GLOB];
}

/** True when the hook or the plugin entry can live in another file, so the saved config does not show them. */
export function rulesConfigIncluded(config: unknown): boolean {
  const nested = (value: unknown): boolean => typeof value === 'object' && value !== null
    && (Object.hasOwn(value, '$include') || Object.values(value).some(nested));
  return typeof config === 'object' && config !== null
    && (Object.hasOwn(config, '$include') || nested((config as { hooks?: unknown }).hooks)
      || nested((config as { plugins?: unknown }).plugins));
}

/** The whole folder is Rev4a's mount: any path into it would load the same file a second time. */
function isRulesPath(path: unknown): boolean {
  return typeof path === 'string' && path.trim().replace(/^\.\//, '').startsWith('.rev4a/');
}

function hasRulesHook(hook: HookEntry | undefined): boolean {
  return hook?.enabled === true && pathsFor(hook).includes(SYSTEM_RULES_GLOB);
}

function desiredEntry(agentIds: string[]) {
  return {
    enabled: true,
    hooks: { allowConversationAccess: true, allowPromptModification: true },
    config: { directory: RULES_DIRECTORY, agents: agentIds, prepend: [RULES_FILENAME] },
  };
}

/** OpenClaw may store the agent ids in another order. */
function sameEntry(a: unknown, b: unknown): boolean {
  const sorted = (entry: unknown) => {
    const e = entry as { config?: { agents?: unknown } } | null | undefined;
    return Array.isArray(e?.config?.agents) ? { ...e, config: { ...e.config, agents: [...e.config.agents].sort() } } : entry;
  };
  return isDeepStrictEqual(sorted(a), sorted(b));
}

type Decision =
  | { action: 'leave' }
  | { action: 'hook' }
  | { action: 'current' }
  | { action: 'plugin'; entry: ReturnType<typeof desiredEntry>; entryChanged: boolean; allow?: string[]; marker: RulesMarker };

export function decideRulesDelivery(read: RulesSnapshot): Decision {
  // The saved config does not show included values, but a patch writes through to the included file:
  // it could replace an operator's entry that Rev4a cannot see.
  if (read.included) return { action: 'leave' };
  const { file, entry } = read;
  const ids = [...new Set(['main', ...read.agentIds])].sort();
  if (!read.manifest || !read.pid1Start || read.pluginsEnabled === false
    || (Array.isArray(read.deny) && read.deny.includes(RULES_PLUGIN))
    || !file?.sha256 || file.blank || !file.regular || file.nlink !== 1 || file.bytes <= 0 || file.bytes > MAX_RULES_BYTES
    || ids.length > 64 || (entry != null && !isRev4aRulesPlugin(entry))) {
    return { action: 'hook' };
  }

  const desired = desiredEntry(ids);
  const entryChanged = !sameEntry(entry, desired);
  const allow = Array.isArray(read.allow) && read.allow.length > 0 && !read.allow.includes(RULES_PLUGIN)
    ? [...read.allow, RULES_PLUGIN] : undefined;
  const marker = { sha256: file.sha256, pid1Start: read.pid1Start };
  // A marker of this container start knows the loaded text. Times come from two clocks (the host's and
  // Docker's), so they decide only without one.
  const loaded = read.marker?.pid1Start === read.pid1Start
    ? read.marker.sha256 === file.sha256
    : read.pid1StartedMs !== null && read.pid1StartedMs > file.ctimeMs;
  if (!entryChanged && !allow && !pathsFor(read.hook).some(isRulesPath) && loaded) {
    return { action: 'current' };
  }
  return { action: 'plugin', entry: desired, entryChanged, allow, marker };
}

/** `skipped`: nothing was changed (too little free memory, or a config split with `$include`); a later pass checks again. */
type DeliveryResult = 'plugin' | 'hook' | 'failed' | 'skipped';
/** `deferred`: the agent was busy or its Gateway not ready, so nothing was checked. */
type AttemptResult = DeliveryResult | 'deferred';
interface DeliveryState {
  active: Map<string, Promise<AttemptResult>>;
  waiting: Map<string, Promise<DeliveryResult>>;
  failures: Map<string, { key: string; count: number }>;
  warnings: Map<string, string>;
  /**
   * Agents whose operator had switched the hook off, with the container start it was read in: kept across
   * deferred and failed handoffs, but not for a config that a restore or recreate put in its place.
   */
  hookOff: Map<string, string | null>;
  timer?: ReturnType<typeof setInterval>;
  passing?: boolean;
  listFailed?: boolean;
}
const g = globalThis as typeof globalThis & { __rev4aRulesDelivery?: DeliveryState };
const state: DeliveryState = (g.__rev4aRulesDelivery ??= {
  active: new Map(), waiting: new Map(), failures: new Map(), warnings: new Map(), hookOff: new Map(),
});

function warnOnChange(container: string, warning: string) {
  if (state.warnings.get(container) === warning) return;
  state.warnings.set(container, warning);
  console.warn(`[rules-delivery] ${container}: ${warning}`);
}

async function readRules(container: string): Promise<RulesSnapshot> {
  const text = await dockerExec(container, ['node', '-e', READ_SCRIPT], {
    timeoutMs: READ_TIMEOUT_MS, rejectOnHostTimeout: true,
  });
  return JSON.parse(text);
}

function lowMemory(read: RulesSnapshot, needed = COMMAND_MEMORY_BYTES): boolean {
  return read.freeMemoryBytes !== null && read.freeMemoryBytes < needed;
}

async function patchConfig(container: string, patch: object): Promise<void> {
  await dockerExecWithInput(container, gatewayCliArgv(['config', 'patch', '--stdin']), JSON.stringify(patch), {
    timeoutMs: CLI_TIMEOUT_MS,
  });
}

function hookPatch(enabled: boolean, paths: string[]) {
  return { hooks: { internal: { entries: { [RULES_HOOK]: { enabled, paths } } } } };
}

// A merge patch keeps keys omitted from the payload. Remove extra keys on Rev4a's entry only.
function replaceEntry(current: unknown, desired: Record<string, unknown>): Record<string, unknown> {
  const patch = { ...desired };
  if (typeof current !== 'object' || current === null || Array.isArray(current)) return patch;
  for (const [key, value] of Object.entries(current)) {
    if (!Object.hasOwn(desired, key)) {
      Object.defineProperty(patch, key, { value: null, enumerable: true });
    } else {
      const target = desired[key];
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        patch[key] = replaceEntry(value, target as Record<string, unknown>);
      }
    }
  }
  return patch;
}

/** Preserve every other path. Recovery confirms the hook even if OpenClaw returned an error. */
async function enableHook(container: string, read: RulesSnapshot, recovering: boolean): Promise<RulesSnapshot> {
  if (hasRulesHook(read.hook)) return read;
  if (read.hook?.enabled === false && effectivePaths(read.hook).some(path => !isRulesPath(path))) {
    state.hookOff.set(container, read.pid1Start);
  }
  try {
    await patchConfig(container, hookPatch(true, pathsWithRules(read.hook)));
  } catch (error) {
    if (!recovering) throw error;
  }
  const after = await readRules(container);
  if (!hasRulesHook(after.hook)) throw new Error('Rules hook could not be confirmed');
  return after;
}

async function useHook(container: string, read: RulesSnapshot, recovering = false): Promise<boolean> {
  if (read.included) throw new Error('Config uses $include');
  const hooked = await enableHook(container, read, recovering);
  if (hooked.included) throw new Error('Config uses $include');
  if (isRev4aRulesPlugin(hooked.entry)) {
    try {
      await patchConfig(container, { plugins: { entries: { [RULES_PLUGIN]: null } } });
    } catch (error) {
      if (!recovering) throw error;
    }
    const after = await readRules(container);
    if (!hasRulesHook(after.hook) || isRev4aRulesPlugin(after.entry)) throw new Error('Rules fallback could not be confirmed');
  }
  return hooked !== read || isRev4aRulesPlugin(hooked.entry);
}

async function configureRules(container: string, agentId: string): Promise<AttemptResult> {
  const { agentBusyReason, currentBusyReason } = await import('@/lib/agent-busy');
  if (await agentBusyReason(agentId)) return 'deferred';
  const claimed = () => currentBusyReason(agentId, { includePreparing: true }) !== null;
  return withAgentConfigLock(container, async () => {
    let step = 'read rules settings';
    let reloaded = false;
    let key: string | undefined;
    try {
      let read = await readRules(container);
      if (claimed()) return 'deferred';
      let decision = decideRulesDelivery(read);
      if (decision.action === 'leave') {
        warnOnChange(container, 'the OpenClaw config uses $include for hooks, plugins or agents. Rules delivery stays as it is.');
        return 'skipped';
      }
      if (decision.action === 'current') {
        state.warnings.delete(container);
        state.hookOff.delete(container);
        return 'plugin';
      }
      const settled = decision.action === 'hook' && hasRulesHook(read.hook) && !isRev4aRulesPlugin(read.entry);
      const firstHandoff = decision.action === 'plugin' && (decision.entryChanged || pathsFor(read.hook).some(isRulesPath));
      if (!settled && lowMemory(read, firstHandoff ? HANDOFF_MEMORY_BYTES : COMMAND_MEMORY_BYTES)) {
        warnOnChange(container, 'too little free memory to update rules delivery. Rules stay as they are; the next check tries again.');
        return 'skipped';
      }
      if (decision.action === 'hook') {
        step = 'apply the rules hook';
        const changed = await useHook(container, read);
        state.warnings.delete(container);
        if (changed) console.log(`[rules-delivery] ${container}: using the rules hook`);
        return 'hook';
      }

      key = decision.marker.sha256;
      const failure = state.failures.get(container);
      if (failure?.key === key && failure.count >= MAX_FAILURES) {
        step = 'return to the rules hook';
        await useHook(container, read);
        return 'hook';
      }

      if (decision.entryChanged || decision.allow) {
        step = 'configure agent guidance';
        // Some old or hand-edited configs have neither carrier. Install the fallback first.
        read = await enableHook(container, read, false);
        if (claimed()) return 'deferred';
        const plan = decideRulesDelivery(read);
        if (plan.action !== 'plugin') throw new Error('Rules settings changed');
        decision = plan;
        await patchConfig(container, {
          plugins: {
            ...(plan.entryChanged ? { entries: { [RULES_PLUGIN]: replaceEntry(read.entry, plan.entry) } } : {}),
            ...(plan.allow ? { allow: plan.allow } : {}),
          },
        });
      }
      step = 'reload agent guidance';
      await dockerExec(container, gatewayCliArgv(['plugins', 'reload', RULES_PLUGIN]), {
        timeoutMs: CLI_TIMEOUT_MS, rejectOnHostTimeout: true,
      });
      // From here the plugin holds the current text: recovery must not take it away.
      reloaded = true;
      step = 'save the reload marker';
      await dockerExec(container, ['node', '-e', WRITE_MARKER_SCRIPT, JSON.stringify(decision.marker)], {
        timeoutMs: READ_TIMEOUT_MS, rejectOnHostTimeout: true,
      });

      step = 'finish the rules handoff';
      const after = await readRules(container);
      const verified = decideRulesDelivery(after);
      if (verified.action === 'hook' || verified.action === 'leave' || !sameEntry(after.entry, decision.entry)
        || after.file?.sha256 !== decision.marker.sha256 || after.file?.ctimeMs !== read.file?.ctimeMs
        || after.pid1Start !== decision.marker.pid1Start
        || (verified.action === 'plugin' && (verified.entryChanged || verified.allow))) {
        throw new Error('Rules settings changed');
      }
      if (claimed()) return 'deferred';
      const paths = pathsFor(after.hook);
      if (paths.some(isRulesPath)) {
        const remaining = paths.filter(path => !isRulesPath(path));
        // The handoff may have switched the hook on itself: go back to the operator's own choice.
        const enabled = remaining.length > 0 && after.hook?.enabled === true && state.hookOff.get(container) !== after.pid1Start;
        await patchConfig(container, hookPatch(enabled, remaining));
        if (decideRulesDelivery(await readRules(container)).action !== 'current') {
          throw new Error('Rules handoff could not be confirmed');
        }
      }
      state.warnings.delete(container);
      state.failures.delete(container);
      state.hookOff.delete(container);
      console.log(`[rules-delivery] ${container}: using agent guidance`);
      return 'plugin';
    } catch {
      if (key) {
        const last = state.failures.get(container);
        state.failures.set(container, { key, count: last?.key === key ? last.count + 1 : 1 });
      }
      // A restore or recreate that claimed the agent meanwhile owns its files.
      if (claimed()) return 'deferred';
      if (reloaded) {
        // A timed-out hook removal can still land. Keep the loaded plugin, so one carrier always remains.
        warnOnChange(container, `could not ${step}. Agent guidance stays on; the next check finishes the handoff.`);
        return 'failed';
      }
      let fallback = 'hook restored';
      try {
        const current = await readRules(container);
        // The failure may itself be an out-of-memory kill. Do not add to it; the next pass repairs.
        if (lowMemory(current)) throw new Error('Too little free memory');
        await useHook(container, current, true);
      } catch {
        fallback = 'hook recovery could not be confirmed';
      }
      warnOnChange(container, `could not ${step}. Rules ${fallback}.`);
      return 'failed';
    }
  });
}

function attempt(container: string, agentId: string): Promise<AttemptResult> {
  const existing = state.active.get(container);
  if (existing) return existing;
  const pending = (async (): Promise<AttemptResult> => {
    return (await probeGateway(container)) === 'ready' ? configureRules(container, agentId) : 'deferred';
  })().catch(() => {
    warnOnChange(container, 'could not check rules delivery');
    return 'failed' as const;
  }).finally(() => state.active.delete(container));
  state.active.set(container, pending);
  return pending;
}

/** Reconcile one running agent. Busy or unready agents are left for the next pass. Never throws. */
export async function ensureRulesDelivery(container: string, agentId = container): Promise<DeliveryResult> {
  const result = await attempt(container, agentId);
  return result === 'deferred' ? 'hook' : result;
}

let sleepWhileBusy = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });
export function __setRulesBusySleepForTests(sleep: typeof sleepWhileBusy): void { sleepWhileBusy = sleep; }

/**
 * For create, recreate, update, edit, start and restart: wait for the Gateway, then for the job that
 * called this to release the agent (it still holds it here). Never throws.
 */
export function ensureRulesDeliveryWhenReady(container: string, agentId = container): Promise<DeliveryResult> {
  const existing = state.waiting.get(container);
  if (existing) return existing;
  const pending = (async (): Promise<DeliveryResult> => {
    for (let tries = 0; tries < BUSY_RETRIES; tries++) {
      if (tries) await sleepWhileBusy(BUSY_RETRY_MS);
      if (!(await waitForGatewayReady(container))) return 'hook';
      const result = await attempt(container, agentId);
      if (result !== 'deferred') return result;
    }
    return 'hook';
  })().catch(() => {
    warnOnChange(container, 'could not check rules delivery');
    return 'failed' as const;
  }).finally(() => state.waiting.delete(container));
  state.waiting.set(container, pending);
  return pending;
}

/** Start the dashboard's sequential repair and refresh pass. */
export function startRulesDelivery(): void {
  if (state.timer) return;
  const pass = async () => {
    if (state.passing) return;
    state.passing = true;
    try {
      const { listAgentContainersCached } = await import('@/lib/agent-containers');
      const rows = await listAgentContainersCached({ revalidate: true });
      state.listFailed = false;
      const deferred: typeof rows = [];
      for (const row of rows) {
        if (row.running && await attempt(row.name, row.agentId || row.name) === 'deferred') deferred.push(row);
      }
      // Agents are often briefly busy while the dashboard starts: come back to them now, not in 30 minutes.
      for (const row of deferred) await ensureRulesDeliveryWhenReady(row.name, row.agentId || row.name);
    } catch {
      if (!state.listFailed) console.warn('[rules-delivery] could not list agents');
      state.listFailed = true;
    } finally {
      state.passing = false;
    }
  };
  state.timer = setInterval(() => { void pass(); }, PASS_INTERVAL_MS);
  state.timer.unref();
  setTimeout(() => { void pass(); }, FIRST_PASS_DELAY_MS).unref();
}
