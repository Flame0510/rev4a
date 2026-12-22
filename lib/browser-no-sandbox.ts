import { dockerExec, dockerExecWithInput } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { OPENCLAW_RELOAD_TIMEOUT_MS } from '@/lib/credentials/native';

export const BROWSER_NO_SANDBOX_PATCH = { browser: { noSandbox: true } } as const;

type BrowserNoSandboxDecision = 'write' | 'present' | 'invalid';
type BrowserNoSandboxResult = 'written' | 'present' | 'invalid' | 'busy' | 'failed';

const CONFIG_PATH = '/root/.openclaw/openclaw.json';
const READ_TIMEOUT_MS = 15_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseConfig(text: string): Record<string, unknown> | undefined {
  try {
    const config: unknown = JSON.parse(text);
    return isPlainObject(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

/** An `$include` at the root or under `browser` may set the value in another file: never decide over it. */
function hasInclude(config: Record<string, unknown>): boolean {
  return Object.hasOwn(config, '$include')
    || (isPlainObject(config.browser) && Object.hasOwn(config.browser, '$include'));
}

function needsDefault(config: Record<string, unknown>): boolean {
  if (hasInclude(config)) return false;
  const { plugins } = config;
  // Without the Browser plugin, the Gateway can restart instead of hot-reloading this change.
  if (isPlainObject(plugins) && isPlainObject(plugins.entries)
    && isPlainObject(plugins.entries.browser) && plugins.entries.browser.enabled === false) return false;
  if (!Object.hasOwn(config, 'browser')) return true;
  const { browser } = config;
  // Never patch over a shape we do not understand or an operator's explicit value.
  return isPlainObject(browser) && !Object.hasOwn(browser, 'noSandbox');
}

export function decideBrowserNoSandbox(configText: string): BrowserNoSandboxDecision {
  const config = parseConfig(configText);
  if (!config) return 'invalid';
  return needsDefault(config) ? 'write' : 'present';
}

/** Add the default to Create's existing write without changing the input. */
export function withBrowserNoSandbox(config: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(config) || !needsDefault(config)) return config;
  const browser = Object.hasOwn(config, 'browser') && isPlainObject(config.browser) ? config.browser : {};
  return { ...config, browser: { ...browser, ...BROWSER_NO_SANDBOX_PATCH.browser } };
}

/** Add the default to a running agent only where absent. Never throws. */
export async function ensureBrowserNoSandbox(container: string, agentId = container): Promise<BrowserNoSandboxResult> {
  let result: BrowserNoSandboxResult;
  try {
    result = await withAgentConfigLock(container, async (): Promise<BrowserNoSandboxResult> => {
      const read = () => dockerExec(container, ['cat', CONFIG_PATH], { timeoutMs: READ_TIMEOUT_MS });
      const decision = decideBrowserNoSandbox(await read());
      if (decision !== 'write') return decision;
      // A lifecycle job may have claimed the agent while this call waited for the lock.
      const { currentBusyReason } = await import('@/lib/agent-busy');
      if (currentBusyReason(agentId, { includePreparing: true }) !== null) return 'busy';
      try {
        await dockerExecWithInput(
          container,
          gatewayCliArgv(['config', 'patch', '--stdin']),
          JSON.stringify(BROWSER_NO_SANDBOX_PATCH),
          { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS },
        );
      } catch {
        // The patch can outlast its exec while the Gateway reloads. Read-back decides.
      }
      const browser = parseConfig(await read())?.browser;
      return isPlainObject(browser) && Object.hasOwn(browser, 'noSandbox') && browser.noSandbox === true
        ? 'written' : 'failed';
    });
  } catch {
    result = 'failed';
  }
  if (result === 'written') {
    console.log(`[browser] set browser.noSandbox in ${container} so Chromium can start as root`);
  } else if (result === 'failed' || result === 'invalid') {
    console.warn(`[browser] could not set browser.noSandbox in ${container}: ${result}`);
  }
  return result;
}

const STARTUP_RETRY_MS = 10 * 60_000;
const BUSY_POLL_MS = 15_000;
const BUSY_LIMIT_MS = 10 * 60_000;

let sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export function __setSleepForTests(fn: typeof sleep): void {
  sleep = fn;
}

/**
 * After start, restart, recreate, update or edit: wait for the Gateway, then add the default. The caller's
 * own job usually still holds the agent's busy claim at this point, so this waits (up to ten minutes,
 * checking every 15 s) until no job holds it, and tries again when a job claimed it during the write.
 */
export async function ensureBrowserNoSandboxWhenReady(container: string, agentId = container): Promise<BrowserNoSandboxResult> {
  const { waitForGatewayReady } = await import('@/lib/agent-readiness');
  const { currentBusyReason } = await import('@/lib/agent-busy');
  let waited = 0;
  for (;;) {
    if (currentBusyReason(agentId, { includePreparing: true }) === null) {
      if (!(await waitForGatewayReady(container, 120_000))) return 'failed';
      const result = await ensureBrowserNoSandbox(container, agentId);
      if (result !== 'busy') return result;
    }
    if (waited >= BUSY_LIMIT_MS) {
      console.warn(`[browser] gave up setting browser.noSandbox in ${container}: busy`);
      return 'busy';
    }
    await sleep(BUSY_POLL_MS);
    waited += BUSY_POLL_MS;
  }
}

/**
 * One non-blocking startup pass in the dashboard process, where the config lock lives. Running agents
 * only, one at a time; busy and failed agents are retried once, ten minutes after the first pass.
 * A stopped agent gets the default when it is next started, restarted, recreated, updated or edited while running from Rev4a.
 */
export async function repairBrowserNoSandboxAtStartup(retryDelayMs = STARTUP_RETRY_MS): Promise<number> {
  // The identity listing: busy claims are keyed by the AGENT_ID label, and a legacy container may carry
  // another name. Revalidated, so each pass reads Docker afresh.
  const { listAgentContainersCached } = await import('@/lib/agent-containers');
  const { agentBusyReason } = await import('@/lib/agent-busy');
  const pass = async (only?: Set<string>): Promise<{ written: number; retry: Set<string> }> => {
    const rows = await listAgentContainersCached({ revalidate: true });
    const retry = new Set<string>();
    let written = 0;
    for (const { name: container, agentId: labelId, running } of rows) {
      if (!running || (only && !only.has(container))) continue;
      const agentId = labelId || container;
      try {
        if (await agentBusyReason(agentId) !== null) { retry.add(container); continue; }
        const result = await ensureBrowserNoSandbox(container, agentId);
        if (result === 'written') written++;
        else if (result === 'busy' || result === 'failed') retry.add(container);
      } catch {
        console.warn(`[browser] could not check browser.noSandbox in ${container}`);
      }
    }
    return { written, retry };
  };
  const first = await pass();
  if (first.retry.size > 0) {
    const later = first.retry;
    setTimeout(() => {
      void pass(later).catch(() => console.warn('[browser] could not retry the browser.noSandbox startup repair'));
    }, retryDelayMs).unref?.();
  }
  return first.written;
}
