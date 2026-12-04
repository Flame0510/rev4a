/**
 * The Claude plan's usage limits and optional Claude Code advice.
 *
 * Two separate questions, answered separately:
 * - **Quotas** come from the local `claude -p /usage` command, which spends no plan tokens
 *   (cached 3 minutes per account, `refresh` bypasses the cache). When it fails (older Claude
 *   Code, unreadable text) the quotas come from the Haiku probe's `rate_limit_event`.
 * - **Anthropic's terms notice** is only visible to a real model call, so it comes from the terms
 *   register in lib/claude-probe.ts, fed by the Haiku probe and the connect check. A probe runs
 *   when the account has no answer since the server started, while the last answer says the
 *   terms are required, when the answer is older than TERMS_TTL_MS, and for `terms` ("Check
 *   again"). At most one probe per account runs at a time; every caller that needs one shares it.
 * The response is assembled after every account has been read: an account whose latest terms
 * answer says "required" is a `terms-required` error, whatever its quotas say.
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
/** A probe answer is reused for this long by any caller (a terms check then a /usage fallback). */
const PROBE_REUSE_MS = 60_000;
/** After a probe that could not answer, periodic reads wait this long before trying another. */
const PROBE_RETRY_MS = 3 * 60_000;
export const CLAUDE_USAGE_ERROR = 'Could not read the Claude usage limits.';
export const CLAUDE_TERMS_CHECK_ERROR = 'Could not check the Anthropic terms for this account. Try again.';

type Quotas = { account: UsageAccount } | { error: UsageError };
interface QuotaRead {
  quotas: Quotas;
  recordFreshUsage?: () => void;
}
interface Entry {
  at: number;
  result: Quotas;
}

const g = globalThis as unknown as {
  __rev4aClaudeUsageCache?: Map<string, Entry>;
  __rev4aClaudeUsageInflight?: Map<string, Promise<QuotaRead>>;
  __rev4aClaudeProbeInflight?: Map<string, Promise<ClaudeProbeResult>>;
  __rev4aClaudeProbeLast?: Map<string, { at: number; result: ClaudeProbeResult }>;
  __rev4aClaudeUsagePaths?: Map<string, string>;
};
const cache = (): Map<string, Entry> => (g.__rev4aClaudeUsageCache ??= new Map());
const inflight = (): Map<string, Promise<QuotaRead>> => (g.__rev4aClaudeUsageInflight ??= new Map());
const probes = (): Map<string, Promise<ClaudeProbeResult>> => (g.__rev4aClaudeProbeInflight ??= new Map());
const lastProbe = (): Map<string, { at: number; result: ClaudeProbeResult }> => (g.__rev4aClaudeProbeLast ??= new Map());

function logPath(container: string, email: string, path: string): void {
  const paths = (g.__rev4aClaudeUsagePaths ??= new Map());
  if (paths.get(email) === path) return;
  paths.set(email, path);
  console.info(`[claude] usage for ${container}: ${path}`);
}

/**
 * The one Haiku probe for an account: shared by every caller while it runs, and its answer reused
 * for PROBE_REUSE_MS (`fresh`: a "Check again", which must ask a new call). Records its terms answer.
 */
function probeOnce(container: string, email: string, fresh = false): Promise<ClaudeProbeResult> {
  const pending = probes().get(email);
  if (pending) return pending;
  const last = lastProbe().get(email);
  if (!fresh && last && Date.now() - last.at < PROBE_REUSE_MS) return Promise.resolve(last.result);
  const seq = beginClaudeTermsCall();
  const p = runClaudeProbe(container)
    .then((result) => {
      lastProbe().set(email, { at: Date.now(), result });
      if (!('failed' in result)) recordClaudeTerms(email, 'termsRequired' in result, seq);
      return result;
    })
    .finally(() => { probes().delete(email); });
  probes().set(email, p);
  return p;
}

function needsTermsProbe(email: string, now: number): boolean {
  const answer = claudeTermsAnswer(email);
  if (answer && !answer.required && now - answer.at < TERMS_TTL_MS) return false;
  // Without a usable answer, a probe that just failed (Docker down, timeout) is not repeated at once.
  const last = lastProbe().get(email);
  return !(last && 'failed' in last.result && now - last.at < PROBE_RETRY_MS && !answer?.required);
}

async function readQuotas(container: string, email: string): Promise<Quotas> {
  const local = await runClaudeUsage(container);
  if (!('failed' in local)) {
    logPath(container, email, '/usage');
    return { account: { email, plan: claudePlanFor(email), windows: local.windows, updatedAt: new Date().toISOString(), insights: local.insights } };
  }
  logPath(container, email, 'probe fallback');
  const probe = await probeOnce(container, email);
  if ('windows' in probe) {
    return { account: { email, plan: claudePlanFor(email), windows: probe.windows, updatedAt: new Date().toISOString() } };
  }
  return { error: { email, message: CLAUDE_USAGE_ERROR } };
}

function quotasFor(email: string, container: string, refresh: boolean, recordSamples?: UsageSampleRecorder): Promise<QuotaRead> {
  const hit = cache().get(email);
  if (hit?.result && usageCacheAction(hit, Date.now(), refresh, TTL_MS) === 'use') return Promise.resolve({ quotas: hit.result });
  const pending = inflight().get(email);
  if (pending) return pending;
  const gen = subscriptionGeneration();
  const p = readQuotas(container, email)
    .then((quotas): QuotaRead => {
      if (subscriptionGeneration() !== gen) return { quotas };
      const at = Date.now();
      cache().set(email, { at, result: quotas });
      if (!recordSamples || !('account' in quotas)) return { quotas };

      // The final terms check can still reject these quotas. Record once if a caller can use them.
      let recorded = false;
      return {
        quotas,
        recordFreshUsage: () => {
          if (recorded || subscriptionGeneration() !== gen) return;
          recorded = true;
          recordSamples('anthropic', quotas.account, at);
        },
      };
    })
    .finally(() => { inflight().delete(email); });
  inflight().set(email, p);
  return p;
}

/** A terms check answers from a real call only, without waiting for /usage: it must be quick. */
function termsCheckResult(email: string, probe: ClaudeProbeResult): Quotas {
  if ('windows' in probe) return { account: { email, plan: claudePlanFor(email), windows: probe.windows, updatedAt: new Date().toISOString() } };
  if ('termsRequired' in probe) return { error: { email, code: 'terms-required', message: CLAUDE_TERMS_MESSAGE } };
  return { error: { email, message: CLAUDE_TERMS_CHECK_ERROR } };
}

/** `terms`: a "Check again" for Anthropic's terms notice, always answered by a new real (Haiku) call. */
export async function getClaudeUsage(opts: { email?: string | null; refresh?: boolean; terms?: boolean } = {}, recordSamples?: UsageSampleRecorder): Promise<SubscriptionUsage> {
  const all = await findClaudeSources();
  const only = opts.email ?? null;
  const termsCheck = !!opts.terms;
  const reads = await Promise.all([...all]
    .filter(([email]) => !!email && (!only || email === only))
    .map(async ([email, container]): Promise<QuotaRead & { email: string; termsFailed: boolean }> => {
      try {
        if (termsCheck) {
          const gen = subscriptionGeneration();
          const quotas = termsCheckResult(email, await probeOnce(container, email, true));
          const at = Date.now();
          const recordFreshUsage = 'account' in quotas && recordSamples
            ? () => { if (subscriptionGeneration() === gen) recordSamples('anthropic', quotas.account, at); }
            : undefined;
          return { email, quotas, termsFailed: false, recordFreshUsage };
        }
        // The terms probe and the quota read run side by side; a /usage failure reuses the same probe.
        const termsProbe = needsTermsProbe(email, Date.now()) ? probeOnce(container, email) : null;
        const [read] = await Promise.all([quotasFor(email, container, !!opts.refresh, recordSamples), termsProbe]);
        return { email, ...read, termsFailed: false };
      } catch {
        return { email, quotas: { error: { email, message: CLAUDE_USAGE_ERROR } }, termsFailed: termsCheck };
      }
    }));

  // Assembled only now, after every account has answered: the latest terms answer wins.
  const accounts: UsageAccount[] = [];
  const errors: UsageError[] = [];
  for (const { email, quotas, termsFailed, recordFreshUsage } of reads) {
    if (claudeTermsAnswer(email)?.required) {
      errors.push({ email, code: 'terms-required', message: CLAUDE_TERMS_MESSAGE });
    } else if (termsFailed) {
      // A "Check again" that could not reach a real answer must never look like "accepted".
      errors.push({ email, message: CLAUDE_TERMS_CHECK_ERROR });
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
