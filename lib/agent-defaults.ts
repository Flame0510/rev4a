/**
 * Defaults for new agents, kept in REV4A_DATA/agent-defaults.json
 * (`{ "memoryLimitMb": number | null, "cpuLimitCores": number | null }`). They only prefill the create wizard: nothing
 * here is ever applied to an agent that exists. Prefill tolerates a missing, unreadable
 * or invalid file. Writes require a readable file when one exists.
 */
import * as fs from 'fs';
import * as path from 'path';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { parseLimitMb } from '@/lib/agent-memory-limit';
import { parseCpuLimitCores } from '@/lib/agent-cpu-limit';

export interface AgentDefaults {
  /** Prefill for the create wizard's memory limit; null means none. */
  memoryLimitMb: number | null;
  cpuLimitCores: number | null;
}

function defaultsPath(): string {
  return path.join(REV4A_DATA, 'agent-defaults.json');
}

/**
 * The stored defaults. A missing file is empty; a file that cannot be READ (permissions, I/O) throws, so a
 * write never drops a value it could not see; a file that is not valid JSON is treated as empty, as before
 * CPU defaults existed, so saving from the dashboard repairs it.
 */
function readDefaultsFile(): { memoryLimitMb?: unknown; cpuLimitCores?: unknown } {
  let text: string;
  try {
    text = fs.readFileSync(defaultsPath(), 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as { memoryLimitMb?: unknown; cpuLimitCores?: unknown };
}

function storedOrNull<T>(parse: (v: unknown) => T, value: unknown): T | null {
  try { return parse(value) ?? null; } catch { return null; }
}

export function readAgentDefaults(): AgentDefaults {
  let raw: ReturnType<typeof readDefaultsFile>;
  try {
    raw = readDefaultsFile();
  } catch {
    return { memoryLimitMb: null, cpuLimitCores: null };
  }
  let memoryLimitMb: number | null = null;
  let cpuLimitCores: number | null = null;
  try { memoryLimitMb = parseLimitMb(raw.memoryLimitMb); } catch { /* ignore an invalid memory default */ }
  try { cpuLimitCores = parseCpuLimitCores(raw.cpuLimitCores); } catch { /* ignore an invalid CPU default */ }
  return { memoryLimitMb, cpuLimitCores };
}

/** Patch prevalidated values through a temp file and a rename, mode 0600. */
export function writeAgentDefaults(patch: Partial<AgentDefaults>): AgentDefaults {
  const raw = readDefaultsFile();
  const defaults = {
    // An invalid stored value (hand edit, older file) reads as none, so it never blocks the save that replaces it.
    memoryLimitMb: storedOrNull(parseLimitMb, raw.memoryLimitMb),
    cpuLimitCores: storedOrNull(parseCpuLimitCores, raw.cpuLimitCores),
    ...patch,
  };
  const file = defaultsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(defaults, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return defaults;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}
