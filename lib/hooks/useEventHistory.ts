'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../apiFetch';
import type { SessionEvent } from '../types';
import { Rev4aEventBus } from '../patterns/EventBus';
import { eventGroup, isSystemSession, type EventGroup } from '../patterns/eventGroups';

const PAGE_SIZE = 30;
const MAX_PENDING_EVENTS = 200;
type Cursor = { ts: number; id: number };
type EventPageRow = SessionEvent & Cursor;
/** Newest first, as the API orders a page: ts DESC, then id DESC. */
function compareEvents(a: SessionEvent, b: SessionEvent): number {
  return (b.ts ?? 0) - (a.ts ?? 0) || (Number(b.id) || 0) - (Number(a.id) || 0);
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

function matchesFilter(event: SessionEvent, group: EventGroup | 'all', agent: string): boolean {
  return matchesAgent(event, agent) && (group === 'all' || eventGroup(event.type ?? event.event, event.session_id) === group);
}

/** Merge a newly read page or arrival batch without sorting all the already loaded rows again. */
function mergeRows(rows: SessionEvent[], batch: SessionEvent[]): SessionEvent[] {
  if (!batch.length) return rows;
  if (!rows.length || compareEvents(batch[batch.length - 1], rows[0]) < 0) return [...batch, ...rows];
  if (compareEvents(rows[rows.length - 1], batch[0]) < 0) return [...rows, ...batch];
  const merged: SessionEvent[] = [];
  let i = 0;
  let j = 0;
  while (i < rows.length && j < batch.length) {
    merged.push(compareEvents(rows[i], batch[j]) <= 0 ? rows[i++] : batch[j++]);
  }
  return merged.concat(rows.slice(i), batch.slice(j));
}

/** Mount one history per group and agent; the cursor always comes from a fetched page. */
export function useEventHistory(group: EventGroup | 'all', agent: string) {
  const [rows, setRows] = useState<SessionEvent[]>([]);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [pending, setPending] = useState<'first' | 'more' | 'reload' | null>('first');
  const [error, setError] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const cursorRef = useRef<Cursor | null>(null);
  const loadedIds = useRef(new Set<string>());
  const loadedRef = useRef(false);
  const staleRef = useRef(true);
  // An arrival outside the current window may belong in the page already read by an in-flight GET.
  const held = useRef(new Map<string, SessionEvent>());

  const unseen = useCallback((events: Iterable<SessionEvent>) => {
    const next: SessionEvent[] = [];
    for (const event of events) {
      const id = String(event.id);
      if (event.id == null || loadedIds.current.has(id)) continue;
      loadedIds.current.add(id);
      next.push(event);
    }
    return next.sort(compareEvents);
  }, []);

  const load = useCallback(async (before: Cursor | null) => {
    if (abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPending(before ? 'more' : loadedRef.current ? 'reload' : 'first');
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
      if (!before) loadedIds.current.clear();
      // A server from before filtered paging can ignore both the filters and the cursor.
      const next = unseen(page.filter((event) => matchesFilter(event, group, agent)));
      const last = page[PAGE_SIZE - 1];
      const advanced = !before || (last && (last.ts < before.ts || (last.ts === before.ts && last.id < before.id)));
      const bound = last && advanced && (!before || next.length) ? { ts: last.ts, id: last.id } : null;
      const arrivals = unseen([...held.current.values()].filter((event) => inLoadedWindow(event, bound)));
      held.current.clear();
      cursorRef.current = bound;
      setCursor(bound);
      setRows((previous) => mergeRows(before ? mergeRows(previous, next) : next, arrivals));
      loadedRef.current = true;
      staleRef.current = false;
      setError(false);
    } catch (e) {
      if (!controller.signal.aborted && (e as Error)?.name !== 'AbortError') {
        // A failed Load more did not extend the window. Keep arrivals in the old window; a retry
        // will read the rest from SQLite. A failed resync keeps the old screen and its error.
        if (!staleRef.current) {
          const arrivals = unseen([...held.current.values()].filter((event) => inLoadedWindow(event, cursorRef.current)));
          if (arrivals.length) setRows((previous) => mergeRows(previous, arrivals));
        }
        held.current.clear();
        setError(true);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setPending(null);
      }
    }
  }, [group, agent, unseen]);

  useEffect(() => {
    const restart = () => {
      abortRef.current?.abort();
      abortRef.current = null;
      held.current.clear();
      staleRef.current = true;
      setError(false);
      void load(null);
    };
    // Register before reading page one. If the connection is not anchored yet, its first
    // successful poll will explicitly resync us, invalidating even a delayed initial response.
    const unsubscribe = Rev4aEventBus.subscribe({
      onEvents: (events, snapshot) => {
        if (snapshot) {
          restart();
          return;
        }
        const matching = events.filter((event) => event.id != null && matchesFilter(event, group, agent));
        if (abortRef.current) {
          for (const event of matching) {
            if (!staleRef.current && loadedIds.current.has(String(event.id))) continue;
            held.current.set(String(event.id), event);
            if (held.current.size > MAX_PENDING_EVENTS) {
              // This frame is already committed to SQLite. Restart after the whole frame rather
              // than silently dropping arrivals that might belong in the in-flight page.
              restart();
              return;
            }
          }
        } else if (!staleRef.current) {
          const arrivals = unseen(matching.filter((event) => inLoadedWindow(event, cursorRef.current)));
          if (arrivals.length) setRows((previous) => mergeRows(previous, arrivals));
        }
      },
    });
    restart();
    return () => {
      unsubscribe();
      abortRef.current?.abort();
      abortRef.current = null;
      held.current.clear();
    };
  }, [group, agent, load, unseen]);

  return { rows, pending, error, hasMore: cursor !== null, loadMore: () => load(staleRef.current ? null : cursorRef.current) };
}
