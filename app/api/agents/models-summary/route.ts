/**
 * GET /api/agents/models-summary
 *
 * One row per agent, running or not: which model it runs, and whether that model is in
 * good standing. Feeds the model chip on the agent cards, so the list answers
 * "what is this agent running, and is it fine?" without opening anything.
 *
 * That question had no cheap answer before: the model lived only inside each
 * container's config, and the only route that read it walked the whole fleet.
 * Three agents silently moved to DeepSeek V4.1, and one has been pointing at a
 * model absent from its own catalogue, precisely because nothing surfaced it.
 *
 * The server caches per-container model data. One unreadable config degrades
 * its own row.
 */
import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { dockerExecNoFail } from '@/lib/docker-exec';
import { loadModelsConfig, loadOfferedModels } from '@/lib/model-catalogue';
import { singleFileFromTar } from '@/lib/container-file';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { effectiveAgentPrimary } from '@/lib/agent-model-setup';
import { listAgentContainersCached } from '@/lib/agent-containers';
import { cachedAgentRead } from '@/lib/agent-read-cache';

const execFileAsync = promisify(execFile);

export const dynamic = 'force-dynamic';

const CONFIG_PATH = '/root/.openclaw/openclaw.json';

/** A not-running agent's config, through `docker cp`. Empty when unreadable. */
async function readNotRunningConfig(container: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('docker', ['cp', `${container}:${CONFIG_PATH}`, '-'], {
      encoding: 'buffer', timeout: 8000, maxBuffer: 1024 * 1024,
    });
    return singleFileFromTar(stdout).body.toString('utf-8');
  } catch {
    return '';
  }
}

/** Project the config before caching so that credentials and other settings stay out of the cache. */
async function readModelConfig(container: string, running: boolean) {
  const raw = running
    ? await dockerExecNoFail(container, ['cat', CONFIG_PATH], { timeoutMs: 8000 })
    : await readNotRunningConfig(container);
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(raw);
  } catch {
    // A parse error can quote the config. Cache a fixed failure instead.
    throw new Error('Agent model config could not be read');
  }
  const primary = effectiveAgentPrimary(config);
  const defaults = ((config.agents ?? {}) as Record<string, unknown>).defaults ?? {};
  const model = (defaults as Record<string, unknown>).model;
  const fallbacks = model && typeof model === 'object' && Array.isArray((model as Record<string, unknown>).fallbacks)
    ? ((model as Record<string, unknown>).fallbacks as unknown[])
    : [];
  const models = ((config.models ?? {}) as Record<string, unknown>).providers ?? {};
  const rev4a = ((models as Record<string, unknown>).rev4a ?? {}) as Record<string, unknown>;
  const ids = (Array.isArray(rev4a.models) ? rev4a.models : [])
    .map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>).id : null))
    .filter((id): id is string => typeof id === 'string');
  return {
    primary,
    fallbackCount: fallbacks.length,
    firstFallback: typeof fallbacks[0] === 'string' ? fallbacks[0] : null,
    ids,
  };
}

/**
 * - `missing`     the primary is not in the catalogue at all
 * - `disabled`    in the catalogue but not offered: unchecked, or its provider has no key
 * - `out-of-sync` offered by the gateway, absent from this container's synced copy
 * - `deprecated`  works, on a name upstream has retired
 */
export type ModelHealth = 'ok' | 'deprecated' | 'missing' | 'disabled' | 'out-of-sync' | 'unset' | 'unknown';

export interface AgentModelRow {
  agentId: string;
  containerName: string;
  primary: string | null;
  fallbackCount: number;
  /** First fallback, for the one-line hint on the card. The rest stay in the panel. */
  firstFallback: string | null;
  health: ModelHealth;
}

export async function GET(request: Request): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied as any;

  let agents: Awaited<ReturnType<typeof listAgentContainersCached>>;
  try {
    agents = await listAgentContainersCached();
  } catch (e) {
    const reason = ((e as Error).cause ?? e) as Error;
    // Not an empty list: that reads as "every agent is fine".
    return NextResponse.json(
      { agents: [], error: `Docker is unreachable: ${reason.message.split('\n')[0]}` },
      { status: 503 },
    );
  }

  if (agents.length === 0) return NextResponse.json({ agents: [] });

  // Deprecation is a property of the catalogue, not of the container: read it once.
  const catalogue = new Map(loadModelsConfig().map((m) => [m.id, m]));
  // What the gateway will actually serve. The proxy refuses anything outside it,
  // so this set, not the container's copy, decides whether an agent can work.
  const offered = new Set(loadOfferedModels().map((m) => m.id));

  const rows = await Promise.all(agents.map(async (agent): Promise<AgentModelRow> => {
    const { agentId, name, running, containerId } = agent;
    const base: AgentModelRow = {
      agentId: agentId || name,
      containerName: name,
      primary: null,
      fallbackCount: 0,
      firstFallback: null,
      health: 'unknown',
    };

    const config = await cachedAgentRead('model-config', agent, () => readModelConfig(containerId, running)).catch(() => null);
    if (!config) return base;
    const { primary, fallbackCount, firstFallback, ids } = config;
    if (!primary) return { ...base, health: 'unset' };

    const bare = primary.replace(/^rev4a\//, '');
    const entry = catalogue.get(bare);
    let health: ModelHealth;
    // Ordered by remedy. Each case asks something different of the operator, and
    // the single 'missing' this replaced pointed at the wrong fix half the time.
    if (!entry) health = 'missing';                       // gone from the catalogue: pick another model
    else if (!offered.has(bare)) health = 'disabled';     // exists, not offered: the proxy refuses it
    else if (!ids.includes(bare)) health = 'out-of-sync'; // offered, never reached this container: Sync All
    else if (entry.deprecated) health = 'deprecated';     // works, on a retired name
    else health = 'ok';

    return {
      ...base,
      primary,
      fallbackCount,
      firstFallback,
      health,
    };
  }));

  return NextResponse.json({ agents: rows });
}
