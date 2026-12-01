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
import { dockerRequestJson } from '@/lib/docker-socket-path';
import { cleanName, primaryName } from '@/lib/docker-stats';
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
/** Above this many other running containers no ranking is attempted (one request each, all at once). */
const CPU_MAX_CONTAINERS = 32;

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

/** A raw line is cut to this before any processing (a secret is far shorter; bounds the work on hostile output). */
const RAW_LINE_LIMIT = 64 * 1024;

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
    const raw = stream.split('\n');
    if (raw.at(-1) === '') raw.pop();
    if (!raw.length) continue;
    const stamps = raw.map((line) => LOG_TIMESTAMP.exec(line.slice(0, 64))?.[1] ?? null);
    const bare = raw.map((line, i) => line.slice(stamps[i] ? stamps[i]!.length + 1 : 0, RAW_LINE_LIMIT));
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
    .map((line) => maskKnown(maskPatterns(line), secrets));
}

/** Write the tail to a new private file and prune old ones. Returns the file name, or null. */
function saveFailureLog(container: string, lines: string[], dataDir: string): string | null {
  const dir = createFailuresDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${container.replace(/[^A-Za-z0-9_.-]/g, '_')}-${stamp}.log`;
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).flatMap((f) => {
      try { return [{ f, at: fs.lstatSync(path.join(dir, f)).mtimeMs }]; } catch { return []; }
    }).sort((a, b) => a.at - b.at);
    for (const { f } of files.slice(0, Math.max(0, files.length - LOG_FILES_KEPT))) {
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
      const captured = error as { stdout?: string; stderr?: string } | null;
      if (!captured?.stdout && !captured?.stderr) throw error;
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

interface CpuCounters {
  cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
  system_cpu_usage?: number;
  online_cpus?: number;
}

function containerPercent(previous: CpuCounters | undefined, current: CpuCounters | undefined): number | null {
  if (!previous || !current) return null;
  const cpuBefore = previous.cpu_usage?.total_usage ?? NaN;
  const cpu = (current.cpu_usage?.total_usage ?? NaN) - cpuBefore;
  const systemBefore = previous.system_cpu_usage ?? 0;
  const system = (current.system_cpu_usage ?? 0) - systemBefore;
  const online = current.online_cpus || current.cpu_usage?.percpu_usage?.length || 0;
  const percent = cpu / system * online * 100;
  return cpuBefore >= 0 && systemBefore > 0 && system > 0 && Number.isFinite(system)
    && online > 0 && percent >= 0 && Number.isFinite(percent) ? percent : null;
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
  /** Up to three busiest other containers, or null when any of them could not be measured. */
  busiest: string[] | null;
}

/** Saturated at 80% of the host's CPU time or more (tolerance for float error). */
export function isCpuSaturated(busyShare: number): boolean {
  return Number.isFinite(busyShare) && busyShare >= 0.8 - 1e-9;
}

interface ListedContainer { Id: string; Names?: string[]; Labels?: Record<string, string> }

interface CpuDeps {
  request?: typeof dockerRequestJson;
  cpus?: () => HostTimes;
  platform?: string;
}

/**
 * One host CPU reading over CPU_SAMPLE_MS, taken only after a create timed out. The busy share
 * comes from the host's own counters (os.cpus()), which on Linux are the Docker host's: every
 * container is measured over the same interval by construction. Not measured when Node does not
 * run on the Docker host (Docker Desktop, or any non-Linux platform). The container snapshots
 * only rank the busiest others. Never throws; null when unknown. Bounded by CPU_TIMEOUT_MS.
 */
export async function measureCreateCpu(
  container: string,
  containerId: string,
  { request = dockerRequestJson, cpus = os.cpus, platform = process.platform }: CpuDeps = {},
): Promise<CreateCpuSample | null> {
  if (platform !== 'linux') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CPU_TIMEOUT_MS);
  const get = <T>(apiPath: string) => request<T>('GET', apiPath, 0, controller.signal);
  try {
    const [info, list] = await Promise.all([
      get<{ OperatingSystem?: string }>('/info'),
      get<ListedContainer[]>('/containers/json').catch(() => null),
    ]);
    if (info?.OperatingSystem === 'Docker Desktop') return null;
    const others = Array.isArray(list)
      ? list.filter((e) => e?.Id && e.Id !== containerId && primaryName(e.Names) !== container)
      : null;
    const rank = others !== null && others.length <= CPU_MAX_CONTAINERS;
    const snapshot = () => Promise.all((rank ? others! : []).map((e) =>
      get<{ cpu_stats?: CpuCounters }>(`/containers/${encodeURIComponent(e.Id)}/stats?stream=false&one-shot=true`)
        .then((s) => s?.cpu_stats, () => undefined)));

    // The host interval does not wait for any container request: a stalled stat only costs the ranking.
    const hostBefore = cpus();
    const before = snapshot();
    await delay(CPU_SAMPLE_MS, undefined, { signal: controller.signal });
    const hostAfter = cpus();
    const busyShare = hostBusyShare(hostBefore, hostAfter);
    if (busyShare === null) return null;
    let busiest: string[] | null = null;
    if (rank && isCpuSaturated(busyShare)) {
      const [beforeStats, after] = await Promise.all([before, snapshot()]);
      const samples = others!.map((entry, i) => ({ entry, percent: containerPercent(beforeStats[i], after[i]) }));
      if (samples.every((s) => s.percent !== null)) {
        busiest = await Promise.all(samples.filter((s) => (s.percent ?? 0) > 0)
          .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0)).slice(0, 3).map(async ({ entry }) => {
            const fallback = primaryName(entry.Names) || entry.Id.slice(0, 12);
            if (!entry.Labels?.AGENT_ID || controller.signal.aborted) return fallback;
            try {
              const inspect = await get<{ Config?: { Env?: string[] } }>(`/containers/${encodeURIComponent(entry.Id)}/json`);
              const env = inspect?.Config?.Env?.find((value) => value.startsWith('AGENT_NAME='));
              return cleanName(env?.slice('AGENT_NAME='.length), fallback) ?? fallback;
            } catch {
              return fallback;
            }
          }));
      }
    }
    return { hostCores: hostAfter.length, busyShare, busiest };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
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
