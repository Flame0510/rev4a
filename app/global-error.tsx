'use client';

import './globals.css';
import { ErrorPanel, useErrorReload, type ErrorBoundaryProps } from './components/ErrorPanel';

export default function GlobalError({ error, reset, retry }: ErrorBoundaryProps) {
  const autoReloading = useErrorReload(error, '[rev4a] app error');

  return (
    <html lang="en">
      <head><title>Error · Rev4a</title></head>
      <body className="error-panel">
        <ErrorPanel error={error} reset={reset} retry={retry} autoReloading={autoReloading} />
      </body>
    </html>
  );
}
