import type { UsageWindow } from '@/lib/subscriptions-parse';

export function windowTitle(label: string): string {
  if (/^5\s*h/i.test(label)) return '5 hours';
  if (/^(week|weekly)$/i.test(label)) return 'Weekly';
  return label;
}

/** Short form for the agent panel line: "5h", "week". */
export function windowShort(label: string): string {
  if (/^5\s*h/i.test(label)) return '5h';
  if (/^(week|weekly)$/i.test(label)) return 'week';
  return label.toLowerCase();
}

export function usageTone(percent: number): 'ok' | 'warning' | 'critical' {
  if (percent >= 100) return 'critical';
  if (percent >= 80) return 'warning';
  return 'ok';
}

/** "09:45" when the reset is today, "Thu 15 Oct, 09:45" later, in the viewer's local time. */
export function formatReset(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  const day = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day}, ${time}`;
}

/** A forecast always names the weekday, including when it is today. */
export function formatRunOut(iso: string): string {
  const date = new Date(iso);
  const day = date.toLocaleDateString('en', { weekday: 'short' });
  const time = date.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${day} ${time}`;
}

export function formatRunOutLead(runsOutAt: string, resetAt: string): string {
  const minutes = (Date.parse(resetAt) - Date.parse(runsOutAt)) / 60_000;
  return minutes < 60 ? `${Math.ceil(minutes)} min` : `${Math.round(minutes / 60)} h`;
}

/** The full account-wide window for the "Limit reached" lines. */
export function reachedWindow(windows: UsageWindow[]): UsageWindow | null {
  return windows.find((w) => w.usedPercent >= 100 && !w.label.startsWith('Week · ')) ?? null;
}

export function agoText(readAt: number | string | null, now = Date.now()): string {
  if (readAt === null) return 'Updated just now';
  const at = typeof readAt === 'number' ? readAt : Date.parse(readAt);
  const min = Math.floor((now - at) / 60_000);
  if (!Number.isFinite(min) || min < 1) return 'Updated just now';
  if (min < 60) return `Updated ${min} min ago`;
  return `Updated ${Math.floor(min / 60)} h ago`;
}

export function usagePaceTitle(provider: string, label: string): string | undefined {
  if (provider === 'anthropic' && windowTitle(label) === '5 hours') {
    return "Claude's 5-hour window starts with the first message.";
  }
}
