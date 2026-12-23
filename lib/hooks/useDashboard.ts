'use client';
// Composes EventBus, FilterStrategy, and local state into one dashboard hook

import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { LIVE_EVENTS, type Session, type SessionEvent, type Costs, type FilterConfig, type Period, type AgentOption } from '../types';
import { Rev4aEventBus } from '../patterns/EventBus';
import { buildFilterStrategy } from '../patterns/FilterStrategy';
import { sessionsFromResponse, sessionsTotalFromResponse } from '../patterns/ApiClient';
import {
  buildAgentOptions,
  decorateEvents,
  eventMatchesFilter,
  expandWithParents,
  isSessionActive,
  resolveAgentFilter,
  PERIOD_MS,
  isShortPeriod,
  isFinePeriod,
  windowClockMs,
  parsePeriod,
  resolveDashboardOptions,
  filterToParams,
  FILTER_PARAM_KEYS,
  withoutFilterParams,
  startPeriod,
  parseStoredFilter,
  mergedStoredFilterValue,
  type DashboardOptions,
} from '../patterns/sessionPresentation';
import { adaptCosts } from '../patterns/ApiAdapter';
import { apiFetch } from '../apiFetch';

const PERIOD_STORAGE_KEY = 'rev4a.lineage.period';
/** Every filter of the home page's Lineage widget, so it survives a move to another page and back. */
const FILTER_STORAGE_KEY = 'rev4a.home.filter';

function filterFromParams(params: URLSearchParams, pathname: string): Partial<FilterConfig> {
  const patch: Partial<FilterConfig> = {};
  const agent = params.get('agent');
  if (agent) patch.agent = agent;
  const period = parsePeriod(params.get('period'));
  if (period && (pathname === '/lineage' || !isFinePeriod(period))) patch.period = period;
  const active = params.get('active');
  if (active !== null) patch.showOnlyActive = active === '1';
  const cron = params.get('cron');
  if (cron !== null) patch.showCron = cron !== '0';
  return patch;
}

// ── State ──────────────────────────────────────────────────────────────────

interface DashboardState {
  sessions: Session[];
  /** Real number of sessions behind `sessions` (the list is capped); null when unknown. */
  sessionsTotal: number | null;
  /** Sessions older than the stream's window, fetched for a period longer than 7 days. */
  history: Session[];
  events: SessionEvent[];
  costs: Costs;
  filter: FilterConfig;
  selectedSessionId: string | null;
  hasSessionsLoaded: boolean;
  hasCostLoaded: boolean;
}

type Action =
  | { type: 'SET_SESSIONS'; sessions: Session[]; total?: number | null }
  | { type: 'SET_HISTORY'; sessions: Session[] }
  | { type: 'SET_EVENTS'; events: SessionEvent[] }
  | { type: 'REPLACE_EVENTS'; events: SessionEvent[] }
  | { type: 'SET_COSTS'; costs: Partial<Costs> }
  | { type: 'UPDATE_COST_TODAY'; today: number }
  | { type: 'SET_FILTER'; patch: Partial<FilterConfig> }
  | { type: 'SELECT_SESSION'; id: string | null };

/** The live list: newest first (ts, then id), without duplicates, LIVE_EVENTS at most. */
function mergeEvents(incoming: SessionEvent[], current: SessionEvent[]): SessionEvent[] {
  const byKey = new Map<string, SessionEvent>();
  for (const event of [...incoming, ...current]) {
    const key = event.id != null ? String(event.id) : JSON.stringify([event.ts, event.session_id, event.type]);
    if (!byKey.has(key)) byKey.set(key, event);
  }
  return [...byKey.values()]
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || (Number(b.id) || 0) - (Number(a.id) || 0))
    .slice(0, LIVE_EVENTS);
}

function reducer(state: DashboardState, action: Action): DashboardState {
  switch (action.type) {
    case 'SET_SESSIONS':
      return { ...state, sessions: action.sessions, sessionsTotal: action.total ?? null, hasSessionsLoaded: true };
    case 'SET_HISTORY':
      return { ...state, history: action.sessions };
    case 'SET_EVENTS':
      // The stream may have answered first: what it brought stays.
      return { ...state, events: mergeEvents(action.events, state.events) };
    case 'REPLACE_EVENTS':
      return { ...state, events: action.events.slice(0, LIVE_EVENTS) };
    case 'SET_COSTS':
      return { ...state, costs: { ...state.costs, ...action.costs }, hasCostLoaded: true };
    case 'UPDATE_COST_TODAY':
      return { ...state, costs: { ...state.costs, today: action.today }, hasCostLoaded: true };
    case 'SET_FILTER':
      return { ...state, filter: { ...state.filter, ...action.patch } };
    case 'SELECT_SESSION':
      return { ...state, selectedSessionId: action.id };
    default:
      return state;
  }
}

// ── Hook ──────────────────────────────────────────────────────────────────

interface UseDashboardOptions extends DashboardOptions {
  initialCosts?: Partial<Costs>;
}

export function useDashboard({ initialCosts, ...options }: UseDashboardOptions = {}) {
  const { defaultPeriod, rememberPeriod, rememberFilter, defaultActive } = resolveDashboardOptions(options);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const initialFilter: FilterConfig = {
    agent: 'all',
    showOnlyActive: defaultActive,
    showCron: true,
    period: defaultPeriod,
    // The home page (rememberFilter) keeps its filters out of the URL: storage only.
    ...(rememberFilter ? {} : filterFromParams(searchParams, pathname)),
  };

  const [state, dispatch] = useReducer(reducer, {
    sessions: [],
    sessionsTotal: null,
    history: [],
    events: [],
    costs: { today: 0, allTime: 0, byModel: [], ...initialCosts },
    filter: initialFilter,
    selectedSessionId: null,
    hasSessionsLoaded: false,
    hasCostLoaded: false,
  });

  const sessionsAbortRef = useRef<AbortController | null>(null);
  const hasCostLoadedRef = useRef(false);

  useEffect(() => {
    hasCostLoadedRef.current = state.hasCostLoaded;
  }, [state.hasCostLoaded]);

  useEffect(() => {
    const controller = new AbortController();
    const eventsController = new AbortController();
    let receivedLiveSessions = false;
    let requestedSessions = false;
    let appliedFallback = false;
    const fallback = () => {
      if (receivedLiveSessions || requestedSessions) return;
      requestedSessions = true;
      clearTimeout(sessionsTimer);
      sessionsAbortRef.current?.abort();
      const sessionsController = new AbortController();
      sessionsAbortRef.current = sessionsController;
      apiFetch('/api/sessions', { signal: sessionsController.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((raw: unknown) => {
          if (!receivedLiveSessions && !sessionsController.signal.aborted) {
            appliedFallback = true;
            dispatch({ type: 'SET_SESSIONS', sessions: sessionsFromResponse(raw), total: sessionsTotalFromResponse(raw) });
          }
        })
        .catch(() => {});
    };
    const sessionsTimer = setTimeout(fallback, 4000);
    const acceptLiveSessions = () => {
      receivedLiveSessions = true;
      clearTimeout(sessionsTimer);
      sessionsAbortRef.current?.abort();
    };

    const unsubscribe = Rev4aEventBus.subscribe({
      onSessions: (sessions, total, replay) => {
        if (!replay) {
          acceptLiveSessions();
          appliedFallback = false;
        }
        dispatch({ type: 'SET_SESSIONS', sessions, total });
      },
      onSessionsConfirmed: (sessions, total) => {
        acceptLiveSessions();
        if (appliedFallback) {
          appliedFallback = false;
          dispatch({ type: 'SET_SESSIONS', sessions, total });
        }
      },
      onStreamError: fallback,
      onEvents: (events, snapshot) => {
        if (snapshot) {
          eventsController.abort();
          dispatch({ type: 'REPLACE_EVENTS', events: snapshot });
        } else {
          dispatch({ type: 'SET_EVENTS', events });
        }
      },
      onCostUpdate: (today) => dispatch({ type: 'UPDATE_COST_TODAY', today }),
    });

    apiFetch(`/api/events?limit=${LIVE_EVENTS}`, { signal: eventsController.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((events: SessionEvent[]) => {
        if (!eventsController.signal.aborted && Array.isArray(events)) dispatch({ type: 'SET_EVENTS', events });
      })
      .catch(() => {});

    apiFetch('/api/costs', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((rawCosts: Partial<Costs>) => {
        const costs = adaptCosts(rawCosts as Record<string, unknown>);
        if (!hasCostLoadedRef.current || costs.allTime || costs.byModel.length) {
          dispatch({ type: 'SET_COSTS', costs });
        }
      })
      .catch(() => {});

    return () => {
      clearTimeout(sessionsTimer);
      sessionsAbortRef.current?.abort();
      controller.abort();
      eventsController.abort();
      unsubscribe();
    };
  }, []);

  // The agents: containers (docker name) with their display name. Filters work on the container.
  const [knownAgents, setKnownAgents] = useState<Array<{ container: string; label: string; running: boolean }>>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const agentsAbortRef = useRef<AbortController | null>(null);
  useVisiblePolling(() => {
    agentsAbortRef.current?.abort();
    const controller = new AbortController();
    agentsAbortRef.current = controller;
    return apiFetch('/api/agents', { signal: controller.signal })
      .then((r) => r.json())
      .then((agents: Array<{ agentId: string; displayName?: string; name: string; state?: string }>) => {
        if (!controller.signal.aborted && Array.isArray(agents)) {
          setKnownAgents(
            agents
              .filter((a) => a.name)
              .map((a) => ({ container: a.name, label: a.displayName || a.name, running: a.state === 'running' })),
          );
          setAgentsLoaded(true);
        }
      })
      .catch(() => {});
  }, 30_000);
  useEffect(() => () => agentsAbortRef.current?.abort(), []);

  // The remembered period (Lineage only), read once on mount; a `?period=` in the URL wins over it.
  useEffect(() => {
    if (!rememberPeriod) return;
    const remembered = startPeriod(
      searchParams.get('period'),
      () => { try { return window.localStorage.getItem(PERIOD_STORAGE_KEY); } catch { return null; } },
      { defaultPeriod, rememberPeriod },
    );
    if (remembered !== defaultPeriod) dispatch({ type: 'SET_FILTER', patch: { period: remembered } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The remembered filters (home page), read once on mount, after hydration like the period above.
  // The home page never reads or writes filters in its URL; an old link's filter keys are dropped from the address bar.
  useEffect(() => {
    if (!rememberFilter) return;
    if (FILTER_PARAM_KEYS.some((key) => searchParams.has(key))) {
      const rest = withoutFilterParams(searchParams);
      router.replace(`${pathname}${rest ? `?${rest}` : ''}`, { scroll: false });
    }
    let raw: string | null = null;
    try { raw = window.localStorage.getItem(FILTER_STORAGE_KEY); } catch {}
    const stored = parseStoredFilter(raw);
    if (!Object.keys(stored).length) return;
    dispatch({ type: 'SET_FILTER', patch: stored });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A period longer than the stream's 7 days is read from the API (and re-read, since the stream does not carry it).
  const { period } = state.filter;
  const historyEnabled = period === 'all' || period === '30d';
  const historyAbortRef = useRef<AbortController | null>(null);
  const refreshHistory = useVisiblePolling(() => {
    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const since = period === 'all' ? 0 : Date.now() - PERIOD_MS[period];
    return apiFetch(`/api/sessions?since=${since}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((raw: unknown) => {
        if (!controller.signal.aborted) dispatch({ type: 'SET_HISTORY', sessions: sessionsFromResponse(raw) });
      })
      .catch(() => {});
  }, 30_000, { enabled: historyEnabled, immediate: false });
  useEffect(() => {
    if (!historyEnabled) {
      dispatch({ type: 'SET_HISTORY', sessions: [] });
      return;
    }
    refreshHistory();
    return () => historyAbortRef.current?.abort();
  }, [historyEnabled, period, refreshHistory]);

  // A clock for the short periods: sessions leave the window even when no data arrives.
  const [now, setNow] = useState(() => Date.now());
  const shortPeriod = isShortPeriod(period);
  useEffect(() => {
    if (!shortPeriod) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), windowClockMs(period));
    return () => clearInterval(t);
  }, [shortPeriod, period]);
  const clock = shortPeriod ? now : undefined;

  // The stream is current; history only adds what the stream does not carry.
  const allSessions = useMemo(() => {
    if (!state.history.length) return state.sessions;
    const live = new Set(state.sessions.map((s) => s.uid));
    return [...state.sessions, ...state.history.filter((s) => !live.has(s.uid))];
  }, [state.sessions, state.history]);

  const availableAgents: AgentOption[] = useMemo(
    () => buildAgentOptions(knownAgents, allSessions, agentsLoaded),
    [knownAgents, allSessions, agentsLoaded],
  );

  // `?agent=` may hold an old display name: it is mapped to a container once the agents are known.
  // When /api/agents is down, the session rows (container + agent name) resolve it; an agent that
  // cannot be resolved means 'all', never an empty page.
  const agentsKnown = agentsLoaded || state.hasSessionsLoaded;
  const filter: FilterConfig = useMemo(
    () => ({ ...state.filter, agent: agentsKnown ? resolveAgentFilter(state.filter.agent, availableAgents, allSessions) : state.filter.agent }),
    [state.filter, agentsKnown, availableAgents, allSessions],
  );

  const visibleLeafSessions = useMemo(() => buildFilterStrategy(filter, clock).filter(allSessions), [allSessions, filter, clock]);

  const visibleSessions = useMemo(() => {
    const expanded = expandWithParents(allSessions, visibleLeafSessions, { showCron: filter.showCron });
    return expanded.length ? expanded : visibleLeafSessions;
  }, [allSessions, visibleLeafSessions, filter.showCron]);

  const decoratedEvents = useMemo(() => decorateEvents(state.events, allSessions), [state.events, allSessions]);

  const visibleEvents = useMemo(() => {
    return decoratedEvents.filter((e) => eventMatchesFilter(e, filter, visibleLeafSessions, clock)).slice(0, 20);
  }, [decoratedEvents, filter, visibleLeafSessions, clock]);

  const setFilter = useCallback((patch: Partial<FilterConfig>) => {
    dispatch({ type: 'SET_FILTER', patch });
    if (patch.period && rememberPeriod) {
      try { window.localStorage.setItem(PERIOD_STORAGE_KEY, patch.period); } catch {}
    }
    // Until /api/agents answers, keep the agent as the URL named it: the early fallback to 'all'
    // (sessions loaded first) must not be written back to the URL by an unrelated filter change.
    const next: FilterConfig = { ...filter, agent: agentsLoaded ? filter.agent : state.filter.agent, ...patch };
    if (rememberFilter) {
      // Re-read first: another Home tab may have saved a different filter since this one loaded.
      try {
        const latest = window.localStorage.getItem(FILTER_STORAGE_KEY);
        window.localStorage.setItem(FILTER_STORAGE_KEY, mergedStoredFilterValue(latest, next, patch));
      } catch {}
      return;
    }
    const qs = filterToParams(next, defaultPeriod, defaultActive).toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
  }, [filter, agentsLoaded, state.filter.agent, router, pathname, rememberPeriod, rememberFilter, defaultPeriod, defaultActive]);

  const selectSession = useCallback((id: string | null) => {
    dispatch({ type: 'SELECT_SESSION', id });
  }, []);

  return {
    sessions: allSessions,
    sessionsTotal: state.sessionsTotal,
    liveSessionCount: state.sessions.length,
    events: decoratedEvents,
    costs: state.costs,
    filter,
    selectedSessionId: state.selectedSessionId,
    availableAgents,
    visibleSessions,
    visibleEvents,
    setFilter,
    selectSession,
    hasSessionsLoaded: state.hasSessionsLoaded,
    hasCostLoaded: state.hasCostLoaded,
  };
}
