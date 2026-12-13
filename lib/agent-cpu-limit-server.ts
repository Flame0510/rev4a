import { cpuUpdateArgs, parseCpuLimitCores, readCpuLimitCores } from '@/lib/agent-cpu-limit';
import { dockerCoreCount, runDocker } from '@/lib/agent-images';
import { inspectAgentContainer, type AgentContainerInspect } from '@/lib/agent-recreate';

/** Docker did not say how many cores it has, so a limit cannot be checked. */
export class CoreCountUnknownError extends Error {}

/** For display: a slow or stopped Docker must not hold a page, so null after 3 seconds or on a failed read. */
export async function displayCoreCount(): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3_000); });
  try {
    return await Promise.race([dockerCoreCount().catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Refuse a limit above what Docker has. No limit needs no answer from Docker. Returns the core count to show. */
export async function checkCpuLimitCores(limitCores: number | null): Promise<number | null> {
  if (limitCores === null) return displayCoreCount();
  const cores = await dockerCoreCount().catch(() => {
    throw new CoreCountUnknownError('Docker did not report how many cores it has, so the CPU limit cannot be checked. Try again.');
  });
  parseCpuLimitCores(limitCores, cores);
  return cores;
}

/** The status of a refused limit: the value is wrong, or Docker cannot answer now. */
export function cpuLimitErrorStatus(error: unknown): 400 | 503 {
  return error instanceof CoreCountUnknownError ? 503 : 400;
}

export interface CpuLimitInfo {
  limitCores: number | null;
  /** Docker's cores; null when it did not say. */
  hostCores: number | null;
  cpusetCpus: string | null;
}

export function cpuLimitInfo(container: AgentContainerInspect, hostCores: number | null): CpuLimitInfo {
  const config = container.HostConfig;
  return {
    limitCores: readCpuLimitCores(config),
    hostCores,
    cpusetCpus: config?.CpusetCpus || null,
  };
}

export async function inspectCpuLimit(agentId: string): Promise<AgentContainerInspect | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Docker inspect timed out')), 5_000);
  try {
    return await inspectAgentContainer(agentId, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Apply an already validated limit to the inspected container without restarting it. */
export async function applyCpuLimit(container: AgentContainerInspect, limitCores: number): Promise<void> {
  // Target the inspected ID so a concurrently replaced name cannot redirect this command.
  if (!container.Id) throw new Error('The agent container could not be inspected');
  await runDocker(['update', ...cpuUpdateArgs(container.HostConfig, limitCores), container.Id], { timeoutMs: 30_000 });
}
