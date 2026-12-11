import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IntervalHistogram } from 'node:perf_hooks';

export const API_ROUTE_PATTERNS: readonly string[];
export function routePattern(url: string): string;

export interface ServerTimingOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => bigint;
  warn?: (message: string) => void;
  createHistogram?: (options: { resolution: number }) => Pick<IntervalHistogram, 'enable' | 'max' | 'percentile' | 'reset'>;
  scheduleCheck?: (check: () => void, intervalMs: number) => Pick<NodeJS.Timeout, 'unref'>;
}

export function createServerTiming(options?: ServerTimingOptions): {
  timeRequest(req: IncomingMessage, res: ServerResponse): void;
  startEventLoopMonitor(): void;
};
