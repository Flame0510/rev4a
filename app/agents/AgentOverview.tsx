'use client';

import Link from 'next/link';
import { Badge, Button, Pill, PropertyList, Surface, UsageWindowRow } from '../components/ui';
import { EXPERIMENTAL_LABEL } from '../subscriptions/providers';
import { usagePaceTitle } from '../subscriptions/usage';
import { SUBSCRIPTION_PROVIDERS } from '@/lib/subscription-providers';
import { hasFailingModelHealth } from '@/lib/agent-list-order';
import { needsModelSetup } from '@/lib/agent-model-setup';
import type { AgentPanelTab } from '@/lib/agent-panel-tabs';
import { useAgentSubscriptions } from './useAgentSubscriptions';

export interface AgentModelSummaryRow {
  primary: string | null;
  health: string;
  fallbackCount: number;
  firstFallback?: string | null;
}

export function cardModelHealth(row?: AgentModelSummaryRow): string | undefined {
  // Bare subscription models are intentionally outside the Rev4a catalogue.
  return row?.primary?.startsWith('openai/') || row?.primary?.startsWith('anthropic/')
    ? 'subscription'
    : row?.health;
}

/** Distinguish bare subscription references from the same model routed through the paid proxy. */
function modelLabel(ref: string): string {
  if (ref.startsWith('openai/')) return `${ref.slice('openai/'.length)} · ChatGPT`;
  if (ref.startsWith('anthropic/')) return `${ref.slice('anthropic/'.length)} · Claude`;
  return ref.replace(/^rev4a\//, '');
}

export function AgentModelSummary({ row }: { row?: AgentModelSummaryRow }) {
  if (needsModelSetup(row)) return <Pill tone="warning" title="Connect a subscription or add an API key">No model</Pill>;
  if (!row?.primary) return null;

  const health = cardModelHealth(row);
  const tone = hasFailingModelHealth(health) ? 'danger' : health === 'deprecated' ? 'warning' : 'neutral';
  const chip = health === 'missing' ? 'NOT IN CATALOGUE'
    : health === 'disabled' ? 'NOT ENABLED'
    : health === 'out-of-sync' ? 'OUT OF SYNC'
    : health === 'deprecated' ? 'DEPRECATED'
    : row.fallbackCount === 0 ? 'NO FALLBACK' : null;
  return (
    <>
      <span className="agent-model-summary">
        {modelLabel(row.primary)}
        {row.firstFallback && (
          <span className="agent-model-summary__fallback">
            {' ↳ '}{modelLabel(row.firstFallback)}
            {row.fallbackCount > 1 && ` +${row.fallbackCount - 1}`}
          </span>
        )}
      </span>
      {chip && <Badge tone={tone}><span className="agent-model-summary__chip">{chip}</span></Badge>}
    </>
  );
}

function SubscriptionSummary({ agentId, running, revision }: { agentId: string; running: boolean; revision: number }) {
  const subscriptions = useAgentSubscriptions(agentId, running, revision);
  const reading = running && SUBSCRIPTION_PROVIDERS.some(({ id }) => !subscriptions[id]);
  const allDisconnected = SUBSCRIPTION_PROVIDERS.every(({ id }) => subscriptions[id]?.state === 'disconnected');
  const unsupported = SUBSCRIPTION_PROVIDERS.every(({ id }) => {
    const state = subscriptions[id]?.state;
    return state === 'unsupported' || state === 'disconnected';
  }) && !allDisconnected;

  return (
    <Surface compact className="agent-overview__block">
      <h3 className="ui-kicker">Subscriptions</h3>
      {SUBSCRIPTION_PROVIDERS.map(({ id, shortName, experimental }) => {
        const row = subscriptions[id];
        if (row?.state === 'error') return <p className="ui-muted" key={id}>{shortName}: {row.message}</p>;
        if (row?.state === 'unsupported' && !unsupported) {
          return <p className="ui-muted" key={id}>{shortName} is unavailable for this OpenClaw version.</p>;
        }
        if (row?.state !== 'connected') return null;
        const plan = row.plan || row.usage?.plan;
        return (
          <div className="agent-overview__account" key={id}>
            <div className="agent-overview__row">
              <strong>{shortName}</strong>
              {experimental && <Pill>{EXPERIMENTAL_LABEL}</Pill>}
              {plan && <span>{plan}</span>}
            </div>
            {row.email && <p className="ui-muted">{row.email}</p>}
            {row.usageLoading && (
              <p className="agent-overview__row ui-muted" role="status">
                <span className="ui-spinner" aria-hidden="true" /> Loading usage…
              </p>
            )}
            {row.usage?.windows.map((window) => (
              <UsageWindowRow key={window.label} window={window} paceTitle={usagePaceTitle(id, window.label)} />
            ))}
            {row.usageError && <p className="ui-muted">{row.usageError}</p>}
          </div>
        );
      })}
      {reading && <p className="ui-muted" role="status">Checking subscriptions…</p>}
      {!running && <p className="ui-muted">Start this agent to check its subscriptions.</p>}
      {allDisconnected && <p className="ui-muted">No subscription connected</p>}
      {unsupported && <p className="ui-muted">Subscriptions are unavailable for this OpenClaw version.</p>}
      <p className="ui-muted">Usage is shared by every agent on this account.</p>
      <Link href="/subscriptions" className="ui-link">Manage subscriptions →</Link>
    </Surface>
  );
}

interface AgentOverviewProps {
  agent: {
    agentId: string; state: string; status: string; template: string | null; openclawVersion?: string | null;
    portsDiffer?: boolean; updateAvailable?: boolean; newBuildAvailable?: boolean;
  };
  model?: AgentModelSummaryRow;
  modelSummaryLoaded: boolean;
  modelRevision: number;
  activityLabel: string | null;
  image: string;
  ports: string;
  gatewayState?: string;
  pendingBrowsers: number;
  onTabChange: (tab: AgentPanelTab) => void;
}

export default function AgentOverview({
  agent, model, modelSummaryLoaded, modelRevision, activityLabel, image, ports, gatewayState, pendingBrowsers, onTabChange,
}: AgentOverviewProps) {
  const running = agent.state === 'running';
  const missing = needsModelSetup(model);
  const attention = [
    { show: agent.state === 'dead', tab: 'maintenance', label: 'The container is dead' },
    { show: agent.state === 'restarting', tab: 'maintenance', label: 'The container keeps restarting' },
    { show: missing, tab: 'model', label: 'No model' },
    { show: hasFailingModelHealth(cardModelHealth(model)), tab: 'model', label: 'Model needs attention' },
    { show: running && gatewayState === 'not_ready', tab: 'access', label: 'Gateway not ready' },
    { show: pendingBrowsers > 0, tab: 'access', label: pendingBrowsers === 1 ? '1 browser waiting' : `${pendingBrowsers} browsers waiting` },
    { show: agent.portsDiffer, tab: 'maintenance', label: 'Ports differ · Recreate' },
    { show: agent.updateAvailable, tab: 'maintenance', label: 'OpenClaw update available' },
    { show: agent.newBuildAvailable, tab: 'maintenance', label: 'New OpenClaw build · Recreate' },
  ] as const;
  const issues = attention.filter(({ show }) => show);

  function tabLink(tab: AgentPanelTab, label: string) {
    return <Button type="button" variant="ghost" size="sm" onClick={() => onTabChange(tab)}>{label} →</Button>;
  }

  return (
    <div className="agent-overview">
      <SubscriptionSummary agentId={agent.agentId} running={running} revision={modelRevision} />
      <Surface compact className="agent-overview__block">
        <h3 className="ui-kicker">Model</h3>
        <div className="agent-overview__row">
          {missing ? <p className="ui-muted">No model set</p>
            : model?.primary ? <AgentModelSummary row={model} />
            : <p className="ui-muted">{modelSummaryLoaded ? 'Model status unavailable' : 'Loading model…'}</p>}
        </div>
        {tabLink('model', missing ? 'Set up the model' : 'Change model')}
      </Surface>
      <Surface compact className="agent-overview__block">
        <h3 className="ui-kicker">Needs attention</h3>
        {issues.length || activityLabel ? (
          <ul className="agent-overview__issues">
            {activityLabel && <li>{tabLink('maintenance', activityLabel)}</li>}
            {issues.map(({ label, tab }) => <li key={label}>{tabLink(tab, label)}</li>)}
          </ul>
        ) : <p className="ui-muted">Nothing needs attention</p>}
      </Surface>
      <Surface compact className="agent-overview__block">
        <h3 className="ui-kicker">At a glance</h3>
        <PropertyList wrap rows={[
          { label: 'State', value: agent.state },
          { label: 'Status', value: agent.status || 'Unknown' },
          { label: 'Template', value: agent.template || '—' },
          { label: 'Image', value: image || '—' },
          { label: 'Ports', value: ports || '—' },
          { label: 'OpenClaw', value: agent.openclawVersion || 'Unknown' },
        ]} />
        {tabLink('resources', 'View resources')}
      </Surface>
    </div>
  );
}
