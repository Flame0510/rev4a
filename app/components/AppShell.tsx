'use client';

import { usePathname } from 'next/navigation';
import AuthGuard from './AuthGuard';
import Sidebar from './Sidebar';
import FloatingActions from './FloatingActions';
import VersionBanner from './VersionBanner';
import { getShellPolicy } from '@/lib/shell-policy.js';

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { layout, chrome, guarded, wizard, pulse } = getShellPolicy(pathname);
  const dashboard = chrome === 'dashboard';

  // The legacy full-page routes keep their existing document-level layout.
  const content = layout === 'legacy' && !dashboard && !wizard && !pulse ? children : (
    <div className="app-shell" data-layout={layout} data-chrome={chrome} data-wizard={wizard} data-pulse={pulse}>
      {dashboard && <VersionBanner />}
      <div className="app-shell__body">
        {dashboard && <Sidebar />}
        <main className="app-shell__content">
          {layout === 'flow' ? <div className="app-shell__flow">{children}</div> : children}
        </main>
      </div>
      <FloatingActions pathname={pathname} />
    </div>
  );

  return guarded ? <AuthGuard>{content}</AuthGuard> : <>{content}</>;
}
