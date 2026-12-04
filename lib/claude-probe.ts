/** Bounded, fixed Claude Code commands for account usage and connection checks. */
import { dockerExec } from '@/lib/docker-exec';
import {
  CLAUDE_USAGE_COMMAND, CLAUDE_USAGE_PROBE, claudeTermsRequired, parseClaudeUsageEvent, parseClaudeUsageText,
  type ClaudeUsageInsight, type ClaudeUsageWindow,
} from '@/lib/subscription-claude-parse';

export type ClaudeProbeResult = { windows: ClaudeUsageWindow[] } | { termsRequired: true } | { failed: true };

/**
 * The terms register: what the most recent real model call (Haiku probe or connect check) said
 * about Anthropic's terms notice, per account. The zero-token /usage read cannot see that notice.
 * Every real call takes a sequence number when it STARTS (`beginClaudeTermsCall`) and its answer
 * is recorded only if no call that started later has answered already, so answers that arrive out
 * of order never overwrite a newer one. In memory only: a restart starts again from "unknown".
 */
interface TermsAnswer { required: boolean; seq: number; at: number }
const termsG = globalThis as unknown as {
  __rev4aClaudeTerms?: Map<string, TermsAnswer>;
  __rev4aClaudeTermsSeq?: number;
};
const terms = (): Map<string, TermsAnswer> => (termsG.__rev4aClaudeTerms ??= new Map());

/** Call right before a real model call starts; pass the number to `recordClaudeTerms`. */
export function beginClaudeTermsCall(): number {
  termsG.__rev4aClaudeTermsSeq = (termsG.__rev4aClaudeTermsSeq ?? 0) + 1;
  return termsG.__rev4aClaudeTermsSeq;
}

/** Record a real call's answer unless a call that started later has already answered. */
export function recordClaudeTerms(email: string, required: boolean, seq: number, now = Date.now()): void {
  const current = terms().get(email);
  if (current && current.seq > seq) return;
  terms().set(email, { required, seq, at: now });
}

/** The latest recorded answer, or null when no real call has answered since the server started. */
export function claudeTermsAnswer(email: string): { required: boolean; at: number } | null {
  const answer = terms().get(email);
  return answer ? { required: answer.required, at: answer.at } : null;
}

export async function runClaudeUsage(container: string): Promise<{ windows: ClaudeUsageWindow[]; insights: ClaudeUsageInsight[] } | { failed: true }> {
  try {
    const out = await dockerExec(container, ['sh', '-c', CLAUDE_USAGE_COMMAND], { timeoutMs: 70_000 });
    return parseClaudeUsageText(out) ?? { failed: true };
  } catch {
    return { failed: true };
  }
}

export async function runClaudeProbe(container: string): Promise<ClaudeProbeResult> {
  try {
    // The in-container deadline is 60 s; leave the exec itself another 10 s on the host.
    const out = await dockerExec(container, ['sh', '-c', CLAUDE_USAGE_PROBE], { timeoutMs: 70_000 });
    if (out.trimEnd().endsWith('\nrev4a-exit=124')) return { failed: true };
    if (claudeTermsRequired(out)) return { termsRequired: true };
    const windows = parseClaudeUsageEvent(out);
    return windows ? { windows } : { failed: true };
  } catch {
    return { failed: true };
  }
}
