'use client';

import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { UsageAccount, UsageResponse } from '@/app/subscriptions/usage';
import { usagePaceTitle } from '@/app/subscriptions/usage-format';
import { apiFetch } from '@/lib/apiFetch';
import { SUBSCRIPTION_PROVIDERS, type SubscriptionProviderId } from '@/lib/subscription-providers';
import { SkeletonLines } from './Skeleton';
import { Surface, UsageWindowRow } from './ui';

const REFRESH_MS = 3 * 60_000;
const providers = SUBSCRIPTION_PROVIDERS.filter((provider) => provider.hasUsage);

interface ProviderUsage {
  accounts: UsageAccount[];
  failed: boolean;
}

export default function SubscriptionsSummary() {
  const [results, setResults] = useState<Partial<Record<SubscriptionProviderId, ProviderUsage>>>({});
  const requests = useRef(new Map<SubscriptionProviderId, AbortController>());

  async function refreshProvider(id: SubscriptionProviderId) {
    requests.current.get(id)?.abort();
    const controller = new AbortController();
    requests.current.set(id, controller);
    let result: ProviderUsage;
    try {
      const response = await apiFetch(`/api/subscriptions/usage?provider=${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!response.ok) throw new Error('Usage unavailable');
      const json = (await response.json().catch(() => ({}))) as Partial<UsageResponse>;
      const accounts = Array.isArray(json.accounts) ? json.accounts : [];
      result = { accounts, failed: !Array.isArray(json.accounts) || (Array.isArray(json.errors) && json.errors.length > 0) };
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') return;
      result = { accounts: [], failed: true };
    } finally {
      if (requests.current.get(id) === controller) requests.current.delete(id);
    }
    if (!controller.signal.aborted) setResults((previous) => ({ ...previous, [id]: result }));
  }

  useVisiblePolling(() => {
    for (const { id } of providers) void refreshProvider(id);
  }, REFRESH_MS);
  useEffect(() => {
    const abortRequests = () => {
      for (const request of requests.current.values()) request.abort();
      requests.current.clear();
    };
    const onVisibilityChange = () => {
      if (document.hidden) abortRequests();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      abortRequests();
    };
  }, []);

  const loading = providers.some(({ id }) => !results[id]);
  const empty = providers.every(({ id }) => results[id]?.accounts.length === 0 && !results[id]?.failed);
  return (
    <Surface compact className="cockpit__subscriptions">
      <div className="cockpit__subscriptions-header">
        <h2 className="ui-kicker ui-kicker--accent">Subscriptions</h2>
        <Link href="/subscriptions" className="ui-link" aria-label="Open subscriptions">Open</Link>
      </div>
      <div className="cockpit__subscription-accounts" aria-busy={loading}>
        {providers.map(({ id, shortName }) => {
          const result = results[id];
          if (!result || (!result.accounts.length && !result.failed)) return null;
          return (
            <div key={id} className="cockpit__subscription-provider">
              {result.accounts.map((account) => (
                <div key={account.email} className="cockpit__subscription-account">
                  <div className="cockpit__subscription-account-heading">
                    <strong>{shortName}{account.plan && ` · ${account.plan}`}</strong>
                    {account.email && <span className="ui-muted">{account.email}</span>}
                  </div>
                  {account.windows.map((window) => (
                    <UsageWindowRow key={window.label} window={window} compact paceTitle={usagePaceTitle(id, window.label)} />
                  ))}
                </div>
              ))}
              {result.failed && <div className="ui-muted">Could not read {shortName} usage.</div>}
            </div>
          );
        })}
        {loading && <SkeletonLines />}
        {empty && <div className="ui-muted">No usage to show. Connected subscriptions appear here while one of their agents is running.</div>}
      </div>
    </Surface>
  );
}
