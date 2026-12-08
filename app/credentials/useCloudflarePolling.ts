import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudflareOAuthState, CloudflareSignIn } from '@/lib/credentials/cloudflare-profile';

export type CloudflareConnection = { state: CloudflareOAuthState; link?: CloudflareSignIn };
const POLL_LIMIT_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 5_000;

export function useCloudflarePolling() {
  const [connections, setConnections] = useState<Record<string, CloudflareConnection>>({});
  const polls = useRef(new Map<string, () => void>());
  const started = useRef(new Set<string>());

  const setConnection = useCallback((key: string, value: CloudflareConnection | null) => {
    setConnections((previous) => {
      if (value) return { ...previous, [key]: value };
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  // When each row last settled (a poll, a finish or a detect answer). A detect request started
  // before that moment carries an older view of the agent and must not overwrite the row.
  const settled = useRef(new Map<string, number>());
  const settledAfter = useCallback((profileId: string, agentId: string, since: number) =>
    (settled.current.get(`${profileId}:${agentId}`) ?? 0) > since, []);

  const complete = useCallback((profileId: string, agentId: string, value: CloudflareConnection | null) => {
    const key = `${profileId}:${agentId}`;
    settled.current.set(key, Date.now());
    polls.current.get(key)?.();
    if (!value) started.current.delete(key);
    setConnection(key, value);
  }, [setConnection]);

  const poll = useCallback((profileId: string, agentId: string, link?: CloudflareSignIn) => {
    const key = `${profileId}:${agentId}`;
    if (!link && started.current.has(key)) return;
    polls.current.get(key)?.();
    started.current.add(key);
    setConnection(key, { state: 'pending-authorization', link });

    let controller: AbortController | undefined;
    let nextPoll: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(nextPoll);
      clearTimeout(deadline);
      controller?.abort();
      polls.current.delete(key);
    };
    const deadline = setTimeout(() => {
      stop();
      setConnection(key, { state: 'pending-authorization' });
    }, POLL_LIMIT_MS);
    const url = `/api/credentials/${profileId}/assignments/oauth-status?agentId=${encodeURIComponent(agentId)}`;
    const read = async () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      try {
        const response = await fetch(url, { signal: current.signal, cache: 'no-store' });
        if (response.ok) {
          const { state } = await response.json() as { state: CloudflareOAuthState };
          if (current.signal.aborted) return;
          if (state === 'authorized' || state === 'unauthenticated') {
            complete(profileId, agentId, { state });
            return;
          }
        }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        // Temporary read failures keep the last status until the next poll.
      }
      if (!current.signal.aborted) nextPoll = setTimeout(read, POLL_INTERVAL_MS);
    };
    polls.current.set(key, stop);
    nextPoll = setTimeout(read, POLL_INTERVAL_MS);
  }, [complete, setConnection]);

  useEffect(() => {
    const active = polls.current;
    const tracked = started.current;
    return () => {
      for (const stop of active.values()) stop();
      tracked.clear();
    };
  }, []);

  return { connections, poll, complete, settledAfter };
}
