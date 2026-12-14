/** Shared across route bundles in the dashboard process. Each key has one result type. */
type Result =
  | { kind: 'value'; value: unknown; freshUntil: number; expiresAt: number; retryAt: number; ticket?: number }
  | { kind: 'error'; error: unknown; expiresAt: number };

interface Flight {
  promise: Promise<unknown>;
  invalidated: boolean;
  next?: Promise<unknown>;
}

interface ReadQueue {
  active: number;
  waiting: Array<() => void>;
}

interface ReadOrder {
  pending: number;
  barrier: number;
  latestTicket: number;
}

interface ReadCache {
  results: Map<string, Result>;
  lastKnown: Map<string, Result>;
  /** Keys whose latest read failed; cleared only by a successful read, never by expiry. */
  failed: Map<string, number>;
  flights: Map<string, Flight>;
  readOrder: Map<string, ReadOrder>;
  nextTicket: number;
  queues: Map<string, ReadQueue>;
  nextSweepAt: number;
}

const g = globalThis as typeof globalThis & { __rev4aReadCache?: ReadCache };
const cache = (g.__rev4aReadCache ??= {
  results: new Map(), lastKnown: new Map(), failed: new Map(), flights: new Map(), readOrder: new Map(),
  queues: new Map(), nextSweepAt: 0, nextTicket: 1,
});
// A cache created by an older module version in the same process may lack these fields.
cache.failed ??= new Map();
cache.readOrder ??= new Map();
cache.nextTicket ??= 1;
const MAX_ENTRIES = 1024;
const MAX_STALE_FACTOR = 10;
const SWEEP_INTERVAL_MS = 10_000;

const AGENT_READS = {
  cron: { ttlMs: 60_000, concurrency: 6 },
  devices: { ttlMs: 120_000, concurrency: 3 },
  'model-config': { ttlMs: 30_000, concurrency: 6 },
  channels: { ttlMs: 30_000, concurrency: 8 },
};
type AgentReadKind = keyof typeof AGENT_READS;

function sweepExpired(now: number): void {
  if (now < cache.nextSweepAt) return;
  cache.nextSweepAt = now + SWEEP_INTERVAL_MS;
  for (const [key, result] of cache.results) {
    if (now >= result.expiresAt) cache.results.delete(key);
  }
}

function remember(store: Map<string, Result>, key: string, result: Result): void {
  store.delete(key);
  store.set(key, result);
  if (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
}

function beginRead(key: string): ReadOrder {
  let order = cache.readOrder.get(key);
  if (!order) {
    const result = cache.results.get(key);
    order = { pending: 0, barrier: 0, latestTicket: result?.kind === 'value' ? result.ticket ?? 0 : 0 };
    cache.readOrder.set(key, order);
  }
  order.pending++;
  return order;
}

function finishRead(key: string, order: ReadOrder): void {
  if (--order.pending === 0) cache.readOrder.delete(key);
}

function canStore(order: ReadOrder, ticket: number): boolean {
  return ticket >= order.barrier && ticket > order.latestTicket;
}

function rememberValue(
  key: string, value: unknown, ttlMs: number, keepLastKnown: boolean, order: ReadOrder, ticket: number,
): void {
  const now = Date.now();
  const entry: Result = {
    kind: 'value', value, freshUntil: now + ttlMs,
    expiresAt: now + ttlMs * MAX_STALE_FACTOR, retryAt: 0, ticket,
  };
  // Keep the winning ticket while reads are pending, even if the entry is evicted.
  order.latestTicket = ticket;
  remember(cache.results, key, entry);
  if (keepLastKnown) remember(cache.lastKnown, key, entry);
}

interface ReadOptions {
  errorTtlMs?: number;
  staleWhileRevalidate?: boolean;
  revalidate?: boolean;
  keepLastKnown?: boolean;
  useLastKnown?: boolean;
  queueKind?: AgentReadKind;
}

export function cachedRead<T>(
  key: string,
  ttlMs: number,
  loader: () => T | Promise<T>,
  {
    errorTtlMs = 10_000, staleWhileRevalidate = true, revalidate = false,
    keepLastKnown = false, useLastKnown = false, queueKind,
  }: ReadOptions = {},
): Promise<T> {
  const now = Date.now();
  sweepExpired(now);
  const result = cache.results.get(key);
  if (result?.kind === 'value' && !revalidate && now < result.freshUntil) {
    return Promise.resolve(result.value as T);
  }

  const stale = staleWhileRevalidate && result?.kind === 'value' && now < result.expiresAt ? result : undefined;
  const previous = (useLastKnown ? cache.lastKnown.get(key) : undefined) ?? stale;
  const reply = (entry: Result): Promise<T> =>
    entry.kind === 'value' ? Promise.resolve(entry.value as T) : Promise.reject(entry.error);

  if (result?.kind === 'error' && now < result.expiresAt) return reply(previous ?? result);
  if (stale && now < stale.retryAt) return reply(previous ?? stale);

  const existing = cache.flights.get(key);
  let pending: Promise<T>;
  if (existing?.invalidated) {
    // All reads after invalidation share one follow-up. It starts only when the old
    // loader settles and sees any further invalidations made in the meantime.
    if (!existing.next) {
      const reload = () => cachedRead(key, ttlMs, loader, {
        errorTtlMs, staleWhileRevalidate, revalidate, keepLastKnown, queueKind,
      });
      existing.next = existing.promise.then(reload, reload);
      void existing.next.catch(() => { /* Background callers keep their previous result. */ });
    }
    pending = existing.next as Promise<T>;
  } else if (existing) {
    pending = existing.promise as Promise<T>;
  } else if (cache.flights.size >= MAX_ENTRIES && key !== 'containers:all' && !key.startsWith('docker:')) {
    // Discovery is never refused for capacity: a full per-agent queue must not look like Docker being down.
    return previous ? reply(previous) : Promise.reject(new Error('Agent read capacity exceeded'));
  } else {
    const ticket = cache.nextTicket++;
    const order = beginRead(key);
    const flight: Flight = {
      invalidated: false,
      promise: Promise.resolve().then(async () => {
        const release = queueKind ? await acquireReadSlot(queueKind) : undefined;
        try {
          const current = cache.results.get(key);
          if (queueKind && !revalidate && current?.kind === 'value' && Date.now() < current.freshUntil) {
            return current.value as T;
          }
          const value = await loader();
          if (!flight.invalidated && canStore(order, ticket)) {
            rememberValue(key, value, ttlMs, keepLastKnown, order, ticket);
          }
          // The agent answered: an invalidated (stale) value is not stored, but no failure remains.
          cache.failed.delete(key);
          return value;
        } catch (error) {
          if (!flight.invalidated && canStore(order, ticket)) {
            cache.failed.delete(key);
            cache.failed.set(key, Date.now());
            if (cache.failed.size > MAX_ENTRIES) {
              const oldest = cache.failed.keys().next().value;
              if (oldest !== undefined) cache.failed.delete(oldest);
            }
            if (stale) {
              stale.retryAt = Date.now() + errorTtlMs;
              // Loader errors may carry command output or config content.
              console.warn('[agent-read-cache] Background refresh failed for %s', key);
            } else {
              const entry = { kind: 'error' as const, error, expiresAt: Date.now() + errorTtlMs };
              cache.results.delete(key);
              if (errorTtlMs > 0) remember(cache.results, key, entry);
              if (keepLastKnown && !cache.lastKnown.has(key)) remember(cache.lastKnown, key, entry);
            }
          }
          throw error;
        } finally {
          release?.();
        }
      }).finally(() => {
        cache.flights.delete(key);
        finishRead(key, order);
      }),
    };
    cache.flights.set(key, flight);
    void flight.promise.catch(() => { /* Background callers observe the retry lease on the next read. */ });
    pending = flight.promise as Promise<T>;
  }

  return previous ? reply(previous) : pending;
}

export function invalidate(key: string): void {
  cache.results.delete(key);
  const order = cache.readOrder.get(key);
  // The next ticket belongs to the first read that starts after invalidation.
  if (order) order.barrier = cache.nextTicket;
  const flight = cache.flights.get(key);
  if (flight) flight.invalidated = true;
}

export function invalidatePrefix(prefix: string): void {
  const segmentPrefix = prefix.endsWith(':') ? prefix : `${prefix}:`;
  for (const key of cache.results.keys()) {
    if (key === prefix || key.startsWith(segmentPrefix)) invalidate(key);
  }
  for (const key of cache.flights.keys()) {
    if (key === prefix || key.startsWith(segmentPrefix)) invalidate(key);
  }
  for (const key of cache.readOrder.keys()) {
    if (key === prefix || key.startsWith(segmentPrefix)) invalidate(key);
  }
}

type ContainerIdentity = { name: string; containerId: string };

function agentReadKey(kind: AgentReadKind, { name, containerId }: ContainerIdentity): string {
  return `${kind}:${name}:${containerId}`;
}

/** Run a live read and refresh the shared summary on success. */
export async function readAndPrimeAgentRead<T>(
  kind: AgentReadKind,
  container: ContainerIdentity,
  loader: () => Promise<T>,
): Promise<T> {
  const key = agentReadKey(kind, container);
  const ticket = cache.nextTicket++;
  // Keep live responses available if there is no room to track another key safely.
  if (cache.readOrder.size >= MAX_ENTRIES && !cache.readOrder.has(key)) return loader();
  const order = beginRead(key);
  try {
    const value = await loader();
    if (canStore(order, ticket)) {
      rememberValue(key, value, AGENT_READS[kind].ttlMs, kind === 'cron', order, ticket);
      cache.failed.delete(key);
    }
    return value;
  } finally {
    finishRead(key, order);
  }
}

/** Whether the latest refresh failed, even when the caller can still display older data. */
export function agentReadFailed(kind: AgentReadKind, container: ContainerIdentity): boolean {
  const key = agentReadKey(kind, container);
  if (cache.failed.has(key)) return true;
  const result = cache.results.get(key);
  return result?.kind === 'error' || (result?.kind === 'value' && result.retryAt > 0);
}

declare global {
  // Writers can signal an initialized dashboard cache without creating one in their process.
  var __rev4aInvalidateAgentRead: ((kind: AgentReadKind, container: string) => void) | undefined;
}

globalThis.__rev4aInvalidateAgentRead = (kind, container) => invalidatePrefix(`${kind}:${container}:`);

/** Retain the fleet fan-out limits when a stale hit returns before its loader. */
export function cachedAgentRead<T>(
  kind: AgentReadKind,
  container: ContainerIdentity,
  loader: () => Promise<T>,
  { useLastKnown = false }: { useLastKnown?: boolean } = {},
): Promise<T> {
  return cachedRead(agentReadKey(kind, container), AGENT_READS[kind].ttlMs, loader, {
    keepLastKnown: kind === 'cron', useLastKnown, queueKind: kind,
  });
}

async function acquireReadSlot(kind: AgentReadKind): Promise<() => void> {
  let queue = cache.queues.get(kind);
  if (!queue) {
    queue = { active: 0, waiting: [] };
    cache.queues.set(kind, queue);
  }
  if (queue.active < AGENT_READS[kind].concurrency) queue.active++;
  else await new Promise<void>((ready) => queue.waiting.push(ready));

  return () => {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active--;
  };
}

export function invalidateAgentReads(container: string): void {
  invalidate('containers:all');
  invalidate('docker:containers');
  for (const kind of Object.keys(AGENT_READS)) {
    invalidatePrefix(`${kind}:${container}:`);
  }
}

/** Invalidate one kind for a container given by name OR by Docker ID (full or a 12+ character prefix). */
export function invalidateAgentReadKind(kind: AgentReadKind, nameOrId: string): void {
  invalidatePrefix(`${kind}:${nameOrId}:`);
  if (!/^[0-9a-f]{12,64}$/.test(nameOrId)) return;
  for (const key of [...cache.results.keys(), ...cache.flights.keys(), ...cache.readOrder.keys()]) {
    if (!key.startsWith(`${kind}:`)) continue;
    const id = key.slice(key.lastIndexOf(':') + 1);
    if (id.startsWith(nameOrId)) invalidate(key);
  }
}
