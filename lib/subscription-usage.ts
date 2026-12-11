/**
 * The ChatGPT (Codex) usage limits: the 5-hour and weekly windows, with their reset times.
 *
 * The quota belongs to the ACCOUNT, not to an agent: every agent signed in with it, and the
 * owner's own Codex use, draw from the same windows. So the usage is read once per account,
 * from ONE running connected agent (found with the fast status read), through
 * `openclaw status --usage --json`. That is an OpenClaw CLI call (11 to 50 s on a slow host,
 * about 360 MB), so results and failures are cached for 3 minutes. A successful read under
 * 30 minutes old can answer while a single shared read refreshes it. `refresh=1` waits for a
 * read started after the request arrived. The call runs under an in-container `timeout`, because
 * a host-side deadline leaves the process running there. A failure for one account is
 * reported in `errors` and never fails the others.
 */
import { dockerExec } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import {
  parseUsageStatus, subscriptionReadOnce, subscriptionReadOrder, usageCacheAction, withSubscriptionGeneration,
  type SubscriptionRead, type UsageAccount, type UsageReading,
} from '@/lib/subscriptions-parse';
import { findAccountSources, subscriptionGeneration } from '@/lib/subscriptions';
import type { recordSamples as saveSamples } from '@/lib/subscription-usage-samples';

const TTL_MS = 3 * 60_000;
const MAX_AGE_MS = 30 * 60_000;
const IN_CONTAINER_TIMEOUT_S = 120;
const HOST_TIMEOUT_MS = 130_000;

export interface UsageError {
  email: string | null;
  message: string;
  code?: 'terms-required';
}

export interface SubscriptionUsage {
  accounts: UsageReading[];
  errors: UsageError[];
}

export interface UsageOptions {
  email?: string | null;
  refresh?: boolean;
  refreshAfter?: number;
}

export type UsageSampleRecorder = typeof saveSamples;

interface Entry {
  at: number;
  gen: number;
  failedAt?: number;
  /** null: the read failed (cached too, for the same 3 minutes). */
  account: UsageReading | null;
}

const g = globalThis as unknown as {
  __rev4aUsageCache?: Map<string, Entry>;
  __rev4aUsageInflight?: Map<string, SubscriptionRead<UsageReading>>;
};
const cache = (): Map<string, Entry> => (g.__rev4aUsageCache ??= new Map());
const inflight = () => (g.__rev4aUsageInflight ??= new Map());

async function readUsage(container: string, email: string): Promise<{ account: UsageAccount; verifiedEmail: boolean }> {
  const out = await dockerExec(
    container,
    ['timeout', String(IN_CONTAINER_TIMEOUT_S), ...gatewayCliArgv(['status', '--usage', '--json'])],
    { timeoutMs: HOST_TIMEOUT_MS },
  );
  // A docker exec that hit its deadline resolves with no output: that is a failure, not "no usage".
  if (!out.trim()) throw new Error('no output');
  const { accounts } = parseUsageStatus(out);
  // The CLI reports the account its agent is signed in with: prefer the one asked for.
  const account = accounts.find((a) => a.email === email) ?? (accounts.length === 1 ? accounts[0] : null);
  if (!account || account.windows.length === 0) throw new Error('no usage');
  return { account: { ...account, email }, verifiedEmail: account.email === email && !account.emailClipped };
}

function usageFor(email: string, container: string, gen: number, after: number, recordSamples?: UsageSampleRecorder): Promise<UsageReading> {
  // The quota belongs to the account, which a connect or disconnect does not change: a reading from an
  // earlier generation is still served. A failure from one is not: the new sign-in gets a fresh read.
  // Writes stay tied to the generation (a read that started before a connect or disconnect never
  // stores its result).
  const entry = cache().get(email);
  // An earlier generation's failure cooldown does not hold the new sign-in back either.
  const hit = entry && entry.gen === gen ? entry : entry?.account ? { ...entry, failedAt: undefined } : undefined;
  const now = Date.now();
  const action = usageCacheAction(hit, now, after > 0, TTL_MS, hit?.account ? MAX_AGE_MS : TTL_MS);
  if (hit && action === 'use' && hit.failedAt === undefined) {
    return hit.account ? Promise.resolve(hit.account) : Promise.reject(new Error('usage read failed recently'));
  }
  const stale = action !== 'read' ? hit?.account : null;
  const key = `${email}\u0000${gen}`;
  const read = (background = false) => subscriptionReadOnce(inflight(), key, async () => {
    if (subscriptionGeneration() !== gen) throw new Error('Subscription changed');
    try {
      const { account: parsed, verifiedEmail } = await readUsage(container, email);
      const at = Date.now();
      const account = { ...parsed, readAt: at, stale: false, refreshing: false };
      // Shown under the requested email (as before), but it may be another account's reading: it
      // never writes or reads that email's history.
      if (!verifiedEmail) Object.defineProperty(account, 'unverifiedAccount', { value: true });
      // The provider's own timestamp is never later than the read; samples use the server's clock, so a
      // future-dated provider value can never block later samples of the same window.
      const reported = account.updatedAt === null ? NaN : Date.parse(account.updatedAt);
      Object.defineProperty(account, 'observedAt', { value: Number.isFinite(reported) ? Math.min(reported, at) : at });
      if (subscriptionGeneration() === gen) {
        cache().set(email, { at, gen, account });
        if (verifiedEmail) recordSamples?.('openai', account, at);
      }
      return account;
    } catch (e) {
      if (subscriptionGeneration() === gen) {
        const at = Date.now();
        const current = cache().get(email);
        const retain = current?.account && at - current.at < MAX_AGE_MS;
        cache().set(email, retain ? { ...current, failedAt: at } : { at, gen, account: null });
      }
      throw e;
    }
  }, after, background);
  if (!stale) return read();
  if (!inflight().has(key) && (hit?.failedAt === undefined || now - hit.failedAt >= TTL_MS)) void read(true).catch(() => {});
  // Any read in flight for this account counts, a manual Refresh from another tab included.
  const refreshing = inflight().has(key);
  return Promise.resolve(Object.defineProperties({ ...stale, stale: true, refreshing }, {
    observedAt: { value: stale.observedAt },
    unverifiedAccount: { value: stale.unverifiedAccount },
  }));
}

/** One running connected agent per account email (cached discovery, fast status read). */
async function findSources(only: string | null): Promise<Map<string, { container: string; name: string }>> {
  const all = await findAccountSources();
  const sources = new Map<string, { container: string; name: string }>();
  for (const [email, src] of all) {
    if (!email || (only && email !== only)) continue;
    sources.set(email, src);
  }
  return sources;
}

export function getSubscriptionUsage(opts: UsageOptions = {}, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  const after = opts.refresh ? opts.refreshAfter ?? subscriptionReadOrder() : 0;
  return withSubscriptionGeneration(subscriptionGeneration, (gen) => usageInGeneration(opts.email ?? null, gen, after, recordSamples));
}

async function usageInGeneration(email: string | null, gen: number, after: number, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  const sources = await findSources(email);
  const accounts: UsageReading[] = [];
  const errors: UsageError[] = [];
  await Promise.all([...sources].map(async ([email, src]) => {
    try {
      accounts.push(await usageFor(email, src.container, gen, after, recordSamples));
    } catch {
      errors.push({ email, message: `Could not read the usage from ${src.name}` });
    }
  }));
  accounts.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
  return { accounts, errors };
}
