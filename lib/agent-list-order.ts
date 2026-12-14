import type { AgentPanelTab } from './agent-panel-tabs';

export type AgentSort = 'name' | 'status';
export type AgentFilter = 'all' | 'running' | 'stopped' | 'attention';

interface AgentIdentity {
  agentId: string;
  name: string;
  displayName?: string | null;
}

function compareNames(a: AgentIdentity, b: AgentIdentity): number {
  const byName = (a.displayName || a.name).localeCompare(b.displayName || b.name, undefined, {
    sensitivity: 'base',
    numeric: true,
  });
  return byName || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);
}

function statusRank(state: string): number {
  if (state === 'running') return 0;
  if (state === 'exited' || state === 'created' || state === 'dead') return 2;
  return 1;
}

/**
 * Splits the list into the pinned group and the rest. Pinned agents keep the order in which they
 * were pinned (the order of `pinned`, oldest first), whatever the sort mode, so a pinned agent stays
 * in the same place; the rest follows `sort`.
 */
export function sortAgents<T extends AgentIdentity & { state: string }>(
  list: readonly T[], sort: AgentSort, pinned: readonly string[],
): { pinned: T[]; others: T[] } {
  const pinRank = new Map<string, number>();
  pinned.forEach((id, index) => { if (!pinRank.has(id)) pinRank.set(id, index); });
  const groups: { pinned: T[]; others: T[] } = { pinned: [], others: [] };
  for (const agent of list) {
    (pinRank.has(agent.agentId) ? groups.pinned : groups.others).push(agent);
  }
  const compare = sort === 'status'
    ? (a: T, b: T) => statusRank(a.state) - statusRank(b.state) || compareNames(a, b)
    : compareNames;
  groups.pinned.sort((a, b) => (pinRank.get(a.agentId) ?? 0) - (pinRank.get(b.agentId) ?? 0));
  groups.others.sort(compare);
  return groups;
}

/** Lower case without accents, so "emile" finds "Émile" (the name sort ignores accents too). */
function foldForSearch(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function matchesSearch(
  agent: AgentIdentity, query: string, primaryModel?: string | null, primaryModelLabel?: string,
): boolean {
  const term = foldForSearch(query.trim());
  return !term || [agent.displayName, agent.name, agent.agentId, primaryModel, primaryModelLabel]
    .some((value) => !!value && foldForSearch(value).includes(term));
}

export function emptyListMessage({ query, filter, counts, agentsTotal, attentionChecked }: {
  query: string;
  filter: AgentFilter;
  counts: Readonly<Record<AgentFilter, number>>;
  agentsTotal: number;
  attentionChecked: boolean;
}): string {
  const term = query.trim();
  if (term && counts[filter] > 0) return `No agents match "${term}"`;
  if (filter === 'attention') {
    return attentionChecked ? 'No agents need attention' : 'Still checking which agents need attention…';
  }
  if (filter === 'running') return 'No running agents';
  if (filter === 'stopped') return 'No stopped agents';
  return agentsTotal === 0 ? 'No agents yet' : 'No agents found';
}

export function hasFailingModelHealth(health?: string): boolean {
  return health === 'missing' || health === 'disabled' || health === 'out-of-sync';
}

interface AttentionInput {
  state: string;
  modelMissing?: boolean;
  modelHealth?: string;
  gatewayState?: string;
  pendingBrowsers?: number;
  portsDiffer?: boolean;
  versionRetired?: boolean;
}

export function attentionReasons(input: AttentionInput): { key: string; tab: AgentPanelTab; label: string }[] {
  const reasons: { key: string; tab: AgentPanelTab; label: string }[] = [];
  if (input.state === 'dead') reasons.push({ key: 'dead', tab: 'maintenance', label: 'The container is dead' });
  if (input.state === 'restarting') reasons.push({ key: 'restarting', tab: 'maintenance', label: 'The container keeps restarting' });
  if (input.modelMissing === true) reasons.push({ key: 'no-model', tab: 'model', label: 'No model' });
  if (hasFailingModelHealth(input.modelHealth)) reasons.push({ key: 'model-health', tab: 'model', label: 'Model needs attention' });
  if (input.state === 'running' && input.gatewayState === 'not_ready') {
    reasons.push({ key: 'gateway', tab: 'access', label: 'Gateway not ready' });
  }
  const pending = input.pendingBrowsers ?? 0;
  if (pending > 0) reasons.push({ key: 'browsers', tab: 'access', label: pending === 1 ? '1 browser waiting' : `${pending} browsers waiting` });
  if (input.portsDiffer === true) reasons.push({ key: 'ports', tab: 'maintenance', label: 'Ports differ · Recreate' });
  if (input.versionRetired === true) reasons.push({ key: 'version', tab: 'maintenance', label: 'OpenClaw version no longer supported' });
  return reasons;
}

export function needsAttention(input: AttentionInput): boolean {
  return attentionReasons(input).length > 0;
}

export function parseAgentSort(value: unknown): AgentSort {
  return value === 'status' ? 'status' : 'name';
}

export function parseAgentFilter(value: unknown): AgentFilter {
  if (value === 'exited') return 'stopped';
  return value === 'running' || value === 'stopped' || value === 'attention' ? value : 'all';
}
