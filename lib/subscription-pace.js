const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const RECENT_LOOKBACK_MS = 3 * HOUR_MS;
const MIN_RECENT_SPAN_MS = 30 * MINUTE_MS;
const RESET_TOLERANCE_MS = MINUTE_MS;

function windowLengthMs(label) {
  const name = label.trim();
  if (/^(5h|5 hours)$/i.test(name)) return 5 * HOUR_MS;
  if (/^(week|weekly|week\s*·\s*\S.*)$/i.test(name)) return 7 * 24 * HOUR_MS;
  return null;
}

function paceFor({ usedPercent, resetAt, lengthMs, now, observedAt = now, samples = [] }) {
  if (!Number.isFinite(lengthMs) || lengthMs <= 0 || !resetAt) return null;
  if (!Number.isFinite(usedPercent)) return null;
  const reset = Date.parse(resetAt);
  const remaining = reset - now;
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > lengthMs + 5 * MINUTE_MS) return null;

  const elapsed = Math.max(0, lengthMs - remaining);
  const fraction = elapsed / lengthMs;
  const expectedPercent = Math.round(fraction * 100);
  const reservePercent = expectedPercent - usedPercent;
  const limit = usedPercent >= 100;
  const early = !limit && (fraction < 0.10 || usedPercent < 5);

  let oldest;
  for (const sample of samples) {
    const span = observedAt - sample.ts;
    if (!Number.isFinite(span) || span < MIN_RECENT_SPAN_MS || span > RECENT_LOOKBACK_MS) continue;
    if (!Number.isFinite(sample.resetAt) || Math.abs(sample.resetAt - reset) > RESET_TOLERANCE_MS) continue;
    if (!oldest || sample.ts < oldest.ts) oldest = sample;
  }
  const basis = oldest ? 'recent' : 'linear';
  const observedElapsed = Math.max(0, observedAt - (reset - lengthMs));
  const rate = oldest
    ? (usedPercent - oldest.usedPercent) / (observedAt - oldest.ts)
    : observedElapsed > 0 ? usedPercent / observedElapsed : 0;
  const projected = !early && rate > 0 ? now + (100 - usedPercent) / rate : Infinity;
  const runsOutAt = projected < reset ? new Date(projected).toISOString() : null;

  let state = 'on-pace';
  if (limit) state = 'limit';
  else if (early) state = 'early';
  else if (runsOutAt !== null) state = 'runs-out';
  else if (reservePercent < -5) state = 'above';
  else if (reservePercent > 5) state = 'reserve';
  return { state, expectedPercent, reservePercent, runsOutAt, basis };
}

module.exports = { windowLengthMs, paceFor, RECENT_LOOKBACK_MS };
