import { isDeepStrictEqual } from 'node:util';
import { compareVersions } from '@/lib/agent-versions';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import adapters from '@/lib/claude-context-adapters.json';
import {
  CLAUDE_CONTEXT_CAP_SCRIPT,
  type ClaudeContextCatalogModel,
  type ClaudeContextModelRow,
  type ClaudeContextRead,
} from '@/lib/claude-context-cap-script';
import { OPENCLAW_RELOAD_TIMEOUT_MS } from '@/lib/credentials/native';
import { dockerExec, dockerExecWithInput } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';

// minVersion is the first OpenClaw release with Claude Code's auto-compaction window forwarding.
// defaultCap is the window added on connect and startup when an operator has not set one.
// versions keys are exact, verified OpenClaw releases. Each staticCatalogPath points to the
// Anthropic plugin manifest for that release. Its static rows accept id/name/cap overrides.
// fullRows supplies metadata for remote-only models that a config row would otherwise replace.
// Add a version by adding one verified entry. OpenClaw's remote catalogue is never read.
interface ClaudeContextAdapter {
  staticCatalogPath: string;
  fullRows: Record<string, Omit<ClaudeContextCatalogModel, 'id'> & {
    reasoning: boolean;
    input: string[];
    maxTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  }>;
}

const versions: Readonly<Record<string, ClaudeContextAdapter>> = adapters.versions;
const catalogPaths = JSON.stringify(Object.fromEntries(
  Object.entries(versions).map(([version, adapter]) => [version, adapter.staticCatalogPath]),
));
const READ_TIMEOUT_MS = 15_000;

const CAP_VALUES = [200000, 300000, 400000, 500000, 1000000] as const;
type CapValue = typeof CAP_VALUES[number];
export function isClaudeContextCapValue(value: unknown): value is CapValue {
  return typeof value === 'number' && CAP_VALUES.some((cap) => cap === value);
}

type AutoMode = { mode: 'auto' };
type ExplicitMode = { mode: 'explicit'; value: CapValue };
type Mode = AutoMode | ExplicitMode;
type Unavailable = 'not-claude' | 'unsupported-version' | 'unknown-version' | 'replace-mode' | 'include'
  | 'invalid-shape' | 'custom-fields' | 'catalogue-missing';
type ReadBackConflict = Unavailable | 'version-changed' | 'rows-changed';
type Decision = { result: Unavailable | 'already' } | { result: 'write'; models: ClaudeContextModelRow[]; changed: number };
type AutoResult = Unavailable | 'already' | 'written' | 'failed';
type ExplicitResult =
  | { ok: true; result: 'written' | 'already'; status: ClaudeContextStatus }
  | { ok: false; reason: Unavailable }
  | { ok: false; reason: 'failed'; conflict?: ReadBackConflict };

export interface ClaudeContextStatus {
  supported: boolean;
  reason?: Unavailable;
  version: string | null;
  value: number | 'mixed' | null;
  defaultCap: number;
  models: { id: string; contextTokens: number | null; contextWindow: number }[];
}

function agentModels(read: ClaudeContextRead):
  | { reason: Unavailable }
  | { adapter: ClaudeContextAdapter; catalogue: ClaudeContextCatalogModel[]; rows: ClaudeContextModelRow[] } {
  if (read.hasInclude) return { reason: 'include' };
  if (read.claude === null) return { reason: 'invalid-shape' };
  if (!read.claude) return { reason: 'not-claude' };
  if (!read.version) return { reason: 'unknown-version' };
  if (compareVersions(read.version, adapters.minVersion) < 0) return { reason: 'unsupported-version' };
  if (!Object.hasOwn(versions, read.version)) return { reason: 'unknown-version' };
  if (read.mode === 'replace') return { reason: 'replace-mode' };
  const { anthropic } = read;
  if (anthropic === 'custom-fields') return { reason: 'custom-fields' };
  if (anthropic !== null && (typeof anthropic !== 'object' || Array.isArray(anthropic))) {
    return { reason: 'invalid-shape' };
  }
  const rows = anthropic?.models === undefined ? [] : anthropic.models;
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.id !== 'string' || !row.id
    || typeof row.name !== 'string' || !row.name)
    || new Set(rows.map(({ id }) => id)).size !== rows.length) {
    return { reason: 'invalid-shape' };
  }
  if (!read.catalogue) return { reason: 'catalogue-missing' };
  return { adapter: versions[read.version], catalogue: read.catalogue, rows };
}

function targetModels(adapter: ClaudeContextAdapter, catalogue: ClaudeContextCatalogModel[], cap: number) {
  const targets = new Map<string, ClaudeContextCatalogModel>();
  for (const { id, name, contextWindow } of catalogue) {
    if (contextWindow > cap) targets.set(id, { id, name, contextWindow });
  }
  for (const [id, row] of Object.entries(adapter.fullRows)) targets.set(id, { id, ...row });
  return targets;
}

/**
 * Patch arrays replace wholesale. Keep existing rows in their original order with every field,
 * and append missing targets only. Both modes target every adapter full row and fill in absent
 * metadata keys. Auto targets static windows above the default cap and preserves existing caps.
 * Explicit saves target static windows above the smallest preset and assign the selected value
 * to every target. Non-target rows are copied as-is in both modes.
 */
export function decideClaudeContextCap(read: ClaudeContextRead, mode: Mode): Decision {
  const state = agentModels(read);
  if ('reason' in state) return { result: state.reason };

  const cap = mode.mode === 'auto' ? adapters.defaultCap : mode.value;
  const { adapter, catalogue, rows } = state;
  const missing = targetModels(adapter, catalogue, mode.mode === 'auto' ? adapters.defaultCap : CAP_VALUES[0]);
  let changed = 0;
  const models = rows.map((row) => {
    if (!missing.delete(row.id)) return row;
    const fullRow = Object.hasOwn(adapter.fullRows, row.id) ? adapter.fullRows[row.id] : undefined;
    const fillMetadata = fullRow && Object.keys(fullRow).some((key) => !Object.hasOwn(row, key));
    const updateCap = mode.mode === 'auto' ? !Object.hasOwn(row, 'contextTokens') : row.contextTokens !== cap;
    if (!fillMetadata && !updateCap) return row;
    changed++;
    const merged = { ...fullRow, ...row };
    if (updateCap) merged.contextTokens = cap;
    return merged;
  });

  for (const { id, name } of missing.values()) {
    const fullRow = adapter.fullRows[id];
    const metadata = Object.hasOwn(adapter.fullRows, id) ? fullRow : { name };
    models.push({ id, ...metadata, contextTokens: cap });
    changed++;
  }
  return changed === 0 ? { result: 'already' } : { result: 'write', models, changed };
}

export function claudeContextStatus(read: ClaudeContextRead): ClaudeContextStatus {
  const base = { version: read.version, defaultCap: adapters.defaultCap };
  const state = agentModels(read);
  if ('reason' in state) return { ...base, supported: false, reason: state.reason, value: null, models: [] };
  const { adapter, catalogue, rows } = state;
  // GET reports the same targets as an explicit save. Unset rows have no stored contextTokens.
  const stored = new Map(rows.map((row) => [row.id, row]));
  const models = Array.from(targetModels(adapter, catalogue, CAP_VALUES[0]).values(), ({ id, contextWindow }) => ({
    id,
    contextWindow,
    contextTokens: stored.get(id)?.contextTokens ?? null,
  }));
  const values = new Set(models.map(({ contextTokens }) => contextTokens));
  const value = values.size > 1 ? 'mixed' : values.values().next().value ?? null;
  return { ...base, supported: true, value, models };
}

async function readContextCap(container: string): Promise<ClaudeContextRead> {
  const stdout = await dockerExec(container, ['node', '-e', CLAUDE_CONTEXT_CAP_SCRIPT, catalogPaths], {
    timeoutMs: READ_TIMEOUT_MS,
  });
  return JSON.parse(stdout) as ClaudeContextRead;
}

function readBackConflict(before: ClaudeContextRead, after: ClaudeContextRead, mode: Mode,
  expectedRows: ClaudeContextModelRow[]): ReadBackConflict | undefined {
  if (after.version !== before.version) return 'version-changed';
  const verified = decideClaudeContextCap(after, mode);
  if (verified.result !== 'already' && verified.result !== 'write') return verified.result;
  const rows = typeof after.anthropic === 'object' ? after.anthropic?.models : undefined;
  // Recheck target coverage as well as the caps, order, and fields of the rows sent.
  if (verified.result === 'write' || !isDeepStrictEqual(rows, expectedRows)) return 'rows-changed';
}

export async function readClaudeContextStatus(container: string): Promise<ClaudeContextStatus> {
  return withAgentConfigLock(container, async () => claudeContextStatus(await readContextCap(container)));
}

export function ensureClaudeContextCap(container: string, mode: AutoMode): Promise<AutoResult>;
export function ensureClaudeContextCap(container: string, mode: ExplicitMode): Promise<ExplicitResult>;
export async function ensureClaudeContextCap(container: string, mode: Mode): Promise<AutoResult | ExplicitResult> {
  let result: AutoResult | ExplicitResult;
  try {
    result = await withAgentConfigLock(container, async () => {
      const before = await readContextCap(container);
      const decision = decideClaudeContextCap(before, mode);
      if (decision.result === 'already') {
        return mode.mode === 'auto' ? 'already' : { ok: true, result: 'already', status: claudeContextStatus(before) };
      }
      if (decision.result !== 'write') {
        return mode.mode === 'auto' ? decision.result : { ok: false, reason: decision.result };
      }

      const patch = { models: { providers: { anthropic: { models: decision.models } } } };
      let patchFailed = false;
      try {
        await dockerExecWithInput(container, gatewayCliArgv(['config', 'patch', '--stdin']), JSON.stringify(patch), {
          timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS,
        });
      } catch {
        // The patch can outlast the exec while the Gateway reloads. Read-back decides.
        patchFailed = true;
      }

      const after = await readContextCap(container);
      // A refused or lost patch that left the configuration exactly as it was is a failed write, not a
      // concurrent change: report it as such (PUT 502), never as a conflict (409).
      if (patchFailed && isDeepStrictEqual(before, after)) {
        return mode.mode === 'auto' ? 'failed' : { ok: false, reason: 'failed' };
      }
      const conflict = readBackConflict(before, after, mode, decision.models);
      if (conflict) {
        return mode.mode === 'auto' ? 'failed' : { ok: false, reason: 'failed', conflict };
      }

      const cap = mode.mode === 'auto' ? adapters.defaultCap : mode.value;
      console.log(`[claude] context cap ${cap} on ${decision.changed} models in ${container}`);
      return mode.mode === 'auto' ? 'written' : { ok: true, result: 'written', status: claudeContextStatus(after) };
    });
  } catch {
    result = mode.mode === 'auto' ? 'failed' : { ok: false, reason: 'failed' };
  }

  const reason = typeof result === 'string' ? result : result.ok ? undefined : result.reason;
  if (reason === 'unknown-version' || reason === 'invalid-shape' || reason === 'catalogue-missing' || reason === 'failed') {
    console.warn(`[claude] could not apply context cap in ${container}: ${reason}`);
  }
  return result;
}

/** One sequential pass in the dashboard process, where the config lock lives. */
export async function repairClaudeContextCapAtStartup(): Promise<void> {
  let checked = 0;
  let written = 0;
  let busy = 0;
  let customFields = 0;
  try {
    const { listAgentContainers } = await import('@/lib/subscriptions');
    const { agentBusyReason } = await import('@/lib/agent-busy');
    for (const row of await listAgentContainers()) {
      if (!row.running) continue;
      checked++;
      const lifecycleClaim = new Set([row.agentId]);
      try {
        if (await agentBusyReason(row.agentId, { lifecycleClaim })) {
          busy++;
          continue;
        }
        const result = await ensureClaudeContextCap(row.container, { mode: 'auto' });
        if (result === 'written') written++;
        if (result === 'custom-fields') customFields++;
      } catch {
        console.warn(`[claude] could not check the context cap in ${row.container}`);
      } finally {
        lifecycleClaim.clear();
      }
    }
  } catch {
    console.warn('[claude] could not list agents for the context cap check on startup');
  }
  if (customFields > 0) console.warn(`[claude] context cap startup skipped ${customFields} agent(s): custom-fields`);
  console.log(`[claude] context cap startup check: ${checked} running agent(s), ${written} updated, ${busy} busy`);
}
