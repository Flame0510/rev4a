'use client';

import { ErrorPanel, useErrorReload, type ErrorBoundaryProps } from './components/ErrorPanel';

export default function PageError({ error, reset, retry }: ErrorBoundaryProps) {
  const autoReloading = useErrorReload(error, '[rev4a] page error');

  return (
    <div className="error-panel">
      <ErrorPanel error={error} reset={reset} retry={retry} autoReloading={autoReloading} />
    </div>
  );
}
