/**
 * The Claude plan's usage limits and optional Claude Code advice.
 *
 * Two separate questions, answered separately:
 * - **Quotas** come from the local `claude -p /usage` command, which spends no plan tokens
 *   (cached 3 minutes per account, `refresh` bypasses the cache). When it fails (older Claude
 *   Code, unreadable text) the quotas come from the Haiku probe's `rate_limit_event`.
 * - **Anthropic's terms notice** is only visible to a real model call, so it comes from the terms
 *   register in lib/claude-probe.ts, fed by the Haiku probe and the connect check. A probe runs
 *   on the first read, after 30 minutes with a clear answer, and while a notice is pending
 *   (at most once a minute). Ordinary callers reuse failed probes for 3 minutes.
 *   An explicit `terms` check can retry every 10 seconds. All callers share an in-flight probe.
 * The response is assembled after every account has been read: an account whose latest terms
 * answer says "required" is a `terms-required` error, except when an explicit check has failed.
 */
import { usageCacheAction, type UsageAccount } from '@/lib/subscriptions-parse';
import { subscriptionGeneration } from '@/lib/subscriptions';
import { claudePlanFor, findClaudeSources } from '@/lib/subscription-claude';
import { CLAUDE_TERMS_MESSAGE } from '@/lib/subscription-claude-parse';
import {
  beginClaudeTermsCall, claudeTermsAnswer, recordClaudeTerms, runClaudeProbe, runClaudeUsage,
  type ClaudeProbeResult,
} from '@/lib/claude-probe';
import type { SubscriptionUsage, UsageError, UsageSampleRecorder } from '@/lib/subscription-usage';

const TTL_MS = 3 * 60_000;
/** How long a "terms accepted" answer is trusted before the next read asks a real call again. */
const TERMS_TTL_MS = 30 * 60_000;
/** Ordinary callers (including the /usage fallback) reuse a successful probe for this long. */
const PROBE_REUSE_MS = 60_000;
/** After a probe that could not answer, periodic reads wait this long before trying another. */
const PROBE_RETRY_MS = 3 * 60_000;
const FRESH_PROBE_INTERVAL_MS = 10_000;
export const CLAUDE_USAGE_ERROR = 'Could not read the Claude usage limits.';
export const CLAUDE_TERMS_CHECK_ERROR = 'Could not check the Anthropic terms for this account. Try again.';

type ClaudeQuotaAccount = UsageAccount & { updatedAt: string };
type Quotas = { account: ClaudeQuotaAccount } | { error: UsageError };
interface QuotaRead {
  quotas: Quotas;
  recordFreshUsage?: () => void;
}
interface Entry {
  at: number;
  result: Quotas;
  /** The subscription generation of the read: an entry from before a connect or disconnect is never used. */
  gen: number;
}
interface ProbeRead {
  /** The subscription generation when the probe started: an older probe never feeds the quota cache. */
  gen: number;
  startedAt: number;
  at: number;
  result: ClaudeProbeResult;
}

const g = globalThis as unknown as {
  __rev4aClaudeUsageCache?: Map<string, Entry>;
  __rev4aClaudeUsageInflight?: Map<string, Promise<QuotaRead>>;
  __rev4aClaudeProbeInflight?: Map<string, Promise<ProbeRead>>;
  __rev4aClaudeProbeLast?: Map<string, ProbeRead>;
  __rev4aClaudeUsagePaths?: Map<string, string>;
};
const cache = (): Map<string, Entry> => (g.__rev4aClaudeUsageCache ??= new Map());
const inflight = (): Map<string, Promise<QuotaRead>> => (g.__rev4aClaudeUsageInflight ??= new Map());
const probes = (): Map<string, Promise<ProbeRead>> => (g.__rev4aClaudeProbeInflight ??= new Map());
const lastProbe = (): Map<string, ProbeRead> => (g.__rev4aClaudeProbeLast ??= new Map());

function logPath(container: string, email: string, path: string): void {
  const paths = (g.__rev4aClaudeUsagePaths ??= new Map());
  if (paths.get(email) === path) return;
  paths.set(email, path);
  console.info(`[claude] usage for ${container}: ${path}`);
}

/**
 * Share the Haiku probe per account. An explicit check bypasses ordinary result reuse,
 * with a minimum interval between probe starts. `gen` is the subscription generation the whole
 * request started in (taken before the agents were looked up): pending probes, reused results and
 * cooldowns all belong to that generation, so a probe of an older agent never serves, delays or
 * overwrites the current one.
 */
function probeOnce(container: string, email: string, fresh: boolean, gen: number): Promise<ProbeRead> {
  const key = `${email}\u0000${gen}`;
  const pending = probes().get(key);
  if (pending) return pending;
  const startedAt = Date.now();
  const last = lastProbe().get(key);
  if (last) {
    const reuse = fresh
      ? startedAt - last.startedAt < FRESH_PROBE_INTERVAL_MS
      : startedAt - last.at < ('failed' in last.result ? PROBE_RETRY_MS : PROBE_REUSE_MS);
    if (reuse) return Promise.resolve(last);
  }
  const seq = beginClaudeTermsCall();
  const p = runClaudeProbe(container)
    .then((result) => {
      const read = { gen, startedAt, at: Date.now(), result };
      // One remembered result per account, the newest generation: an older probe finishing late
      // never replaces or removes a newer one, and a newer one drops the older entries.
      let newer = false;
      for (const other of [...lastProbe().keys()]) {
        if (!other.startsWith(`${email}\u0000`) || other === key) continue;
        if (Number(other.slice(email.length + 1)) > gen) newer = true;
        else lastProbe().delete(other);
      }
      if (!newer) lastProbe().set(key, read);
      // Only a probe of the current generation (the agent the account is on now) may answer for the
      // account: a probe of the previous agent finishing late must not set or clear its terms notice.
      if (!('failed' in result) && gen === subscriptionGeneration()) recordClaudeTerms(email, 'termsRequired' in result, seq, read.at);
      return read;
    })
    .finally(() => { probes().delete(key); });
  probes().set(key, p);
  return p;
}

function needsTermsProbe(email: string, now: number): boolean {
  const answer = claudeTermsAnswer(email);
  return !answer || answer.required || now - answer.at >= TERMS_TTL_MS;
}

function quotaAccount(email: string, windows: UsageAccount['windows'], at: number): ClaudeQuotaAccount {
  return { email, plan: claudePlanFor(email), windows, updatedAt: new Date(at).toISOString() };
}

async function readQuotas(container: string, email: string, gen: number): Promise<Quotas> {
  const local = await runClaudeUsage(container);
  if (!('failed' in local)) {
    logPath(container, email, '/usage');
    return { account: { ...quotaAccount(email, local.windows, Date.now()), insights: local.insights } };
  }
  logPath(container, email, 'probe fallback');
  const { result: probe, at } = await probeOnce(container, email, false, gen);
  if ('windows' in probe) {
    return { account: quotaAccount(email, probe.windows, at) };
  }
  return { error: { email, message: CLAUDE_USAGE_ERROR } };
}

/** The cached quotas of an account, only when they were read in this generation. */
function cachedFor(email: string, gen: number): Entry | undefined {
  const entry = cache().get(email);
  return entry && entry.gen === gen ? entry : undefined;
}

function quotasFor(email: string, container: string, refresh: boolean, gen: number, recordSamples?: UsageSampleRecorder): Promise<QuotaRead> {
  const hit = cachedFor(email, gen);
  if (hit?.result && usageCacheAction(hit, Date.now(), refresh, TTL_MS) === 'use') return Promise.resolve({ quotas: hit.result });
  const key = `${email}\u0000${gen}`;
  const pending = inflight().get(key);
  if (pending) return pending;
  const p = readQuotas(container, email, gen)
    .then((quotas): QuotaRead => {
      if (subscriptionGeneration() !== gen) return { quotas };
      const current = cachedFor(email, gen);
      // A concurrent terms check can repair the cache while this quota read is in flight.
      if ('error' in quotas && current && current !== hit && 'account' in current.result) {
        return { quotas: current.result };
      }
      const at = Date.now();
      cache().set(email, { at, result: quotas, gen });
      if (!recordSamples || !('account' in quotas)) return { quotas };

      // The final terms check can still reject these quotas. Record once if a caller can use them.
      let recorded = false;
      return {
        quotas,
        recordFreshUsage: () => {
          if (recorded || subscriptionGeneration() !== gen) return;
          recorded = true;
          recordSamples('anthropic', quotas.account, Date.parse(quotas.account.updatedAt));
        },
      };
    })
    .finally(() => { inflight().delete(key); });
  inflight().set(key, p);
  return p;
}

/** A terms check answers from a real call only, without waiting for /usage: it must be quick. */
function termsCheckResult(email: string, { result: probe, at }: ProbeRead): Quotas {
  if ('windows' in probe) return { account: quotaAccount(email, probe.windows, at) };
  return { error: { email, message: CLAUDE_TERMS_CHECK_ERROR } };
}

/** `terms`: a "Check again" for Anthropic's terms notice, answered by the shared Haiku probe. */
export async function getClaudeUsage(opts: { email?: string | null; refresh?: boolean; terms?: boolean } = {}, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  // Taken before the agents are looked up: a lookup or a read that started before a connect or
  // disconnect can never write the cache or the history of the new state.
  const gen = subscriptionGeneration();
  const all = await findClaudeSources();
  const only = opts.email ?? null;
  const termsCheck = !!opts.terms;
  const reads = await Promise.all([...all]
    .filter(([email]) => !!email && (!only || email === only))
    .map(async ([email, container]): Promise<QuotaRead & { email: string; termsFailed: boolean }> => {
      try {
        if (termsCheck) {
          const probe = await probeOnce(container, email, true, gen);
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
        // The terms probe and the quota read run side by side; a /usage failure reuses the same probe.
        const termsProbe = needsTermsProbe(email, Date.now()) ? probeOnce(container, email, false, gen) : null;
        const [read] = await Promise.all([quotasFor(email, container, !!opts.refresh, gen, recordSamples), termsProbe]);
        return { email, ...read, termsFailed: false };
      } catch {
        return { email, quotas: { error: { email, message: CLAUDE_USAGE_ERROR } }, termsFailed: termsCheck };
      }
    }));

  // Assembled only now, after every account has answered: the latest terms answer wins.
  const accounts: UsageAccount[] = [];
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
