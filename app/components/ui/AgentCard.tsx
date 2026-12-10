'use client';

import { useId, type ReactNode } from 'react';
import { Button } from './Button';
import { Switch } from './Switch';

interface AgentCardProps {
  /** Display name. Truncated with a CSS ellipsis, never sliced in JS, so an emoji is never cut in half. */
  name: string;
  /** The agent is pinned to the top of the list (filled pin). */
  pinned?: boolean;
  /**
   * Pins or unpins the agent. When set, a pin button sits between the name and the action, in the
   * same place on every card, so a list can be pinned row by row without opening each agent.
   */
  onPinToggle?: () => void;
  /** The pin change is being saved: the pin button shows its spinner. */
  pinSaving?: boolean;
  /** The pin button cannot be used now (preferences loading, another save running). */
  pinDisabled?: boolean;
  /** Template label (a small pill on the meta line). */
  template?: string | null;
  /** The container is running: the state of the status switch. */
  running: boolean;
  /** The switch shows its spinner and ignores clicks. */
  toggling?: boolean;
  /** The switch cannot be used (state unknown, or a long operation is running). */
  toggleDisabled?: boolean;
  onToggle: () => void;
  /** Right end of line 1, for example the "Open Control UI" button. Clicks on it never select the card. */
  action?: ReactNode;
  /** Line 2, muted: image, ports. Falsy entries are skipped. */
  meta?: ReactNode[];
  /** Read-only activity on its own line, with an optional tooltip on the selection button. */
  live?: { content: ReactNode; title?: string; stale?: boolean };
  /** The model and its chips. */
  model?: ReactNode;
  /** Status chips (operation, channel, browsers waiting): one wrapping row. */
  chips?: ReactNode;
  /** Highlighted as the current selection (desktop split view). */
  selected?: boolean;
  /** Selects the agent (opens the detail). */
  onSelect: () => void;
}

/**
 * AgentCard: one agent in the Agents list. Status switch + name + action, then muted
 * meta, optional live activity, and model. Status chips wrap in one row below.
 *
 * The card is not a button around other buttons (invalid HTML): a transparent
 * button covers the whole card and selects it, and the switch and the action sit
 * above it, so touching them never opens the detail. Touch targets are at least
 * 44 px high on a phone (`.agent-card` rules in `globals.css`).
 */
export function AgentCard({
  name,
  pinned = false,
  onPinToggle,
  pinSaving = false,
  pinDisabled = false,
  template,
  running,
  toggling = false,
  toggleDisabled = false,
  onToggle,
  action,
  meta,
  live,
  model,
  chips,
  selected = false,
  onSelect,
}: AgentCardProps) {
  const liveId = useId();
  const metaItems = (meta ?? []).filter((m) => m !== null && m !== undefined && m !== false && m !== '');
  return (
    <div className={`agent-card${selected ? ' agent-card--selected' : ''}`}>
      <button
        type="button"
        className="agent-card__hit"
        onClick={onSelect}
        aria-label={`Open ${name}`}
        aria-current={selected || undefined}
        aria-describedby={live ? liveId : undefined}
        title={live?.title}
      />
      <div className="agent-card__row">
        <span className="agent-card__control">
          <Switch
            checked={running}
            loading={toggling}
            disabled={toggleDisabled}
            onChange={onToggle}
            ariaLabel={`${name} running`}
          />
        </span>
        <span className="agent-card__name" title={name}>{name}</span>
        {onPinToggle && (
          <span className={`agent-card__control agent-card__pin${pinned ? ' agent-card__pin--on' : ''}`}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={pinned}
              aria-label={pinned ? `Unpin ${name}` : `Pin ${name} to the top`}
              title={pinned ? 'Unpin' : 'Pin to the top'}
              loading={pinSaving}
              disabled={pinDisabled}
              onClick={onPinToggle}
            >
              {!pinSaving && (
                <svg width="14" height="14" viewBox="0 0 16 16" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9 2 5 5-2 1-2 2-1 3-6-6 3-1 2-2 1-2ZM6 10l-4 4" />
                </svg>
              )}
            </Button>
          </span>
        )}
        {action && <span className="agent-card__control agent-card__action">{action}</span>}
      </div>
      {(template || metaItems.length > 0) && (
        <div className="agent-card__meta">
          {template && <span className="agent-card__template">{template}</span>}
          {metaItems.map((m, i) => <span key={i} className="agent-card__meta-item">{m}</span>)}
        </div>
      )}
      {live && (
        <div className={`agent-card__live${live.stale ? ' agent-card__live--stale' : ''}`} id={liveId}>
          {live.content}
        </div>
      )}
      {model && <div className="agent-card__model">{model}</div>}
      {chips && <div className="agent-card__chips">{chips}</div>}
    </div>
  );
}
