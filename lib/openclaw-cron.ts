import { dockerExec, dockerExecNoFail } from '@/lib/docker-exec';
import { listAgentContainersCached } from '@/lib/agent-containers';
import { agentReadFailed, cachedAgentRead } from '@/lib/agent-read-cache';

import { gatewayCliArgv } from '@/lib/gateway-cli';
import { describeAgent, CONTAINER_NAME_RE } from '@/lib/agent-names';
import { isValidCronJobId } from '@/lib/cron-ids';

const cronGatewayUrls = [
  'http://127.0.0.1:3000',
  'http://127.0.0.1:18789',
];

/** A history answer without an `entries` array. */
const INVALID_ANSWER = 'Unexpected cron history response';

/**
 * A short, fixed category for one failed attempt. The raw message is never logged: it carries the CLI's
 * stderr and, for a bad answer, JSON.parse quotes the answer itself, so it can hold job output or secrets.
 */
export function cronFailureKind(error: unknown): string {
  if (error instanceof SyntaxError || error === INVALID_ANSWER) return 'invalid answer';
  const message = error instanceof Error ? error.message : '';
  if (/: timed out\b/.test(message)) return 'timed out';
  const exit = /: exit (\d{1,3})\b/.exec(message);
  if (exit) return `exit ${exit[1]}`;
  if (/Docker is not available/.test(message)) return 'Docker unavailable';
  return 'failed';
}

/** One line once every port failed: the port and the failure category of each attempt, nothing else. */
function warnCronFailure(containerName: string, operation: string, failures: Array<[string, unknown]>): void {
  const detail = failures.map(([url, error]) => `${url.slice(url.lastIndexOf(':') + 1)}: ${cronFailureKind(error)}`).join('; ');
  console.warn(`[cron] ${containerName}: ${operation} failed (${detail})`);
}

// ── Types ─────────────────────────────────────────────────────────────────

export interface CronSchedule {
  kind?: string;
  expr?: string;
  tz?: string;
  [key: string]: unknown;
}

export interface CronPayload {
  kind?: string;
  text?: string;
  message?: string;
  model?: string;
  fallbacks?: string[];
  [key: string]: unknown;
}

export interface CronState {
  lastStatus?: string;
  nextRunAtMs?: number | null;
  lastRunAtMs?: number | null;
  [key: string]: unknown;
}

export interface OpenClawCronJob {
  id?: string;
  name?: string;
  description?: string;
  agentId?: string;
  /** Rev4a's container label; distinct from the job's internal OpenClaw agentId. */
  rev4aAgentId?: string;
  containerName?: string;
  enabled?: boolean;
  schedule?: CronSchedule;
  scheduleExpr?: string;
  state?: CronState;
  payload?: CronPayload;
  createdAtMs?: number;
  updatedAtMs?: number;
  sessionTarget?: string;
  wakeMode?: string;
  source?: 'container';
  delivery?: {
    mode?: string;
    channel?: string;
    to?: string;
    accountId?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** One agent whose cron jobs could not be read (it did not answer, or answered garbage). */
export interface CronReadError {
  container: string;
  error: string;
}

export interface OpenClawCronListResult {
  ok: boolean;
  jobs: OpenClawCronJob[];
  total: number;
  /** True when Docker discovery failed, so there are no container results to report. */
  dockerUnavailable: boolean;
  /** Agents that were running but whose jobs could not be read. */
  errors: CronReadError[];
}

// ── Extract schedule expression ──────────────────────────────────────────

function extractScheduleExpr(job: OpenClawCronJob): string {
  if (job.scheduleExpr) return job.scheduleExpr;
  if (typeof job.schedule === 'string') return job.schedule;
  if (job.schedule && typeof job.schedule === 'object') {
    return (job.schedule as any).expr ?? '';
  }
  return '';
}

// ── Parse CLI output ─────────────────────────────────────────────────────

function parseCronListOutput(raw: string): unknown[] | null {
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { jobs?: unknown[] }).jobs)) {
      return (parsed as { jobs: unknown[] }).jobs;
    }
    return null;
  } catch {
    return null;
  }
}

function isCronJob(job: unknown): job is OpenClawCronJob & { id: string } {
  return job !== null && typeof job === 'object' && typeof (job as { id?: unknown }).id === 'string';
}

async function listJobsInContainer(containerName: string): Promise<OpenClawCronJob[]> {
  // Try both common agent gateway ports. Agents default to 3000 (OpenClaw
  // gateway --bind lan --port 3000) but may also run on 18789 (default).
  // Kept sequential on purpose: the second is a fallback for the first, so
  // firing both would double the load to discard one answer.
  const gatewayUrls = [
    'http://127.0.0.1:3000',
    'http://127.0.0.1:18789',
  ];

  for (const gwUrl of gatewayUrls) {
    const raw = await dockerExecNoFail(
      containerName,
      gatewayCliArgv(['cron', 'list', '--json', '--all'], { port: null }),
      { env: { OPENCLAW_GATEWAY_URL: gwUrl }, timeoutMs: 15000 },
    );
    if (!raw) continue;
    const parsed = parseCronListOutput(raw);
    if (!parsed) continue;
    if (parsed.every(isCronJob)) return parsed;
    throw new Error('The agent returned invalid cron jobs');
  }

  throw new Error('The agent did not answer');
}

// ── PATCH helpers ────────────────────────────────────────────────────────

const pendingCronWrites = new Map<string, Promise<boolean>>();

function queueCronWrite(containerName: string, jobId: string, write: () => Promise<boolean>): Promise<boolean> {
  const key = `${containerName}:${jobId}`;
  const previous = pendingCronWrites.get(key) ?? Promise.resolve();
  // Run after either outcome. Only the last queued write can clear the entry.
  const pending = previous.then(write, write).finally(() => {
    if (pendingCronWrites.get(key) === pending) pendingCronWrites.delete(key);
  });
  pendingCronWrites.set(key, pending);
  return pending;
}

async function toggleInContainer(containerName: string, jobId: string, enabled: boolean): Promise<boolean> {
  if (!isValidCronJobId(jobId)) return false;
  const failures: Array<[string, unknown]> = [];
  for (const gwUrl of cronGatewayUrls) {
    try {
      const action = enabled ? 'enable' : 'disable';
      await dockerExec(
        containerName,
        gatewayCliArgv(['cron', action, jobId], { port: null }),
        { env: { OPENCLAW_GATEWAY_URL: gwUrl }, timeoutMs: 10_000, rejectOnHostTimeout: true },
      );
      return true;
    } catch (error) {
      failures.push([gwUrl, error]);
    }
  }
  warnCronFailure(containerName, 'toggle', failures);
  return false;
}

// ── List: per-container cron ─────────────────────────────

export async function listOpenClawCronJobs({ useLastKnown = false }: { useLastKnown?: boolean } = {}): Promise<OpenClawCronListResult> {
  const seen = new Set<string>();
  const jobs: OpenClawCronJob[] = [];

  const containers = await listAgentContainersCached({ revalidate: true }).catch(() => null);
  if (!containers) return { ok: true, jobs, total: 0, dockerUnavailable: true, errors: [] };
  const agents = containers.filter((container) => container.active);
  const errors: CronReadError[] = [];

  // Agent container cron jobs, queried concurrently and merged in discovery order, so the
  // response doesn't shuffle between polls just because a container answered sooner.
  const perAgent = await Promise.all(agents.map((agent) =>
    cachedAgentRead('cron', agent, () => listJobsInContainer(agent.containerId), { useLastKnown }).catch(() => null),
  ));

  for (const [i, containerJobs] of perAgent.entries()) {
    const agent = agents[i];
    const { name, agentId: label } = agent;
    if (!containerJobs || agentReadFailed('cron', agent)) {
      errors.push({ container: name, error: 'The agent did not answer' });
    }
    if (!containerJobs) continue;
    const agentId = label || name;
    for (const raw of containerJobs) {
      const job = { ...raw };
      job.scheduleExpr = extractScheduleExpr(job);
      job.source = 'container';
      job.containerName = name;
      // Discovery owns this field. An upstream job cannot choose a different Rev4a agent.
      job.rev4aAgentId = agentId;
      if (!job.agentId) job.agentId = agentId;

      if (job.id && seen.has(job.id)) continue;

      jobs.push(job);
      if (job.id) seen.add(job.id);
    }
  }

  return { ok: true, jobs, total: jobs.length, dockerUnavailable: false, errors };
}

// ── Patch: always inside an agent container ─────────────────────────────

export interface CronPatchResult {
  ok: boolean;
  job?: OpenClawCronJob;
  error?: string;
  /** True when the request named no valid container (HTTP 400). */
  badRequest?: boolean;
}

// ── Cron run history ─────────────────────────────────────────────────────

export interface CronRunEntry {
  ts?: number;
  jobId?: string;
  action?: string;
  status?: string;
  error?: string;
  summary?: string;
  runId?: string;
  runAtMs?: number;
  durationMs?: number;
  nextRunAtMs?: number;
  model?: string;
  provider?: string;
  usage?: Record<string, number>;
  diagnostics?: {
    summary?: string;
    entries?: Array<{ ts?: number; source?: string; severity?: string; message?: string }>;
  };
  [key: string]: unknown;
}

export interface CronRunsResult {
  ok: boolean;
  entries: CronRunEntry[];
  error?: string;
}

const pendingCronRuns = new Map<string, Promise<CronRunsResult>>();

export async function getCronRuns(
  containerName: string,
  jobId: string,
  limit: number = 20,
): Promise<CronRunsResult> {
  if (!isValidCronJobId(jobId)) return { ok: false, entries: [], error: 'Invalid job id' };
  const key = `${containerName}:${jobId}:${limit}`;
  const existing = pendingCronRuns.get(key);
  if (existing) return existing;

  const pending = readCronRuns(containerName, jobId, limit).finally(() => {
    pendingCronRuns.delete(key);
  });
  pendingCronRuns.set(key, pending);
  return pending;
}

async function readCronRuns(containerName: string, jobId: string, limit: number): Promise<CronRunsResult> {
  const failures: Array<[string, unknown]> = [];
  for (const gwUrl of cronGatewayUrls) {
    try {
      const raw = await dockerExec(
        containerName,
        gatewayCliArgv(['cron', 'runs', '--id', jobId, '--limit', String(limit)], { port: null }),
        { env: { OPENCLAW_GATEWAY_URL: gwUrl }, timeoutMs: 15_000, rejectOnHostTimeout: true },
      );

      const parsed = JSON.parse(raw.trim()) as { entries?: CronRunEntry[] };
      // Accept both empty and populated entries arrays
      if (parsed && Array.isArray(parsed.entries)) {
        return { ok: true, entries: parsed.entries };
      }
      failures.push([gwUrl, INVALID_ANSWER]);
    } catch (error) {
      failures.push([gwUrl, error]);
    }
  }

  warnCronFailure(containerName, 'history', failures);
  return { ok: false, entries: [], error: 'Cannot connect to container gateway for runs' };
}

export async function patchCronJob(id: string, patch: Partial<OpenClawCronJob>): Promise<CronPatchResult> {
  const { enabled } = patch;
  if (typeof enabled !== 'boolean') {
    return { ok: false, error: 'Only the enabled field can be patched' };
  }

  if (!isValidCronJobId(id)) return { ok: false, error: 'Invalid job id', badRequest: true };

  const containerName = patch.containerName;
  if (typeof containerName !== 'string' || !CONTAINER_NAME_RE.test(containerName)) {
    return { ok: false, error: 'A valid containerName is required', badRequest: true };
  }

  const ok = await queueCronWrite(containerName, id, () => toggleInContainer(containerName, id, enabled));
  if (ok) return { ok: true, job: { id, enabled } as OpenClawCronJob };
  return { ok: false, error: `Failed to toggle cron in ${describeAgent(containerName)}` };
}

// ── Remove ─────────────────────────────────────────────────────────────

export interface CronRemoveResult {
  ok: boolean;
  error?: string;
  /** True when the request named no valid container (HTTP 400). */
  badRequest?: boolean;
}

async function removeInContainer(containerName: string, jobId: string): Promise<boolean> {
  if (!isValidCronJobId(jobId)) return false;
  const failures: Array<[string, unknown]> = [];
  for (const gwUrl of cronGatewayUrls) {
    try {
      await dockerExec(
        containerName,
        gatewayCliArgv(['cron', 'remove', jobId], { port: null }),
        { env: { OPENCLAW_GATEWAY_URL: gwUrl }, timeoutMs: 10_000, rejectOnHostTimeout: true },
      );
      return true;
    } catch (error) {
      failures.push([gwUrl, error]);
    }
  }
  warnCronFailure(containerName, 'remove', failures);
  return false;
}

export async function removeCronJob(id: string, containerName?: string): Promise<CronRemoveResult> {
  if (!isValidCronJobId(id)) return { ok: false, error: 'Invalid job id', badRequest: true };
  if (typeof containerName !== 'string' || !CONTAINER_NAME_RE.test(containerName)) {
    return { ok: false, error: 'A valid containerName is required', badRequest: true };
  }
  const ok = await queueCronWrite(containerName, id, () => removeInContainer(containerName, id));
  if (ok) return { ok: true };
  return { ok: false, error: `Failed to remove cron job in ${describeAgent(containerName)}` };
}
