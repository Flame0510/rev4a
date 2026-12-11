/**
 * Rev4a application settings, kept in REV4A_DATA/settings.json.
 * The file is optional: a missing, unreadable or invalid one reads as "nothing saved" and never
 * throws. The directory is a parameter so tests can use a temp dir (the route passes REV4A_DATA).
 */
import * as fs from 'fs';
import * as path from 'path';
import { parseAgentSort, type AgentSort } from '@/lib/agent-list-order';

export interface Rev4aSettings {
  timezone?: string;
}

export interface AgentListPrefs {
  sort: AgentSort;
  pinned: string[];
}

const MAX_PINNED_AGENTS = 500;

declare global {
  // Shared by the delete and pin route bundles for the lifetime of the dashboard process.
  var __rev4aDeletedAgentIds: Set<string> | undefined;
}

/** Where the old Tools page kept the time zone (host path, VPS layout). Imported once, never written. */
export const LEGACY_SETTINGS_FILE = '/data/rev4a/settings.json';

export function settingsFile(dir: string): string {
  return path.join(dir, 'settings.json');
}

/** Every IANA zone this runtime knows, plus 'UTC' (some runtimes leave it out of the list). */
export function supportedTimezones(): string[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf('timeZone');
  } catch { /* old runtime: only UTC is accepted */ }
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}

/**
 * The canonical spelling of a zone the runtime knows (`europe/rome` -> `Europe/Rome`,
 * `utc` -> `UTC`), or null. Offsets such as "+01:00" are not zone names.
 */
export function canonicalTimezone(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value.length > 100) return null;
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

export function isValidTimezone(value: unknown): value is string {
  return canonicalTimezone(value) !== null;
}

/** The server's own zone; 'UTC' when it is unavailable or reported as UTC. */
export function serverTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz !== 'UTC' ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

function readJsonObject(file: string, rejectReadError = false): Record<string, unknown> | null {
  let contents: string;
  try {
    contents = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    if (rejectReadError && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return null;
  }
  try {
    const raw = JSON.parse(contents) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Written through a temp file and a rename, mode 0644. */
function writeSettings(dir: string, settings: Record<string, unknown>): void {
  const file = settingsFile(dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf-8', mode: 0o644 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

/**
 * One-time import: when the new file is absent and the legacy one holds a valid zone, copy it.
 * Never throws; a failed import just leaves the server default in place.
 */
function legacyTimezone(dir: string, legacyFile: string): string | null {
  if (fs.existsSync(settingsFile(dir))) return null;
  return canonicalTimezone(readJsonObject(legacyFile)?.timezone);
}

function importLegacy(dir: string, legacyFile: string): Rev4aSettings | null {
  try {
    const timezone = legacyTimezone(dir, legacyFile);
    if (!timezone) return null;
    const imported = { timezone };
    writeSettings(dir, imported);
    return imported;
  } catch {
    return null;
  }
}

export function readSettings(dir: string, legacyFile: string = LEGACY_SETTINGS_FILE): Rev4aSettings {
  const imported = importLegacy(dir, legacyFile);
  if (imported) return imported;
  const raw = readJsonObject(settingsFile(dir));
  return raw && isValidTimezone(raw.timezone) ? { timezone: canonicalTimezone(raw.timezone) ?? raw.timezone } : {};
}

export type TimezoneSource = 'saved' | 'env' | 'server';

/**
 * The zone every page uses: the saved one, else REV4A_TIMEZONE when it is a valid zone, else
 * the server's own. `env` is a parameter for tests.
 */
export function readTimezone(
  dir: string,
  legacyFile: string = LEGACY_SETTINGS_FILE,
  env: string | undefined = process.env.REV4A_TIMEZONE,
): { timezone: string; source: TimezoneSource } {
  const saved = readSettings(dir, legacyFile).timezone;
  if (saved) return { timezone: saved, source: 'saved' };
  const fromEnv = canonicalTimezone(env);
  if (fromEnv) return { timezone: fromEnv, source: 'env' };
  return { timezone: serverTimezone(), source: 'server' };
}

/**
 * Forget the saved zone (back to the default). Other keys in the file are kept. The file is
 * always written, even when it did not exist: its presence is what stops the legacy import.
 */
export function clearTimezone(dir: string): void {
  const { timezone: _removed, ...rest } = readJsonObject(settingsFile(dir)) ?? {};
  writeSettings(dir, rest);
}

/** `timezone` must be valid (see isValidTimezone); it is stored canonicalised. Other keys are kept. */
export function writeTimezone(dir: string, timezone: string): string {
  const canonical = canonicalTimezone(timezone);
  if (!canonical) throw new Error('timezone is not valid');
  const existing = readJsonObject(settingsFile(dir)) ?? {};
  writeSettings(dir, { ...existing, timezone: canonical });
  return canonical;
}

export function isValidAgentListId(value: unknown): value is string {
  // Match isValidAgentId in lib/container.ts without loading its Docker helpers.
  return typeof value === 'string' && value.length <= 64 && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}

function parseAgentListPrefs(value: unknown): AgentListPrefs {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const pinned = new Set<string>();
  if (Array.isArray(raw.pinned)) {
    for (const id of raw.pinned) {
      if (isValidAgentListId(id)) pinned.add(id);
      if (pinned.size === MAX_PINNED_AGENTS) break;
    }
  }
  return { sort: parseAgentSort(raw.sort), pinned: [...pinned] };
}

export function readAgentListPrefs(dir: string): AgentListPrefs {
  return parseAgentListPrefs(readJsonObject(settingsFile(dir))?.agentList);
}

function readForAgentListWrite(dir: string): Record<string, unknown> {
  const raw = readJsonObject(settingsFile(dir), true);
  if (raw) return raw;
  // A preference save can create settings.json before the first time zone read.
  const timezone = legacyTimezone(dir, LEGACY_SETTINGS_FILE);
  return timezone ? { timezone } : {};
}

export function writeAgentListSort(dir: string, sort: AgentSort): AgentListPrefs {
  if (sort !== 'name' && sort !== 'status') throw new Error('sort must be name or status');
  const existing = readForAgentListWrite(dir);
  const agentList = { ...parseAgentListPrefs(existing.agentList), sort };
  writeSettings(dir, { ...existing, agentList });
  return agentList;
}

/** Thrown when one more pin would pass MAX_PINNED_AGENTS: a client error (400), not a server fault. */
export class PinLimitError extends Error {
  constructor() { super(`At most ${MAX_PINNED_AGENTS} agents can be pinned`); this.name = 'PinLimitError'; }
}

export class AgentNotFoundError extends Error {
  constructor() { super('This agent no longer exists'); this.name = 'AgentNotFoundError'; }
}

/**
 * Pinning requires a fresh container snapshot. Unpinning is independent of Docker.
 * A pin of an agent with no container is dropped in the same write, unless `keepMissing` says the
 * agent is only between containers (a Recreate, Edit or Update replaces the container, so it is missing for a moment).
 */
export function setAgentPinned(
  dir: string,
  agentId: string,
  pinned: boolean,
  { existingIds, keepMissing }: { existingIds?: ReadonlySet<string>; keepMissing?: (id: string) => boolean } = {},
): AgentListPrefs {
  if (!isValidAgentListId(agentId)) throw new Error('Invalid agent id');
  if (pinned && (!existingIds?.has(agentId) || globalThis.__rev4aDeletedAgentIds?.has(agentId))) {
    throw new AgentNotFoundError();
  }
  const existing = readForAgentListWrite(dir);
  const agentList = parseAgentListPrefs(existing.agentList);
  const savedCount = agentList.pinned.length;
  if (pinned && existingIds) agentList.pinned = agentList.pinned.filter(id => id === agentId || existingIds.has(id) || keepMissing?.(id) === true);
  const dropped = savedCount - agentList.pinned.length;
  const index = agentList.pinned.indexOf(agentId);
  const changed = pinned !== (index !== -1);
  if (changed) {
    if (pinned) {
      if (agentList.pinned.length >= MAX_PINNED_AGENTS) throw new PinLimitError();
      agentList.pinned.push(agentId);
    } else {
      agentList.pinned.splice(index, 1);
    }
  }
  if (changed || dropped > 0) writeSettings(dir, { ...existing, agentList });
  if (dropped > 0) console.info(`[agents] dropped ${dropped} pin(s) of deleted agents`);
  return agentList;
}

export function forgetAgentPin(dir: string, agentId: string): void {
  if (isValidAgentListId(agentId)) setAgentPinned(dir, agentId, false);
}
