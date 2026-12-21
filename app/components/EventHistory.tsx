'use client';

import { useMemo, useState } from 'react';
import type { AgentOption, Session } from '@/lib/types';
import { useEventHistory } from '@/lib/hooks/useEventHistory';
import { useRev4aTimezone } from '@/lib/hooks/useRev4aTimezone';
import { isSystemSession, type EventGroup } from '@/lib/patterns/eventGroups';
import { decorateEvents, makeUid } from '@/lib/patterns/sessionPresentation';
import { formatTimeFromUnixSeconds, getTimeZone } from '@/lib/utils/format';
import { SkeletonLines } from './Skeleton';
import { Button, Surface } from './ui';

type Group = EventGroup | 'all';
const groups: { value: Group; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'errors', label: 'Errors' },
  { value: 'sessions', label: 'Sessions' },
  { value: 'system', label: 'Agents & system' },
];

interface EventHistoryProps {
  agent: string;
  agents: AgentOption[];
  /** The sessions the dashboard knows: a row opens the drawer only for one of them. */
  sessions: Session[];
  selectSession: (uid: string) => void;
}

function relativeTime(ts: number | undefined, now: number): string {
  if (ts === undefined) return '—';
  const minutes = Math.floor((now - ts) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function EventRows({ group, agent, agents, sessions, selectSession }: EventHistoryProps & { group: Group }) {
  useRev4aTimezone();
  const { rows, pending, error, hasMore, loadMore } = useEventHistory(group, agent);
  const decorated = useMemo(() => decorateEvents(rows, sessions), [rows, sessions]);
  const now = Date.now();
  const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: getTimeZone() });
  const agentNames = new Map(agents.map(({ value, label }) => [value, label]));
  // An event outlives its session row (30 days against the sessions kept): such a row would open
  // a drawer that can only say "not found", so it stays plain text.
  const knownSessions = new Set(sessions.map((session) => session.uid));

  return (
    <div aria-busy={pending !== null}>
      {pending && !rows.length && !error ? <SkeletonLines count={5} /> : (
        decorated.length ? (
          <ul className="event-history__list">
            {decorated.map((event) => {
              const { container, session_id: sessionId } = event;
              // A stored ts outside the range a Date can hold (bad data) shows as unknown, never throws.
              const ts = event.ts !== undefined && Math.abs(event.ts) <= 8.64e15 ? event.ts : undefined;
              const system = isSystemSession(sessionId);
              const uid = container && sessionId && !system && knownSessions.has(makeUid(container, sessionId))
                ? makeUid(container, sessionId)
                : null;
              const agentName = event.agent_name || (container && (agentNames.get(container) || container));
              const absoluteTime = ts === undefined ? undefined : `${dateFormatter.format(ts)} ${formatTimeFromUnixSeconds(ts / 1000)}`;
              const content = (
                <>
                  {ts === undefined ? (
                    <span className="event-history__time">—</span>
                  ) : (
                    <time className="event-history__time" dateTime={new Date(ts).toISOString()} title={absoluteTime}>{relativeTime(ts, now)}</time>
                  )}
                  <span className="event-history__type">{(event.type ?? event.event ?? 'event').replace(/_/g, ' ')}</span>
                  {!system && agentName && <span>{agentName}</span>}
                  <span className="ui-muted">{event.session_label || sessionId}</span>
                </>
              );
              return (
                <li key={event.id}>
                  {uid ? (
                    <Button type="button" className="event-history__row" variant="ghost" onClick={() => selectSession(uid)}>{content}</Button>
                  ) : (
                    <div className="event-history__row">{content}</div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : !error && <p className="ui-muted">No events</p>
      )}
      {pending === 'reload' && rows.length > 0 && (
        <p className="ui-muted" role="status">Refreshing events…</p>
      )}
      {error ? (
        <div className="event-history__actions">
          <span className="ui-muted" role="status">Could not load events.</span>
          <Button type="button" size="sm" loading={pending !== null} onClick={loadMore}>
            {pending ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      ) : hasMore && (
        <div className="event-history__actions">
          <Button type="button" size="sm" loading={pending === 'more'} disabled={pending === 'reload'} onClick={loadMore}>
            {pending === 'more' ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}

export default function EventHistory(props: EventHistoryProps) {
  const [group, setGroup] = useState<Group>('all');

  return (
    <Surface as="article" className="event-history">
      <div className="ui-card-head"><h2 className="ui-kicker ui-kicker--accent">Event history</h2></div>
      <div className="cockpit__filter-buttons event-history__filters" role="group" aria-label="Event type">
        {groups.map(({ value, label }) => (
          <Button
            key={value}
            type="button"
            size="sm"
            variant={group === value ? 'primary' : 'secondary'}
            aria-pressed={group === value}
            onClick={() => setGroup(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      <EventRows key={`${group}:${props.agent}`} group={group} {...props} />
    </Surface>
  );
}
