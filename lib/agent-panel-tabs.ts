export const AGENT_PANEL_TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'model', label: 'Model' },
  { key: 'access', label: 'Access' },
  { key: 'resources', label: 'Resources' },
  { key: 'maintenance', label: 'Maintenance' },
  { key: 'info', label: 'Info' },
] as const;

export type AgentPanelTab = (typeof AGENT_PANEL_TABS)[number]['key'];

export function visitAgentPanelTab(
  visited: ReadonlySet<AgentPanelTab>, tab: AgentPanelTab,
): ReadonlySet<AgentPanelTab> {
  return visited.has(tab) ? visited : new Set([...visited, tab]);
}

const MODEL_HASH = '#model-section';

export function parseAgentPanelTab(value: unknown): AgentPanelTab {
  return AGENT_PANEL_TABS.find(({ key }) => key === value)?.key ?? 'overview';
}

export function hasLegacyModelLink(url: URL): boolean {
  return url.hash === MODEL_HASH || url.searchParams.get('setup') === '1';
}

/** Call after the legacy anchor has been handled, or the user has left it. */
export function agentPanelUrl(currentHref: string, agentId: string | null, tab: AgentPanelTab | null): string {
  const url = new URL(currentHref, 'https://rev4a.invalid');
  if (agentId === null) url.searchParams.delete('agent');
  else url.searchParams.set('agent', agentId);
  if (tab === null) url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  if (url.hash === MODEL_HASH) url.hash = '';
  return `${url.pathname}${url.search}${url.hash}`;
}
