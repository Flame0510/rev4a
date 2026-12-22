'use client';
// Observer + Singleton: manages one shared SSE connection; components subscribe as observers

import { compareSessionListOrder, type StreamMessage, type Session, type SessionEvent } from '../types';
import { SessionFactory, EventFactory } from './SessionFactory';

// ── Observer interface ─────────────────────────────────────────────────────

export interface IDashboardObserver {
  onSessions?(sessions: Session[], total: number | null, replay: boolean): void;
  /** A live frame matched the cached list and total. */
  onSessionsConfirmed?(sessions: Session[], total: number | null): void;
  /** Raw arrivals and, on resync, the independent timestamp-ranked dashboard snapshot. */
  onEvents?(events: SessionEvent[], snapshot?: SessionEvent[]): void;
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

/** Preserve the SQLite sort key; display code normalizes timestamps separately. */
function framedEvents(data: unknown[]): SessionEvent[] {
  return data.map((row) => {
    const event = EventFactory.create(row);
    const ts = (row as { ts?: unknown } | null)?.ts;
    return typeof ts === 'number' && Number.isFinite(ts) ? { ...event, ts } : event;
  });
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
  private eventCheckpoint: { cursor: number; generation: string } | null = null;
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
    if (this.observers.size === 0) {
      this.disconnect();
      // A page that mounts later reads its own first page of events.
      this.eventCheckpoint = null;
    }
  }

  private connect(): void {
    this.disconnect();
    // The browser's Last-Event-ID is lost with the closed source: the cursor travels in the URL.
    const checkpoint = this.eventCheckpoint;
    const after = checkpoint ? `&after=${checkpoint.cursor}&generation=${checkpoint.generation}` : '';
    const source = new EventSource(`/api/stream?delta=1${after}`);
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
    if (this.latestCostToday !== null && observer.onCostUpdate) observer.onCostUpdate(this.latestCostToday);
  }

  private dispatch(msg: StreamMessage): void {
    if (msg.type === 'events') {
      if (!Array.isArray(msg.data)) return;
      const { cursor, generation } = msg;
      const snapshot = msg.reset === true && Array.isArray(msg.snapshot) ? framedEvents(msg.snapshot) : undefined;
      const events = framedEvents(msg.data);
      // Old servers never negotiated a checkpoint or an authoritative snapshot.
      this.eventCheckpoint = typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0 &&
        typeof generation === 'string' && /^[a-f0-9]{64}$/.test(generation) ? { cursor, generation } : null;
      for (const obs of this.observers) obs.onEvents?.(events, snapshot);
      return;
    }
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
    } else if (msg.type === 'costs') {
      this.latestCostToday = Number(msg.data?.today ?? 0);
    }

    for (const obs of this.observers) {
      if ((msg.type === 'sessions' || msg.type === 'sessions-delta') && obs.onSessions && this.latestSessions) {
        obs.onSessions(this.latestSessions, this.latestTotal, false);
      } else if (msg.type === 'costs' && obs.onCostUpdate && this.latestCostToday !== null) {
        obs.onCostUpdate(this.latestCostToday);
      }
    }
  }
}

export const Rev4aEventBus = Rev4aEventBusClass.instance;
