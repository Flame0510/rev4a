export interface CpuHostConfig {
  NanoCpus?: number;
  CpuQuota?: number;
  CpuPeriod?: number;
  CpusetCpus?: string;
  CpuShares?: number;
}

/** Validates optional decimal cores. Null, undefined and empty text mean no limit. */
export function parseCpuLimitCores(input: unknown, hostCores?: number | null): number | null;
export function parseCpuLimitRequest(body: unknown, hostCores?: number | null, field?: string): number | null;
export function coresToNanoCpus(cores: number): number;
export function nanoCpusToCores(nanoCpus: unknown): number | null;
export function cpuLimitArgs(nanoCpus?: number | null): string[];
export function readCpuLimitCores(hostConfig?: CpuHostConfig | null): number | null;
export function cpuUpdateArgs(hostConfig: CpuHostConfig | null | undefined, cores: number): string[];
/** Undefined carries the bandwidth cap, null removes it, and a number replaces it. */
export function rebuildCpuArgs(
  hostConfig?: CpuHostConfig | null,
  override?: number | null,
  hostCores?: number,
  onWarning?: (message: string) => void,
): string[];
