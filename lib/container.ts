const AGENT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CONTAINER_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Validate an agent id/name against the same rules used at creation.
 * Guards against shell injection in routes that interpolate the id into
 * docker commands. Returns true if the id is safe to use.
 */
export function isValidAgentId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 64 && AGENT_ID_REGEX.test(id);
}

/**
 * Validate an agent id for use in a Docker label filter.
 * Only safe characters pass through; returns empty string on unsafe input.
 */
export function safeAgentId(id: string): string {
  return AGENT_ID_REGEX.test(id) ? id : '';
}

/**
 * Resolve the container name by checking the named container's AGENT_ID, then
 * falling back to a label search for agents whose Docker name differs.
 * @returns The container name, or null if no container is found.
 */
export async function resolveAgentedContainer(agentId: string): Promise<string | null> {
  const safe = safeAgentId(agentId);
  if (!safe) return null;

  const { dockerFetch } = await import('@/lib/docker-socket');
  const inspected = await dockerFetch<{ Name?: string; Config?: { Labels?: Record<string, string> } }>(
    'GET', `/containers/${encodeURIComponent(safe)}/json`,
    CONTAINER_LOOKUP_TIMEOUT_MS, AbortSignal.timeout(CONTAINER_LOOKUP_TIMEOUT_MS),
  ).catch(() => null);
  if (inspected?.Config?.Labels?.AGENT_ID === safe) {
    return typeof inspected.Name === 'string' && inspected.Name ? inspected.Name.replace(/^\//, '') : safe;
  }

  const filters = encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${safe}`] }));
  const containers = await dockerFetch<{ Names?: string[] }[]>(
    'GET', `/containers/json?all=true&filters=${filters}`,
    CONTAINER_LOOKUP_TIMEOUT_MS, AbortSignal.timeout(CONTAINER_LOOKUP_TIMEOUT_MS),
  ).catch(() => null);
  const name = Array.isArray(containers) ? containers[0]?.Names?.[0] : undefined;
  return typeof name === 'string' ? name.replace(/^\//, '') || null : null;
}

/**
 * Operations that mutate containers may trigger their own polling.
 * Keep a lightweight in-memory debounce so rapid toggle clicks don't stack.
 */
const lifecycleCooldown = new Map<string, number>();
const LIFECYCLE_COOLDOWN_MS = 3_000;

/**
 * Returns true if the agent is currently in cooldown (lifecycle operation in progress).
 */
export function isLifecycleCoolingDown(agentId: string): boolean {
  const last = lifecycleCooldown.get(agentId);
  return last != null && Date.now() - last < LIFECYCLE_COOLDOWN_MS;
}

/**
 * Mark an agent as having a lifecycle operation in progress.
 */
export function markLifecycleCooldown(agentId: string): void {
  lifecycleCooldown.set(agentId, Date.now());
}
