'use client';

import { useEffect, useState } from 'react';
import { errorDigest, errorMessageText, isStaleBuildError, mayAutoReload } from '@/lib/client-errors';
import { Button } from './ui/Button';
import { Surface } from './ui/Surface';

/** What Next 16 passes to error.tsx and global-error.tsx. `retry` (16.3+) refreshes the server data too. */
export interface ErrorBoundaryProps {
  error: Error & { digest?: string };
  reset: () => void;
  retry?: () => void;
}

/** If a reload has not replaced the page by then (blocked, cancelled), the actions come back. */
const RELOAD_GRACE_MS = 8000;

/**
 * Logs the caught error and, for a stale-build chunk error, reloads the page once per tab in any
 * 10-minute window. Returns true while that automatic reload is starting.
 */
export function useErrorReload(error: ErrorBoundaryProps['error'], tag: string): boolean {
  const [reloadingError, setReloadingError] = useState<unknown>(null);
  const autoReloading = reloadingError !== null && reloadingError === error;

  useEffect(() => {
    console.error(tag, error, window.location.pathname);
    if (isStaleBuildError(error) && mayAutoReload(window, Date.now())) setReloadingError(error);
  }, [error, tag]);

  // Commit the "loading" status before asking the browser to navigate; give the actions back if it does not.
  useEffect(() => {
    if (!autoReloading) return;
    window.location.reload();
    const timer = window.setTimeout(() => setReloadingError(null), RELOAD_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [autoReloading]);

  return autoReloading;
}

export function ErrorPanel({ error, reset, retry, autoReloading = false }: ErrorBoundaryProps & { autoReloading?: boolean }) {
  const [manualReloading, setManualReloading] = useState(false);
  const details = errorMessageText(error);
  const digest = errorDigest(error);

  useEffect(() => {
    if (!manualReloading) return;
    const timer = window.setTimeout(() => setManualReloading(false), RELOAD_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [manualReloading]);

  function reloadPage() {
    setManualReloading(true);
    window.location.reload();
  }

  return (
    <Surface className="error-panel__card">
      <div role="alert" className="error-panel__details">
        <h1>Something went wrong</h1>
        <p>{details}</p>
        {digest && <p className="error-panel__reference">Reference: {digest}</p>}
        {autoReloading && <p>A newer version of Rev4a is loading…</p>}
      </div>
      {!autoReloading && (
        <div className="error-panel__actions">
          <Button type="button" variant="primary" onClick={retry ?? reset} disabled={manualReloading}>Retry</Button>
          <Button type="button" variant="secondary" onClick={reloadPage} loading={manualReloading}>
            {manualReloading ? 'Reloading page…' : 'Reload page'}
          </Button>
        </div>
      )}
    </Surface>
  );
}
