'use client';

/**
 * Credentials section of the agent detail panel, read-only: what the Credentials page has
 * switched on for this agent, one row per credential: the service (GitHub, Trello…) on the left,
 * the credential label on the right, so a label need not repeat the service name
 * (GET /api/credentials/assignments?agent=, a database read).
 * Switching happens on the Credentials page.
 */
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import { PanelRow } from './PanelRow';

interface Item {
  profileId: string;
  providerId: string;
  /** The service name (GitHub, Trello…): the credential label is the user's own and may not say it. */
  providerLabel: string;
  label: string;
  enabled: boolean;
  pendingRemoval: boolean;
  lastError: string | null;
}

export default function CredentialsSection({ active, agentName }: { active: boolean; agentName: string }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setItems(null);
    setError('');
  }, [agentName]);

  useEffect(() => {
    if (!active) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    (async () => {
      try {
        const res = await apiFetch(`/api/credentials/assignments?agent=${encodeURIComponent(agentName)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json() as { assignments?: Item[] };
        if (controller.signal.aborted) return;
        setError('');
        setItems((json.assignments ?? [])
          .filter((a) => a.enabled || a.pendingRemoval)
          .sort((x, y) => x.providerLabel.localeCompare(y.providerLabel) || x.label.localeCompare(y.label)));
      } catch (e: unknown) {
        if (controller.signal.aborted || (e as Error)?.name === 'AbortError') return;
        setError((e as Error).message);
      }
    })();
    return () => controller.abort();
  }, [active, agentName]);

  const note = (text: string) => <div style={{ padding: '12px 14px', fontSize: 12, color: '#888' }}>{text}</div>;

  return (
    <>
      {error && note(`Could not load credentials: ${error}`)}
      {!error && items === null && note('Loading…')}
      {items !== null && items.length === 0 && note('No credentials are switched on for this agent.')}
      {items?.map((a) => (
        <PanelRow
          key={a.profileId}
          label={a.providerLabel}
          value={a.pendingRemoval
            ? `${a.label} — removal failed, retry on the Credentials page. ${a.lastError ?? ''}`.trim()
            : a.lastError ? `${a.label} — error: ${a.lastError}` : a.label}
        />
      ))}
      <div style={{ padding: '8px 14px' }}>
        <a href="/credentials" style={{ fontSize: 11, color: 'var(--violet)', textDecoration: 'none' }}>Manage credentials →</a>
      </div>
    </>
  );
}
