export interface UsagePaceSample {
  /** Epoch milliseconds. */
  ts: number;
  /** Epoch milliseconds when known. */
  resetAt: number | null;
  usedPercent: number;
}

export interface UsagePace {
  state: 'early' | 'limit' | 'runs-out' | 'above' | 'on-pace' | 'reserve';
  expectedPercent: number;
  reservePercent: number;
  /** Projected exhaustion as an ISO timestamp when it precedes the reset. */
  runsOutAt: string | null;
  basis: 'linear' | 'recent';
}

export const RECENT_LOOKBACK_MS: number;
export function windowLengthMs(label: string): number | null;
export function paceFor(input: {
  usedPercent: number;
  resetAt: string | null;
  lengthMs: number | null;
  now: number;
  /** Epoch milliseconds of the usage observation. Defaults to now. */
  observedAt?: number;
  samples?: readonly UsagePaceSample[];
}): UsagePace | null;
