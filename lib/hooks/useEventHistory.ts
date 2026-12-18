'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../apiFetch';
import type { SessionEvent } from '../types';
import { decorateEvents } from '../patterns/sessionPresentation';
import { eventGroup, isSystemSession, type EventGroup } from '../patterns/eventGroups';

const PAGE_SIZE = 30;
type Cursor = { ts: number; id: number };
type EventPageRow = SessionEvent & Cursor;
/** Newest first, as the API orders a page: ts DESC, then id DESC. */
function compareEvents(a: SessionEvent, b: SessionEvent): number {
  return (b.ts ?? 0) - (a.ts ?? 0) || Number(b.id) - Number(a.id);
}

/**
 * A stream event belongs in the list only inside the stretch already loaded: newer than (or level
 * with) the last loaded row. The stream replays retained rows on connect, and an old one (or a newer
 * id carrying a backdated ts) must wait for Load more to bring it in its place, never sit on top.
 * With every page loaded (no cursor) the whole history is on screen and any event fits.
 */
function inLoadedWindow(event: SessionEvent, cursor: Cursor | null): boolean {
  if (!cursor) return true;
  const ts = event.ts ?? 0;
  return ts > cursor.ts || (ts === cursor.ts && Number(event.id) > cursor.id);
}

function matchesAgent(event: SessionEvent, agent: string): boolean {
  if (agent === 'all') return true;
  if (isSystemSession(event.session_id)) return false;
  // The dashboard may infer a container from a session key. Match the stored event data,
  // as the API does, so a legacy event without a container cannot match the wrong agent.
  try {
    const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    return (data as { container?: unknown } | null | undefined)?.container === agent;
  } catch {
    return false;
  }
}

/** Mount one history per group and agent. The cursor always comes from a fetched page. */
export function useEventHistory(group: EventGroup | 'all', agent: string, events: SessionEvent[]) {
  const [history, setHistory] = useState<SessionEvent[]>([]);
  const [live, setLive] = useState<SessionEvent[]>([]);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [pending, setPending] = useState<'first' | 'more' | null>('first');
  const [error, setError] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (before: Cursor | null) => {
    if (abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPending(before ? 'more' : 'first');
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (group !== 'all') params.set('group', group);
    if (agent !== 'all') params.set('container', agent);
    if (before) {
      params.set('before_ts', String(before.ts));
      params.set('before_id', String(before.id));
    }

    try {
      const response = await apiFetch(`/api/events?${params}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const page: EventPageRow[] = await response.json();
      if (controller.signal.aborted) return;
      const next = decorateEvents(page, []);
      setHistory((previous) => before ? [...previous, ...next] : next);
      const last = page[PAGE_SIZE - 1];
      setCursor(last ? { ts: last.ts, id: last.id } : null);
      setError(false);
    } catch (e) {
      if (!controller.signal.aborted && (e as Error)?.name !== 'AbortError') setError(true);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setPending(null);
      }
    }
  }, [group, agent]);

  useEffect(() => {
    void load(null);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [load]);

  useEffect(() => {
    // Kept even when outside the loaded stretch: `rows` shows it once Load more reaches its place.
    const matching = events.filter((event) => event.id != null &&
      matchesAgent(event, agent) && (group === 'all' || eventGroup(event.type ?? event.event, event.session_id) === group));
    if (!matching.length) return;
    setLive((previous) => {
      const ids = new Set(previous.map((event) => String(event.id)));
      const added = matching.filter((event) => {
        const id = String(event.id);
        if (ids.has(id)) return false;
        ids.add(id);
        return true;
      });
      return added.length ? [...added, ...previous] : previous;
    });
  }, [events, group, agent]);

  const rows = useMemo(() => {
    const ids = new Set(history.map((event) => String(event.id)));
    const fresh = live.filter((event) => !ids.has(String(event.id)) && inLoadedWindow(event, cursor));
    return fresh.length ? [...fresh, ...history].sort(compareEvents) : history;
  }, [history, live, cursor]);

  return { rows, pending, error, hasMore: cursor !== null, loadMore: () => load(cursor) };
}
