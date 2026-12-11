'use client';
// Observer + Singleton: manages one shared SSE connection; components subscribe as observers

import { compareSessionListOrder, type StreamMessage, type Session, type SessionEvent } from '../types';
import { SessionFactory, EventFactory } from './SessionFactory';

// ── Observer interface ─────────────────────────────────────────────────────

export interface IDashboardObserver {
  onSessions?(sessions: Session[], total: number | null, replay: boolean): void;
  /** A live frame matched the cached list and total. */
  onSessionsConfirmed?(sessions: Session[], total: number | null): void;
  onEvents?(events: SessionEvent[]): void;
  onCostUpdate?(today: number): void;
  onStreamError?(): void;
}

// ── Singleton EventBus ─────────────────────────────────────────────────────

/** The sessions frame carries the Session list, bare or wrapped in { sessions }. */
function framedSessions(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const inner = (data as { sessions?: unknown } | null)?.sessions;
  return Array.isArray(inner) ? inner : [];
}

class Rev4aEventBusClass {
  private static _instance: Rev4aEventBusClass | null = null;
  private observers = new Set<IDashboardObserver>();
  private source: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hasSnapshot = false;
  private latestWireSessions: unknown[] = [];
  private lastSessionsFingerprint = '';
  private latestSessions: Session[] | null = null;
  private latestTotal: number | null = null;
  private latestEvents: SessionEvent[] | null = null;
  private latestCostToday: number | null = null;

  private constructor() {}

  static get instance(): Rev4aEventBusClass {
    Rev4aEventBusClass._instance ??= new Rev4aEventBusClass();
    return Rev4aEventBusClass._instance;
  }

  subscribe(observer: IDashboardObserver): () => void {
    this.observers.add(observer);
    this.replayTo(observer);
    if (this.observers.size === 1) this.connect();
    return () => this.unsubscribe(observer);
  }

  unsubscribe(observer: IDashboardObserver): void {
    this.observers.delete(observer);
    if (this.observers.size === 0) this.disconnect();
  }

  private connect(): void {
    this.disconnect();
    const source = new EventSource('/api/stream?delta=1');
    this.source = source;

    source.onmessage = (e: MessageEvent<string>) => {
      if (this.source !== source) return;
      try {
        const msg = JSON.parse(e.data) as StreamMessage;
        this.dispatch(msg);
      } catch {
        // Ignore malformed chunks.
      }
    };

    source.onerror = () => {
      if (this.source !== source) return;
      this.disconnect();
      this.reconnectTimer = setTimeout(() => this.connect(), 5000);
      for (const obs of this.observers) obs.onStreamError?.();
    };
  }

  private disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.source?.close();
    this.source = null;
    this.hasSnapshot = false;
  }

  private replayTo(observer: IDashboardObserver): void {
    if (this.latestSessions) observer.onSessions?.(this.latestSessions, this.latestTotal, true);
    if (this.latestEvents && observer.onEvents) observer.onEvents(this.latestEvents);
    if (this.latestCostToday !== null && observer.onCostUpdate) observer.onCostUpdate(this.latestCostToday);
  }

  private dispatch(msg: StreamMessage): void {
    if (msg.type === 'sessions' || msg.type === 'sessions-delta') {
      let list: unknown[];
      if (msg.type === 'sessions') {
        list = framedSessions(msg.data);
        this.hasSnapshot = true;
      } else {
        if (!this.hasSnapshot) return;
        // A server sending deltas always starts with wire rows carrying a uid.
        const rows = this.latestWireSessions as typeof msg.upsert;
        const byUid = new Map(rows.map((s) => [s.uid, s]));
        for (const uid of msg.remove) byUid.delete(uid);
        for (const row of msg.upsert) byUid.set(row.uid, row);
        list = [...byUid.values()].sort(compareSessionListOrder);
      }
      this.latestWireSessions = list;
      const total = typeof msg.total === 'number' && Number.isFinite(msg.total) ? msg.total : null;
      const sessions = SessionFactory.createMany(list);
      const fingerprint = JSON.stringify([total, sessions]);
      if (fingerprint === this.lastSessionsFingerprint && this.latestSessions) {
        for (const obs of this.observers) obs.onSessionsConfirmed?.(this.latestSessions, total);
        return;
      }
      this.lastSessionsFingerprint = fingerprint;
      this.latestSessions = sessions;
      this.latestTotal = total;
    } else if (msg.type === 'events') {
      this.latestEvents = EventFactory.createMany(msg.data);
    } else if (msg.type === 'costs') {
      this.latestCostToday = Number(msg.data?.today ?? 0);
    }

    for (const obs of this.observers) {
      if ((msg.type === 'sessions' || msg.type === 'sessions-delta') && obs.onSessions && this.latestSessions) {
        obs.onSessions(this.latestSessions, this.latestTotal, false);
      } else if (msg.type === 'events' && obs.onEvents && this.latestEvents) {
        obs.onEvents(this.latestEvents);
      } else if (msg.type === 'costs' && obs.onCostUpdate && this.latestCostToday !== null) {
        obs.onCostUpdate(this.latestCostToday);
      }
    }
  }
}

export const Rev4aEventBus = Rev4aEventBusClass.instance;
