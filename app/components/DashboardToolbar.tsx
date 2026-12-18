'use client';

import type { AgentOption, FilterConfig, Period } from '@/lib/types';
import { PERIODS } from '@/lib/types';
import { groupAgentOptions } from '@/lib/patterns/sessionPresentation';
import { Button, Select, Switch } from './ui';

interface DashboardToolbarProps {
  filter: FilterConfig;
  onChange: (patch: Partial<FilterConfig>) => void;
  agents?: AgentOption[];
}

const periodOptions = PERIODS.map((period) => ({ value: period, label: period }));
const allAgents = { value: 'all', label: 'All agents' };

export function LineageAgentSelect({ agent, agents, onChange }: {
  agent: string;
  agents: AgentOption[];
  onChange: (agent: string) => void;
}) {
  if (agents.length < 2 && agent === allAgents.value) return null;
  const selectedAgent = agent === allAgents.value
    ? allAgents
    : agents.find((option) => option.value === agent);
  const agentOptions = selectedAgent ? [allAgents] : [allAgents, { value: agent, label: agent }];

  return (
    <div className="lineage-toolbar__agent" role="group" aria-label="Agent">
      <Select
        label="Agent"
        title={selectedAgent?.label ?? agent}
        options={agentOptions}
        groups={groupAgentOptions(agents)}
        value={agent}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

export default function DashboardToolbar({ filter, onChange, agents = [] }: DashboardToolbarProps) {
  return (
    <section className="toolbar lineage-toolbar" aria-label="Lineage filters">
      <div className="lineage-toolbar__period" role="group" aria-label="Period">
        <span className="toolbar-label" aria-hidden="true">Period</span>
        <div className="lineage-toolbar__period-buttons">
          {PERIODS.map((period) => (
            <Button
              key={period}
              type="button"
              size="sm"
              variant={filter.period === period ? 'primary' : 'secondary'}
              aria-pressed={filter.period === period}
              onClick={() => onChange({ period })}
            >
              {period}
            </Button>
          ))}
        </div>
      </div>
      <div className="lineage-toolbar__period-select">
        <Select
          label="Period"
          options={periodOptions}
          value={filter.period}
          onChange={(event) => onChange({ period: event.target.value as Period })}
        />
      </div>

      <LineageAgentSelect agent={filter.agent} agents={agents} onChange={(agent) => onChange({ agent })} />

      <div className="lineage-toolbar__switches">
        <Switch label="Active only" size="sm" checked={filter.showOnlyActive} onChange={(showOnlyActive) => onChange({ showOnlyActive })} />
        <Switch label="Show cron" size="sm" checked={filter.showCron} onChange={(showCron) => onChange({ showCron })} />
      </div>
    </section>
  );
}
