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
  if (state === 'exited' || state === 'dead') return 2;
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

export function matchesSearch(agent: AgentIdentity, query: string, primaryModel?: string | null): boolean {
  const term = foldForSearch(query.trim());
  return !term || [agent.displayName, agent.name, agent.agentId, primaryModel]
    .some((value) => !!value && foldForSearch(value).includes(term));
}

export function hasFailingModelHealth(health?: string): boolean {
  return health === 'missing' || health === 'disabled' || health === 'out-of-sync';
}

export function needsAttention(input: {
  state: string;
  modelMissing?: boolean;
  modelHealth?: string;
  gatewayState?: string;
  pendingBrowsers?: number;
  portsDiffer?: boolean;
}): boolean {
  return input.modelMissing === true
    || hasFailingModelHealth(input.modelHealth)
    || (input.state === 'running' && input.gatewayState === 'not_ready')
    || (input.pendingBrowsers ?? 0) > 0
    || input.portsDiffer === true
    || input.state === 'dead'
    || input.state === 'restarting';
}

export function parseAgentSort(value: unknown): AgentSort {
  return value === 'status' ? 'status' : 'name';
}

export function parseAgentFilter(value: unknown): AgentFilter {
  if (value === 'exited') return 'stopped';
  return value === 'running' || value === 'stopped' || value === 'attention' ? value : 'all';
}
