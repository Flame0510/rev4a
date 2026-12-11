'use client';

import { useEffect, useRef, useState } from 'react';
import { SUBSCRIPTION_PROVIDERS, type SubscriptionProviderId } from '@/lib/subscription-providers';
import type { UsageAccount, UsageResponse } from '@/app/subscriptions/usage';
import type { SubscriptionStatus } from './SubscriptionLine';

type Subscription =
  | { state: 'disconnected' | 'unsupported' }
  | { state: 'error'; message: string }
  | {
      state: 'connected'; email: string | null; plan: string | null;
      usage: UsageAccount | null; usageLoading: boolean; usageError: string | null;
    };

type Subscriptions = Partial<Record<SubscriptionProviderId, Subscription>>;
const EMPTY: Subscriptions = {};
const USAGE_REFRESH_MS = 3 * 60_000;

/** Load the status rows independently, then refresh each connected account's usage. */
export function useAgentSubscriptions(agentId: string, running: boolean, revision: number, active: boolean): Subscriptions {
  const key = JSON.stringify([agentId, running, revision]);
  const [snapshot, setSnapshot] = useState<{ key: string; subscriptions: Subscriptions } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    if (!running || !active) return;
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;
    const timers = new Map<SubscriptionProviderId, ReturnType<typeof setTimeout>>();
    const refreshUsage: (() => void)[] = [];
    setSnapshot((previous) => previous?.key === key ? previous : { key, subscriptions: {} });

    function publish(provider: SubscriptionProviderId, value: Subscription) {
      if (signal.aborted) return;
      setSnapshot((previous) => previous?.key === key
        ? { key, subscriptions: { ...previous.subscriptions, [provider]: value } }
        : previous);
    }

    async function readSubscription(provider: SubscriptionProviderId) {
      const params = new URLSearchParams({ agentId });
      if (provider === 'anthropic') params.set('provider', provider);
      let status: SubscriptionStatus;
      try {
        const res = await fetch(`/api/subscriptions?${params}`, { signal });
        const data = await res.json().catch(() => null) as { agent?: SubscriptionStatus; error?: string } | null;
        if (!data) throw new Error('Could not read the connection.');
        const message = data.agent?.error || data.error;
        if (res.status === 409 || message?.startsWith('This agent is not on a supported OpenClaw version')) {
          publish(provider, { state: 'unsupported' });
          return;
        }
        if (!res.ok || !data.agent || message) throw new Error(message || 'Could not read the connection.');
        status = data.agent;
      } catch (error) {
        if ((error as Error)?.name !== 'AbortError') publish(provider, {
          state: 'error', message: error instanceof Error ? error.message : 'Could not read the connection.',
        });
        return;
      }

      if (signal.aborted) return;
      if (!status.connected) {
        publish(provider, { state: 'disconnected' });
        return;
      }

      const email = status.email?.trim() || null;
      const plan = status.plan || null;
      let usage: UsageAccount | null = null;
      publish(provider, { state: 'connected', email, plan, usage, usageLoading: Boolean(email), usageError: null });
      if (!email) return;
      const usageParams = new URLSearchParams({ email, provider });
      let readingUsage = false;
      let lastRead = 0;

      function refreshIfDue() {
        if (document.visibilityState === 'visible' && !readingUsage && Date.now() - lastRead >= USAGE_REFRESH_MS) {
          void readUsage();
        }
      }

      async function readUsage() {
        if (signal.aborted) return;
        readingUsage = true;
        clearTimeout(timers.get(provider));
        let usageError: string | null = null;
        try {
          const res = await fetch(`/api/subscriptions/usage?${usageParams}`, { signal });
          const data = await res.json().catch(() => null) as Partial<UsageResponse> | null;
          if (!res.ok || !data) throw new Error('Could not read usage limits.');
          const account = data.accounts?.find((row) => row.email === email);
          const error = data.errors?.find((row) => row.email === email || row.email === null);
          if (error?.code === 'terms-required') usage = null;
          else if (account || !error) usage = account ?? null;
          usageError = error?.message ?? (account?.windows.length ? null : 'Usage limits are unavailable.');
        } catch (error) {
          if ((error as Error)?.name === 'AbortError') return;
          usageError = 'Could not read usage limits.';
        }
        if (signal.aborted) return;
        publish(provider, { state: 'connected', email, plan, usage, usageLoading: false, usageError });
        // Wait for this read before scheduling the next so a slow cold read can finish.
        lastRead = Date.now();
        readingUsage = false;
        timers.set(provider, setTimeout(refreshIfDue, USAGE_REFRESH_MS));
      }

      refreshUsage.push(refreshIfDue);
      void readUsage();
    }

    const onVisibilityChange = () => { for (const refresh of refreshUsage) refresh(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    for (const { id } of SUBSCRIPTION_PROVIDERS) void readSubscription(id);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [active, agentId, key, running]);

  return snapshot?.key === key ? snapshot.subscriptions : EMPTY;
}
