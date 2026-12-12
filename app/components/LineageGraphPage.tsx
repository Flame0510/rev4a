'use client';

import { useCallback, useRef, useState } from 'react';
import { useResponsive } from '../design-system';
import type { Costs } from '@/lib/types';
import { useDashboard } from '@/lib/hooks/useDashboard';
import { useScreenshot } from '@/lib/hooks/useScreenshot';
import DashboardHeader from './DashboardHeader';
import DashboardToolbar from './DashboardToolbar';
import LiveFeed from './LiveFeed';
import CostBreakdown from './CostBreakdown';
import SessionTopology, { type SessionTopologyHandle } from './SessionTopology';
import SessionDrawer from './SessionDrawer';
import { Button, Tabs } from './ui';

interface LineageGraphPageProps {
  initialCosts?: Partial<Costs>;
}

const mobileViews = [
  { key: 'graph', label: 'Graph' },
  { key: 'feed', label: 'Feed' },
  { key: 'costs', label: 'Costs' },
] as const;

export default function LineageGraphPage({ initialCosts }: LineageGraphPageProps) {
  const {
    costs,
    sessionsTotal,
    liveSessionCount,
    filter,
    selectedSessionId,
    availableAgents,
    visibleSessions,
    visibleEvents,
    setFilter,
    selectSession,
    hasSessionsLoaded,
    hasCostLoaded,
  } = useDashboard({ initialCosts, defaultPeriod: '1d', rememberPeriod: true });

  const topologyRef = useRef<SessionTopologyHandle>(null);
  const isMobile = useResponsive('md');
  const { loading: screenshotLoading, takeScreenshot } = useScreenshot();
  const [mobileTab, setMobileTab] = useState<'graph' | 'feed' | 'costs'>('graph');

  const selectAgent = useCallback((container: string) => setFilter({ agent: container }), [setFilter]);
  const costScope = filter.agent === 'all' ? undefined : 'all-agents';

  return (
    <main className="shell lineage-shell">
      <DashboardHeader costs={costs} costScope={costScope} loading={!hasCostLoaded} hideLogo title="LINEAGE" />
      <DashboardToolbar filter={filter} onChange={setFilter} agents={availableAgents} />

      {isMobile && (
        <div className="lineage-mobile-views">
          <Tabs
            variant="fill"
            semantics="toggle"
            ariaLabel="Lineage view"
            items={mobileViews.map(({ key, label }) => ({
              label,
              active: mobileTab === key,
              onClick: () => setMobileTab(key),
            }))}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={takeScreenshot}
            loading={screenshotLoading}
            aria-label="Screenshot"
            aria-busy={screenshotLoading}
            title={screenshotLoading ? 'Taking screenshot…' : 'Screenshot'}
          >
            {!screenshotLoading && (
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
            )}
          </Button>
        </div>
      )}

      <section className="layout lineage-layout">
        {(!isMobile || mobileTab === 'graph') && (
          <article className="panel graph-panel">
            <div className="lineage-graph-controls">
              <div style={{ color: 'var(--text-dim)', fontSize: 11 }}>
                Lineage map of sessions, sub-agents and operational relationships.
                {sessionsTotal !== null && sessionsTotal > liveSessionCount && (
                  <span> Showing {liveSessionCount} of {sessionsTotal} sessions.</span>
                )}
              </div>
              <button
                type="button"
                className="agent-btn lineage-reset-view"
                aria-label="Reset graph view"
                onClick={() => topologyRef.current?.resetView()}
              >
                ⊙ Reset view
              </button>
            </div>
            {hasSessionsLoaded ? (
              <SessionTopology
                ref={topologyRef}
                sessions={visibleSessions}
                agents={availableAgents}
                filter={filter.agent}
                onNodeClick={selectSession}
                onAgentClick={selectAgent}
                emptyMessage={filter.showOnlyActive ? 'No active sessions in the selected period' : 'No sessions visible with current filters'}
              />
            ) : (
              <div className="empty-state">
                <span className="empty-state-icon">◎</span>
                <span className="empty-state-msg">Loading lineage…</span>
              </div>
            )}
          </article>
        )}

        {(!isMobile || mobileTab !== 'graph') && (
          <aside className="side">
            {(!isMobile || mobileTab === 'feed') && <LiveFeed events={hasSessionsLoaded ? visibleEvents : []} />}
            {(!isMobile || mobileTab === 'costs') && <CostBreakdown byModel={costs.byModel} costScope={costScope} />}
          </aside>
        )}
      </section>

      <SessionDrawer
        sessionId={selectedSessionId}
        onClose={() => selectSession(null)}
      />
    </main>
  );
}
