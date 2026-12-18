import type { MeterLevel } from './Meter';

/**
 * A small line of a 0–max series with no axes, for a trend next to a figure (the dashboard's
 * Machine card). Values are evenly spaced in order; a null leaves a gap instead of joining across
 * it. The level colours the line like a Meter. The numbers themselves are in the label, so a
 * screen reader gets the range without the picture.
 */
export function Sparkline({ values, label, level = 'ok', max: maxProp = 100, stale = false }: {
  values: (number | null)[];
  label: string;
  level?: MeterLevel;
  max?: number;
  /** Dims the line while its figures are not current (a stale sample, a failed refresh). */
  stale?: boolean;
}) {
  const max = Number.isFinite(maxProp) && maxProp > 0 ? maxProp : 100;
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (known.length < 2) return null;
  const n = values.length;
  const x = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
  const y = (v: number) => 20 - (Math.max(0, Math.min(max, v)) / max) * 18 - 1;
  const segments: string[] = [];
  let current: string[] = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (current.length > 1) segments.push(current.join(' '));
      current = [];
      return;
    }
    current.push(`${x(i).toFixed(2)},${y(v).toFixed(2)}`);
  });
  if (current.length > 1) segments.push(current.join(' '));
  // Only isolated points between gaps: nothing to draw, so no empty picture either.
  if (!segments.length) return null;
  const summary = `${label}: min ${Math.round(Math.min(...known))}%, max ${Math.round(Math.max(...known))}%`;

  return (
    <svg className={`ui-sparkline ui-sparkline--${level}${stale ? ' ui-sparkline--stale' : ''}`} viewBox="0 0 100 20" preserveAspectRatio="none" role="img" aria-label={summary}>
      <title>{summary}</title>
      {segments.map((points) => (
        <polyline key={points} points={points} fill="none" vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}
