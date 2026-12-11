'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, ConfirmModal, ItemList, Pill, Surface, Switch } from '../components/ui';
import { controlUiTunnelCommand } from '@/lib/control-ui-navigation';
import type { PortBindings } from '@/lib/agent-ports';
import type { AgentPortStatus } from '@/lib/agent-ports-status';
import { OpenControlUiButton, type GatewayState } from './BrowserAccessSection';

type PortAction = 'refresh' | `toggle:${number}` | `retry:${number}`;

export default function PortsSection({ active, agentId, bindings, running, gateway, blocksOpen, modelMissing = false }: {
  active: boolean;
  agentId: string;
  /** The agent has no model yet (models-summary `unset`): the Control UI shortcut is replaced by model setup elsewhere in the panel. */
  modelMissing?: boolean;
  bindings: PortBindings;
  running: boolean;
  gateway?: GatewayState;
  blocksOpen?: boolean;
}) {
  const [ports, setPorts] = useState<AgentPortStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<PortAction | null>('refresh');
  const [confirmUrl, setConfirmUrl] = useState<string | null>(null);
  const [confirmPort, setConfirmPort] = useState<number | null>(null);
  const busyRef = useRef<PortAction | null>('refresh');
  const abortRef = useRef<AbortController | null>(null);
  const mutationRef = useRef<AbortController | null>(null);
  const endpoint = `/api/agents/${encodeURIComponent(agentId)}/ports`;
  const bindingsKey = JSON.stringify(Object.entries(bindings ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  const refresh = useCallback(async () => {
    if (mutationRef.current) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    busyRef.current = 'refresh';
    setBusyAction('refresh');
    try {
      const response = await fetch(endpoint, { signal: controller.signal });
      if (!response.ok) throw new Error('Could not load ports');
      const data: { ports: AgentPortStatus[] } = await response.json();
      if (!controller.signal.aborted) {
        setPorts(data.ports);
        // A pending confirmation survives a tab switch, but never one for a URL or port the fresh rows no longer offer.
        setConfirmUrl((url) => url !== null && data.ports.some((row) => row.url === url) ? url : null);
        setConfirmPort((port) => port !== null && data.ports.some((row) => row.containerPort === port && row.requireSignIn === true) ? port : null);
      }
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError' && !controller.signal.aborted) {
        setPorts(null);
        setConfirmUrl(null);
        setConfirmPort(null);
        setError('Could not load ports. Try refreshing.');
      }
    } finally {
      if (!controller.signal.aborted) {
        busyRef.current = null;
        setBusyAction(null);
      }
    }
  }, [endpoint]);

  useEffect(() => {
    setPorts(null);
    setActionError(null);
    return () => {
      mutationRef.current?.abort();
      mutationRef.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => abortRef.current?.abort();
  }, [active, refresh, running, bindingsKey]);

  async function changeSignIn(containerPort: number, requireSignIn: boolean, source: 'toggle' | 'retry' = 'toggle') {
    if (busyRef.current) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    mutationRef.current = controller;
    const action = `${source}:${containerPort}` as const;
    busyRef.current = action;
    setBusyAction(action);
    setConfirmPort(null);
    setActionError(null);
    try {
      const response = await fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ containerPort, requireSignIn }),
        signal: controller.signal,
      });
      const data: { ports?: AgentPortStatus[] | null; error?: string } = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.error || 'Could not change dev port sign-in');
      if (data?.ports && !controller.signal.aborted) setPorts(data.ports);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError' && !controller.signal.aborted) {
        setActionError((e as Error).message);
      }
    } finally {
      if (!controller.signal.aborted) {
        mutationRef.current = null;
        void refresh();
      }
    }
  }

  const busy = busyAction !== null;
  const changingSignIn = busy && busyAction !== 'refresh';
  return (
    <Surface compact>
      <div className="agent-ports-heading">
        <h3>Ports</h3>
        <Button type="button" variant="secondary" size="sm" onClick={() => {
          setActionError(null);
          void refresh();
        }} loading={busyAction === 'refresh'} disabled={busy}>
          {busyAction === 'refresh' ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {(actionError || error) && <p role="alert">{actionError || error}</p>}
      {ports?.length === 0 && <p>No TCP ports published in the 3000–3009 range.</p>}
      {!!ports?.length && <ItemList items={ports.map(({ containerPort, hostPort, listening, url, auth, requireSignIn, openWithoutPassword }) => {
        const hostIp = bindings?.[`${containerPort}/tcp`]?.find((binding) => Number(binding?.HostPort) === hostPort)?.HostIp;
        const controlUi = containerPort === 3000;
        const canChangeSignIn = !controlUi && typeof requireSignIn === 'boolean';
        const retrying = busyAction === `retry:${containerPort}`;
        const publicUrl = url?.startsWith('https://') ? url : undefined;
        // Plain HTTP carries the dashboard cookie to a dev server on the same host.
        const warnBeforeOpening = url?.startsWith('http://') && window.location.protocol === 'http:';
        return {
          id: String(containerPort),
          content: <>
            <strong>{controlUi ? 'Control UI ' : ''}{containerPort} → {hostPort}</strong>
            <Pill tone={listening ? 'success' : 'neutral'}>
              {listening === null ? 'Unknown' : listening ? 'Listening' : 'Not listening'}
            </Pill>
            {running && url && (controlUi ? <code>{url}</code> : warnBeforeOpening ? (
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => setConfirmUrl(url)}>{url}</Button>
            ) : changingSignIn ? <span>{url}</span> : <a className="ui-link" href={url} target="_blank" rel="noopener noreferrer">{url}</a>)}
            {auth === 'basic' && <span>user rev4a — password on the {changingSignIn
              ? 'Remote access page' : <a className="ui-link" href="/remote-access">Remote access page</a>}</span>}
            {auth === 'public' && <Pill tone="warning">Public</Pill>}
            {canChangeSignIn && auth !== (requireSignIn ? 'basic' : 'public') &&
              <span className="agent-port-notice">{running ? 'Not applied yet. Refresh in a moment.' : 'Applies when the agent is running'}</span>}
            {/* Also when the live state is unknown (auth null): Caddy may not have confirmed its rollback. */}
            {canChangeSignIn && requireSignIn && auth !== 'basic' && running && (
              <Button type="button" variant="secondary" size="sm" loading={retrying} disabled={busy}
                onClick={() => void changeSignIn(containerPort, true, 'retry')}>
                {retrying ? 'Retrying…' : 'Retry sign-in'}
              </Button>
            )}
            {openWithoutPassword && <span className="agent-port-notice">Open to anyone who can reach this address — no password.</span>}
            {running && !url && <code>{controlUiTunnelCommand(String(hostPort), window.location.hostname, hostIp)}</code>}
          </>,
          action: running && controlUi && url && !modelMissing ? (
            <OpenControlUiButton active={active} agentId={agentId} hostIp={hostIp} publicUrl={publicUrl} gateway={gateway} blocksOpen={blocksOpen} disabled={busy} />
          ) : canChangeSignIn ? (
            <Switch
              checked={requireSignIn}
              label="Requires sign-in"
              ariaLabel={`Requires sign-in for port ${containerPort}`}
              size="sm"
              loading={busyAction === `toggle:${containerPort}`}
              disabled={busy}
              onChange={next => {
                if (busyRef.current) return;
                if (next) void changeSignIn(containerPort, true);
                else setConfirmPort(containerPort);
              }}
            />
          ) : undefined,
        };
      })} />}
      <ConfirmModal
        open={active && confirmUrl !== null}
        title="Open this HTTP port?"
        message="Opening this port over plain HTTP also sends your Rev4a session cookie to the dev server. Continue only if you trust the server."
        tone="warning"
        confirmLabel="Open port"
        onClose={() => setConfirmUrl(null)}
        onConfirm={() => {
          if (confirmUrl) window.open(confirmUrl, '_blank', 'noopener,noreferrer');
          setConfirmUrl(null);
        }}
      />
      <ConfirmModal
        open={active && confirmPort !== null}
        title={`Make port ${confirmPort} public?`}
        message="Anyone with the link can open this service without a password. The address appears in public certificate logs and is easy to find. Dev servers can expose workspace files, source maps and unprotected APIs. You can turn sign-in back on at any time."
        tone="warning"
        confirmLabel="Make public"
        onClose={() => setConfirmPort(null)}
        onConfirm={() => {
          if (confirmPort !== null) void changeSignIn(confirmPort, false);
        }}
      />
    </Surface>
  );
}
