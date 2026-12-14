/**
 * PUT /api/gateway/agent
 *
 * Update the model configuration for an agent container.
 * Streams the config to the container over stdin.
 *
 * Body:
 *   { "containerName": "openclaw-atlas", "model": "rev4a/deepseek-flash", "fallbacks": ["rev4a/deepseek-v4-pro"] }
 *
 * A reference marked `subscription:openai/<id>` is a ChatGPT subscription model and one marked
 * `subscription:anthropic/<id>` is a Claude subscription model; both are stored as the bare
 * `<provider>/<id>`. The route answers 409 when the agent has no sign-in for the provider named.
 * `onlyIfUnset: true` sets a first model without replacing a primary selected by another writer.
 */
import { NextRequest, NextResponse } from 'next/server';
import { agentBusyReason, currentBusyReason } from '@/lib/agent-busy';
import { invalidateAgentReadKind } from '@/lib/agent-read-cache';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { dockerRead } from '@/lib/docker-cli';
import { dockerExec } from '@/lib/docker-exec';
import { CONTAINER_NAME_RE, writeContainerFileAtomicAsync } from '@/lib/container-file-write';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { readFastStatus, statusReadFailedMessage, SubscriptionError, UNSUPPORTED_AGENT_MESSAGE } from '@/lib/subscriptions';
import { readClaudeAgent } from '@/lib/subscription-claude';
import { effectiveAgentPrimary } from '@/lib/agent-model-setup';
import { modelWriteVerified } from '@/lib/gateway-agent-verify';
import { configErrorSummary } from '@/lib/redact-secret';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * A subscription model is stored as a bare `<provider>/<id>` (lib/subscriptions.ts), while the
 * Rev4a catalogue also has ids that start with `openai/` or `anthropic/` and are stored as
 * `rev4a/<provider>/<id>`. The model panel marks a subscription reference with this prefix so
 * the two cannot be confused.
 */
const SUBSCRIPTION_MARK = 'subscription:';

/**
 * A marked subscription reference is accepted only in the exact shape of a ChatGPT or Claude model
 * id: it starts with a letter, digit, underscore or hyphen (so `.`, `..` and `.x` are refused) and
 * then continues with those plus `.` and `-`.
 */
const SUBSCRIPTION_REF = /^subscription:(?:openai|anthropic)\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * Keep a stored reference as it is when it is already a bare subscription model or a Rev4a id;
 * anything else belongs to the Rev4a catalogue and gets the prefix. This mirrors keepStoredRef
 * in lib/subscriptions-parse.js and adds the bare `anthropic/<id>` case.
 */
function keepStoredSubscriptionRef(id: string): string {
  if (id.startsWith('openai/') || id.startsWith('anthropic/') || id.startsWith('rev4a/')) return id;
  return `rev4a/${id}`;
}

function ensureRev4aPrefix(id: string): string {
  if (id.startsWith(SUBSCRIPTION_MARK)) return id.slice(SUBSCRIPTION_MARK.length);
  return id.startsWith('rev4a/') ? id : `rev4a/${id}`;
}

function ensureRev4aPrefixes(ids: string[]): string[] {
  return ids.map(ensureRev4aPrefix);
}

function dedupe<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

/** A file of the container, or '' when it cannot be read. */
async function readFileFromContainer(container: string, remotePath: string): Promise<string> {
  try {
    return (await dockerExec(container, ['cat', remotePath], { rejectOnHostTimeout: true })).trim();
  } catch {
    return '';
  }
}

/**
 * Fallbacks already on a model entry, for a request that did not send any.
 *
 * `fallbacks` omitted and `fallbacks: []` are different requests. The first means
 * "leave them alone", the second "clear them". This route used to treat both as
 * `[]`, so any caller that sent only `model` silently erased the list.
 */
function existingFallbacks(model: unknown): string[] {
  if (model && typeof model === 'object') {
    const f = (model as { fallbacks?: unknown }).fallbacks;
    // Stored refs: a bare `openai/<id>` or `anthropic/<id>` is a subscription model and must not
    // gain the `rev4a/` prefix.
    if (Array.isArray(f)) return f.filter((x): x is string => typeof x === 'string').map(keepStoredSubscriptionRef);
  }
  return [];
}

async function subscriptionSignInError(refs: string[], safeContainer: string, agentId: string): Promise<NextResponse | undefined> {
  // A ChatGPT subscription model needs a ChatGPT sign-in on this agent: without one the next turn fails.
  if (refs.some((r) => typeof r === 'string' && r.startsWith('subscription:openai/'))) {
    const read = await readFastStatus(safeContainer);
    if (read.status === 'failed') {
      return NextResponse.json({ status: 'error', error: statusReadFailedMessage(read.reason) }, { status: 503 });
    }
    if (read.status === 'unsupported') {
      return NextResponse.json({ status: 'error', error: UNSUPPORTED_AGENT_MESSAGE }, { status: 409 });
    }
    if (read.state.profiles.length === 0) {
      return NextResponse.json({ status: 'error', error: 'This agent is not connected to a ChatGPT subscription.' }, { status: 409 });
    }
  }

  // A Claude subscription model needs Claude Code signed in with a Claude plan on this agent.
  if (refs.some((r) => typeof r === 'string' && r.startsWith('subscription:anthropic/'))) {
    const notConnected = NextResponse.json({ status: 'error', error: 'This agent is not connected to a Claude subscription.' }, { status: 409 });
    if (!agentId) return notConnected;
    try {
      const claude = await readClaudeAgent(agentId);
      // `readClaudeAgent` reports a failed read as a row carrying `error`, not as an exception.
      if (claude.error === UNSUPPORTED_AGENT_MESSAGE) {
        return NextResponse.json({ status: 'error', error: UNSUPPORTED_AGENT_MESSAGE }, { status: 409 });
      }
      // Any other error (an unreadable status or configuration, an API account) is not "not connected".
      if (claude.error) return NextResponse.json({ status: 'error', error: claude.error }, { status: 503 });
      if (claude.claude.state !== 'connected') return notConnected;
    } catch (e) {
      // It still throws for an invalid or unknown agent (a SubscriptionError 503 is passed on).
      if (e instanceof SubscriptionError && e.status === 503) {
        return NextResponse.json({ status: 'error', error: e.message }, { status: 503 });
      }
      // No usable Claude sign-in to store a model for.
      return notConnected;
    }
  }
}

export async function PUT(request: NextRequest) {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  try {
    const body: { containerName?: string; model?: string; fallbacks?: string[]; onlyIfUnset?: boolean } = await request.json();
    const { containerName } = body;

    if (!containerName) {
      return NextResponse.json({ status: 'error', error: 'containerName is required' }, { status: 400 });
    }

    if (typeof containerName !== 'string' || !CONTAINER_NAME_RE.test(containerName)) {
      return NextResponse.json({ status: 'error', error: 'Invalid container name' }, { status: 400 });
    }

    if (!body.model) {
      return NextResponse.json({ status: 'error', error: 'model is required' }, { status: 400 });
    }
    const refs = [body.model, ...(Array.isArray(body.fallbacks) ? body.fallbacks : [])];
    if (refs.some((r) => typeof r === 'string' && r.startsWith(SUBSCRIPTION_MARK) && !SUBSCRIPTION_REF.test(r))) {
      return NextResponse.json({ status: 'error', error: 'Invalid subscription model reference' }, { status: 400 });
    }

    // Docker accepts a container's name and its id for the same container. Everything below, the
    // config lock above all, uses the name Docker answers with: two saves of one agent, one by name
    // and one by id, would otherwise hold two different locks and overwrite each other.
    let inspected: string;
    try {
      inspected = await dockerRead(
        ['inspect', '--format', '{{.Name}}\t{{index .Config.Labels "AGENT_ID"}}', containerName],
        { timeoutMs: 5000 },
      );
    } catch (e) {
      const stderr = String((e as { stderr?: unknown }).stderr ?? '');
      if (/no such (object|container)/i.test(stderr)) {
        return NextResponse.json({ status: 'error', error: 'Container not found' }, { status: 404 });
      }
      // Without the agent's id the busy checks cannot run: nothing is written.
      return NextResponse.json({ status: 'error', error: 'Docker did not answer about this agent; nothing was changed. Try again.' }, { status: 503 });
    }
    const [inspectedName = '', inspectedId = ''] = inspected.trim().split('\t');
    const safeContainer = inspectedName.replace(/^\//, '');
    if (!CONTAINER_NAME_RE.test(safeContainer)) {
      return NextResponse.json({ status: 'error', error: 'Docker did not answer about this agent; nothing was changed. Try again.' }, { status: 503 });
    }
    // Refuse while a long operation is running on this agent: the write would race the
    // recreate/migration that is replacing the container underneath it.
    const agentId = inspectedId.trim();
    if (agentId) {
      const busy = await agentBusyReason(agentId);
      if (busy) return NextResponse.json({ status: 'error', error: busy }, { status: 409 });
    }

    const onlyIfUnset = body.onlyIfUnset === true;
    // Read sign-in outside the config lock. In setup, an existing primary takes precedence.
    const signInError = await subscriptionSignInError(refs, safeContainer, agentId);
    if (!onlyIfUnset && signInError) return signInError;

    const requestedModel = body.model; // narrowed above; the closure below would lose that
    // Read, change and write openclaw.json under the agent's config lock: a patch or
    // another rewrite landing between the read and the write would be lost, or tear the file.
    const locked = await withAgentConfigLock(safeContainer, async () => {
      // Read current config
      const raw = await readFileFromContainer(safeContainer, '/root/.openclaw/openclaw.json');
      if (!raw) {
        return signInError ?? NextResponse.json({ status: 'error', error: 'Failed to read config from container (empty)' }, { status: 500 });
      }

      let config: Record<string, unknown>;
      try {
        config = JSON.parse(raw);
      } catch {
        console.warn(`[gateway:agent] openclaw.json of ${safeContainer} is not valid JSON`);
        return NextResponse.json({
          status: 'error',
          error: 'Failed to parse config from container',
        }, { status: 500 });
      }

      // Check and write under the same lock so a concurrent save cannot be overwritten.
      const agents = (config.agents || {}) as Record<string, unknown>;
      const defaults = (agents.defaults || {}) as Record<string, unknown>;
      if (onlyIfUnset && effectiveAgentPrimary(config)) {
        return NextResponse.json({
          status: 'error',
          code: 'model-already-set',
          error: 'This agent already has a model.',
        }, { status: 409 });
      }

      if (signInError) return signInError;

      // Update model config
      const list = (agents.list || []) as Record<string, unknown>[];

      // A first-model save (onlyIfUnset) sets the primary only: fallbacks already stored on the agent are
      // kept whatever the request carries, so an automatic setup can never erase them.
      const requestFallbacks = onlyIfUnset ? undefined : body.fallbacks;
      const mainAgent = list.find((a) => a.id === 'main');
      const primary = ensureRev4aPrefix(requestedModel);
      let mainModel: { primary: string; fallbacks: string[] } | undefined;
      if (mainAgent) {
        const fallbacks = dedupe(requestFallbacks ? ensureRev4aPrefixes(requestFallbacks) : existingFallbacks(mainAgent.model));
        // The primary never doubles as its own fallback.
        mainModel = { primary, fallbacks: fallbacks.filter((fb) => fb !== primary) };
        mainAgent.model = mainModel;
      }

      const fallbacks = dedupe(requestFallbacks ? ensureRev4aPrefixes(requestFallbacks) : existingFallbacks(defaults.model));
      const model = { primary, fallbacks: fallbacks.filter((fb) => fb !== primary) };
      defaults.model = model;
      agents.defaults = defaults;
      config.agents = agents;

      // Write back
      const newConfig = JSON.stringify(config, null, 2);
      // A long operation may have claimed the agent while this one waited for the lock or the read.
      const busy = agentId ? currentBusyReason(agentId, { includePreparing: true }) : null;
      if (busy) return NextResponse.json({ status: 'error', error: busy }, { status: 409 });
      await writeContainerFileAtomicAsync(safeContainer, '/root/.openclaw/openclaw.json', newConfig, { timeoutMs: 15000 });
      invalidateAgentReadKind('model-config', safeContainer);

      // Read back under the same lock: a second save landing in between would make this one look failed.
      const verifyRaw = await readFileFromContainer(safeContainer, '/root/.openclaw/openclaw.json');
      return { model, verifyOk: modelWriteVerified(verifyRaw, { ...model, main: mainModel }), verifyBytes: verifyRaw.length };
    });
    if (locked instanceof NextResponse) return locked;
    // No gateway restart: the Gateway watches openclaw.json and hot-applies this.
    // Confirmed against a live agent by writing the file exactly the way this
    // route does — the container logged:
    //   [reload] config change detected; evaluating reload (agents.defaults.model.primary)
    //   [reload] config hot reload applied (agents.defaults.model.primary)
    // OpenClaw's docs put `agents` in the no-restart column, and gateway.reload
    // defaults to `hybrid`, which restarts on its own for the sections that do
    // need it. The restart here cost ~7.5s of fully blocked event loop.

    const { verifyOk, verifyBytes } = locked;

    return NextResponse.json({
      status: 'ok',
      agent: safeContainer,
      model: locked.model,
      verify: { ok: verifyOk, bytes: verifyBytes },
    });
  } catch (e: unknown) {
    console.error(`[gateway:agent] PUT failed: ${configErrorSummary(e)}`);
    return NextResponse.json({ status: 'error', error: 'Could not set the model.' }, { status: 500 });
  }
}
