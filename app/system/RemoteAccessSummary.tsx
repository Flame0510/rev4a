'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Pill, Surface } from '../components/ui';
import { showLanNotice, type AccessSettings } from '@/lib/remote-access';
import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { describeRemoteAccess, type ListenState } from '../remote-access/useRemoteAccess';

interface AccessSummary {
  state: ListenState;
  label: string;
  pending: boolean;
  lan: boolean;
}

interface AccessConfig {
  settings: AccessSettings;
  startupSettings: AccessSettings;
}

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(path, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`Request failed (HTTP ${res.status})`);
  return res.json();
}

export function RemoteAccessSummary() {
  const [summary, setSummary] = useState<AccessSummary | null>(null);
  const [readError, setReadError] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useVisiblePolling(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const [state, { settings, startupSettings }] = await Promise.all([
        read<ListenState>('/api/system/listen', controller.signal),
        read<AccessConfig>('/api/system/remote-access', controller.signal),
      ]);
      if (controller.signal.aborted) return;
      const { label, pending } = describeRemoteAccess(state, settings, startupSettings);
      setSummary({
        state,
        label,
        pending,
        lan: showLanNotice(window.location.hostname, state.panel.mode),
      });
      setReadError(false);
    } catch {
      if (!controller.signal.aborted) setReadError(true);
    }
  }, 10_000, { gapAfterSettle: true });
  useEffect(() => () => abortRef.current?.abort(), []);

  const { state, label, pending, lan } = summary ?? {};
  return <Surface compact>
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
      <span className="ui-kicker">Remote access</span>
      <Pill tone="accent">{state ? label : 'Loading…'}</Pill>
      <span className="ui-muted ui-text-small">{readError ? 'Access status unavailable.' : lan ? 'Rev4a is also reachable from your network.' : pending ? 'Restart pending.' : 'Manage panel access and agent ports.'}</span>
      {!!state?.agents.differing && <Pill tone="warning">{state.agents.differing} to recreate</Pill>}
      <Link className="ui-link ui-text-small" href="/remote-access">Manage</Link>
    </div>
  </Surface>;
}
