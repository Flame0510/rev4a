'use strict';

const NANO_CPUS_PER_CORE = 1_000_000_000;
const DEFAULT_CPU_PERIOD = 100_000;

/** Optional decimal cores. Pass the server's available core count for request validation. */
function parseCpuLimitCores(input, hostCores) {
  if (input == null || (typeof input === 'string' && input.trim() === '')) return null;
  const text = typeof input === 'string' ? input.trim() : typeof input === 'number' ? String(input) : '';
  if (!/^-?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(text)) {
    throw new Error('CPU limit must be a number of cores with at most two decimal places, like 0.5 or 2');
  }
  const cores = Number(text);
  if (cores < 0.1 || !Number.isSafeInteger(coresToNanoCpus(cores)) || (hostCores != null && cores > hostCores)) {
    const range = hostCores == null ? 'at least 0.1 cores' : `between 0.1 and ${hostCores} cores`;
    throw new Error(`CPU limit must be ${range}`);
  }
  return cores;
}

function coresToNanoCpus(cores) {
  return Math.round(cores * NANO_CPUS_PER_CORE);
}

function nanoCpusToCores(nanoCpus) {
  return Number.isSafeInteger(nanoCpus) && nanoCpus > 0 ? nanoCpus / NANO_CPUS_PER_CORE : null;
}

function cpuLimitArgs(nanoCpus) {
  if (nanoCpusToCores(nanoCpus) === null) return [];
  const remainder = nanoCpus % NANO_CPUS_PER_CORE;
  const whole = (nanoCpus - remainder) / NANO_CPUS_PER_CORE;
  const decimal = String(remainder).padStart(9, '0').replace(/0+$/, '');
  return ['--cpus', decimal ? `${whole}.${decimal}` : String(whole)];
}

/** The bandwidth cap, including containers configured directly with a CFS quota. */
function readCpuLimitCores(hostConfig) {
  const cores = nanoCpusToCores(hostConfig?.NanoCpus);
  if (cores !== null) return cores;
  return hostConfig?.CpuQuota > 0 ? hostConfig.CpuQuota / (hostConfig.CpuPeriod || DEFAULT_CPU_PERIOD) : null;
}

/** A container configured with CFS flags must keep that representation for a live update. */
function cpuUpdateArgs(hostConfig, cores) {
  if (nanoCpusToCores(hostConfig?.NanoCpus) !== null || (!hostConfig?.CpuQuota && !hostConfig?.CpuPeriod)) {
    return cpuLimitArgs(coresToNanoCpus(cores));
  }
  const hundredths = Math.round(cores * 100);
  const quota = (hundredths * (hostConfig.CpuPeriod || DEFAULT_CPU_PERIOD)) / 100;
  // Keep the existing period if it allows the exact cap in whole microseconds.
  // Docker requires at least 1000 microseconds of quota per period.
  if (Number.isInteger(quota) && quota >= 1000) return ['--cpu-quota', String(quota)];
  return ['--cpu-period', String(DEFAULT_CPU_PERIOD), '--cpu-quota', String(hundredths * (DEFAULT_CPU_PERIOD / 100))];
}

/** Docker accepts comma-separated logical CPU numbers and inclusive ranges. */
function cpusetFitsHost(cpuset, hostCores) {
  return cpuset.split(',').every((part) => {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return false;
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    return first <= last && last < hostCores;
  });
}

/** Undefined carries the bandwidth cap, null removes it, and a number replaces it. */
function rebuildCpuArgs(hostConfig, override, hostCores, onWarning) {
  const { NanoCpus, CpuQuota, CpuPeriod, CpusetCpus, CpuShares } = hostConfig ?? {};
  let nanoCpus = override === undefined ? NanoCpus : coresToNanoCpus(override ?? 0);
  let quota = CpuQuota;
  let cpuset = CpusetCpus;
  if (hostCores !== undefined) {
    if (override != null && override > hostCores) {
      throw new Error(`The requested CPU limit exceeds the Docker host's ${hostCores} cores`);
    }
    const carriedCores = override === undefined ? readCpuLimitCores(hostConfig) : null;
    if (carriedCores !== null && carriedCores > hostCores) {
      if (nanoCpusToCores(nanoCpus) !== null) nanoCpus = coresToNanoCpus(hostCores);
      else quota = hostCores * (CpuPeriod || DEFAULT_CPU_PERIOD);
      onWarning?.(`The saved CPU limit of ${carriedCores} cores was reduced to the Docker host's ${hostCores} cores`);
    }
    if (cpuset && !cpusetFitsHost(cpuset, hostCores)) {
      onWarning?.(`The saved CPU affinity "${cpuset}" was dropped because it refers to CPUs unavailable on the Docker host (${hostCores} cores)`);
      cpuset = undefined;
    }
  }
  const args = cpuLimitArgs(nanoCpus);
  // Docker forbids NanoCpus together with a custom CFS quota or period.
  if (override === undefined && args.length === 0) {
    if (Number.isSafeInteger(quota) && quota !== 0) args.push('--cpu-quota', String(quota));
    if (Number.isSafeInteger(CpuPeriod) && CpuPeriod > 0) args.push('--cpu-period', String(CpuPeriod));
  }
  if (cpuset) args.push('--cpuset-cpus', cpuset);
  if (Number.isSafeInteger(CpuShares) && CpuShares > 0) args.push('--cpu-shares', String(CpuShares));
  return args;
}

/** The write API requires an explicit value, including null or an empty string for removal. */
function parseCpuLimitRequest(body, hostCores, field = 'limitCores') {
  if (body === null || typeof body !== 'object' || !Object.hasOwn(body, field)) {
    throw new Error(`${field} is required. Send cores, or null for no limit`);
  }
  return parseCpuLimitCores(body[field], hostCores);
}

module.exports = { parseCpuLimitCores, parseCpuLimitRequest, coresToNanoCpus, nanoCpusToCores, cpuLimitArgs, readCpuLimitCores, cpuUpdateArgs, rebuildCpuArgs };
