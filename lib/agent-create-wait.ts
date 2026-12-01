/**
 * Diagnostics for a create whose Gateway did not become ready (BUG-47): the Gateway's last output,
 * kept in a private file before the rollback removes the container, and a host CPU reading that
 * tells the user when other work starved the boot.
 *
 * **Why a file and not the server log.** Gateway output can quote configuration and credentials in
 * shapes no pattern list covers. The journal is readable more widely than Rev4a's data directory,
 * so the output goes to `<REV4A_DATA>/create-failures/<container>-<time>.log` (directory 0700,
 * file 0600), next to `data/provider-keys.json`, which already holds the keys in plain text: the
 * file adds no reader that did not already have them. Known secrets and common credential shapes
 * are still masked as a second line of defence. The server log gets one line with the path.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadProviderKeys } from '@/app/api/gateway/provider/keys';
import { cleanName } from '@/lib/docker-stats';
import { configErrorSummary } from '@/lib/redact-secret';
import { REV4A_DATA } from '@/lib/rev4a-paths';

const LOG_LINES = 50;
const LOG_LINE_LENGTH = 500;
const LOG_TIMEOUT_MS = 10_000;
const LOG_MAX_BUFFER = 8 * 1024 * 1024;
/** Failure files kept; older ones are removed when a new one is written. */
const LOG_FILES_KEPT = 5;
const LOG_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z) /;
const SECRET_NAME = /token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|access|refresh/i;
const execFileAsync = promisify(execFile);
const CPU_TIMEOUT_MS = 6_000;
const CPU_SAMPLE_MS = 1_000;

/** Directory of the failure files, under Rev4a's data directory. */
export function createFailuresDir(dataDir: string = REV4A_DATA): string {
  return path.join(dataDir, 'create-failures');
}

/** Every known secret, raw and JSON-escaped, longest first. Values under 8 characters are skipped. */
function knownSecrets(tokens: readonly string[]): string[] {
  const values: unknown[] = [...tokens];
  try {
    values.push(loadProviderKeys({ migrateMissing: false }).keys);
  } catch { /* Best effort: the pattern masks still apply. */ }
  const secrets = new Set<string>();
  while (values.length) {
    const value = values.pop();
    if (typeof value === 'string' && value.length >= 8) {
      secrets.add(value);
      secrets.add(JSON.stringify(value).slice(1, -1));
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) values.push(child);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Plain substring replacement: linear, no pattern, safe on any input size. A secret that spans lines
 * is replaced by "***" plus the same number of line breaks, so the line count never changes.
 */
function maskKnown(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (text.includes(secret)) text = text.split(secret).join('***' + '\n'.repeat(secret.split('\n').length - 1));
  }
  return text;
}

/**
 * Lines kept from the end of each stream before any other work. `docker logs --tail 50 --timestamps`
 * returns at most 50 lines per stream, each with a timestamp; the bound only protects against output
 * that does not follow that shape, without splitting megabytes of text into an array.
 */
const STREAM_TAIL_LINES = 200;
/** Bytes kept from the end of each stream before masking (bounds the work per known secret). */
const STREAM_TAIL_BYTES = 1024 * 1024;

/** The last `count` lines of `text`, found by scanning back for line breaks. */
function lastLines(text: string, count: number): string {
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  let at = end;
  for (let n = 0; n < count && at > 0; n++) {
    const prev = text.lastIndexOf('\n', at - 1);
    if (prev < 0) { at = 0; break; }
    at = prev;
  }
  return text.slice(at === 0 ? 0 : at + 1, end);
}

/**
 * Common credential shapes, on one line already capped at LOG_LINE_LENGTH (the patterns never see
 * more than 500 characters, so a hostile line cannot stall the event loop).
 */
function maskPatterns(line: string): string {
  return line
    .replace(/((?:\\?")((?:\\.|[^"\\])*)(?:\\?")\s*:\s*)(?:\\?")(?:\\.|[^"\\])*(?:\\?"|$)/g, (pair, prefix, name) =>
      SECRET_NAME.test(name) ? `${prefix}"***"` : pair)
    .replace(/sk-[A-Za-z0-9_-]{16,}|r4a1\.[^\s"']+/g, '***')
    .replace(/(Bearer)(\s+)\S+/gi, '$1$2***')
    .replace(/(?<![\w.-])([\w.-]+)=("[^"]*(?:"|$)|'[^']*(?:'|$)|\S+)/g, (pair, name) =>
      SECRET_NAME.test(name) ? `${name}=***` : pair);
}

/**
 * Records in time order; a line without a timestamp continues the record before it. Ties keep stream
 * then line order. Docker's timestamps are taken off BEFORE the known secrets are masked, so a secret
 * printed across several timestamped lines is still found.
 */
function logRecords(streams: string[], secrets: readonly string[]) {
  const records: Array<{ time: string; index: number; lines: string[] }> = [];
  for (const stream of streams) {
    let record: (typeof records)[number] | undefined;
    // At most the last STREAM_TAIL_BYTES of a stream are kept (docker logs --tail 50 is normally far
    // smaller); known-secret masking then runs on that bounded text only.
    const tail = lastLines(stream.length > STREAM_TAIL_BYTES ? stream.slice(-STREAM_TAIL_BYTES) : stream, STREAM_TAIL_LINES);
    if (!tail) continue;
    const raw = tail.split('\n');
    const stamps = raw.map((line) => LOG_TIMESTAMP.exec(line.slice(0, 64))?.[1] ?? null);
    // Whole lines, uncut: a known secret is masked before any length cut can split it.
    const bare = raw.map((line, i) => line.slice(stamps[i] ? stamps[i]!.length + 1 : 0));
    const masked = maskKnown(bare.join('\n'), secrets).split('\n');
    masked.forEach((line, i) => {
      if (stamps[i] || !record) {
        record = { time: stamps[i] ?? '', index: records.length, lines: [] };
        records.push(record);
      }
      record.lines.push(line);
    });
  }
  return records.sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : a.index - b.index);
}

/** The masked, capped last LOG_LINES lines of the two streams. Exported for tests. */
export function gatewayLogTail(stdout: string, stderr: string, tokens: readonly string[]): string[] {
  const secrets = knownSecrets(tokens);
  // Known secrets first, on each stream without Docker's timestamps, so a value split across lines or
  // cut by the length cap is still caught; then the last lines, cut; then the patterns on short lines only.
  return logRecords([stdout, stderr], secrets).flatMap(({ lines }) => lines)
    .slice(-LOG_LINES)
    .map((line) => line.slice(0, LOG_LINE_LENGTH).replace(/[\p{Cc}]/gu, ' '))
    .map((line) => maskKnown(maskPatterns(line), secrets).slice(0, LOG_LINE_LENGTH));
}

/** Write the tail to a new private file and prune old ones. Returns the file name, or null. */
function saveFailureLog(container: string, lines: string[], dataDir: string): string | null {
  const dir = createFailuresDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Never follow a link: an existing create-failures that is not a real directory is left alone.
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('create-failures is not a directory');
  fs.chmodSync(dir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${container.replace(/[^A-Za-z0-9_.-]/g, '_')}-${stamp}.log`;
  const file = path.join(dir, name);
  try {
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    // A write cut short (disk full) leaves no partial file behind; an existing file (EEXIST) is not ours to remove.
    if ((e as { code?: unknown }).code !== 'EEXIST') { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } }
    throw e;
  }
  try {
    // Only the files this code writes (<container>-<ISO time>.log), oldest first by the time in their
    // name; the file just written is never removed.
    // Exactly the names this code writes: Create's container names are agent_<8 hex> (route.ts generateContainerName).
    const ours = /^agent_[0-9a-f]{8}-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.log$/;
    const files = fs.readdirSync(dir).flatMap((f) => {
      const m = ours.exec(f);
      return m && f !== name ? [{ f, at: m[1] }] : [];
    }).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    for (const { f } of files.slice(0, Math.max(0, files.length - (LOG_FILES_KEPT - 1)))) {
      try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* One entry never stops the others. */ }
    }
  } catch { /* Pruning is best effort. */ }
  return name;
}

/**
 * Read the container's last output before the rollback and keep it in a private file. Never throws;
 * returns the file name (inside createFailuresDir()) or null.
 */
export async function logCreateGatewayFailure(
  container: string,
  tokens: readonly string[],
  readLatestToken: () => string = () => '',
  dataDir: string = REV4A_DATA,
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', String(LOG_LINES), '--timestamps', container], {
      encoding: 'utf8',
      timeout: LOG_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: LOG_MAX_BUFFER,
    }).catch((error: unknown) => {
      // Keep what was captured when the read was cut short (time or size limit). A docker CLI that
      // failed with no output of the container (e.g. "No such container") is a failed read.
      const captured = error as { stdout?: string; stderr?: string; code?: unknown } | null;
      const cutShort = captured?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || (captured as { killed?: boolean })?.killed === true;
      if (!cutShort || (!captured?.stdout && !captured?.stderr)) throw error;
      return { stdout: captured.stdout ?? '', stderr: captured.stderr ?? '' };
    });
    const lines = gatewayLogTail(stdout, stderr, [...tokens, readLatestToken()]);
    const name = saveFailureLog(container, lines, dataDir);
    console.error(`[agent:create] ${container}: gateway output (${lines.length} lines) saved to ${path.join(createFailuresDir(dataDir), name ?? '')}`);
    return name;
  } catch (e) {
    console.error(`[agent:create] ${container}: gateway output could not be saved: ${configErrorSummary(e)}`);
    return null;
  }
}

type HostTimes = Array<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>;

/** Busy share of the host's CPUs between two os.cpus() readings, 0..1, or null. */
export function hostBusyShare(before: HostTimes, after: HostTimes): number | null {
  if (!before.length || before.length !== after.length) return null;
  let busy = 0;
  let total = 0;
  for (let i = 0; i < before.length; i++) {
    const a = before[i].times;
    const b = after[i].times;
    const busyDelta = (b.user - a.user) + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq);
    const idleDelta = b.idle - a.idle;
    if (busyDelta < 0 || idleDelta < 0) return null;
    busy += busyDelta;
    total += busyDelta + idleDelta;
  }
  return total > 0 ? busy / total : null;
}

export interface CreateCpuSample {
  hostCores: number;
  /** Busy share of the whole host over one interval, 0..1. */
  busyShare: number;
  /** Up to three busiest other containers, or null when Docker could not rank them. */
  busiest: string[] | null;
}

/** Saturated at 80% of the host's CPU time or more (tolerance for float error). */
export function isCpuSaturated(busyShare: number): boolean {
  return Number.isFinite(busyShare) && busyShare >= 0.8 - 1e-9;
}

interface CpuDeps {
  cpus?: () => HostTimes;
  platform?: string;
  env?: Record<string, string | undefined>;
  /** The Docker CLI context in use, from ~/.docker/config.json; null when the file does not say. */
  currentContext?: () => string | null;
  /** `docker stats --no-stream` output, "name\tcpu%" per line. */
  runStats?: () => Promise<string>;
  /** `AGENT_NAME` of the given containers, by container name. */
  agentNames?: (names: string[]) => Promise<Map<string, string>>;
}

function dockerCliContext(): string | null {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.docker', 'config.json'), 'utf8')) as { currentContext?: unknown };
    return typeof config.currentContext === 'string' && config.currentContext ? config.currentContext : null;
  } catch {
    return null;
  }
}

async function dockerStatsNoStream(): Promise<string> {
  const { stdout } = await execFileAsync('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}'], {
    encoding: 'utf8', timeout: CPU_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
  });
  return stdout;
}

async function dockerAgentNames(names: string[]): Promise<Map<string, string>> {
  const { stdout } = await execFileAsync('docker', ['inspect', '--type', 'container', '--format',
    '{{.Name}}\t{{range .Config.Env}}{{if eq (index (split . "=") 0) "AGENT_NAME"}}{{.}}{{end}}{{end}}', ...names], {
    encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
  });
  const out = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [name, env] = line.split('\t');
    const agentName = cleanName(env?.slice('AGENT_NAME='.length), null);
    if (name && agentName) out.set(name.replace(/^\//, ''), agentName);
  }
  return out;
}

/** Rows of `docker stats --no-stream`, busiest first, without the new container. */
export function rankStats(stdout: string, exclude: string): Array<{ name: string; percent: number }> | null {
  const rows: Array<{ name: string; percent: number }> = [];
  for (const line of stdout.split('\n')) {
    const [name, cpu] = line.trim().split('\t');
    if (!name || name === exclude) continue;
    const percent = Number.parseFloat(String(cpu).replace('%', ''));
    // A row Docker could not measure ("--") means the ranking would be incomplete: no names.
    if (!Number.isFinite(percent)) return null;
    if (percent > 0) rows.push({ name, percent });
  }
  return rows.sort((a, b) => b.percent - a.percent);
}

/**
 * One host CPU reading over CPU_SAMPLE_MS, taken only after a create timed out. The busy share comes
 * from the host's own counters (os.cpus()). It is taken only where they are the Docker host's: Linux,
 * with the CLI on its default local engine (no DOCKER_HOST, no DOCKER_CONTEXT, no other current
 * context). The host reading never waits for Docker. A single `docker stats --no-stream`, on the same
 * engine as `docker run`, ranks the busiest other containers (every container in one daemon pass).
 * Never throws; null when unknown. Bounded by CPU_TIMEOUT_MS.
 */
export async function measureCreateCpu(
  container: string,
  _containerId: string,
  {
    cpus = os.cpus, platform = process.platform, env = process.env, currentContext = dockerCliContext,
    runStats = dockerStatsNoStream, agentNames = dockerAgentNames,
  }: CpuDeps = {},
): Promise<CreateCpuSample | null> {
  if (platform !== 'linux' || env.DOCKER_HOST || env.DOCKER_CONTEXT || env.DOCKER_CONFIG) return null;
  const context = currentContext();
  if (context !== null && context !== 'default') return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CPU_TIMEOUT_MS); });
  const work = async (): Promise<CreateCpuSample | null> => {
    const stats = runStats().catch(() => null);
    const before = cpus();
    await delay(CPU_SAMPLE_MS);
    const after = cpus();
    const busyShare = hostBusyShare(before, after);
    if (busyShare === null) return null;
    const sample: CreateCpuSample = { hostCores: after.length, busyShare, busiest: null };
    if (!isCpuSaturated(busyShare)) return sample;
    // Ranking is best effort, with its own shorter budget: a late or failed `docker stats` leaves the
    // host reading intact (the whole measurement still ends before CPU_TIMEOUT_MS).
    let rankTimer: ReturnType<typeof setTimeout> | undefined;
    const rankBudget = new Promise<null>((resolve) => { rankTimer = setTimeout(() => resolve(null), Math.max(0, CPU_TIMEOUT_MS - 500 - (Date.now() - startedAt))); });
    const rank = async (): Promise<string[] | null> => {
      const out = await stats;
      const ranked = out === null ? null : rankStats(out, container);
      if (!ranked) return null;
      const top = ranked.slice(0, 3).map((r) => r.name);
      const names = await agentNames(top).catch(() => new Map<string, string>());
      return top.map((n) => names.get(n) ?? n);
    };
    // Stats and the name lookup share one budget; when it runs out the host reading still stands.
    sample.busiest = await Promise.race([rank().catch(() => null), rankBudget]).finally(() => { if (rankTimer) clearTimeout(rankTimer); });
    return sample;
  };
  try {
    return await Promise.race([work().catch(() => null), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createGatewayFailureMessage(
  outcome: 'crashed' | 'timeout',
  timeoutMs: number,
  emulated: boolean,
  removed: string,
  cpu: CreateCpuSample | null,
  logFile: string | null = null,
): string {
  const emulationHint = emulated ? ' (the image runs under emulation on this host, so it is slower)' : '';
  const where = logFile
    ? ` The gateway's last output was saved as create-failures/${logFile} in the Rev4a data directory.`
    : '';
  if (outcome === 'crashed') {
    return `The agent's gateway stopped while starting (the container exited or restarted)${emulationHint}. ${removed}${where}`;
  }
  const message = `Container started but its gateway did not finish starting within ${timeoutMs / 1000}s${emulationHint}`;
  if (cpu && isCpuSaturated(cpu.busyShare)) {
    const usage = `${(cpu.busyShare * cpu.hostCores).toFixed(1)} of ${cpu.hostCores} cores busy`;
    const detail = cpu.busiest && cpu.busiest.length ? `${usage}; busiest: ${cpu.busiest.slice(0, 3).join(', ')}` : usage;
    return `${message}: the host CPU was saturated (${detail}). ${removed} Try again when the busy agents have finished, or stop them.${where}`;
  }
  return `${message}. ${removed} Try again.${where}`;
}
