import { holdAgentOperation } from '@/lib/agent-busy';
import { inspectPowerState, runDocker, stopContainer } from '@/lib/agent-images';
import type { PortBindings } from '@/lib/agent-ports';
import { dockerFetch } from '@/lib/docker-socket';

const HARD_TIMEOUT_MS = 600_000;
const STABILITY_LIMIT_MS = 600_000;
const STABLE_MS = 60_000;
const POLL_MS = 5_000;
const ROUTE_COMPLETION_WAIT_MS = 15_000;

export const POWER_HOLD_MAX_MS = HARD_TIMEOUT_MS + STABILITY_LIMIT_MS;
export const EARLIER_POWER_COMMAND_ERROR = 'Docker has not finished an earlier start or stop of this agent; try again in a few minutes.';

declare global {
  var __rev4aWaitForBackgroundPower: ((agentId: string) => Promise<void>) | undefined;
}

export function powerCommandTimeoutMessage(agentId: string, action: string): string {
  return hasPendingPowerCommand(agentId)
    ? `Docker has not finished the ${action} yet. Other actions on this agent stay locked until it does; refresh in a minute.`
    : `Docker did not confirm the requested state after the ${action}; refresh and check the agent.`;
}

export class PowerCommandTimeout extends Error {
  readonly completion: Promise<void>;

  constructor(command: string, completion: Promise<void>) {
    super(`docker ${command} timed out`);
    this.completion = completion;
  }
}

/** Match the lifecycle routes' existing lookup timeout without blocking the server. */
export async function resolvePowerContainer(agentId: string): Promise<{ id: string; name: string } | null> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${agentId}`] }));
  const containers = await dockerFetch<{ Id?: string; Names?: string[] }[]>(
    'GET', `/containers/json?all=true&filters=${filters}`, 5_000, AbortSignal.timeout(5_000),
  ).catch(() => null);
  const id = containers?.[0]?.Id;
  const name = containers?.[0]?.Names?.[0]?.replace(/^\//, '');
  return id && name ? { id, name } : null;
}

export function inspectRoutePower(containerId: string) {
  return dockerFetch<{
    State?: { Status?: string; Running?: boolean; Restarting?: boolean; StartedAt?: string };
    HostConfig?: { PortBindings?: PortBindings };
  }>('GET', `/containers/${encodeURIComponent(containerId)}/json`, 5_000, AbortSignal.timeout(5_000));
}

interface PendingPower {
  count: number;
  waiters: Set<() => void>;
}

// Each route bundle must see the same pending commands and completion notifications.
const g = globalThis as typeof globalThis & { __rev4aPendingPower?: Map<string, PendingPower> };
const pending = (g.__rev4aPendingPower ??= new Map<string, PendingPower>());

const systemClock = {
  now: () => performance.now(),
  setTimeout,
  clearTimeout,
};
type Clock = typeof systemClock;
type Inspect = typeof inspectPowerState;
type PowerDependencies = { run?: typeof runDocker; inspect?: Inspect; clock?: Clock; hardTimeoutMs?: number };

/** Give a timed-out route's own CLI a short chance to report its actual result. */
export async function waitForPowerCommandCompletion({ completion }: PowerCommandTimeout): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      completion.then(() => true),
      new Promise<false>(resolve => { timer = systemClock.setTimeout(() => resolve(false), ROUTE_COMPLETION_WAIT_MS); }),
    ]);
  } finally {
    systemClock.clearTimeout(timer);
  }
}

export function hasPendingPowerCommand(agentId: string): boolean {
  return pending.has(agentId);
}

export function powerCommandsSettled(
  agentId: string, { maxWaitMs, clock = systemClock }: { maxWaitMs: number; clock?: Clock },
): Promise<boolean> {
  const entry = pending.get(agentId);
  if (!entry) return Promise.resolve(true);
  if (maxWaitMs <= 0) return Promise.resolve(false);
  // This observes settlement. Callers hold lifecycle or backup admission before issuing a new command.
  return new Promise((resolve) => {
    const settled = () => {
      clock.clearTimeout(timer);
      resolve(true);
    };
    const timer = clock.setTimeout(() => {
      entry.waiters.delete(settled);
      resolve(false);
    }, maxWaitMs);
    entry.waiters.add(settled);
  });
}

// A rebuild may run before this module loads. With no registry there is no tracked command to wait for.
globalThis.__rev4aWaitForBackgroundPower ??= async agentId => {
  if (!(await powerCommandsSettled(agentId, { maxWaitMs: POWER_HOLD_MAX_MS }))) {
    throw new Error(EARLIER_POWER_COMMAND_ERROR);
  }
};

async function observeStablePower(containerId: string, inspect: Inspect, clock: Clock): Promise<boolean> {
  const deadline = clock.now() + STABILITY_LIMIT_MS;
  let previous: boolean | undefined;
  let since = clock.now();
  while (clock.now() < deadline) {
    const started = clock.now();
    let running: boolean | undefined;
    try {
      running = (await inspect(containerId, Math.min(10_000, deadline - started)))?.State?.Running;
    } catch { /* A missing observation breaks the stability window. */ }
    const now = clock.now();
    if (typeof running !== 'boolean') {
      previous = undefined;
    } else if (running !== previous) {
      previous = running;
      since = now;
    } else if (now - since >= STABLE_MS) {
      return true;
    }
    const delay = Math.min(started + POLL_MS, deadline) - now;
    if (delay > 0) await new Promise<void>((resolve) => clock.setTimeout(resolve, delay));
  }
  return false;
}

/** The caller's timeout leaves the CLI and its lifecycle claim in the background. */
export async function runPowerCommand(
  agentId: string, args: string[],
  { softTimeoutMs, hardTimeoutMs = HARD_TIMEOUT_MS, run = runDocker, inspect = inspectPowerState, clock = systemClock }:
    PowerDependencies & { softTimeoutMs: number },
): Promise<void> {
  const release = holdAgentOperation(agentId);
  const entry = pending.get(agentId) ?? { count: 0, waiters: new Set<() => void>() };
  entry.count++;
  pending.set(agentId, entry);

  const settle = () => {
    release();
    entry.count--;
    if (entry.count === 0) {
      pending.delete(agentId);
      for (const settled of entry.waiters) settled();
    }
  };
  let softTimedOut = false;
  const completion = (async () => {
    try {
      await run(args, { timeoutMs: hardTimeoutMs });
    } catch (error) {
      const message = (error as Error | undefined)?.message ?? String(error);
      if ((error as { dockerCliTimeout?: unknown } | undefined)?.dockerCliTimeout === true) {
        // runDocker reports the hard timeout when it sends SIGKILL, before the close event.
        void observeStablePower(args[args.length - 1], inspect, clock).then(stable => {
          console.warn(`[docker] ${agentId}: ${message} at the hard limit; ${stable ? 'container state stayed stable for 60 seconds' : 'the 10-minute state observation limit expired'}`);
        }).finally(settle);
      } else {
        settle();
        if (softTimedOut) console.warn(`[docker] ${agentId}: docker ${args[0]} failed after the soft timeout: ${message}`);
      }
      throw error;
    }
    settle();
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const softTimeout = new Promise<never>((_resolve, reject) => {
    timer = clock.setTimeout(() => {
      softTimedOut = true;
      reject(new PowerCommandTimeout(args[0], completion));
    }, softTimeoutMs);
  });
  try {
    await Promise.race([completion, softTimeout]);
  } finally {
    clock.clearTimeout(timer);
  }
}

/** Stop the agent with the same fallback as other containers, tracking both CLI processes. */
export function stopAgentContainer(
  agentId: string, containerId: string, deps: PowerDependencies = {},
): ReturnType<typeof stopContainer> {
  return stopContainer(containerId, (args, { timeoutMs }) => runPowerCommand(agentId, args, {
    ...deps, softTimeoutMs: timeoutMs,
  }), deps.inspect);
}
