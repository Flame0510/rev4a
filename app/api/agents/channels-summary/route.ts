import { NextResponse, type NextRequest } from 'next/server';
import { parseTelegramChannel } from '@/lib/channelManager';
import { dockerExecNoFail } from '@/lib/docker-exec';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { listAgentContainersCached } from '@/lib/agent-containers';
import { cachedAgentRead } from '@/lib/agent-read-cache';

export const dynamic = 'force-dynamic';
export const maxDuration = 15; // 15-second timeout for channels summary

const AGENT_CONFIG_PATH = '/root/.openclaw/openclaw.json';

async function readTelegramStatus(container: string): Promise<boolean> {
  const raw = await dockerExecNoFail(container, ['cat', AGENT_CONFIG_PATH], { timeoutMs: 8000 });
  try {
    const config = JSON.parse(raw) as Record<string, unknown>;
    return parseTelegramChannel(config)?.connected === true;
  } catch {
    throw new Error('Agent channel config could not be read');
  }
}

/**
 * GET /api/agents/channels-summary
 *
 * Returns a lightweight channel status map for all running agents.
 * { [agentId]: { telegram: boolean } }
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  try {
    const agents = (await listAgentContainersCached()).filter((agent) => agent.active && agent.agentId);
    const results = await Promise.all(agents.map(async (agent) => {
      const telegram = await cachedAgentRead('channels', agent, () => readTelegramStatus(agent.containerId)).catch(() => false);
      return { agentId: agent.agentId, telegram };
    }));

    const summary: Record<string, { telegram: boolean }> = {};
    for (const r of results) summary[r.agentId] = { telegram: r.telegram };

    return NextResponse.json(summary);
  } catch {
    return NextResponse.json({});
  }
}
