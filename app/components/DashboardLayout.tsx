'use client';

import type { Costs } from '@/lib/types';
import { useDashboard } from '@/lib/hooks/useDashboard';
import { useScreenshot } from '@/lib/hooks/useScreenshot';
import DashboardHeader from './DashboardHeader';
import SystemCockpit from './SystemCockpit';
import SessionDrawer from './SessionDrawer';
import { Button } from './ui/Button';

interface DashboardLayoutProps {
  initialCosts?: Partial<Costs>;
}

export default function DashboardLayout({ initialCosts }: DashboardLayoutProps) {
  const {
    sessions,
    events,
    costs,
    filter,
    setFilter,
    availableAgents,
    visibleSessions,
    selectedSessionId,
    selectSession,
    hasSessionsLoaded,
    hasCostLoaded,
  } = useDashboard({ initialCosts, defaultPeriod: '1d', rememberFilter: true, defaultActive: true });

  const { loading: screenshotLoading, takeScreenshot } = useScreenshot();

  return (
    <div className="dashboard-page">
      <div className="dashboard-page__header">
        <DashboardHeader costs={costs} loading={!hasCostLoaded} hideLogo title="DASHBOARD" />
        <div className="dashboard-page__screenshot">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={takeScreenshot}
            loading={screenshotLoading}
            title="Screenshot"
            aria-label={screenshotLoading ? 'Taking screenshot…' : 'Screenshot'}
          >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
              <circle cx="12" cy="13" r="4"/>
            </svg>
          </Button>
        </div>
      </div>

      <SystemCockpit
        sessions={sessions}
        events={events}
        costs={costs}
        filter={filter}
        setFilter={setFilter}
        agents={availableAgents}
        visibleSessions={visibleSessions}
        selectSession={selectSession}
        loading={!hasSessionsLoaded}
      />

      <SessionDrawer
        sessionId={selectedSessionId}
        onClose={() => selectSession(null)}
      />
    </div>
  );
}
