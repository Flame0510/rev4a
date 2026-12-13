import { NextResponse } from 'next/server';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { agentBusyReason } from '@/lib/agent-busy';
import { isClaudeLoginActive } from '@/lib/subscription-claude';
import { findAgentContainer, SubscriptionError, withAgentLock } from '@/lib/subscriptions';
import {
  ensureClaudeContextCap,
  isClaudeContextCapValue,
  readClaudeContextStatus,
  type ClaudeContextStatus,
} from '@/lib/claude-context-cap';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 240;

const NO_STORE = { 'Cache-Control': 'no-store' };

const unavailable: Record<NonNullable<ClaudeContextStatus['reason']>, string> = {
  'not-claude': 'This agent is not connected to Claude.',
  'unsupported-version': 'Needs OpenClaw 2026.10.10 or later.',
  'unknown-version': 'Not available for this OpenClaw version yet.',
  'replace-mode': 'The model list of this agent is managed by hand (models.mode replace).',
  'include': 'The configuration of this agent uses $include; set the limit by hand.',
  'invalid-shape': 'The agent’s Anthropic model configuration could not be read safely.',
  'custom-fields': 'This agent has hand-written model settings Rev4a cannot rewrite safely; set the limit by hand.',
  'catalogue-missing': 'The agent’s Anthropic model catalogue is unavailable.',
};

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function fail(error: unknown): NextResponse {
  if (error instanceof SubscriptionError) return json({ error: error.message }, error.status);
  return json({ error: 'Could not change the Claude context limit.' }, 500);
}

async function requireRunning(agentId: unknown) {
  const agent = await findAgentContainer(agentId, { fresh: true });
  if (!agent.running) throw new SubscriptionError(409, 'The agent is stopped. Start it first.');
  return agent;
}

export async function GET(request: Request): Promise<Response> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  try {
    const agent = await requireRunning(new URL(request.url).searchParams.get('agent'));
    try {
      return json(await readClaudeContextStatus(agent.container));
    } catch {
      return json({ error: 'Could not read the Claude context limit.' }, 502);
    }
  } catch (error) {
    return fail(error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => null) as { agent?: unknown; value?: unknown } | null;
    const value = body?.value;
    if (!isClaudeContextCapValue(value)) return json({ error: 'Invalid Claude context limit.' }, 400);
    const agent = await requireRunning(body?.agent);
    return await withAgentLock(agent.agentId, async () => {
      // Login holds this lock while starting, then its job remains active through verification.
      if (isClaudeLoginActive(agent.agentId)) return json({ error: 'A Claude sign-in for this agent is running.' }, 409);
      const lifecycleClaim = new Set([agent.agentId]);
      try {
        const busy = await agentBusyReason(agent.agentId, { lifecycleClaim });
        if (busy) return json({ error: busy }, 409);
        const result = await ensureClaudeContextCap(agent.container, { mode: 'explicit', value });
        if (result.ok) return json(result.status);
        if (result.reason === 'failed') {
          const reason = result.conflict;
          if (!reason) return json({ error: 'Could not confirm the Claude context limit change.' }, 502);
          const error = reason === 'version-changed' ? 'OpenClaw changed version during Save.'
            : reason === 'rows-changed' ? 'The Anthropic model settings did not match the saved context limit.'
            : unavailable[reason];
          return json({ error, reason }, 409);
        }
        return json({ error: unavailable[result.reason] }, 409);
      } finally {
        lifecycleClaim.clear();
      }
    });
  } catch (error) {
    return fail(error);
  }
}
