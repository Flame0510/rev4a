'use client';

/**
 * The usage limits of the connected accounts of one provider, at the top of the accordion body:
 * one block per account with a Meter for each window the provider reports, plus advice when
 * Claude Code supplies it. The quota is shared by every agent signed in with the account and
 * by the owner's own use. It loads apart from the agent rows and is cached for 3 minutes on
 * the server. The provider picks the usage route's `provider` parameter.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

/** How often the usage refreshes by itself while the page is visible. */
const AUTO_REFRESH_MS = 60_000;
import { Accordion, Button, Meter } from '@/app/components/ui';
import { DEFAULT_SUBSCRIPTION_PROVIDER, type SubscriptionProvider } from '@/lib/subscription-providers';
import { getProviderCopy } from './providers';
import { Skeleton } from '@/app/components/Skeleton';
import { agoText, formatReset, reachedWindow, usageTone, windowTitle, useClaudeTermsAutoCheck, type UsageAccount, type UsageResponse } from './usage';

const DIM = 'var(--text-dim, #888)';

export default function UsageBlock({ provider, emails, fallbackName }: {
  /** The provider whose accounts these are (the page renders the block only when it has usage). */
  provider: SubscriptionProvider;
  /** The emails of the connected accounts (sorted, unique); empty renders nothing. */
  emails: string[];
  /** The model the agents fall back to, when known. */
  fallbackName: string | null;
}) {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  /** The email of the account whose Refresh is running (one key, not one shared flag). */
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const refreshingRef = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  /** Read by the automatic terms checks when they fire: set synchronously by load, so two cannot overlap. */
  const isRefreshing = useCallback(() => refreshingRef.current !== null, []);
  const key = emails.join('\n');

  // `background`: the periodic refresh — no skeleton, no spinner, and a failure keeps what is shown.
  // `refreshEmail`: the Refresh of one account — it bypasses the server cache for that account only.
  // `terms`: a "Check again" for the Anthropic terms notice: the server answers it with a real call.
  const load = useCallback(async (refreshEmail: string | null, background = false, terms = false) => {
    if (background && refreshingRef.current) return; // never abort a running Refresh
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (!background) {
      if (refreshEmail) { refreshingRef.current = refreshEmail; setRefreshingKey(refreshEmail); } else setLoading(true);
      setFailed(false);
    }
    try {
      const base = refreshEmail ? `/api/subscriptions/usage?refresh=1${terms ? '&terms=1' : ''}&email=${encodeURIComponent(refreshEmail)}` : '/api/subscriptions/usage';
      // The default provider keeps exactly the URLs it used before the provider parameter existed.
      const url = provider.id === DEFAULT_SUBSCRIPTION_PROVIDER.id
        ? base
        : `${base}${base.includes('?') ? '&' : '?'}provider=${encodeURIComponent(provider.id)}`;
      const res = await fetch(url, { signal: controller.signal });
      const json = (await res.json().catch(() => ({}))) as Partial<UsageResponse>;
      if (controller.signal.aborted) return;
      if (!res.ok) throw new Error('unavailable');
      const next: UsageResponse = { accounts: json.accounts ?? [], errors: json.errors ?? [] };
      // A terms check that could not answer keeps the terms warning and its buttons; it is not a quota failure.
      if (provider.id === 'anthropic' && refreshEmail && !terms && next.errors.some((e) => e.email === refreshEmail && e.code !== 'terms-required')) setFailed(true);
      // A one-account refresh replaces only that account's entry and error.
      setData((prev) => {
        // A failed read cannot prove that previously required terms were accepted.
        const retained = (prev?.errors ?? []).filter((e) => e.code === 'terms-required'
          && (!refreshEmail || e.email === refreshEmail)
          && !next.accounts.some((a) => a.email === e.email)
          && !next.errors.some((n) => n.email === e.email && n.code === 'terms-required'));
        const errors = [...next.errors.filter((e) => !retained.some((r) => r.email === e.email)), ...retained];
        return refreshEmail && prev
        ? {
            accounts: [...prev.accounts.filter((x) => x.email !== refreshEmail), ...next.accounts].sort((x, y) => (x.email ?? '').localeCompare(y.email ?? '')),
            errors: [...prev.errors.filter((x) => x.email !== refreshEmail), ...errors],
          }
        : { ...next, errors };
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      if (!background) setFailed(true);
    }
    if (abortRef.current === controller) { setLoading(false); refreshingRef.current = null; setRefreshingKey(null); }
  }, [provider.id]);

  useEffect(() => {
    if (!key) { setData(null); return; }
    void load(null);
    // Every minute while the page is visible, and at once when the tab comes back. The server
    // caches both reads and failures for 3 minutes per account.
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(null, true); }, AUTO_REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void load(null, true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      abortRef.current?.abort();
    };
  }, [key, load]);

  if (!key) return null;

  const shown = (data?.accounts ?? []).filter((a) => a.email && emails.includes(a.email));
  const errors = (data?.errors ?? []).filter((e) => provider.id !== 'anthropic' || !e.email || emails.includes(e.email));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-busy={loading}>
      <div style={{ fontSize: 10, color: DIM, letterSpacing: '0.06em' }}>USAGE LIMITS</div>
      {loading && !data && (
        <div aria-hidden="true" style={{ display: 'grid', gap: 8 }}>
          <Skeleton width={180} height={12} />
          <Skeleton width="100%" height={8} />
          <Skeleton width="100%" height={8} />
        </div>
      )}
      {failed && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 12, color: 'var(--red)' }}>
          Could not read the usage limits.
          <Button type="button" variant="secondary" size="sm" loading={loading} disabled={loading || refreshingKey !== null} onClick={() => { void load(null); }}>
            {loading ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}
      {shown.map((a) => (
        <AccountUsage key={a.email} account={a} reachedText={getProviderCopy(provider.id)?.usageReached ?? ''} fallbackName={fallbackName} refreshing={refreshingKey === a.email} disabled={loading || refreshingKey !== null} onRefresh={() => { void load(a.email); }} />
      ))}
      {errors.map((e) => (
        <div key={e.email ?? e.message} style={{ fontSize: 12, color: 'var(--red)' }}>
          {e.email ? `${e.email}: ` : ''}{e.message}
          {provider.id === 'anthropic' && e.code === 'terms-required' && e.email && (
            <TermsActions email={e.email} load={load} isBusy={isRefreshing} checking={refreshingKey === e.email} disabled={loading || refreshingKey !== null} />
          )}
        </div>
      ))}
    </div>
  );
}

/** Feature composition of shared Buttons; retries use the existing per-account refresh and its action key. */
function TermsActions({ email, load, isBusy, checking, disabled }: {
  email: string;
  load: (email: string, background?: boolean, terms?: boolean) => Promise<void>;
  isBusy: () => boolean;
  checking: boolean;
  disabled: boolean;
}) {
  const check = useCallback(() => load(email, false, true), [email, load]);
  const openClaude = useClaudeTermsAutoCheck(email, check, isBusy);
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
      <Button type="button" variant="primary" size="sm" disabled={disabled} onClick={openClaude}>Open claude.ai</Button>
      <Button type="button" variant="secondary" size="sm" loading={checking} disabled={disabled} onClick={() => { void check(); }}>
        {checking ? 'Checking…' : 'Check again'}
      </Button>
    </div>
  );
}

function AccountUsage({ account, reachedText, fallbackName, refreshing, disabled, onRefresh }: {
  /** The provider's sentence for a full window (from the copy map). */
  reachedText: string;
  account: UsageAccount;
  fallbackName: string | null;
  refreshing: boolean;
  /** Another account's Refresh is running. */
  disabled: boolean;
  onRefresh: () => void;
}) {
  const reached = reachedWindow(account.windows);
  return (
    <div style={{ border: '1px solid var(--border)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between' }}>
        <div style={{ fontSize: 12, fontWeight: 600 }}>{account.email}{account.plan ? ` · ${account.plan}` : ''}</div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: DIM }}>{agoText(account.updatedAt)}</span>
          <Button type="button" variant="secondary" size="sm" loading={refreshing} disabled={disabled} onClick={onRefresh}>
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>
      </div>
      {account.windows.map((w) => {
        const reset = formatReset(w.resetAt);
        const pct = Math.round(w.usedPercent);
        return (
          <div key={w.label} style={{ display: 'grid', gap: 4 }}>
            <div style={{ fontSize: 11, color: DIM }}>{windowTitle(w.label)}</div>
            <Meter percent={w.usedPercent} level={usageTone(w.usedPercent)} label={`${windowTitle(w.label)} usage`} />
            <div style={{ fontSize: 11 }}>{pct}% used{reset ? ` · resets ${/^\d/.test(reset) ? 'at ' : ''}${reset}` : ''}</div>
          </div>
        );
      })}
      {reached && (
        <div style={{ fontSize: 12, color: 'var(--red)' }}>
          {reachedText}{fallbackName ? ` (${fallbackName})` : ''}
          {formatReset(reached.resetAt) ? ` until ${formatReset(reached.resetAt)}` : ''}.
        </div>
      )}
      {!!account.insights?.length && <UsageInsights insights={account.insights} />}
    </div>
  );
}

function UsageInsights({ insights }: { insights: NonNullable<UsageAccount['insights']> }) {
  const [open, setOpen] = useState(false);
  return (
    <Accordion title="What is using your plan" open={open} onToggle={() => setOpen((value) => !value)}>
      <div style={{ display: 'grid', gap: 12, fontSize: 12, overflowWrap: 'anywhere' }}>
        <div style={{ color: DIM }}>Approximate, from Claude Code on this agent's machine; shares overlap.</div>
        {insights.map(({ period, requests, sessions, items, top }, index) => (
          <section key={index} style={{ display: 'grid', gap: 4 }}>
            <h3 style={{ margin: 0, fontSize: 'inherit' }}>
              Last {period}{requests !== null && ` · ${requests} requests`}{sessions !== null && ` · ${sessions} sessions`}
            </h3>
            {items.length > 0 && (
              <ul style={{ margin: 0, paddingInlineStart: 20 }}>
                {items.map((item, index) => <li key={index}>{item.percent}% — {item.text}</li>)}
              </ul>
            )}
            {top.map(({ label, text }, index) => <div key={index} style={{ color: DIM }}>{label}: {text}</div>)}
          </section>
        ))}
      </div>
    </Accordion>
  );
}
