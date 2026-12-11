'use client';

import { useCallback, useEffect, useRef } from 'react';

type PollCallback = () => void | Promise<void>;

interface PollOptions {
  enabled?: boolean;
  immediate?: boolean;
  pauseWhenHidden?: boolean;
  maxPendingMs?: number;
  gapAfterSettle?: boolean;
}

/** setTimeout fires at once for delays above this (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

interface PendingRun {
  startedAt: number;
  promise: Promise<void>;
}

interface PollerOptions<Timer> extends Omit<PollOptions, 'enabled'> {
  callback: PollCallback;
  intervalMs: number;
  isHidden: () => boolean;
  onVisibilityChange: (listener: () => void) => () => void;
  setTimer: (listener: () => void, delay: number) => Timer;
  clearTimer: (timer: Timer) => void;
  previousRun?: PendingRun;
  now?: () => number;
}

export function createVisiblePoller<Timer>({
  callback, intervalMs, isHidden, onVisibilityChange, setTimer, clearTimer, previousRun,
  immediate = true, pauseWhenHidden = true, gapAfterSettle = false, maxPendingMs, now = Date.now,
}: PollerOptions<Timer>) {
  const validInterval = Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs <= MAX_TIMER_MS;
  const pendingLimit = Math.min(MAX_TIMER_MS, maxPendingMs !== undefined && Number.isFinite(maxPendingMs) && maxPendingMs > 0
    ? maxPendingMs : Math.max(60_000, validInterval ? 4 * intervalMs : 0));
  let stopped = false;
  let pending = previousRun;
  let refreshPending = false;
  let timer: Timer | undefined;
  const hidden = () => pauseWhenHidden && isHidden();
  let paused = hidden();

  function cancelTimer() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }

  async function invoke() {
    try {
      await callback();
    } catch (error) {
      console.error('Polling callback failed', error);
    }
  }

  function onSettled(run: PendingRun) {
    if (stopped || pending !== run) return;
    pending = undefined;
    if (refreshPending) {
      refreshPending = false;
      refresh();
    } else if (gapAfterSettle) {
      schedule();
    }
  }

  function run(replacePending = false) {
    if (stopped || hidden()) return;
    const startedAt = now();
    if (pending && !replacePending && startedAt - pending.startedAt < pendingLimit) return;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    const current = { startedAt, promise };
    pending = current;
    refreshPending = false;
    schedule();
    void promise.then(() => onSettled(current));
    void invoke().then(resolve);
    return promise;
  }

  function schedule() {
    cancelTimer();
    if (stopped || hidden() || !validInterval) return;
    // A post-response poll still needs a timer to recover if its read stalls.
    const delay = gapAfterSettle && pending
      ? Math.max(0, pendingLimit - (now() - pending.startedAt))
      : intervalMs;
    timer = setTimer(() => {
      timer = undefined;
      const next = run();
      if (!next) schedule();
      return next;
    }, delay);
  }

  function refresh(queueWhilePending = true, replacePending = false) {
    if (stopped || hidden()) return;
    if (!run(replacePending)) {
      if (queueWhilePending) refreshPending = true;
      if (timer === undefined) schedule();
    }
  }

  if (previousRun) void previousRun.promise.then(() => onSettled(previousRun));
  const unsubscribe = pauseWhenHidden ? onVisibilityChange(() => {
    const wasPaused = paused;
    paused = hidden();
    if (paused) {
      cancelTimer();
      refreshPending = false;
    } else if (wasPaused) {
      refresh(!gapAfterSettle);
    }
  }) : undefined;

  if (immediate) refresh();
  else schedule();

  return {
    /** `replacePending` starts a new read now even while one is pending; the caller cancels the old one. */
    refresh: (opts?: { replacePending?: boolean } | null) => refresh(true, opts?.replacePending === true),
    stop() {
      stopped = true;
      cancelTimer();
      unsubscribe?.();
      return pending;
    },
  };
}

export function useVisiblePolling(
  callback: PollCallback,
  intervalMs: number,
  { enabled = true, immediate = true, pauseWhenHidden = true, maxPendingMs, gapAfterSettle = false }: PollOptions = {},
) {
  const latest = useRef(callback);
  const pollerRef = useRef<ReturnType<typeof createVisiblePoller> | null>(null);
  const previousRun = useRef<PendingRun | undefined>(undefined);

  useEffect(() => { latest.current = callback; }, [callback]);
  useEffect(() => {
    if (!enabled || typeof window === 'undefined' && typeof document === 'undefined') return;
    const page = typeof document === 'undefined' ? undefined : document;
    const poller = createVisiblePoller({
      callback: () => latest.current(),
      intervalMs,
      immediate,
      pauseWhenHidden,
      maxPendingMs,
      gapAfterSettle,
      previousRun: previousRun.current,
      isHidden: () => page?.hidden ?? false,
      onVisibilityChange: (listener) => {
        page?.addEventListener('visibilitychange', listener);
        return () => page?.removeEventListener('visibilitychange', listener);
      },
      setTimer: setTimeout,
      clearTimer: clearTimeout,
    });
    pollerRef.current = poller;
    return () => {
      previousRun.current = poller.stop();
      pollerRef.current = null;
    };
  }, [enabled, immediate, intervalMs, pauseWhenHidden, maxPendingMs, gapAfterSettle]);

  // A range or resource change can ask for a fresh read without restarting the hook.
  return useCallback(
    (opts?: { replacePending?: boolean } | null) => pollerRef.current?.refresh(opts),
    [],
  );
}
