export const EVENT_GROUPS = ['errors', 'sessions', 'system'] as const;
export type EventGroup = (typeof EVENT_GROUPS)[number];

export const ERROR_EVENT_TYPES = ['session_failed', 'session_aborted', 'fail', 'spawn_timeout'] as const;
export const ERROR_TYPE_FRAGMENTS = ['error', 'fail'] as const;
export const SYSTEM_EVENT_TYPES = ['system_anomaly', 'agent_created', 'agent_deleted'] as const;
export const SYSTEM_SESSION = 'system';
export const SYSTEM_SESSION_PREFIX = 'system:';

export function isEventGroup(value: string): value is EventGroup {
  return EVENT_GROUPS.some((group) => group === value);
}

export function isSystemSession(sessionId?: string): boolean {
  return sessionId === SYSTEM_SESSION || sessionId?.startsWith(SYSTEM_SESSION_PREFIX) === true;
}

export function eventGroup(type = '', sessionId?: string): EventGroup {
  const lowerType = type.toLowerCase();
  if (ERROR_EVENT_TYPES.some((known) => known === type) ||
      ERROR_TYPE_FRAGMENTS.some((fragment) => lowerType.includes(fragment))) return 'errors';
  if (isSystemSession(sessionId) || SYSTEM_EVENT_TYPES.some((known) => known === type)) return 'system';
  return 'sessions';
}
