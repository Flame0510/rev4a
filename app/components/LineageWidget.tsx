'use client';

import { useCallback, useEffect, useRef } from 'react';
import Link from 'next/link';
import type { AgentOption, FilterConfig, Session } from '@/lib/types';
import { filterToParams } from '@/lib/patterns/sessionPresentation';
import { LineageAgentSelect } from './DashboardToolbar';
import SessionTopology, { type SessionTopologyHandle } from './SessionTopology';
import { Button, Surface, Switch } from './ui';

interface LineageWidgetProps {
  sessions: Session[];
  agents: AgentOption[];
  filter: FilterConfig;
  setFilter: (patch: Partial<FilterConfig>) => void;
  selectSession: (uid: string) => void;
  loading: boolean;
}

const periods = ['1h', '1d', '7d'] as const;

export default function LineageWidget({ sessions, agents, filter, setFilter, selectSession, loading }: LineageWidgetProps) {
  const topologyRef = useRef<SessionTopologyHandle>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // The graph keeps its pan and zoom across a resize, which in this small box can leave the tree
  // out of view (a window made narrower, a phone rotated). Refit once the width settles.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    let width = box.clientWidth;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      clearTimeout(timer);
      timer = setTimeout(() => topologyRef.current?.resetView(), 200);
    });
    ro.observe(box);
    return () => { clearTimeout(timer); ro.disconnect(); };
  }, []);
  const selectAgent = useCallback((agent: string) => setFilter({ agent }), [setFilter]);
  const params = filterToParams(filter, null);

  return (
    <Surface as="article" className="cockpit__lineage">
      <div className="ui-card-head">
        <h2 className="ui-kicker ui-kicker--accent">Lineage</h2>
        <Link className="ui-link" href={`/lineage?${params}`}>Open in Lineage →</Link>
      </div>
      <div className="cockpit__lineage-filters">
        <div className="cockpit__filter-buttons" role="group" aria-label="Period">
          {periods.map((period) => (
            <Button
              key={period}
              type="button"
              size="sm"
              variant={filter.period === period ? 'primary' : 'secondary'}
              aria-pressed={filter.period === period}
              onClick={() => setFilter({ period })}
            >
              {period}
            </Button>
          ))}
        </div>
        <LineageAgentSelect agent={filter.agent} agents={agents} onChange={selectAgent} />
        <Switch label="Active only" size="sm" checked={filter.showOnlyActive} onChange={(showOnlyActive) => setFilter({ showOnlyActive })} />
      </div>
      <div ref={boxRef} className="cockpit__graph" aria-busy={loading}>
        {loading ? (
          <div className="empty-state"><span className="empty-state-msg">Loading lineage…</span></div>
        ) : (
          <SessionTopology
            ref={topologyRef}
            sessions={sessions}
            agents={agents}
            filter={filter.agent}
            onNodeClick={selectSession}
            onAgentClick={selectAgent}
            emptyMessage="No sessions in the selected period"
            wheelZoom={false}
            maxFitScale={1}
          />
        )}
      </div>
      <Button type="button" size="sm" variant="ghost" disabled={loading || !sessions.length} onClick={() => topologyRef.current?.resetView()}>
        Reset view
      </Button>
    </Surface>
  );
}
