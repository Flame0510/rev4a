'use client';

import { useEffect } from 'react';
import { isStaleBuildError, mayAutoReload } from '@/lib/client-errors';

/**
 * A chunk of an older build that fails to load outside React rendering (an `import()` inside an
 * effect or an event handler, e.g. xterm on the terminal page) never reaches error.tsx. Listen for
 * those failures and reload once per tab in any 10-minute window, the same rule as the boundaries.
 * Renders nothing.
 */
export default function StaleBuildReload() {
  useEffect(() => {
    const handle = (reason: unknown) => {
      if (!isStaleBuildError(reason)) return;
      console.error('[rev4a] stale build', reason, window.location.pathname);
      if (mayAutoReload(window, Date.now())) window.location.reload();
    };
    const onRejection = (event: PromiseRejectionEvent) => handle(event.reason);
    const onError = (event: ErrorEvent) => handle(event.error);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('error', onError);
    return () => {
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('error', onError);
    };
  }, []);
  return null;
}
