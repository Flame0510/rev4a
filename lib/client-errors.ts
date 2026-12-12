/**
 * Client-side error helpers for the error boundaries (app/error.tsx, app/global-error.tsx) and the
 * stale-build listener (app/components/StaleBuildReload.tsx). Pure: no React, no DOM at import time.
 */
const RELOAD_KEY = 'rev4a.error.reloadedAt';
const RELOAD_COOLDOWN_MS = 10 * 60 * 1000;
const CHUNK_FAILURE_MESSAGES = [
  /\bloading chunk .+ failed\b/i,
  /\bloading css chunk\b/i,
  /\bfailed to load chunk\b/i,
  /\bfailed to fetch dynamically imported module\b/i,
  /\bimporting a module script failed\b/i,
  /\berror loading dynamically imported module\b/i,
];

/** Reads a property of a thrown value without letting a throwing getter escape. */
function readString(value: unknown, key: 'name' | 'message'): string | null {
  try {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' ? field : null;
  } catch {
    return null;
  }
}

/** A failure to load a script or style of the build: the usual sign of a tab older than the running build. */
export function isStaleBuildError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (readString(error, 'name') === 'ChunkLoadError') return true;
  const message = readString(error, 'message');
  return message !== null && CHUNK_FAILURE_MESSAGES.some((pattern) => pattern.test(message));
}

/** The text the panel shows: the error's message, or a fixed phrase when there is none or it cannot be read. */
export function errorMessageText(error: unknown, max = 300): string {
  const raw = typeof error === 'string' ? error : readString(error, 'message');
  const text = raw && raw.trim() ? raw : 'An unexpected error occurred.';
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** The error's digest (server errors in production), or null. */
export function errorDigest(error: unknown): string | null {
  try {
    const digest = (error as { digest?: unknown } | null)?.digest;
    return typeof digest === 'string' && digest ? digest : null;
  } catch {
    return null;
  }
}

/**
 * One automatic reload per tab in any 10-minute window: records `now` and returns true when no
 * reload was recorded in that window. Storage missing or throwing, or a clock that is not a
 * finite number, returns false so a reload can never loop.
 */
export function shouldAutoReload(storage: Pick<Storage, 'getItem' | 'setItem'> | null, now: number): boolean {
  if (!storage || !Number.isFinite(now)) return false;

  try {
    const recorded = storage.getItem(RELOAD_KEY);
    if (recorded !== null) {
      const lastReload = Number(recorded);
      if (!Number.isFinite(lastReload) || now - lastReload <= RELOAD_COOLDOWN_MS) return false;
    }
    storage.setItem(RELOAD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

/** The browser side of shouldAutoReload: false when offline (a reload would land on the browser's own error page). */
export function mayAutoReload(win: { navigator?: { onLine?: boolean }; sessionStorage?: Storage }, now: number): boolean {
  if (win.navigator?.onLine === false) return false;
  let storage: Storage | null = null;
  try {
    storage = win.sessionStorage ?? null;
  } catch {
    // Reading sessionStorage itself throws when storage is blocked.
    return false;
  }
  return shouldAutoReload(storage, now);
}
