'use client';

import PulseChat from './PulseChat';
import WizardButton from './WizardButton';
import { getShellPolicy } from '@/lib/shell-policy.js';

/**
 * FloatingActions
 *
 * Single container wrapping both floating buttons:
 * - WizardButton (left)
 * - PulseChat (right)
 *
 * The shell policy controls which launchers are available on each route.
 */
export default function FloatingActions({ pathname }: { pathname: string }) {
  const { wizard, pulse } = getShellPolicy(pathname);

  if (!wizard && !pulse) return null;

  return (
    <div className="floating-actions">
      {wizard && <div className="floating-actions__left"><WizardButton /></div>}
      {pulse && <div className="floating-actions__right"><PulseChat /></div>}
    </div>
  );
}
