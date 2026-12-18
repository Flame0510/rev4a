/**
 * The Claude plan's usage limits and optional Claude Code advice.
 *
 * Two separate questions, answered separately:
 * - **Quotas** come from the local `claude -p /usage` command, which spends no plan tokens
 *   (fresh for 3 minutes per account, usable for up to 30 while a shared read refreshes them).
 *   When it fails (older Claude Code, unreadable text) the quotas come from the Haiku probe's
 *   `rate_limit_event`.
 * - **Anthropic's terms notice** is only visible to a real model call, so it comes from the terms
 *   register in lib/claude-probe.ts, fed by the Haiku probe and the connect check. A probe runs
 *   on the first read, after 30 minutes with a clear answer, and while a notice is pending
 *   (at most once a minute). Ordinary callers reuse failed probes for 3 minutes.
 *   An explicit `terms` check can retry every 10 seconds. Forced quota reads only use probes
 *   started after the request. Ordinary reads with usable quotas answer while terms are checked.
 * The response is assembled after every account has been read: an account whose latest terms
 * answer says "required" is a `terms-required` error, except when an explicit check has failed.
 */
import {
  subscriptionReadOnce, subscriptionReadOrder, usageCacheAction, withSubscriptionGeneration,
  type SubscriptionRead, type UsageReading,
} from '@/lib/subscriptions-parse';
import { subscriptionGeneration } from '@/lib/subscriptions';
import { claudePlanFor, findClaudeSources } from '@/lib/subscription-claude';
import { CLAUDE_TERMS_MESSAGE } from '@/lib/subscription-claude-parse';
import {
  beginClaudeTermsCall, claudeTermsAnswer, recordClaudeTerms, runClaudeProbe, runClaudeUsage,
  type ClaudeProbeResult,
} from '@/lib/claude-probe';
import type { SubscriptionUsage, UsageError, UsageOptions, UsageSampleRecorder } from '@/lib/subscription-usage';

const TTL_MS = 3 * 60_000;
const MAX_AGE_MS = 30 * 60_000;
/** How long a "terms accepted" answer is trusted before the next read asks a real call again. */
const TERMS_TTL_MS = 30 * 60_000;
/** Ordinary callers (including the /usage fallback) reuse a successful probe for this long. */
const PROBE_REUSE_MS = 60_000;
/** After a probe that could not answer, periodic reads wait this long before trying another. */
const PROBE_RETRY_MS = 3 * 60_000;
const FRESH_PROBE_INTERVAL_MS = 10_000;
export const CLAUDE_USAGE_ERROR = 'Could not read the Claude usage limits.';
export const CLAUDE_TERMS_CHECK_ERROR = 'Could not check the Anthropic terms for this account. Try again.';

type ClaudeQuotaAccount = UsageReading & { updatedAt: string };
type Quotas = { account: ClaudeQuotaAccount } | { error: UsageError };
interface QuotaRead {
  quotas: Quotas;
  /** Start order of the fallback probe. Zero identifies quotas supplied by a concurrent terms check. */
  probeOrder?: number;
  recordFreshUsage?: () => void;
}
interface Entry {
  at: number;
  result: Quotas;
  /** The subscription generation of the read: an entry from before a connect or disconnect is never used. */
  gen: number;
  failedAt?: number;
}
interface ProbeRead {
  order: number;
  startedAt: number;
  login: boolean;
  at: number;
  result: ClaudeProbeResult;
}

const g = globalThis as unknown as {
  __rev4aClaudeUsageCache?: Map<string, Entry>;
  __rev4aClaudeUsageInflight?: Map<string, SubscriptionRead<QuotaRead>>;
  __rev4aClaudeProbeInflight?: Map<string, SubscriptionRead<ProbeRead>>;
  __rev4aClaudeProbeLast?: Map<string, ProbeRead>;
  __rev4aClaudeLoginProbes?: Map<string, Promise<ProbeRead>>;
  __rev4aClaudeUsagePaths?: Map<string, string>;
};
const cache = (): Map<string, Entry> => (g.__rev4aClaudeUsageCache ??= new Map());
const inflight = () => (g.__rev4aClaudeUsageInflight ??= new Map());
const probes = () => (g.__rev4aClaudeProbeInflight ??= new Map());
const loginProbes = () => (g.__rev4aClaudeLoginProbes ??= new Map());
const lastProbe = (): Map<string, ProbeRead> => (g.__rev4aClaudeProbeLast ??= new Map());

function logPath(container: string, email: string, path: string): void {
  const paths = (g.__rev4aClaudeUsagePaths ??= new Map());
  if (paths.get(email) === path) return;
  paths.set(email, path);
  console.info(`[claude] usage for ${container}: ${path}`);
}

/**
 * Share the Haiku probe per account. An explicit terms check keeps its minimum interval between
 * starts. A forced quota read can only use a probe that started after its request.
 * Quota reads share probes within their generation. A login probe (`login: true`) never reuses an
 * older read, records its terms answer whatever the generation, and counts its reuse window from
 * when it answered. Explicit terms checks join the active login probe in usageInGeneration.
 */
function probeOnce(container: string, email: string, { fresh, gen, after = 0, login = false }: {
  fresh: boolean; gen: number; after?: number; login?: boolean;
}): Promise<ProbeRead> {
  const key = `${email}\u0000${gen}`;
  const last = lastProbe().get(key);
  if (!login && !probes().has(key) && last && (after === 0 || last.order > after)) {
    const now = Date.now();
    const reuse = fresh
      ? now - (last.login ? last.at : last.startedAt) < FRESH_PROBE_INTERVAL_MS
      : now - last.at < ('failed' in last.result ? PROBE_RETRY_MS : PROBE_REUSE_MS);
    if (reuse) return Promise.resolve(last);
  }
  return subscriptionReadOnce(probes(), key, async (order) => {
    const startedAt = Date.now();
    if (!fresh && gen !== subscriptionGeneration()) return { order, startedAt, at: startedAt, login, result: { failed: true } };
    const seq = beginClaudeTermsCall();
    const result = await runClaudeProbe(container);
    const read = { order, startedAt, at: Date.now(), login, result };
    // The quota cache belongs to its generation. Login terms answers are account-scoped.
    if (gen === subscriptionGeneration()) {
      for (const other of lastProbe().keys()) {
        if (other !== key && other.startsWith(`${email}\u0000`)) lastProbe().delete(other);
      }
      lastProbe().set(key, read);
    }
    if ((login || gen === subscriptionGeneration()) && !('failed' in result)) {
      recordClaudeTerms(email, 'termsRequired' in result, seq, read.at);
    }
    return read;
  }, after);
}

/** Register the sign-in probe immediately so account usage can share its answer. */
export async function probeClaudeLogin(container: string, email: string | null, gen: number): Promise<ClaudeProbeResult> {
  if (!email) {
    beginClaudeTermsCall();
    return runClaudeProbe(container);
  }
  const active = loginProbes().get(email);
  if (active) return (await active).result;
  const pending = probeOnce(container, email, { fresh: true, gen, login: true }).finally(() => loginProbes().delete(email));
  loginProbes().set(email, pending);
  return (await pending).result;
}

function needsTermsProbe(email: string, now: number): boolean {
  const answer = claudeTermsAnswer(email);
  return !answer || answer.required || now - answer.at >= TERMS_TTL_MS;
}

function quotaAccount(email: string, windows: UsageReading['windows'], at: number): ClaudeQuotaAccount {
  return { email, plan: claudePlanFor(email), windows, updatedAt: new Date(at).toISOString(), readAt: at, stale: false, refreshing: false };
}

async function readQuotas(container: string, email: string, gen: number, after: number): Promise<QuotaRead> {
  const local = await runClaudeUsage(container);
  if (!('failed' in local)) {
    logPath(container, email, '/usage');
    return { quotas: { account: { ...quotaAccount(email, local.windows, Date.now()), insights: local.insights } } };
  }
  logPath(container, email, 'probe fallback');
  const { result: probe, at, order } = await probeOnce(container, email, { fresh: false, gen, after });
  const quotas = 'windows' in probe
    ? { account: quotaAccount(email, probe.windows, at) }
    : { error: { email, message: CLAUDE_USAGE_ERROR } };
  return { quotas, probeOrder: order };
}

/** The cached quotas of an account, only when they were read in this generation. */
function cachedFor(email: string, gen: number): Entry | undefined {
  const entry = cache().get(email);
  return entry && entry.gen === gen ? entry : undefined;
}

function quotasFor(
  email: string,
  container: string,
  gen: number,
  after: number,
  termsProbe: Promise<ProbeRead> | null,
  recordSamples?: UsageSampleRecorder,
): QuotaRead | Promise<QuotaRead> {
  const hit = cachedFor(email, gen);
  const good = hit && 'account' in hit.result ? hit.result.account : null;
  const now = Date.now();
  const action = usageCacheAction(hit, now, after > 0, TTL_MS, good ? MAX_AGE_MS : TTL_MS);
  if (hit && action === 'use' && hit.failedAt === undefined) return { quotas: hit.result };
  const key = `${email}\u0000${gen}`;
  const read = (background = false) => subscriptionReadOnce(inflight(), key, async (): Promise<QuotaRead> => {
    if (subscriptionGeneration() !== gen) return { quotas: { error: { email, message: CLAUDE_USAGE_ERROR } } };
    const result = await readQuotas(container, email, gen, after);
    const { quotas } = result;
    if (subscriptionGeneration() !== gen) return result;
    if ('error' in quotas) {
      const current = cachedFor(email, gen);
      const failedAt = Date.now();
      if (current && 'account' in current.result && failedAt - current.at < MAX_AGE_MS) {
        cache().set(email, { ...current, failedAt });
        // An ordinary read can use quotas supplied by a concurrent terms check.
        if (after === 0 && current !== hit) return { quotas: current.result, probeOrder: 0 };
      } else {
        cache().set(email, { at: failedAt, result: quotas, gen });
      }
      return result;
    }
    cache().set(email, { at: quotas.account.readAt, result: quotas, gen });
    if (!recordSamples) return result;

    // The final terms check can still reject these quotas. Record once if a caller can use them.
    let recorded = false;
    return {
      ...result,
      recordFreshUsage: () => {
        if (recorded || subscriptionGeneration() !== gen) return;
        recorded = true;
        recordSamples('anthropic', quotas.account, quotas.account.readAt);
      },
    };
  }, after, background);
  if (action === 'read' || !good) {
    if (after === 0) return read();
    const readAfterRequest = async (): Promise<QuotaRead> => {
      const result = await read();
      // A joined ordinary quota read can have reused a probe older than this request.
      if (result.probeOrder !== undefined && result.probeOrder <= after && gen === subscriptionGeneration()) {
        return readAfterRequest();
      }
      return result;
    };
    return readAfterRequest();
  }
  if (!inflight().has(key) && (hit?.failedAt === undefined || now - hit.failedAt >= TTL_MS)) {
    void Promise.all([read(true), termsProbe]).then(([result]) => {
      if (!claudeTermsAnswer(email)?.required) result.recordFreshUsage?.();
    }).catch(() => {});
  }
  // Any read in flight for this account counts, a manual Refresh from another tab included.
  const refreshing = inflight().has(key);
  return { quotas: { account: { ...good, stale: true, refreshing } } };
}

/** A terms check answers from a real call only, without waiting for /usage: it must be quick. */
function termsCheckResult(email: string, { result: probe, at }: ProbeRead): Quotas {
  if ('windows' in probe) return { account: quotaAccount(email, probe.windows, at) };
  return { error: { email, message: CLAUDE_TERMS_CHECK_ERROR } };
}

/** `terms`: a "Check again" for Anthropic's terms notice, answered by the shared Haiku probe. */
export function getClaudeUsage(opts: UsageOptions & { terms?: boolean } = {}, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  const only = opts.email ?? null;
  if (opts.terms) return usageInGeneration(only, true, subscriptionGeneration(), 0, recordSamples);
  const after = opts.refresh ? opts.refreshAfter ?? subscriptionReadOrder() : 0;
  return withSubscriptionGeneration(subscriptionGeneration, (gen) => usageInGeneration(only, false, gen, after, recordSamples));
}

async function usageInGeneration(only: string | null, termsCheck: boolean, gen: number, after: number, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  // Capture login probes before discovery so they can be joined even if they finish
  // during discovery or another agent advances the generation. Verify the source below.
  const pendingLogins = termsCheck ? new Map(loginProbes()) : null;
  const all = await findClaudeSources();
  if (!termsCheck && subscriptionGeneration() !== gen) return { accounts: [], errors: [] };
  const reads = await Promise.all([...all]
    .filter(([email]) => !!email && (!only || email === only))
    .map(async ([email, container]): Promise<QuotaRead & { email: string; termsFailed: boolean }> => {
      try {
        if (termsCheck) {
          const probe = await (pendingLogins?.get(email) ?? loginProbes().get(email) ?? probeOnce(container, email, { fresh: true, gen }));
          const quotas = termsCheckResult(email, probe);
          const current = cachedFor(email, gen);
          if ('account' in quotas && subscriptionGeneration() === gen && (!current || 'error' in current.result)) {
            cache().set(email, { at: probe.at, result: quotas, gen });
          }
          const recordFreshUsage = 'account' in quotas && recordSamples
            ? () => { if (subscriptionGeneration() === gen) recordSamples('anthropic', quotas.account, probe.at); }
            : undefined;
          return { email, quotas, termsFailed: 'failed' in probe.result, recordFreshUsage };
        }
        // Start due terms checks alongside quota reads. A /usage failure can share their probe.
        const termsProbe = needsTermsProbe(email, Date.now()) ? probeOnce(container, email, { fresh: false, gen, after }) : null;
        const quota = quotasFor(email, container, gen, after, termsProbe, recordSamples);
        if ('quotas' in quota && 'account' in quota.quotas) {
          void termsProbe?.catch(() => {});
          return { email, ...quota, termsFailed: false };
        }
        const [read] = await Promise.all([quota, termsProbe]);
        return { email, ...read, termsFailed: false };
      } catch {
        return { email, quotas: { error: { email, message: CLAUDE_USAGE_ERROR } }, termsFailed: termsCheck };
      }
    }));

  // Assembled only now, after every account has answered: the latest terms answer wins.
  const accounts: UsageReading[] = [];
  const errors: UsageError[] = [];
  if (termsCheck && only && reads.length === 0) {
    errors.push({ email: only, message: CLAUDE_TERMS_CHECK_ERROR });
  }
  for (const { email, quotas, termsFailed, recordFreshUsage } of reads) {
    if (termsFailed) {
      // A "Check again" that could not reach a real answer must never look like "accepted".
      errors.push({ email, message: CLAUDE_TERMS_CHECK_ERROR });
    } else if (claudeTermsAnswer(email)?.required) {
      errors.push({ email, code: 'terms-required', message: CLAUDE_TERMS_MESSAGE });
    } else if ('account' in quotas) {
      recordFreshUsage?.();
      accounts.push(quotas.account);
    } else {
      errors.push(quotas.error);
    }
  }
  accounts.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
  return { accounts, errors };
}
