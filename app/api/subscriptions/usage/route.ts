/**
 * GET /api/subscriptions/usage[?email=<account>][&refresh=1][&provider=<id>][&terms=1]
 *
 * `{ accounts: [{ email, plan, windows: [{ label, usedPercent, resetAt, pace }], updatedAt, readAt, stale, refreshing }], errors: [{ email, message, code? }] }`:
 * The quota belongs to the account and is shared by every agent signed in with it and the owner's
 * own usage. Successful readings under 30 minutes old can answer while a read refreshes them
 * after 3 minutes or after a refresh failed. `readAt` is the server read time in epoch milliseconds.
 * `stale` marks a retained reading and `refreshing` marks an in-flight background refresh.
 * `refresh=1` waits for a read started after the request, including any Claude fallback.
 * Account failures appear in `errors`.
 * Claude errors may add `code: 'terms-required'`: the account must accept terms at claude.ai.
 *
 * The optional `provider` parameter is resolved by `providerFromParam` (lib/subscription-providers.ts):
 * missing or empty is the default provider, so today's callers get today's answer; an unknown
 * value is a 400, and so is a known provider without usage limits.
 */
import { NextResponse } from 'next/server';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { SubscriptionError } from '@/lib/subscriptions';
import { getSubscriptionUsage } from '@/lib/subscription-usage';
import { getClaudeUsage } from '@/lib/subscription-claude-usage';
import { subscriptionReadOrder } from '@/lib/subscriptions-parse';
import { providerFromParam } from '@/lib/subscription-providers';
import { paceFor, RECENT_LOOKBACK_MS, windowLengthMs } from '@/lib/subscription-pace';
import { recentSamples, recordSamples, sampleEligible } from '@/lib/subscription-usage-samples';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 150;

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET(request: Request): Promise<NextResponse> {
  // Taken before the guard: a read that starts while the guard runs started after this request
  // arrived, so a manual Refresh may share it. Only a counter moves; nothing is read.
  const refreshAfter = subscriptionReadOrder();
  const denied = await requireAuthJWT(request);
  if (denied) return denied as any;
  try {
    const params = new URL(request.url).searchParams;
    const terms = params.get('terms') === '1';
    if (terms && request.headers.get('Sec-Fetch-Site') === 'cross-site') {
      return NextResponse.json({ error: 'Cross-site request refused' }, { status: 403, headers: NO_STORE });
    }
    const provider = providerFromParam(params.get('provider'));
    if (!provider) return NextResponse.json({ error: 'Unknown subscription provider' }, { status: 400, headers: NO_STORE });
    if (!provider.hasUsage) return NextResponse.json({ error: 'This subscription provider has no usage limits' }, { status: 400, headers: NO_STORE });
    const email = params.get('email')?.trim() || null;
    if (email && email.length > 200) return NextResponse.json({ error: 'Invalid email' }, { status: 400, headers: NO_STORE });
    const opts = { email, refresh: params.get('refresh') === '1', refreshAfter, terms };
    const usage = await (provider.id === 'anthropic' ? getClaudeUsage(opts, recordSamples) : getSubscriptionUsage(opts, recordSamples));
    const now = Date.now();
    const accounts = usage.accounts.map((account) => {
      const updatedAt = Date.parse(account.updatedAt ?? '');
      // observedAt is already bounded by the read time where it was taken; a later clock correction
      // must not move it again, or a cached observation could change its pace basis.
      const observedAt = account.observedAt ?? (Number.isFinite(updatedAt) ? updatedAt : now);
      return {
        ...account,
        windows: account.windows.map((window) => {
          const lengthMs = windowLengthMs(window.label);
          const samples = account.email && !account.unverifiedAccount && lengthMs !== null && window.resetAt !== null && sampleEligible(window)
            ? recentSamples(provider.id, account.email, window.label, observedAt - RECENT_LOOKBACK_MS)
            : [];
          return { ...window, pace: paceFor({ ...window, lengthMs, now, observedAt, samples }) };
        }),
      };
    });
    return NextResponse.json({ ...usage, accounts }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof SubscriptionError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    return NextResponse.json({ error: 'Could not read the usage' }, { status: 500, headers: NO_STORE });
  }
}
