'use client';

import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { AgentOption, Costs, FilterConfig, Session, SessionEvent } from '@/lib/types';
import { isSessionActive } from '@/lib/patterns/sessionPresentation';
import { SkeletonLines, SkeletonMetric } from './Skeleton';
import { Metric, StatusCard, Surface, toneFromHealth } from './ui';
import { apiFetch } from '@/lib/apiFetch';
import EventHistory from './EventHistory';
import LineageWidget from './LineageWidget';
import MachineCard from './MachineCard';
import CostBreakdown from './CostBreakdown';
import SubscriptionsSummary from './SubscriptionsSummary';

interface SystemCheck {
  id: string;
  label: string;
  health: 'ok' | 'warning' | 'error';
  value: string | number;
  details?: string;
  source: 'runtime' | 'memory' | 'cron' | 'cost' | 'trello';
}

interface Recommendation {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  source: SystemCheck['source'];
  title: string;
  details: string;
  actionHref?: string;
  dismissible: boolean;
  createdAt: string;
  trelloCardId?: string;
}

interface SystemHealthPayload {
  health: 'ok' | 'warning' | 'error';
  checks: SystemCheck[];
  recommendations: Recommendation[];
  generatedAt: string;
}

interface SystemCockpitProps {
  sessions: Session[];
  events: SessionEvent[];
  costs: Costs;
  filter: FilterConfig;
  setFilter: (patch: Partial<FilterConfig>) => void;
  agents: AgentOption[];
  visibleSessions: Session[];
  selectSession: (uid: string) => void;
  loading?: boolean;
}

function fmtMoney(value?: number | null): string {
  return `$${Number(value ?? 0).toFixed(2)}`;
}

function fmtAge(ts?: number | null): string {
  if (!ts) return 'n/a';
  const ms = Date.now() - (ts > 10_000_000_000 ? ts : ts * 1000);
  if (ms < 60_000) return 'now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

function severityHealth(severity: Recommendation['severity']): 'ok' | 'warning' | 'error' | 'info' {
  if (severity === 'critical') return 'error';
  if (severity === 'warning') return 'warning';
  return 'info';
}

function findCheck(checks: SystemCheck[], id: string): SystemCheck | undefined {
  return checks.find((check) => check.id === id);
}

export default function SystemCockpit({
  sessions, events, costs, filter, setFilter, agents, visibleSessions, selectSession,
  loading = false,
}: SystemCockpitProps) {
  const [systemHealth, setSystemHealth] = useState<SystemHealthPayload | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const load = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    return apiFetch('/api/system-health', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => { if (!controller.signal.aborted) setSystemHealth(data); })
      .catch((error) => {
        if (controller.signal.aborted || error?.name === 'AbortError') return;
        setSystemHealth({
          health: 'warning',
          checks: [{ id: 'system-health.api', label: 'System health API', health: 'warning', value: 'warning', details: error.message, source: 'runtime' }],
          recommendations: [{ id: 'system-health.api', severity: 'warning', source: 'runtime', title: 'System health unreadable', details: error.message, dismissible: false, createdAt: new Date().toISOString() }],
          generatedAt: new Date().toISOString(),
        });
      });
  };
  useVisiblePolling(load, 30_000);
  useEffect(() => () => abortRef.current?.abort(), []);

  const metrics = useMemo(() => {
    // Working sessions across all the agent containers (OpenClaw's own status).
    const working = sessions.filter(isSessionActive);
    const active = working.length;
    const agentsWorking = new Set(working.map((session) => session.container)).size;
    const errors = events.filter((event) => String(event.type ?? event.event ?? '').toLowerCase().includes('error')).length;
    const latest = Math.max(...sessions.map((session) => Number(session.updated_at ?? session.started_at ?? 0)), 0);
    return { active, agentsWorking, errors, latest };
  }, [sessions, events]);

  const systemLoading = loading || !systemHealth;
  const checks = systemHealth?.checks ?? [];
  const cronCheck = findCheck(checks, 'cron.jobs') ?? checks.find((check) => check.source === 'cron');
  const runtimeCheck = findCheck(checks, 'runtime.sessions');
  const costCheck = findCheck(checks, 'cost.usageBasedToday');
  const health = systemHealth?.health ?? 'warning';
  const recommendations = systemHealth?.recommendations ?? [];
  const runtimeFreshness = runtimeCheck?.details ?? fmtAge(metrics.latest);
  const runtimeHealth = [runtimeCheck?.health ?? 'warning', cronCheck?.health ?? 'warning'];
  const checksHealth = runtimeHealth.includes('error') ? 'error' : runtimeHealth.includes('warning') ? 'warning' : 'ok';

  return (
    <section className="cockpit" aria-busy={systemLoading}>
      <div className="cockpit__metrics">
        <Surface as="article" tone={toneFromHealth(health)}>
          <div className="ui-kicker">Rev4a System Health</div>
          <div className="cockpit__health-row">
            {systemLoading ? <SkeletonMetric width={120} /> : <span className={`cockpit__health cockpit__health--${health}`}>{health}</span>}
            <span className="ui-muted" style={{ fontSize: 11 }}>{runtimeFreshness}</span>
          </div>
        </Surface>
        <Metric title="Active sessions" value={metrics.active} subtitle={`${metrics.active ? `in ${metrics.agentsWorking} agent${metrics.agentsWorking === 1 ? '' : 's'} · ` : ''}${sessions.length} total`} loading={loading} />
        <MachineCard />
        <Metric title="Spent today" value={String(costCheck?.value ?? fmtMoney(costs.today))} subtitle={costCheck?.details ?? 'Priced by the agents\' OpenClaw, UTC day'} tone="accent" loading={systemLoading} />
      </div>

      <div className="cockpit__row">
        <LineageWidget
          sessions={visibleSessions}
          agents={agents}
          filter={filter}
          setFilter={setFilter}
          selectSession={selectSession}
          loading={loading}
        />
        <SubscriptionsSummary />
      </div>

      <div className="cockpit__row">
        <EventHistory agent={filter.agent} agents={agents} events={events} sessions={sessions} selectSession={selectSession} />
        <div className="cockpit__aside">
          <Surface as="aside">
            <div className="ui-kicker ui-kicker--accent" style={{ marginBottom: 14 }}>Recommended actions</div>
            {systemLoading ? (
              <SkeletonLines count={5} />
            ) : recommendations.length ? (
              <ul className="cockpit__recommendations">
                {recommendations.map((item) => (
                  <li key={item.id} className={`cockpit__recommendation cockpit__recommendation--${severityHealth(item.severity)}`}>
                    <div className="cockpit__recommendation-head">
                      <strong>{item.title}</strong>
                      <span>{item.severity}</span>
                    </div>
                    <div className="ui-muted" style={{ marginTop: 4 }}>{item.details}</div>
                    {item.actionHref && <Link href={item.actionHref} className="ui-link" style={{ display: 'inline-block', marginTop: 6 }}>Open →</Link>}
                  </li>
                ))}
              </ul>
            ) : (
              <div style={{ color: 'var(--green)', fontSize: 13 }}>No immediate warnings. System in operational state.</div>
            )}
          </Surface>
          <StatusCard
            loading={systemLoading}
            title="Runtime & cron"
            health={checksHealth}
            rows={[
              ['Total sessions', runtimeCheck?.value ?? sessions.length],
              ['Last update', runtimeFreshness],
              ['Recent feed errors', metrics.errors],
              [cronCheck?.label ?? 'Cron', cronCheck?.value ?? 'n/a'],
              ['Cron detail', cronCheck?.details ?? 'n/a'],
            ]}
          />
          <CostBreakdown byModel={costs.byModel} loading={loading} />
        </div>
      </div>
    </section>
  );
}
