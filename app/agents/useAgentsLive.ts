'use client';

import { useEffect, useRef, useState } from 'react';
import { LIVE_SNAPSHOT_FRESH_MS, type AgentsLive } from '@/lib/agent-live';

const POLL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

export function useAgentsLive() {
  const activeRequest = useRef<{ controller: AbortController; requestedAt: number } | null>(null);
  const [lastGood, setLastGood] = useState<{ snapshot: AgentsLive; receivedAt: number; ageAtResponse: number } | null>(null);
  const [clock, setClock] = useState(0);

  useEffect(() => {
    let staleTimer: ReturnType<typeof setTimeout> | undefined;

    function abortRequest() {
      activeRequest.current?.controller.abort();
      activeRequest.current = null;
    }

    async function refresh() {
      if (document.hidden) return;
      const requestedAt = Date.now();
      setClock(requestedAt);
      const current = activeRequest.current;
      if (current && requestedAt - current.requestedAt < REQUEST_TIMEOUT_MS) return;
      abortRequest();
      const controller = new AbortController();
      activeRequest.current = { controller, requestedAt };

      try {
        const response = await fetch('/api/agents/live-summary', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const snapshot: AgentsLive = await response.json();
        if (controller.signal.aborted) return;
        const reportedAge = Number(response.headers.get('X-Rev4a-Snapshot-Age'));
        const ageAtResponse = Number.isFinite(reportedAge) ? Math.max(0, reportedAge) : 0;
        const receivedAt = Date.now();
        setLastGood({ snapshot, receivedAt, ageAtResponse });
        setClock(receivedAt);
        clearTimeout(staleTimer);
        if (ageAtResponse <= LIVE_SNAPSHOT_FRESH_MS) {
          staleTimer = setTimeout(() => {
            if (!document.hidden) setClock(Date.now());
          }, LIVE_SNAPSHOT_FRESH_MS - ageAtResponse + 1);
        }
      } catch (error) {
        if (!controller.signal.aborted && (error as Error | undefined)?.name !== 'AbortError') {
          console.warn('Could not refresh agent activity and spend', error);
        }
      } finally {
        if (activeRequest.current?.controller === controller) activeRequest.current = null;
      }
    }

    function onVisibilityChange() {
      if (document.hidden) abortRequest();
      else void refresh();
    }

    void refresh();
    const timer = setInterval(() => { void refresh(); }, POLL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(timer);
      clearTimeout(staleTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      abortRequest();
    };
  }, []);

  if (!lastGood) return null;
  // Include time spent in the server cache without depending on the browser wall clock matching the server's.
  const { snapshot, receivedAt, ageAtResponse } = lastGood;
  return { snapshot, nowMs: snapshot.asOf + ageAtResponse + Math.max(0, clock - receivedAt) };
}
