import { availableParallelism, cpus } from 'node:os';
import { cpuUpdateArgs, readCpuLimitCores } from '@/lib/agent-cpu-limit';
import { runDocker } from '@/lib/agent-images';
import { inspectAgentContainer, type AgentContainerInspect } from '@/lib/agent-recreate';

export function hostCpuCores(): number {
  return Math.max(1, availableParallelism?.() ?? cpus().length);
}

export interface CpuLimitInfo {
  limitCores: number | null;
  hostCores: number;
  cpusetCpus: string | null;
}

export function cpuLimitInfo(container: AgentContainerInspect): CpuLimitInfo {
  const config = container.HostConfig;
  return {
    limitCores: readCpuLimitCores(config),
    hostCores: hostCpuCores(),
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
