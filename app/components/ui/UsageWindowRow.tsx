import type { UsageWindow } from '@/lib/subscriptions-parse';
import { formatReset, formatRunOut, formatRunOutLead, usageTone, windowTitle } from '@/app/subscriptions/usage-format';
import { Meter } from './Meter';
import { Pill } from './Pill';

function PacePill({ pace, highUsage, title }: { pace: UsageWindow['pace']; highUsage: boolean; title?: string }) {
  const tone = highUsage ? 'warning' : 'neutral';
  switch (pace?.state) {
    case 'reserve':
      return <Pill tone={tone} title={title}>Reserve {Math.round(pace.reservePercent)}%</Pill>;
    case 'on-pace':
      return <Pill tone={tone} title={title}>On pace</Pill>;
    case 'above':
      return <Pill tone="warning" title={title}>Above pace by {Math.round(-pace.reservePercent)}%</Pill>;
    case 'runs-out':
      if (pace.runsOutAt) return <Pill tone="warning" title={title}>Runs out {formatRunOut(pace.runsOutAt)}</Pill>;
  }
  return highUsage ? <Pill tone="warning">High usage</Pill> : null;
}

export function UsageWindowRow({ window, compact = false, paceTitle, limitMessage }: {
  window: UsageWindow;
  compact?: boolean;
  paceTitle?: string;
  limitMessage?: string;
}) {
  const { label, usedPercent, resetAt, pace } = window;
  const title = windowTitle(label);
  const reset = formatReset(resetAt);
  // Floor, never round: 79.5% must not read "80%" without the warning, nor 99.5% "100%" without the limit.
  const pct = Math.floor(usedPercent);
  const level = usageTone(usedPercent);
  const atLimit = level === 'critical';
  const highUsage = level === 'warning';
  const forecast = !atLimit && pace?.state === 'runs-out' ? pace.runsOutAt : null;
  const notice = forecast && resetAt
    ? `At this pace it runs out ${formatRunOutLead(forecast, resetAt)} before the reset.`
    : highUsage ? 'Usage has reached the 80% warning threshold.' : null;

  return (
    <div className={compact ? 'usage-window usage-window--compact' : 'usage-window'}>
      <div className="usage-window__title ui-muted">{title}</div>
      <div className="usage-window__bar">
        <Meter percent={usedPercent} level={level} label={`${title} usage`} />
        {!atLimit && <PacePill pace={pace} highUsage={highUsage} title={paceTitle} />}
      </div>
      <div className="usage-window__details">
        {compact ? `${100 - pct}% left` : `${pct}% used`}
        {reset && ` · resets ${/^\d/.test(reset) ? 'at ' : ''}${reset}`}
        {atLimit && !limitMessage && ' · Limit reached'}
      </div>
      {atLimit && limitMessage && <div className="usage-window__limit">{limitMessage}</div>}
      {notice && <div className="usage-window__notice ui-muted">{notice}</div>}
    </div>
  );
}
