'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { SnoozeButton, useSnooze } from './SnoozeButton';

const POLL_MS = 60_000;
const DAY_MS = 24 * 3600 * 1000;

interface Alert { ts: number; metric: string | null; message: string; displayMessage?: string; scope?: string | null; agent?: string | null; resolved?: boolean; snoozedUntil?: number | null }

/**
 * The agent panel's note for a spend or loop alarm (metric `spend.*`) raised in the last 24 hours
 * and not yet resolved, with a Snooze button. Renders nothing when there is none.
 * From `GET /api/metrics/alerts?container=<name>&agent=<id>`.
 */
export function AgentSpendAlerts({ container, agentId }: { container: string; agentId?: string }) {
  // Alerts are kept with the target they were read for, so a changed container or agent never shows
  // the previous target's alerts, not even for the one render before the new read starts.
  const target = `${container}|${agentId ?? ''}`;
  const [loaded, setLoaded] = useState<{ target: string; alerts: Alert[] }>({ target, alerts: [] });
  const abortRef = useRef<AbortController | null>(null);
  const loadRef = useRef<(() => void) | null>(null);
  const snooze = useSnooze(() => loadRef.current?.());

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await apiFetch(`/api/metrics/alerts?limit=20&container=${encodeURIComponent(container)}${agentId ? `&agent=${encodeURIComponent(agentId)}` : ''}`, { signal: controller.signal });
      if (!res.ok) return;
      const all = ((await res.json())?.alerts ?? []) as Alert[];
      if (controller.signal.aborted) return;
      // Newest first. A resolved note closes the earlier alarm of the same metric.
      const closed = new Set<string>();
      const open: Alert[] = [];
      for (const a of all) {
        if (!a.metric?.startsWith('spend.') || Date.now() - a.ts > DAY_MS) continue;
        const key = `${a.metric}|${a.scope ?? ''}`;
        if (a.resolved) closed.add(key);
        else if (!closed.has(key)) open.push(a);
      }
      setLoaded({ target, alerts: open });
    } catch { /* a missing note is not worth an error line */ }
  }, [container, agentId, target]);

  // Paused while the tab is hidden; a changed target reads at once and replaces the old read.
  const refresh = useVisiblePolling(load, POLL_MS, { immediate: false });
  useEffect(() => {
    loadRef.current = () => { void load(); };
    refresh({ replacePending: true });
    return () => {
      loadRef.current = null;
      abortRef.current?.abort();
    };
  }, [load, refresh]);

  // The 24-hour cutoff applies when shown too: an alert kept while the tab was hidden expires on time.
  const now = Date.now();
  const alerts = loaded.target === target ? loaded.alerts.filter((a) => now - a.ts <= DAY_MS) : [];
  if (!alerts.length) return null;
  return (
    <div style={{ borderTop: '1px solid var(--border)' }}>
      {alerts.map((a, i) => (
        <div key={`${a.ts}-${a.metric}-${a.agent ?? a.scope}-${i}`} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 14px', fontSize: 11 }}>
          <span style={{ color: 'var(--yellow)' }}>{a.displayMessage ?? a.message}</span>
          {(a.agent ?? a.scope) ? <SnoozeButton target={(a.agent ?? a.scope) as string} snoozedUntil={a.snoozedUntil} running={snooze.running} onSnooze={(t) => { void snooze.run(t); }} /> : null}
        </div>
      ))}
    </div>
  );
}
