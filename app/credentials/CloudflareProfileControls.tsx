'use client';

import { useEffect, useRef, useState } from 'react';
import { Accordion, Button, ExternalButtonLink, Input, Pill, showToast } from '@/app/components/ui';
import {
  CLOUDFLARE_PENDING_MS, CLOUDFLARE_REMOVED_NOTICE, CLOUDFLARE_REVOKE_WARNING,
  type CloudflareProfile, type CloudflareSignIn,
} from '@/lib/credentials/cloudflare-profile';

const POLL_INTERVAL_MS = 3_000;
const NOT_CONNECTED: CloudflareProfile = { state: 'not-connected', summary: 'Not connected', scopes: [], pending: false };

type Action = 'connect' | 'finish' | 'disconnect' | 'cancel';

async function readJson<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(typeof result?.error === 'string' ? result.error : 'Cloudflare request failed.');
  return result as T;
}

async function refreshProfile(base: string, signal: AbortSignal): Promise<CloudflareProfile> {
  const response = await fetch(base, { signal, cache: 'no-store' });
  return (await readJson<{ oauth?: CloudflareProfile }>(response)).oauth ?? NOT_CONNECTED;
}

export function CloudflareProfileControls({
  id, profile = NOT_CONNECTED, busy, claimBusy, releaseBusy, updateProfile, refreshAgents,
}: {
  id: string;
  profile?: CloudflareProfile;
  busy: string | null;
  claimBusy: (key: string) => boolean;
  releaseBusy: () => void;
  updateProfile: (id: string, profile: CloudflareProfile) => void;
  refreshAgents: (signal: AbortSignal) => Promise<void>;
}) {
  const [link, setLink] = useState<CloudflareSignIn | null>(null);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const callbackRef = useRef<HTMLInputElement | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const deadlineRef = useRef<number | null>(null);
  const base = `/api/credentials/${id}`;
  const ownAction = busy?.startsWith(`cloudflare:${id}:`) ?? false;
  const connectedAt = profile.connectedAt;
  // Another tab may have replaced this sign-in: the server attempt wins over the link kept here.
  const shownLink = link && (!profile.attempt || link.attempt === profile.attempt) ? link : null;
  const attempt = profile.attempt ?? shownLink?.attempt;
  const pasteBack = shownLink?.pasteBack ?? profile.pasteBack;

  useEffect(() => () => actionAbortRef.current?.abort(), []);
  useEffect(() => {
    if (ownAction) return;
    let stopped = false;
    let nextPoll: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      stopped = true;
      clearTimeout(nextPoll);
      clearTimeout(deadline);
      pollAbortRef.current?.abort();
    };
    const closeSignIn = () => {
      setLink(null);
      deadlineRef.current = null;
    };
    const readStatus = async () => {
      clearTimeout(nextPoll);
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      let keepPolling = profile.pending;
      try {
        const response = await fetch(`${base}/cloudflare/status`, { signal: controller.signal, cache: 'no-store' });
        const status = await readJson<CloudflareProfile>(response);
        if (stopped || controller.signal.aborted) return;
        if (status.pending) {
          if (!profile.pending || status.attempt !== profile.attempt || status.revokeWarning !== profile.revokeWarning) {
            if (!link || link.attempt !== status.attempt) {
              setLink(null);
              deadlineRef.current = null;
            }
            updateProfile(id, status);
          }
          return;
        }
        keepPolling = false;
        closeSignIn();
        updateProfile(id, status);
        if (!profile.pending) {
          setRefreshNeeded(false);
        } else if (status.state === 'connected' && (profile.state !== 'connected' || status.connectedAt !== connectedAt)) {
          setRefreshNeeded(true);
          showToast(`Cloudflare connected: ${status.summary}`, 'success');
        } else {
          showToast('Cloudflare sign-in ended. Start again from Rev4a.', 'error');
        }
      } catch {
        // Keep the link and paste-back input available during a temporary read failure.
      } finally {
        if (keepPolling && !stopped && !controller.signal.aborted) {
          nextPoll = setTimeout(readStatus, POLL_INTERVAL_MS);
        }
      }
    };
    if (profile.pending) {
      deadline = setTimeout(() => {
        stop();
        closeSignIn();
        updateProfile(id, { ...profile, pending: false });
        showToast('Cloudflare sign-in expired. Start again from Rev4a.', 'error');
      }, Math.max(0, (deadlineRef.current ??= profile.pendingUntil ?? Date.now() + CLOUDFLARE_PENDING_MS) - Date.now()));
      nextPoll = setTimeout(readStatus, POLL_INTERVAL_MS);
    }
    const onVisible = () => { if (document.visibilityState === 'visible') void readStatus(); };
    window.addEventListener('focus', readStatus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop();
      window.removeEventListener('focus', readStatus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [base, connectedAt, id, link, ownAction, profile, updateProfile]);

  useEffect(() => {
    if (!refreshNeeded || ownAction) return;
    let retry: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + CLOUDFLARE_PENDING_MS;
    const refresh = async () => {
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const updated = await refreshProfile(base, controller.signal);
        if (controller.signal.aborted) return;
        updateProfile(id, updated);
        setRefreshNeeded(false);
      } catch {
        if (!controller.signal.aborted && Date.now() < deadline) retry = setTimeout(refresh, POLL_INTERVAL_MS);
      }
    };
    void refresh();
    return () => {
      clearTimeout(retry);
      pollAbortRef.current?.abort();
    };
  }, [base, id, ownAction, refreshNeeded, updateProfile]);

  const run = async (action: Action) => {
    const input = callbackRef.current;
    const url = action === 'finish' ? input?.value.trim() : undefined;
    const body = url ? { url } : action === 'cancel' && attempt ? { attempt } : undefined;
    if ((action === 'finish' || action === 'cancel') && !body) return;
    if (!claimBusy(`cloudflare:${id}:${action}`)) return;
    setRefreshNeeded(false);
    if (input) input.value = '';
    pollAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    try {
      const response = await fetch(`${base}/cloudflare/${action}`, {
        method: 'POST', signal: controller.signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (action === 'connect') {
        const signIn = await readJson<CloudflareSignIn>(response);
        if (controller.signal.aborted) return;
        deadlineRef.current = Date.now() + CLOUDFLARE_PENDING_MS;
        setLink(signIn);
        updateProfile(id, { ...profile, pending: true, attempt: signIn.attempt, pasteBack: signIn.pasteBack });
        return;
      }
      const result = await readJson<CloudflareProfile & { warning?: string; alreadyConnected?: boolean }>(response);
      if (controller.signal.aborted) return;
      deadlineRef.current = null;
      setLink(null);
      if (action === 'cancel') {
        updateProfile(id, result);
        if (result.alreadyConnected) showToast('Cloudflare was already connected.', 'info');
      } else if (action === 'disconnect') {
        updateProfile(id, result.warning?.startsWith(CLOUDFLARE_REVOKE_WARNING)
          ? { ...NOT_CONNECTED, revokeWarning: CLOUDFLARE_REVOKE_WARNING } : NOT_CONNECTED);
        if (!result.warning?.startsWith(CLOUDFLARE_REVOKE_WARNING)) showToast(CLOUDFLARE_REMOVED_NOTICE, 'info');
        if (result.warning) showToast(result.warning, 'error');
        await refreshAgents(controller.signal);
      } else {
        updateProfile(id, result);
        showToast(`Cloudflare connected: ${result.summary}`, 'success');
        setRefreshNeeded(true);
      }
    } catch (error) {
      if (!controller.signal.aborted) showToast((error as Error).message, 'error');
    } finally {
      releaseBusy();
    }
  };

  const statusLabel = profile.pending ? 'Waiting for Cloudflare…' : {
    connected: 'Connected', 'needs-reconnect': 'Reconnect needed', 'not-connected': 'Not connected',
  }[profile.state];
  const connectLabel = profile.state === 'not-connected' ? 'Connect' : 'Reconnect';
  const isBusy = (action: Action) => busy === `cloudflare:${id}:${action}`;

  const tone = profile.pending || profile.state === 'needs-reconnect' ? 'warning' : profile.state === 'connected' ? 'success' : 'neutral';

  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Pill tone={tone}>{statusLabel}</Pill>
        {/* The grant summary only means something while a grant exists. */}
        {!profile.pending && profile.state !== 'not-connected' && profile.summary !== statusLabel && <span>{profile.summary}</span>}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {profile.pending ? (
          <>
            {shownLink ? (
              <ExternalButtonLink href={shownLink.authorizeUrl} disabled={!!busy}>Open Cloudflare</ExternalButtonLink>
            ) : (
              <Button type="button" size="sm" loading={isBusy('connect')} disabled={!!busy} onClick={() => run('connect')}>
                {isBusy('connect') ? 'Connecting…' : 'Start again'}
              </Button>
            )}
            <Button type="button" size="sm" variant="secondary" loading={isBusy('cancel')} disabled={!!busy || !attempt} onClick={() => run('cancel')}>
              {isBusy('cancel') ? 'Cancelling…' : 'Cancel'}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" size="sm" loading={isBusy('connect')} disabled={!!busy} onClick={() => run('connect')}>
              {isBusy('connect') ? 'Connecting…' : connectLabel}
            </Button>
            {profile.state !== 'not-connected' && (
              <Button type="button" size="sm" variant="secondary" loading={isBusy('disconnect')} disabled={!!busy} onClick={() => run('disconnect')}>
                {isBusy('disconnect') ? 'Disconnecting…' : 'Disconnect'}
              </Button>
            )}
          </>
        )}
      </div>
      {profile.message && <span>{profile.message}</span>}
      {profile.revokeWarning && <span>{profile.revokeWarning}</span>}
      {profile.scopes.length > 0 && (
        <Accordion title={`Permissions granted (${profile.scopes.length})`} open={permissionsOpen}
          onToggle={() => setPermissionsOpen(!permissionsOpen)}>
          <ul style={{ margin: 0, paddingLeft: 20, overflowWrap: 'anywhere' }}>
            {profile.scopes.map((scope) => <li key={scope}>{scope}</li>)}
          </ul>
        </Accordion>
      )}
      {(shownLink || pasteBack) && profile.pending && (
        <div style={{ display: 'grid', gap: 6, justifyItems: 'start', color: 'var(--text-dim)' }}>
          {shownLink && <span>Cloudflare will show &quot;Unverified client&quot; and the name Rev4a: that is expected. Choose the permissions there.</span>}
          {pasteBack && (
            <>
              <span>After you approve, the page will not load. Copy its full address from the address bar and paste it here.</span>
              <Input ref={callbackRef} label="Cloudflare callback address" type="password" maxLength={4096}
                autoComplete="new-password" spellCheck={false} disabled={!!busy} />
              <Button type="button" size="sm" loading={isBusy('finish')} disabled={!!busy} onClick={() => run('finish')}>
                {isBusy('finish') ? 'Finishing…' : 'Finish'}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
