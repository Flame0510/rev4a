/**
 * OpenClaw config defaults that Rev4a gives every agent's tools (FEAT-37b). One declarative list: each row is
 * applied once per agent, only where its key is absent, and recorded in /root/.rev4a/openclaw-defaults.json in the
 * agent volume, so a value the user changed or removed is never put back. Image defaults stay in the image
 * entrypoint; the Create wizard's memory and CPU prefills are lib/agent-defaults.ts, a different thing.
 */
import { compareVersions, parseOpenClawVersion } from '@/lib/agent-versions';
import { mergeConfigValues } from '@/lib/config-values';

// A merge patch interprets null as deletion. Default rows must not contain it.
type DefaultValue = boolean | number | string | DefaultValue[] | { [key: string]: DefaultValue };
type Config = Record<string, unknown>;

interface OpenClawDefault {
  id: string;
  path: [string, ...string[]];
  value: DefaultValue;
  openclaw?: { since?: string; until?: string }; // since inclusive, until exclusive
  /** false skips the row; 'opaque' skips it without recording, like an `$include` on the row's own path. */
  when?: (config: Config) => boolean | 'opaque';
  why: string;
}

const OPENCLAW_DEFAULTS: readonly OpenClawDefault[] = [
  {
    id: 'browser-no-sandbox',
    path: ['browser', 'noSandbox'],
    value: true,
    openclaw: { since: '2026.9.3' },
    when: browserPluginMayLoad,
    why: 'Chromium needs this to run as root in the agent container. With the Browser plugin off, changing browser settings can restart the Gateway.',
  },
  {
    id: 'attachments-max-mb',
    path: ['agents', 'defaults', 'mediaMaxMb'],
    value: 100,
    openclaw: { since: '2026.9.9' },
    why: 'OpenClaw caps a file an agent sends at 20 MB, too small for an app build such as an APK. Channels without their own cap inherit this one; changing it restarts the channel runtimes once.',
  },
  {
    id: 'telegram-attachments-max-mb',
    path: ['channels', 'telegram', 'mediaMaxMb'],
    value: 50,
    openclaw: { since: '2026.9.9' },
    when: telegramCapUseful,
    why: "Telegram's Bot API takes uploads up to 50 MB. Without its own cap Telegram would inherit 100 MB and fail late, after reading the whole file.",
  },
];

/**
 * Whether the Telegram cap should be written. Not without a Telegram channel block (skipped and not recorded, so it
 * applies once Telegram is connected); not when the agent's own global cap is below 50 MB (the Telegram key would raise
 * it for Telegram); not with a self-hosted Bot API server (`apiRoot`, at the channel or on an account), which takes
 * files far above 50 MB. An `$include` or a non-object value on the way means the value may live elsewhere: 'opaque'.
 */
function telegramCapUseful(config: Config): boolean | 'opaque' {
  for (const path of [['channels'], ['channels', 'telegram']] as [string, ...string[]][]) {
    if (pathState(config, path) === 'opaque') return 'opaque';
    const value = valueAt(config, path);
    if (value === undefined) return false;
    if (!isPlainObject(value) || Object.hasOwn(value, '$include')) return 'opaque';
  }
  if (pathState(config, ['agents', 'defaults', 'mediaMaxMb']) === 'opaque') return 'opaque';
  const globalCap = valueAt(config, ['agents', 'defaults', 'mediaMaxMb']);
  if (typeof globalCap === 'number' && globalCap < 50) return false;
  const telegram = valueAt(config, ['channels', 'telegram']) as Record<string, unknown>;
  const selfHosted = (block: unknown) => isPlainObject(block) && typeof block.apiRoot === 'string' && block.apiRoot.trim() !== '';
  if (selfHosted(telegram)) return false;
  const accounts = telegram.accounts;
  if (accounts !== undefined) {
    if (!isPlainObject(accounts) || Object.hasOwn(accounts, '$include')) return 'opaque';
    if (Object.values(accounts).some(selfHosted)) return false;
  }
  return true;
}

/**
 * Whether OpenClaw's plugin policy can load the Browser plugin (docs/tools/plugin.md): not when all plugins are off,
 * when `browser` is denied, when a non-empty allowlist omits it, or when its entry is disabled. An `$include` or a
 * non-object value on the way means the policy may live elsewhere: 'opaque'.
 */
function browserPluginMayLoad(config: Config): boolean | 'opaque' {
  const steps: [string, ...string[]][] = [['plugins'], ['plugins', 'entries'], ['plugins', 'entries', 'browser']];
  for (const path of steps) {
    if (pathState(config, path) === 'opaque') return 'opaque';
    const value = valueAt(config, path);
    if (value === undefined) break;
    if (!isPlainObject(value) || Object.hasOwn(value, '$include')) return 'opaque';
  }
  const plugins = valueAt(config, ['plugins']);
  if (!isPlainObject(plugins)) return true;
  if (plugins.enabled === false) return false;
  if (Array.isArray(plugins.deny) && plugins.deny.includes('browser')) return false;
  if (Array.isArray(plugins.allow) && plugins.allow.length > 0 && !plugins.allow.includes('browser')) return false;
  return valueAt(config, ['plugins', 'entries', 'browser', 'enabled']) !== false;
}

/** Row ids and paths, for the test that keeps ids unique and paths disjoint (one row never inside another). */
export function openClawDefaultPaths(): { id: string; path: readonly string[] }[] {
  return OPENCLAW_DEFAULTS.map(({ id, path }) => ({ id, path }));
}

type SkipReason = 'applied' | 'unknown-version' | 'unsupported-version' | 'condition' | 'invalid-config' | 'opaque';
type Result = 'written' | 'present' | 'invalid' | 'busy' | 'failed';

const CONFIG_PATH = '/root/.openclaw/openclaw.json';
const MARKER_PATH = '/root/.rev4a/openclaw-defaults.json';
// Match the OCI image label read by lib/agent-images.ts. Do not infer this from a mutable image tag.
const VERSION_LABEL = 'org.opencontainers.image.version';
/** A whole OpenClaw version, as Rev4a's agent image writes its label. Text around it (a vendor prefix, a prerelease) is unknown. */
const LABEL_VERSION_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/;

/** The image label's version, or null when the label is not exactly an OpenClaw version. */
export function labelVersion(label: string | null | undefined): string | null {
  const text = (label ?? '').trim();
  return LABEL_VERSION_RE.test(text) ? parseOpenClawVersion(text) : null;
}
const DOCKER_TIMEOUT_MS = 5_000;
const FILE_OPTIONS = { timeoutMs: 15_000, rejectOnHostTimeout: true };
const STARTUP_RETRY_MS = 10 * 60_000;
const BUSY_POLL_MS = 15_000;
const BUSY_LIMIT_MS = 10 * 60_000;
const STARTUP_CONCURRENCY = 2;

function isPlainObject(value: unknown): value is Config {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseObject(text: string | null | undefined): Config | undefined {
  try {
    const value: unknown = JSON.parse(text ?? '');
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Only row ids and timestamps are kept, so nothing else found in a hand-edited or restored marker is carried
// into the next write (which passes the marker to docker exec as an argument). A recorded id counts even when its
// timestamp is damaged: the timestamp is replaced, the row stays recorded.
const ROW_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RECORDED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** The recorded rows; undefined when a marker exists but is not one (damaged, truncated, another shape). */
function markerRows(text: string | null | undefined): Record<string, string> | undefined {
  if (text === null || text === undefined) return {};
  const applied = parseObject(text)?.applied;
  if (!isPlainObject(applied)) return undefined;
  return Object.fromEntries(Object.entries(applied).filter(([id]) => ROW_ID.test(id))
    .map(([id, at]) => [id, typeof at === 'string' && RECORDED_AT.test(at) ? at : 'unknown']));
}

/** Callers that already checked the marker with markerRows. */
function appliedRows(text: string | null | undefined): Record<string, string> {
  return markerRows(text) ?? {};
}

function valueAt(config: Config, path: OpenClawDefault['path']): unknown {
  let value: unknown = config;
  for (const key of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/** 'opaque': an `$include` or a non-object parent on the path, so the value may live elsewhere or the shape is
 * unknown. Never patched and never recorded, so the row still applies once the config is plain again. */
function pathState(config: Config, path: OpenClawDefault['path']): 'missing' | 'present' | 'opaque' {
  let value: unknown = config;
  for (const key of path) {
    if (!isPlainObject(value) || Object.hasOwn(value, '$include')) return 'opaque';
    if (!Object.hasOwn(value, key)) return 'missing';
    value = value[key];
  }
  return 'present';
}

function decide(config: Config | undefined, applied: Record<string, string>, versionText: string | null | undefined) {
  const version = parseOpenClawVersion(versionText);
  let patch: Config = {};
  const write: string[] = [];
  const present: string[] = [];
  const skipped: { id: string; reason: SkipReason }[] = [];
  for (const { id, path, value, openclaw, when } of OPENCLAW_DEFAULTS) {
    let reason: SkipReason;
    if (!config) reason = 'invalid-config';
    else if (Object.hasOwn(applied, id)) reason = 'applied';
    else if (!version) reason = 'unknown-version';
    else if ((openclaw?.since && compareVersions(version, openclaw.since) < 0)
      || (openclaw?.until && compareVersions(version, openclaw.until) >= 0)) reason = 'unsupported-version';
    else if (pathState(config, path) === 'opaque') reason = 'opaque';
    else if (pathState(config, path) === 'present') {
      present.push(id);
      continue;
    } else if (when && when(config) === 'opaque') reason = 'opaque';
    else if (when && when(config) === false) reason = 'condition';
    else {
      const rowPatch = path.reduceRight<unknown>((branch, key) => ({ [key]: branch }), value) as Config;
      patch = mergeConfigValues(patch, rowPatch);
      write.push(id);
      continue;
    }
    skipped.push({ id, reason });
  }
  return { patch, write, present, skipped };
}

export function decideOpenClawDefaults(configText: string, markerText: string | null | undefined, version: string | null | undefined) {
  const applied = markerRows(markerText);
  // A damaged marker may have held an opt-out: decide nothing until it is readable again.
  return decide(applied ? parseObject(configText) : undefined, applied ?? {}, version);
}

/** Add the defaults to Create's existing write without changing the input. */
export function withOpenClawDefaults(config: Config, version: string | null | undefined, markerText?: string | null): Config {
  return seedOpenClawDefaults(config, version, markerText).config;
}

/** Create's single write, plus the row ids to record once that write is saved (written and already present). */
export function seedOpenClawDefaults(config: Config, version: string | null | undefined, markerText?: string | null): { config: Config; record: string[] } {
  const applied = markerRows(markerText);
  if (!applied) return { config, record: [] };
  const { patch, write, present } = decide(isPlainObject(config) ? config : undefined, applied, version);
  return { config: write.length ? mergeConfigValues(config, patch) : config, record: [...write, ...present] };
}

/** Record rows in the marker. The caller holds the config lock. */
export async function recordOpenClawDefaults(container: string, markerText: string | null | undefined, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { dockerExec } = await import('@/lib/docker-exec');
  const time = new Date().toISOString();
  const added = Object.fromEntries(ids.map((id) => [id, time]));
  let text = JSON.stringify({ applied: { ...appliedRows(markerText), ...added } });
  if (Buffer.byteLength(text) > MARKER_MAX_BYTES) {
    // Only rows still declared matter; anything else is dropped rather than writing a marker the reader would ignore.
    const known = new Set(OPENCLAW_DEFAULTS.map(({ id }) => id));
    const kept = Object.entries(appliedRows(markerText)).filter(([id]) => known.has(id));
    text = JSON.stringify({ applied: { ...Object.fromEntries(kept), ...added } });
  }
  await dockerExec(container, ['node', '-e', WRITE_MARKER_SCRIPT, text], FILE_OPTIONS);
}

// Raw framing, not JSON: the config text is not escaped again. Sizes are checked with stat before any read, so an
// oversized file is never loaded inside the agent. The config may be as large as a plain `cat` allows (1 MiB, the
// docker-exec default; a larger one fails the read, as before). The marker is capped at 32 KiB, which also keeps the
// marker write's argument under the kernel's per-argument limit. Only a missing marker (ENOENT) reads as none: an
// unreadable or oversized one fails the check (exit 2), so a recorded opt-out is never lost to a read error.
// The read-back allows 64 KiB more than the config cap for what the patch adds.
// Output: marker length (-1 when absent), a newline, marker, config.
const CONFIG_MAX_BYTES = 1024 * 1024;
const MARKER_MAX_BYTES = 32 * 1024;
const STATE_READ_OPTIONS = { ...FILE_OPTIONS, maxBuffer: CONFIG_MAX_BYTES + MARKER_MAX_BYTES + 64 };
// readCapped reads at most cap + 1 bytes from an opened regular file (a FIFO or device fails, a file that grows
// past the cap after the open fails), so the limit holds for what is read, not only for what stat reported.
const READ_CAPPED_LINES = [
  "const fs = require('node:fs');",
  "function readCapped(file, cap) {",
  "  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);",
  "  try {",
  "    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });",
  "    const buffer = Buffer.alloc(cap + 1);",
  "    let length = 0;",
  "    for (let n; length < buffer.length && (n = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += n;",
  "    if (length > cap) throw Object.assign(new Error('too large'), { code: 'EFBIG' });",
  "    return buffer.toString('utf8', 0, length);",
  "  } finally { fs.closeSync(fd); }",
  "}",
];
const READ_MARKER_LINES = [
  ...READ_CAPPED_LINES,
  "let markerText = null;",
  "try {",
  "  markerText = readCapped(" + JSON.stringify(MARKER_PATH) + ", " + MARKER_MAX_BYTES + ");",
  "} catch (error) {",
  "  if (!error || error.code !== 'ENOENT') process.exitCode = 2;",
  "}",
];
const READ_BACK_OPTIONS = { ...FILE_OPTIONS, maxBuffer: CONFIG_MAX_BYTES + 64 * 1024 };
const READ_STATE_SCRIPT = [
  ...READ_MARKER_LINES,
  "if (!process.exitCode) {",
  "  let configText = null;",
  "  try { configText = readCapped(" + JSON.stringify(CONFIG_PATH) + ", " + CONFIG_MAX_BYTES + "); } catch { process.exitCode = 1; }",
  "  if (configText !== null) process.stdout.write((markerText === null ? '-1' : String(markerText.length)) + '\\n' + (markerText ?? '')",
  "    + configText);",
  "}",
].join('\n');
const READ_BACK_SCRIPT = [
  ...READ_CAPPED_LINES,
  "try { process.stdout.write(readCapped(" + JSON.stringify(CONFIG_PATH) + ", " + (CONFIG_MAX_BYTES + 64 * 1024) + ")); } catch { process.exitCode = 1; }",
].join('\n');

export function parseOpenClawDefaultsState(output: string): { configText: string; markerText: string | null } {
  const newline = output.indexOf('\n');
  const header = output.slice(0, Math.max(newline, 0));
  if (!/^(?:-1|0|[1-9][0-9]*)$/.test(header)) throw new Error('unexpected defaults state output');
  const length = Number(header);
  const body = output.slice(newline + 1);
  if (length === -1) return { configText: body, markerText: null };
  if (length > body.length) throw new Error('unexpected defaults state output');
  return { configText: body.slice(length), markerText: body.slice(0, length) };
}

export async function readOpenClawDefaultsState(container: string): Promise<{ configText: string; markerText: string | null }> {
  const { dockerExec } = await import('@/lib/docker-exec');
  return parseOpenClawDefaultsState(await dockerExec(container, ['node', '-e', READ_STATE_SCRIPT], STATE_READ_OPTIONS));
}

const READ_MARKER_SCRIPT = [
  ...READ_MARKER_LINES,
  "if (!process.exitCode) process.stdout.write(markerText === null ? '-1\\n' : markerText.length + '\\n' + markerText);",
].join('\n');

/** The marker alone (null when absent; throws when unreadable or damaged), for Create on a volume that already existed. */
export async function readOpenClawDefaultsMarker(container: string): Promise<string | null> {
  const { dockerExec } = await import('@/lib/docker-exec');
  const { markerText } = parseOpenClawDefaultsState(await dockerExec(container, ['node', '-e', READ_MARKER_SCRIPT], FILE_OPTIONS));
  if (!markerRows(markerText)) throw new Error('damaged defaults marker');
  return markerText;
}

const WRITE_MARKER_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const { randomUUID } = require('node:crypto');",
  "const target = " + JSON.stringify(MARKER_PATH) + ";",
  "const dir = path.dirname(target);",
  "const temp = path.join(dir, 'openclaw-defaults-' + randomUUID() + '.tmp');",
  "try {",
  "  fs.mkdirSync(dir, { recursive: true });",
  "  fs.writeFileSync(temp, process.argv[1], { flag: 'wx', mode: 0o600 });",
  "  fs.renameSync(temp, target);",
  "} catch {",
  "  try { fs.unlinkSync(temp); } catch {}",
  "  process.exitCode = 1;",
  "}",
].join('\n');

interface ContainerIdentity {
  /** Immutable Docker id: every command after the version check targets it, so a replacement is never patched. */
  id: string;
  agentId: string;
  version: string | null;
}

async function inspectIdentity(container: string, agentId?: string): Promise<ContainerIdentity> {
  const { runDocker } = await import('@/lib/agent-images');
  const lines: string[] = [];
  await runDocker(['inspect', '--type', 'container', '--format',
    '{{.Id}}|{{index .Config.Labels "AGENT_ID"}}|{{index .Config.Labels "' + VERSION_LABEL + '"}}', '--', container], {
    timeoutMs: DOCKER_TIMEOUT_MS,
    onStdout: (line) => lines.push(line),
  });
  const [id, label, version] = (lines[0] ?? '').trim().split('|');
  if (!id) throw new Error('no container id');
  return { id, agentId: label || agentId || container, version: labelVersion(version) };
}

/** Only used for Create's single config write; an unreadable label must never block Create. */
export async function inspectOpenClawDefaultsVersion(container: string): Promise<string | null> {
  return inspectIdentity(container).then(({ version }) => version, () => null);
}

async function ensureForIdentity(container: string, agentIdHint?: string): Promise<Result> {
  let result: Result;
  let confirmed: string[] = [];
  let recordedOk = false;
  let agentId = agentIdHint ?? container;
  try {
    const { currentBusyReason } = await import('@/lib/agent-busy');
    const { dockerExec, dockerExecWithInput } = await import('@/lib/docker-exec');
    const { gatewayCliArgv } = await import('@/lib/gateway-cli');
    const { withAgentConfigLock } = await import('@/lib/agent-config-lock');
    const { OPENCLAW_RELOAD_TIMEOUT_MS } = await import('@/lib/credentials/native');
    const { configHasValues } = await import('@/lib/config-values');
    result = await withAgentConfigLock(container, async (): Promise<Result> => {
      // Read the version now, under the lock: a container recreated with the same name while this hook waited
      // may run another OpenClaw version than the one seen before.
      const identity = await inspectIdentity(container, agentIdHint);
      agentId = identity.agentId;
      const { version, id: target } = identity;
      const { configText, markerText } = await readOpenClawDefaultsState(target);
      const config = parseObject(configText);
      if (!config) return 'invalid';
      const applied = markerRows(markerText);
      if (!applied) {
        // It may have recorded an opt-out (a deleted key): change nothing until the marker is readable again.
        console.warn('[openclaw-defaults] ' + agentId + ': the defaults marker is damaged; defaults left untouched');
        return 'invalid';
      }
      const { patch, write, present, skipped } = decide(config, applied, version);
      // An older OpenClaw is expected and stays older until the agent is updated: report it, without a warning on every pass.
      const tooOld = skipped.filter(({ reason }) => reason === 'unsupported-version');
      if (tooOld.length) {
        console.log('[openclaw-defaults] ' + agentId + ': not for this OpenClaw version: ' + tooOld.map(({ id }) => id).join(', '));
      }
      const versionSkips = skipped.filter(({ reason }) => reason === 'unknown-version' || reason === 'opaque');
      if (versionSkips.length) {
        console.warn('[openclaw-defaults] ' + agentId + ': skipped: '
          + versionSkips.map(({ id, reason }) => id + ' (' + reason + ')').join(', '));
      }
      if (!write.length && !present.length) return 'present';
      // A lifecycle job may have claimed this agent while the lock or the read was pending.
      if (currentBusyReason(agentId, { includePreparing: true }) !== null) return 'busy';
      if (write.length) {
        try {
          await dockerExecWithInput(target, gatewayCliArgv(['config', 'patch', '--stdin']),
            JSON.stringify(patch), { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
        } catch {
          // The patch can outlast its exec while the Gateway reloads. Read-back decides.
        }
        const readBack = parseObject(await dockerExec(target, ['node', '-e', READ_BACK_SCRIPT], READ_BACK_OPTIONS).catch(() => undefined));
        if (readBack) {
          confirmed = OPENCLAW_DEFAULTS.filter(({ id, path, value }) => write.includes(id)
            && configHasValues(valueAt(readBack, path), value)).map(({ id }) => id);
        }
      }
      await recordOpenClawDefaults(target, markerText, [...present, ...confirmed]);
      recordedOk = true;
      if (confirmed.length !== write.length) return 'failed';
      return confirmed.length ? 'written' : 'present';
    });
  } catch {
    result = 'failed';
  }
  if (confirmed.length && recordedOk) console.log('[openclaw-defaults] ' + agentId + ': applied ' + confirmed.join(', '));
  else if (confirmed.length) {
    console.warn('[openclaw-defaults] ' + agentId + ': applied ' + confirmed.join(', ') + ' but could not record it; the next check records it if the value is still there');
  }
  if (result === 'failed' || result === 'invalid') {
    console.warn('[openclaw-defaults] ' + agentId + ': could not apply defaults (' + result + ')');
  }
  return result;
}

/** Apply any new defaults to a running agent. Never throws. */
export async function ensureOpenClawDefaults(container: string, agentId?: string): Promise<Result> {
  return ensureForIdentity(container, agentId);
}

let sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
let now = () => Date.now();

/** Tests: replace the poll sleep; without a clock, time advances only by the slept amounts. */
export function __setSleepForTests(fn: typeof sleep, clock?: () => number): void {
  if (clock) {
    sleep = fn;
    now = clock;
    return;
  }
  let elapsed = 0;
  sleep = async (ms) => { await fn(ms); elapsed += ms; };
  now = () => elapsed;
}

// One wait per container at a time, shared by every Next.js route bundle in this process: a Start, a Restart and a
// runtime repair landing together join the wait already running instead of each polling and queueing on the lock.
// A call that lands while that wait is already checking (it may have read the config before this caller's restart)
// gets one follow-up check after it, shared by every such caller. A call that joins before the check also gets one
// shared fresh attempt if the wait ends without checking (its Gateway wait ran out, or busy for ten minutes): the joined
// caller's own restart may have started a Gateway that the expiring wait never saw ready.
interface ReadyWait { promise: Promise<Result>; checking: boolean; next?: Promise<Result>; retryUnchecked?: Promise<Result> }
const readyState = globalThis as typeof globalThis & { __rev4aOpenClawDefaultsReady?: Map<string, ReadyWait> };
const readyWaits = (readyState.__rev4aOpenClawDefaultsReady ??= new Map());

/** Wait out the calling lifecycle job's claim, then the Gateway. Without an AGENT_ID, one lookup resolves it first; every
 * attempt then inspects the container again under the lock. A call while one runs for the same container joins it. */
export function ensureOpenClawDefaultsWhenReady(container: string, agentId?: string): Promise<Result> {
  const running = readyWaits.get(container);
  if (running) {
    if (!running.checking) {
      running.retryUnchecked ??= running.promise.then((result: Result) => (result === 'failed' || result === 'busy'
        ? ensureOpenClawDefaultsWhenReady(container, agentId) : result));
      return running.retryUnchecked;
    }
    running.next ??= running.promise.then(() => ensureOpenClawDefaultsWhenReady(container, agentId));
    return running.next;
  }
  const wait: ReadyWait = { promise: Promise.resolve<Result>('failed'), checking: false };
  wait.promise = waitThenEnsure(container, agentId, (checking) => { wait.checking = checking; }).finally(() => {
    if (readyWaits.get(container) === wait) readyWaits.delete(container);
  });
  readyWaits.set(container, wait);
  return wait.promise;
}

async function waitThenEnsure(container: string, agentId: string | undefined, setChecking: (checking: boolean) => void): Promise<Result> {
  try {
    const { waitForGatewayReady } = await import('@/lib/agent-readiness');
    const { currentBusyReason } = await import('@/lib/agent-busy');
    // Runtime setup only has the container name. Resolve the real AGENT_ID (claims use it) before polling.
    const id = agentId ?? (await inspectIdentity(container)).agentId;
    // Wall clock: the Gateway readiness waits and the checks count too, not only the busy polls.
    const deadline = now() + BUSY_LIMIT_MS;
    for (;;) {
      if (currentBusyReason(id, { includePreparing: true }) === null) {
        if (!(await waitForGatewayReady(container, 120_000))) {
          console.warn('[openclaw-defaults] ' + id + ': Gateway not ready, defaults not checked');
          return 'failed';
        }
        setChecking(true);
        const result = await ensureForIdentity(container, id);
        setChecking(false);
        if (result !== 'busy') return result;
      }
      if (now() >= deadline) {
        console.warn('[openclaw-defaults] ' + id + ': gave up waiting (busy)');
        return 'busy';
      }
      await sleep(BUSY_POLL_MS);
    }
  } catch {
    console.warn('[openclaw-defaults] ' + (agentId ?? container) + ': could not check defaults after startup');
    return 'failed';
  }
}

async function listRunningAgents(): Promise<{ container: string; agentId: string }[]> {
  const { runDocker } = await import('@/lib/agent-images');
  const rows: { container: string; agentId: string }[] = [];
  // One live listing per pass; Docker commands and the lock use the name, claims use AGENT_ID.
  // The version is read later, under each agent's lock.
  await runDocker(['ps', '--filter', 'label=AGENT_ID', '--filter', 'status=running', '--format',
    '{{.Names}}|{{.Label "AGENT_ID"}}'], {
    timeoutMs: DOCKER_TIMEOUT_MS,
    onStdout: (line) => {
      const [container, label] = line.trim().split('|');
      if (container && label !== undefined) rows.push({ container, agentId: label || container });
    },
  });
  return rows;
}

/** Background dashboard repair: at most two agents at a time, with one delayed retry. */
export async function repairOpenClawDefaultsAtStartup(retryDelayMs = STARTUP_RETRY_MS): Promise<number> {
  const { agentBusyReason } = await import('@/lib/agent-busy');
  const pass = async (only?: Set<string>) => {
    const rows = (await listRunningAgents()).filter(({ container }) => !only || only.has(container));
    const retry = new Set<string>();
    let written = 0;
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const row = rows[next++];
        const { container, agentId } = row;
        try {
          const result = await agentBusyReason(agentId) !== null ? 'busy' : await ensureForIdentity(container, agentId);
          if (result === 'written') written++;
          else if (result === 'busy' || result === 'failed') retry.add(container);
        } catch {
          retry.add(container);
          console.warn('[openclaw-defaults] ' + agentId + ': could not check defaults at dashboard startup');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(STARTUP_CONCURRENCY, rows.length) }, worker));
    return { written, retry };
  };
  const retryLater = (only?: Set<string>) => {
    setTimeout(() => {
      void pass(only).catch(() => console.warn('[openclaw-defaults] could not retry defaults at dashboard startup'));
    }, retryDelayMs).unref?.();
  };
  let first: Awaited<ReturnType<typeof pass>>;
  try {
    first = await pass();
  } catch {
    // Docker may still be starting: list the agents again once, later.
    console.warn('[openclaw-defaults] could not list agents at dashboard startup: trying again in '
      + Math.round(retryDelayMs / 60_000) + ' min');
    retryLater();
    return 0;
  }
  if (first.retry.size) {
    console.log('[openclaw-defaults] ' + first.retry.size + ' agent(s) busy or not checked (' + [...first.retry].join(', ')
      + '): trying again in '
      + Math.round(retryDelayMs / 60_000) + ' min');
    retryLater(first.retry);
  }
  return first.written;
}
