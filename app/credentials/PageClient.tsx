'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Page, PageHeader, Button, ExternalButtonLink, Modal, Input, Pill, RemoveButton, Select, Switch } from '@/app/components/ui';
import { CredentialCardsSkeleton, AgentSyncRowsSkeleton } from '@/app/components/Skeleton';
import type { CredentialProfile } from '@/lib/credentials/vault';
import type { CredentialProviderDef } from '@/lib/credentials/providers';
import type { CredentialAssignment } from '@/lib/credentials/assignments';
import { CODEX_NOTE } from '@/lib/credentials/native';
import {
  CLOUDFLARE_PROVIDER_ID, CLOUDFLARE_SCOPE_LIMIT, CLOUDFLARE_SCOPE_PRESETS, cloudflareProfile,
  type CloudflareOAuthState, type CloudflarePreset,
} from '@/lib/credentials/cloudflare-profile';
import { useCloudflarePolling } from './useCloudflarePolling';

interface ApiData {
  profiles: CredentialProfile[];
  providers: CredentialProviderDef[];
}

type FieldValues = Record<string, string>;

const CATEGORY_LABEL: Record<string, string> = {
  vcs: 'Version Control',
  pm: 'Project Management',
  cloud: 'Cloud',
  db: 'Database',
};

const PROVIDER_COLOR: Record<string, string> = {
  'github-pat': '#24292e',
  trello: '#0052cc',
  vercel: '#000000',
  supabase: '#3ecf8e',
  notion: '#050505',
  mongodb: '#00684A',
};

/**
 * Read a mutation's JSON body, failing on anything that is not a 2xx.
 *
 * Testing `json.error` alone trusted the response to be JSON and to carry that
 * field. A proxy 502, or Next's own HTML error page, parses to `{}` — no
 * `error` — so the check passed and the caller announced a success for a
 * request that never happened. The credentials routes do return `{ error }` on
 * every path they control, which is exactly why this went unnoticed: the gap is
 * everything in front of them.
 */
async function readMutation<T>(res: Response): Promise<T> {
  const json = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  if (json.error) throw new Error(json.error);
  return json;
}

function formatRelative(ts: number | null): string {
  if (!ts) return 'never';
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export default function CredentialsPageClient() {
  const [data, setData] = useState<ApiData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // What is switched on for which agent. Read from the vault database, so it is instant
  // and never waits for detect.
  const [assignments, setAssignments] = useState<CredentialAssignment[]>([]);
  // Containers that exist (running or stopped): tells a stopped agent from a missing one.
  const [knownAgents, setKnownAgents] = useState<string[]>([]);
  // Per agent container: display name, running flag and the job (if any) that owns it.
  const [agentInfo, setAgentInfo] = useState<Record<string, { displayName: string | null; running: boolean; busy: string | null }>>({});

  const [detectData, setDetectData] = useState<{
    container: string;
    agentId: string;
    displayName?: string;
    githubLoggedIn: boolean;
    githubUser: string;
    githubCliInstalled: boolean;
    vercelLoggedIn: boolean;
    vercelUser: string;
    vercelTeam: string;
    vercelCliInstalled: boolean;
    supabaseLoggedIn: boolean;
    supabaseLinked: boolean;
    supabaseProjectRef: string;
    supabaseCliInstalled: boolean;
    trelloLoggedIn: boolean;
    trelloCliInstalled: boolean;
    notionLoggedIn: boolean;
    /** Installed mongosh version in the agent ('' when none). */
    mongoshVersion?: string;
    cloudflareState?: CloudflareOAuthState | null;
    /** The agent's default model runs on the ChatGPT (Codex) runtime. */
    codex?: boolean;
    matchedProfiles?: { profileId: string; providerId: string; label: string }[];
    installedProviders?: string[];
    /** What the container really holds per provider: the switches' state (the container is the source of truth). */
    credentials?: { providerId: string; present: boolean | null; profileId: string | null; profileIds: string[]; method: string | null; login?: string }[];
    /** Present instead of the fields above when the probe failed for this
     *  container. Every other property is absent, so it must be checked first. */
    error?: string;
  }[]>([]);

  const [configureProviderId, setConfigureProviderId] = useState<string | null>(null);
  const [editProfile, setEditProfile] = useState<CredentialProfile | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [detectRefreshing, setDetectRefreshing] = useState(false);
  const { connections, poll: pollCloudflare, complete: setCloudflareConnection, settledAfter: cloudflareSettledAfter } = useCloudflarePolling();
  const toggleAbortRef = useRef<AbortController | null>(null);
  const finishAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    toggleAbortRef.current?.abort();
    finishAbortRef.current?.abort();
  }, []);

  // Whether detect has ever answered, success or failure. A one-way latch, and
  // deliberately not reset per call: every mutation fires a single page-wide
  // `loadDetect()`, so clearing it each time would hide every delete button on
  // the page for the duration of any one switch.
  const [detectLoaded, setDetectLoaded] = useState(false);

  // Distinct from `detectLoaded`, which only records that the call finished.
  // A failed call finishes too, leaving `detectData` empty — indistinguishable
  // from a fleet that genuinely holds nothing, which is what unlocked Delete on
  // every credential the moment the session expired or Docker went down.
  const [detectFailed, setDetectFailed] = useState(false);

  // The assignments read failed (network, session, server). Without this flag every switch read
  // "off", which is a claim about the agents the page cannot make. While it is set the switches
  // are not rendered and a Retry is offered. `assignmentsRetrying` is the Retry button's own spinner.
  const [assignmentsFailed, setAssignmentsFailed] = useState(false);
  const [assignmentsRetrying, setAssignmentsRetrying] = useState(false);

  // One key identifies the single mutation allowed in flight, e.g.
  // 'delete:cred_123' or 'on:cred_123:agent_ab'. Replaces the scattered
  // per-action booleans: the previous `syncingContainer` held only a container
  // name, but the per-agent rows are rendered once per profile, so syncing one
  // profile put every other profile's button for that container into a
  // spinner too. Including the profile id in the key removes that entirely.
  const [busy, setBusy] = useState<string | null>(null);

  // The ref is the authoritative guard, the state only drives rendering.
  // `busy` is read from the render that produced the click, so two clicks
  // landing before React commits the disabled button would both see null and
  // both fire. A ref is updated synchronously, so the second one cannot.
  const busyRef = useRef<string | null>(null);
  const claimBusy = (key: string): boolean => {
    if (busyRef.current) return false;
    busyRef.current = key;
    setBusy(key);
    return true;
  };
  const releaseBusy = () => {
    busyRef.current = null;
    setBusy(null);
  };

  // Held so a second message cannot be cleared by the first one's timer: two
  // syncs 2.5s apart left the later toast on screen for half a second before an
  // older, unowned timeout fired and wiped it.
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  };
  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  /**
   * Apply a confirmed switch-on/off to the detected state right away.
   *
   * The switch is driven by what detect found in the container, which only detect
   * fills in — and detect takes seconds. Waiting for it left the button live
   * again but still showing the state from before the click, so it invited a
   * second, pointless press. This is not a guess: the server has already
   * confirmed the change, so the new state is known. The detect refresh that
   * follows just corroborates it.
   */
  const applyMatchLocally = (
    profile: CredentialProfile,
    container: string,
    matched: boolean,
    oauthState?: CloudflareOAuthState,
  ) => {
    setDetectData((prev) => prev.map((d) => {
      if (d.container !== container) return d;
      // Keyed on the provider, not the profile. A container holds one credential
      // per provider, and both operations act on the provider as a whole:
      // switching on replaces it, switching off removes it outright.
      // So no sibling profile can survive either one, and filtering by profile id
      // left the previous holder still marked as installed — two rows showing a
      // green tick, each offering a Remove that would take the other's token.
      const without = (d.matchedProfiles ?? []).filter((m) => m.providerId !== profile.providerId);

      // `installedProviders` has to move together with `matchedProfiles`.
      // Updating only the latter left the row reading the two against each
      // other — provider still listed as installed, no profile accounting for
      // it — which is exactly the ◆ "unknown credential" state, held for the
      // whole seconds-long gap until detect answered and cleared it. The switch-off
      // path removes the provider's credential from the container outright, so
      // dropping it here is what the container actually looks like; the guard
      // keeps it if some other profile of the same provider is still matched.
      // `without` can no longer hold this provider, so there is nothing left to
      // check before dropping it: the guard that used to stand here was dead the
      // moment the filter above became provider-keyed.
      const installed = new Set(d.installedProviders ?? []);
      if (matched) installed.add(profile.providerId);
      else installed.delete(profile.providerId);

      const credentials = (d.credentials ?? []).map((c) => c.providerId !== profile.providerId ? c
        : matched
          ? { ...c, present: true, profileId: profile.id, profileIds: [profile.id] }
          : { providerId: c.providerId, present: false, profileId: null, profileIds: [], method: null });
      return {
        ...d,
        credentials,
        ...(profile.providerId === CLOUDFLARE_PROVIDER_ID ? { cloudflareState: oauthState ?? null } : {}),
        matchedProfiles: matched
          ? [...without, { profileId: profile.id, providerId: profile.providerId, label: profile.label }]
          : without,
        installedProviders: [...installed],
      };
    }));
  };

  /**
   * The two endpoints are split because they cost wildly different amounts and
   * carry different things. /api/credentials is a single SQLite read (~3ms) and
   * holds everything the cards need; /api/credentials/detect shells into every
   * agent container and takes seconds, and only feeds the per-agent rows.
   *
   * Keeping them apart is what lets a create or a delete show up immediately:
   * the mutation paths refresh the cheap one and let the expensive one catch up
   * behind, instead of making the user wait on work their change did not need.
   */
  // Assignments are secondary: the cards render without them, but a failed read is said out loud
  // (`assignmentsFailed`) and the switches are withheld instead of reading as off.
  const loadAssignments = useCallback(async (signal?: AbortSignal) => {
    try {
      const a = await fetch('/api/credentials/assignments', { signal });
      if (!a.ok) throw new Error(`HTTP ${a.status}`);
      const json = await a.json() as { assignments?: CredentialAssignment[]; knownAgents?: string[];
        agents?: { container: string; displayName: string | null; running: boolean; busy: string | null }[] };
      setAssignments(json.assignments ?? []);
      setKnownAgents(json.knownAgents ?? []);
      setAgentInfo(Object.fromEntries((json.agents ?? []).map((x) => [x.container, x])));
      setAssignmentsFailed(false);
    } catch (e: unknown) {
      if ((e as Error)?.name === 'AbortError') throw e;
      setAssignmentsFailed(true);
    }
  }, []);

  const retryAssignments = async () => {
    setAssignmentsRetrying(true);
    try {
      await loadAssignments();
    } catch { /* an abort: nothing to report */ } finally {
      setAssignmentsRetrying(false);
    }
  };

  const loadProfiles = useCallback(async (signal?: AbortSignal) => {
    const res = await fetch('/api/credentials', { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setData(await res.json() as ApiData);
    await loadAssignments(signal);
  }, [loadAssignments]);

  // Only the most recently started detect may apply its answer. Two can easily
  // overlap: a mutation fires one without awaiting it, then releases the lock
  // within milliseconds, so a second mutation starts another while the first is
  // still running. Whichever returned last used to win — often the older one,
  // which knows nothing of the newer change.
  const detectSeq = useRef(0);
  const detectAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => detectAbortRef.current?.abort(), []);

  const loadDetect = useCallback(async (signal?: AbortSignal) => {
    // Cancel any detect still running: it costs seconds of work inside every
    // agent container, and its answer would be discarded by the sequence guard
    // below anyway. The guard stays — abortion frees the work, the guard is what
    // makes a late reply harmless.
    detectAbortRef.current?.abort();
    const controller = new AbortController();
    detectAbortRef.current = controller;
    signal?.addEventListener('abort', () => controller.abort(), { once: true });

    const seq = ++detectSeq.current;
    const startedAt = Date.now();
    setDetectRefreshing(true);
    try {
      const res = await fetch('/api/credentials/detect', { signal: controller.signal });
      // An error response is still valid JSON, so without this check a 401 or a
      // 500 body flowed through `json.agents ?? []` and became an empty fleet —
      // reported as success. The page then stated, as fact, that no agent holds
      // any credential. Throwing here keeps whatever data was already on screen.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json() as { agents?: typeof detectData };
      if (seq === detectSeq.current && !controller.signal.aborted) {
        const agents = json.agents ?? [];
        setDetectData(agents);
        for (const agent of agents) {
          const state = agent.cloudflareState;
          const credential = agent.credentials?.find((c) => c.providerId === CLOUDFLARE_PROVIDER_ID);
          if (!state || !credential?.profileId) continue;
          // A sign-in confirmed by polling or Finish while this detect was in flight is newer.
          if (cloudflareSettledAfter(credential.profileId, agent.container, startedAt)) continue;
          if (state === 'pending-authorization') pollCloudflare(credential.profileId, agent.container);
          else setCloudflareConnection(credential.profileId, agent.container, { state });
        }
        setDetectFailed(false);
      }
    } catch {
      // Only the newest call may report; a superseded one losing is not a
      // failure, and an abort is our own doing.
      if (seq === detectSeq.current && !controller.signal.aborted) setDetectFailed(true);
      // Best-effort: every card renders without this. Detect used to be awaited
      // inside the page-wide try, so one failure there blanked a page whose real
      // data had already arrived.
    } finally {
      if (!controller.signal.aborted) setDetectLoaded(true);
      // A superseded call must not clear the flag — the newer one is still
      // running, and the rows it feeds are still stale.
      if (seq === detectSeq.current && !controller.signal.aborted) setDetectRefreshing(false);
    }
  }, [pollCloudflare, setCloudflareConnection, cloudflareSettledAfter]);

  /**
   * Only the cheap call gates the first paint. Detect shells into every agent
   * container and takes seconds; awaiting it here held back the whole page —
   * cards, stored profiles, the Add buttons — for work none of them need. It is
   * started without being awaited, and the per-agent rows show a skeleton until
   * it lands.
   */
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      await loadProfiles(signal);
      setError(null);
    } catch (e: unknown) {
      if ((e as Error)?.name === 'AbortError') return;
      setError((e as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
    void loadDetect(signal);
  }, [loadProfiles, loadDetect]);

  /**
   * Refresh after a create, edit or delete.
   *
   * Awaits only the cheap call, so the caller can keep its button spinning for
   * the few milliseconds until the change is actually on screen, then closes.
   * Detect is deliberately not awaited.
   *
   * Never rejects. The mutation has already succeeded by the time this runs, so
   * letting a failed re-read propagate would surface as "save failed" on a saved
   * credential — and invite the user to create it a second time.
   */
  const refreshAfterChange = useCallback(async () => {
    try {
      await loadProfiles();
    } catch (e: unknown) {
      showToast(`Saved, but the list could not be refreshed: ${(e as Error).message}`);
    }
    void loadDetect();
  }, [loadProfiles, loadDetect]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /**
   * Switch a credential on or off for one agent. One busy key per switch, e.g.
   * 'on:cred_1:agent_a'. On success the new assignment is applied at once: the server
   * has confirmed it, and the detect refresh that follows only corroborates it.
   */
  const handleToggle = async (profile: CredentialProfile, container: string, label: string, enable: boolean, forget = false, held?: boolean, intentOnly = false) => {
    if (!claimBusy(`${forget ? 'forget' : enable ? 'on' : 'off'}:${profile.id}:${container}`)) return;
    toggleAbortRef.current?.abort();
    const controller = new AbortController();
    toggleAbortRef.current = controller;
    try {
      const res = await fetch(`/api/credentials/${profile.id}/assignments`, {
        method: 'PUT',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(forget ? { agent: container, forget: true }
          : enable ? { agent: container, enabled: true, mode: 'env' }
          // `held`: the page saw this token in the container, so the removal runs even without an enabled row.
          // `intentOnly`: the agent holds ANOTHER credential of this provider; only Rev4a's setting is cleared.
          : { agent: container, enabled: false, mode: 'env', held: held ?? false, ...(intentOnly ? { intentOnly: true } : {}) }),
      });
      const json = await readMutation<{
        results?: { container: string; status: string; error?: string; warning?: string; keptOther?: boolean;
          authorizeUrl?: string; pasteBack?: boolean; oauthState?: CloudflareOAuthState }[];
        agents?: { container: string; assignment: CredentialAssignment | null }[];
      }>(res);
      const result = json.results?.[0];
      // Every profile of the provider is re-read, not only this one: switching one on replaces
      // the other profile's assignment on that agent, and its row must say so.
      await loadAssignments(controller.signal);
      if (controller.signal.aborted) return;
      if (result?.status === 'ok') {
        const cloudflare = profile.providerId === CLOUDFLARE_PROVIDER_ID;
        if (cloudflare) detectAbortRef.current?.abort();
        // The server confirmed the change: the container now holds this credential (on) or none (off).
        // An intent-only clear changed nothing in the container: detect will say what it holds.
        // `keptOther`: the agent holds another credential of this provider, nothing was removed.
        if (!intentOnly && !result.keptOther) applyMatchLocally(profile, container, enable, result.oauthState);
        if (cloudflare) {
          if (enable && result.authorizeUrl) {
            pollCloudflare(profile.id, container, { authorizeUrl: result.authorizeUrl, pasteBack: !!result.pasteBack });
          } else {
            setCloudflareConnection(profile.id, container, result.oauthState ? { state: result.oauthState } : null);
          }
        }
        const done = forget ? `Forgot ${label}` : enable
          ? cloudflare ? result.authorizeUrl ? `Cloudflare sign-in started for ${label}` : `Cloudflare connected for ${label}` : `Switched on for ${label}`
          : `Switched off for ${label}`;
        showToast(result.warning ? (cloudflare ? result.warning : `${done} — ${result.warning}`) : done);
      } else {
        showToast(result?.error ?? 'Failed');
      }
    } catch (e: unknown) {
      if ((e as Error)?.name !== 'AbortError') showToast((e as Error).message);
    } finally {
      releaseBusy();
    }
    // Outside the busy window, as before: detect takes seconds.
    if (!controller.signal.aborted) void loadDetect();
  };

  const finishCloudflare = async (profileId: string, container: string, input: HTMLInputElement | null) => {
    if (!input) return;
    const url = input.value.trim();
    if (!url || !claimBusy(`finish:${profileId}:${container}`)) return;
    input.value = '';
    finishAbortRef.current?.abort();
    const controller = new AbortController();
    finishAbortRef.current = controller;
    try {
      const response = await fetch(`/api/credentials/${profileId}/assignments/oauth-callback`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: container, url }), signal: controller.signal,
      });
      const { state } = await readMutation<{ state: CloudflareOAuthState }>(response);
      if (!controller.signal.aborted && state === 'authorized') {
        detectAbortRef.current?.abort();
        setCloudflareConnection(profileId, container, { state });
        showToast('Cloudflare connected');
      }
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') showToast('Could not finish Cloudflare sign-in. Check the address and try again.');
    } finally {
      releaseBusy();
    }
    if (!controller.signal.aborted) void loadDetect();
  };

  const handleDelete = async (id: string) => {
    // Without this the confirm dialog stayed open and clickable for the whole
    // request — `setDeleteId(null)` ran only after the await — so the button
    // could be pressed repeatedly, firing a DELETE, a toast and a full reload
    // each time.
    if (!claimBusy(`delete:${id}`)) return;
    try {
      const res = await fetch(`/api/credentials/${id}`, { method: 'DELETE' });
      const result = await readMutation<{ warning?: string }>(res);
      setDeleteId(null);
      showToast(result.warning ?? 'Credential deleted');
      await refreshAfterChange();
    } catch (e: unknown) {
      showToast((e as Error).message);
    } finally {
      releaseBusy();
    }
  };

  if (loading) {
    // The header carries the same description as the loaded state on purpose:
    // omitting it here made the title block grow by one line the moment the
    // data arrived, shifting the whole grid down.
    return (
      <Page>
        <PageHeader
          eyebrow=""
          title="Credentials"
          description="Store third-party credentials once, switch them on for the agents that need them."
        />
        <CredentialCardsSkeleton />
      </Page>
    );
  }

  const profiles = data?.profiles ?? [];
  const providers = data?.providers ?? [];

  // Group profiles by provider
  const profilesByProvider = providers.reduce<Record<string, CredentialProfile[]>>((acc, prov) => {
    acc[prov.id] = profiles.filter((p) => p.providerId === prov.id);
    return acc;
  }, {});

  return (
    <Page>
      <PageHeader
        eyebrow=""
        title="Credentials"
        description="Store third-party credentials once, switch them on for the agents that need them."
      />

      {error && (
        <div style={{ padding: '10px 14px', background: 'var(--bg2)', border: '1px solid var(--red)', color: 'var(--red)', fontSize: 12, marginBottom: 16 }}>
          {error}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 'clamp(12px, 3vw, 16px)' }}>
        {providers.map((provider) => {
          const provProfiles = profilesByProvider[provider.id] ?? [];
          const isConfigured = provProfiles.length > 0;
          const accentColor = PROVIDER_COLOR[provider.id] ?? 'var(--violet)';

          return (
            <div
              key={provider.id}
              style={{
                background: 'var(--bg2)',
                border: '1px solid var(--border)',
                display: 'flex',
                flexDirection: 'column',
                opacity: isConfigured ? 1 : 0.65,
                transition: 'opacity 0.15s',
              }}
            >
              {/* Card header */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
                <div style={{
                  width: 28, height: 28, background: accentColor, flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 11, fontWeight: 700, color: '#fff', letterSpacing: '0.02em',
                  fontFamily: 'var(--font-mono)',
                }}>
                  {provider.label.slice(0, 2).toUpperCase()}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', fontFamily: 'var(--font-mono)' }}>
                    {provider.label}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                    {CATEGORY_LABEL[provider.category] ?? provider.category}
                  </div>
                </div>
                {isConfigured ? (
                  <Pill tone="success">{provProfiles.length} configured</Pill>
                ) : (
                  <Pill tone="neutral">Not set up</Pill>
                )}
              </div>

              {/* Description */}
              <div style={{ padding: '10px 14px', fontSize: 12, color: 'var(--text-dim)', borderBottom: '1px solid var(--border)' }}>
                {provider.description}
                {provider.docsUrl && (
                  <a href={provider.docsUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--violet)', marginLeft: 6, fontSize: 11 }}>
                    docs ↗
                  </a>
                )}
              </div>

              {/* Delivery method */}
              {provider.deliveryMethod && (
                <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', fontSize: 11, color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                  {provider.deliveryMethod}
                </div>
              )}

              {provider.note && (
                <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', fontSize: 11, color: 'var(--text-dim)' }}>
                  {provider.note}
                </div>
              )}

              {/* Configured credentials list */}
              {provProfiles.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  {provProfiles.map((p) => {
                    const providerType = p.providerId;
                    const isGithub = providerType === 'github-pat';
                    const isVercel = providerType === 'vercel';
                    const isSupabase = providerType === 'supabase';
                    const isTrello = providerType === 'trello';
                    const isNotion = providerType === 'notion';
                    const isCloudflare = providerType === CLOUDFLARE_PROVIDER_ID;

                    return (
                    <div key={p.id} style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 500, marginBottom: 2 }}>{p.label}</div>
                          <div style={{ display: 'flex', gap: 10, fontSize: 11, color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                            <span>{p.secretMasked ?? '••••••••'}</span>
                            <span style={{ color: p.status === 'active' ? 'var(--green)' : 'var(--red)' }}>●</span>
                            <span>{p.lastSyncedAt ? `delivered ${formatRelative(p.lastSyncedAt)}` : 'Never delivered'}</span>
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => setEditProfile(p)}>Edit</Button>
                          {/* Shown only once detect has actually answered AND reports no
                              match. `.some()` on an empty array is false, so before this
                              guard a fleet we simply had not heard from yet — or an error
                              response — read as "synced nowhere", offering a delete the UI
                              means to withhold for a credential that is in use. */}
                          {/* Withheld unless detect has answered for *every* agent and
                              none of them holds this credential. A container whose probe
                              failed reports no `matchedProfiles` at all, which read as
                              "not installed here" — so one unreachable agent was enough
                              to offer deleting a credential that may well be installed
                              on it, leaving it live in a container with no vault record. */}
                          {((isCloudflare && !assignmentsFailed) || (detectLoaded
                            && !detectFailed
                            && !detectData.some((d) => d.error)
                            && !detectData.some((d) => d.matchedProfiles?.some((m) => m.profileId === p.id))
                            && !detectData.some((d) => !d.credentials || d.credentials.some((c) => c.providerId === p.providerId && c.present === null))
                            && !assignments.some((a) => a.profileId === p.id && (a.enabled || a.pendingRemoval)))) && (
                            <RemoveButton label={p.label ?? p.id} disabled={!!busy} onClick={() => setDeleteId(p.id)} />
                          )}
                        </div>
                      </div>
                      {/* Protected mode (secret kept out of the agent, egress proxy) is a separate decision. */}
                      {!isCloudflare && <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--text-dim)' }}>
                        <span>Mode: environment variable</span>
                        <Button type="button" variant="ghost" size="sm" disabled title="Coming later">Protected — coming later</Button>
                      </div>}
                      {/* Agent detect status — all containers shown for every provider */}
                      {/* Three states, kept distinct on purpose: not answered
                          yet (skeleton), answered with no agents (nothing), and
                          answered with agents (the rows). Collapsing the first
                          two would present "no agent holds this credential" as
                          fact while we are still asking. */}
                      {!detectLoaded && <AgentSyncRowsSkeleton />}
                      {/* Said out loud rather than rendered as an empty fleet.
                          Silence here reads as "no agent holds this", which is
                          the one conclusion a failed probe cannot support. */}
                      {detectLoaded && detectFailed && (
                        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--red)' }}>
                          Agent status unavailable
                          {detectData.length > 0 ? ' — showing the last known state' : ''}
                        </div>
                      )}
                      {assignmentsFailed && (
                        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--red)' }}>
                          <span>Could not read which agents have this credential switched on</span>
                          <Button
                            variant='secondary'
                            size='sm'
                            loading={assignmentsRetrying}
                            disabled={assignmentsRetrying || !!busy}
                            onClick={() => void retryAssignments()}
                          >
                            {assignmentsRetrying ? 'Retrying…' : 'Retry'}
                          </Button>
                        </div>
                      )}
                      {detectLoaded && detectData.length > 0 && (
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
                          {detectData.map((d) => {
                              // Checked before anything else: on an error entry every other field is
                              // undefined, which made `cliOk` falsy and had the row announce "CLI not
                              // installed" — sending the user to rebuild a base image over what is
                              // really a container that did not answer.
                              if (d.error) {
                                return (
                                  <div key={d.container || d.agentId} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
                                    <span style={{ color: 'var(--red)', fontSize: 12, fontWeight: 700 }}>!</span>
                                    <span style={{ color: 'var(--text-dim)', flex: 1 }}>
                                      {d.displayName || d.agentId}
                                      <span style={{ marginLeft: 6, color: 'var(--red)', fontSize: 10 }}>unreachable</span>
                                    </span>
                                  </div>
                                );
                              }

                              // The container is the source of truth: the switch shows what detect found in it.
                              // The assignment is only Rev4a's intent (what it re-applies after a restart).
                              const cred = d.credentials?.find((c) => c.providerId === p.providerId);
                              const assignment = assignments.find((a) => a.profileId === p.id && a.agentId === d.container);
                              const intentOn = !!assignment?.enabled;
                              // null (or no answer for this provider): the container could not be read. Never
                              // guessed as "holds nothing": the switch shows Rev4a's setting, with a note.
                              const unknown = !cred || cred.present === null;
                              const inContainer = cred?.present === true && cred.profileIds.includes(p.id);
                              // A pending removal keeps the switch on and red, as before.
                              const pending = !!assignment?.pendingRemoval;
                              // Another credential of this provider is what the agent holds.
                              const otherHeld = cred?.present === true && !inContainer;
                              const otherLabel = otherHeld
                                ? (cred.profileIds.length ? profiles.find((x) => x.id === cred.profileIds[0])?.label : undefined)
                                  ?? (cred.login ? `an unknown credential (${cred.login})` : 'an unknown credential')
                                : undefined;
                              // Switched on in Rev4a, yet this agent does not hold it (an error from the last
                              // delivery, or another Rev4a / the agent itself changed it): say so, offer Redeliver.
                              const missing = intentOn && !inContainer && !pending && !unknown;
                              const failed = missing && !!assignment?.lastError;
                              const native = inContainer && !pending;
                              const heldByOther = otherHeld ? { label: otherLabel as string } : undefined;
                              // Only gh, vercel and supabase have a CLI that could be missing from the
                              // image. The token still reaches the agent as an environment variable, so
                              // this is a note and never blocks the switch. Trello and Notion are used
                              // through their REST API, so nothing about a CLI applies to them.
                              const cliMissing = (isGithub && !d.githubCliInstalled)
                                || (isVercel && !d.vercelCliInstalled)
                                || (isSupabase && !d.supabaseCliInstalled);
                              const key = `${p.id}:${d.container}`;
                              const cloudflareConnection = isCloudflare && !pending ? connections[key] : undefined;
                              const cloudflareState = (inContainer || (unknown && intentOn))
                                ? cloudflareConnection?.state ?? d.cloudflareState : undefined;
                              const cloudflareLink = cloudflareState === 'pending-authorization' ? cloudflareConnection?.link : undefined;
                              const loopbackCallback = cloudflareLink?.pasteBack && new URL(cloudflareLink.authorizeUrl)
                                .searchParams.get('redirect_uri')?.startsWith('http://127.0.0.1:3000/');
                              const callbackInputId = `cloudflare-callback-${key}`;
                              // The switch spins only when no button beside it already carries this action's spinner.
                              const switchLoading = (busy === `on:${key}` && !missing && !isCloudflare) || (busy === `off:${key}` && (native || (unknown && intentOn)) && !pending);
                              const label = d.displayName || d.agentId;
                              // An update, recreate, edit or backup owns this agent: its switch waits for the job.
                              const jobBusy = agentInfo[d.container]?.busy ?? null;
                              const dim = { opacity: detectRefreshing ? 0.4 : 1, transition: 'opacity 0.15s' } as const;

                              return (
                                <div key={d.container || d.agentId} style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <span style={{
                                      color: native ? 'var(--green)' : missing || pending ? 'var(--red)' : 'var(--text-dim)',
                                      fontSize: 12, fontWeight: 700, ...dim,
                                    }}>
                                      {native ? '✓' : missing || pending ? '!' : unknown ? '?' : '○'}
                                    </span>
                                    <span style={{ color: 'var(--text-dim)', flex: 1, ...dim }}>
                                      {label}
                                      {heldByOther && (
                                        <span style={{ marginLeft: 6 }}>
                                          <Pill tone="info">holds {heldByOther.label}</Pill>
                                        </span>
                                      )}
                                      {cliMissing && (
                                        <span style={{ marginLeft: 6, color: 'var(--text-dim)', fontSize: 10 }}>CLI not in this image</span>
                                      )}
                                      {isCloudflare && !pending && (
                                        <span style={{ marginLeft: 6 }}>
                                          <Pill tone={cloudflareState === 'authorized' ? 'success' : cloudflareState === 'pending-authorization' ? 'warning' : 'neutral'}>
                                            {cloudflareState === 'authorized' ? 'Connected'
                                              : cloudflareState === 'pending-authorization' ? 'Waiting for sign-in'
                                              : inContainer && cloudflareState == null ? 'Sign-in status unavailable' : 'Not signed in'}
                                          </Pill>
                                        </span>
                                      )}
                                    </span>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                                      {switchLoading && (
                                        <span style={{ color: 'var(--text-dim)', fontSize: 10 }}>
                                          {busy === `off:${key}` ? 'Switching off…' : 'Switching on…'}
                                        </span>
                                      )}
                                      {pending && (
                                        <Button
                                          variant='danger'
                                          size='sm'
                                          loading={busy === `off:${key}`}
                                          disabled={!!busy || !!jobBusy}
                                          onClick={() => handleToggle(p, d.container, label, false)}
                                        >
                                          {busy === `off:${key}` ? 'Retrying…' : 'Retry removal'}
                                        </Button>
                                      )}
                                      {isCloudflare && !pending && !cloudflareLink && cloudflareState !== 'authorized' && !assignmentsFailed && (
                                        <Button type="button" variant="primary" size="sm" loading={busy === `on:${key}`}
                                          disabled={!!busy || !!jobBusy}
                                          onClick={() => handleToggle(p, d.container, label, true)}>
                                          {busy === `on:${key}` ? 'Connecting…' : 'Connect'}
                                        </Button>
                                      )}
                                      {missing && !isCloudflare && (
                                        <Button
                                          variant='primary'
                                          size='sm'
                                          loading={busy === `on:${key}`}
                                          disabled={!!busy || !!jobBusy}
                                          onClick={() => handleToggle(p, d.container, label, true)}
                                        >
                                          {busy === `on:${key}` ? 'Redelivering…' : 'Redeliver'}
                                        </Button>
                                      )}
                                      {missing && (
                                        <Button
                                          variant='danger'
                                          size='sm'
                                          loading={busy === `off:${key}`}
                                          disabled={!!busy || !!jobBusy}
                                          title={otherHeld
                                            ? `Clears Rev4a's setting only; the agent keeps ${otherLabel}`
                                            : undefined}
                                          onClick={() => handleToggle(p, d.container, label, false, false, false, otherHeld)}
                                        >
                                          {busy === `off:${key}` ? 'Switching off…' : 'Remove'}
                                        </Button>
                                      )}
                                      {!assignmentsFailed && (
                                      <Switch
                                        checked={native || pending || (unknown && intentOn)}
                                        tone={pending ? 'danger' : 'default'}
                                        loading={switchLoading}
                                        disabled={!!busy || !!jobBusy}
                                        ariaLabel={`${p.label ?? p.id} delivered to ${label}`}
                                        title={jobBusy
                                          ? `Busy: ${jobBusy} — try again when it finishes`
                                          : heldByOther
                                          ? isCloudflare ? 'Disconnect the other Cloudflare profile before connecting.'
                                            : `Replaces the credential from “${heldByOther.label}” on this agent`
                                          : undefined}
                                        onChange={(next) => handleToggle(p, d.container, label, next, false, native)}
                                      />
                                      )}
                                    </div>
                                  </div>
                                  {cloudflareLink && (
                                    <div style={{ marginLeft: 18, display: 'grid', gap: 6, justifyItems: 'start' }}>
                                      <ExternalButtonLink href={cloudflareLink.authorizeUrl} disabled={!!busy || !!jobBusy}>Open Cloudflare</ExternalButtonLink>
                                      {cloudflareLink.pasteBack && (
                                        <>
                                          <span style={{ color: 'var(--text-dim)' }}>
                                            {loopbackCallback ? 'After approving, the page will not load.' : 'After approving, the callback page may fail to load.'}
                                            {' Copy its full address from the address bar and paste it here.'}
                                          </span>
                                          <Input id={callbackInputId} label="Cloudflare callback address" type="password"
                                            maxLength={4096} autoComplete="new-password" spellCheck={false} disabled={!!busy || !!jobBusy} />
                                          <Button type="button" variant="primary" size="sm" loading={busy === `finish:${key}`}
                                            disabled={!!busy || !!jobBusy}
                                            onClick={() => finishCloudflare(p.id, d.container, document.getElementById(callbackInputId) as HTMLInputElement | null)}>
                                            {busy === `finish:${key}` ? 'Finishing…' : 'Finish sign-in'}
                                          </Button>
                                        </>
                                      )}
                                    </div>
                                  )}
                                  {provider.switchOnNote && busy === `on:${key}` && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>{provider.switchOnNote}</div>
                                  )}
                                  {p.providerId === 'mongodb' && native && (
                                    <div style={{ marginLeft: 18, color: d.mongoshVersion ? 'var(--text-dim)' : 'var(--red)', fontSize: 10 }}>
                                      {d.mongoshVersion ? `mongosh ${d.mongoshVersion}` : 'mongosh missing — switch MongoDB off and on'}
                                    </div>
                                  )}
                                  {missing && (
                                    <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>
                                      {failed ? assignment?.lastError : 'Not found in the agent'}
                                      {otherHeld ? ` — the agent holds ${otherLabel} instead` : ''}
                                    </div>
                                  )}
                                  {isCloudflare && !missing && intentOn && assignment?.lastError && cloudflareState !== 'authorized' && (
                                    <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>{assignment.lastError}</div>
                                  )}
                                  {unknown && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>
                                      Could not read the agent's credentials — showing Rev4a's setting
                                    </div>
                                  )}
                                  {pending && assignment?.lastError && (
                                    <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>
                                      Removal failed — the token may still be on this agent. {assignment.lastError}
                                    </div>
                                  )}
                                  {inContainer && !intentOn && !pending && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>
                                      Found in the agent (not switched on from this Rev4a)
                                    </div>
                                  )}
                                  {native && d.codex && !isCloudflare && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>{CODEX_NOTE}</div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      {/* Assignments whose agent detect did not list: stopped (switch off is
                          disabled until start) or deleted (the row can only be forgotten). */}
                      {detectLoaded && assignments
                        .filter((a) => a.profileId === p.id && (a.enabled || a.pendingRemoval || a.lastError)
                          && !detectData.some((d) => d.container === a.agentId))
                        .map((a) => {
                          const exists = knownAgents.includes(a.agentId);
                          const info = agentInfo[a.agentId];
                          const name = info?.displayName || a.agentId;
                          const stopped = exists && !(info?.running ?? false);
                          const jobBusy = info?.busy ?? null;
                          const why = jobBusy
                            ? `Busy: ${jobBusy} — try again when it finishes`
                            : stopped ? 'Not running — start the agent to change its credentials' : undefined;
                          const locked = !!why;
                          const k = `${p.id}:${a.agentId}`;
                          return (
                            <div key={a.agentId} style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span style={{ color: 'var(--yellow)', fontWeight: 700 }}>◆</span>
                                <span style={{ color: 'var(--text-dim)', flex: 1 }} title={name !== a.agentId ? a.agentId : undefined}>
                                  {name}
                                  {name !== a.agentId && <span style={{ marginLeft: 6, fontSize: 10 }}>{a.agentId}</span>}
                                  <span style={{ marginLeft: 6, fontSize: 10 }}>
                                    {!exists ? 'no longer exists' : jobBusy ? 'busy' : 'not running'}
                                  </span>
                                </span>
                                {exists && (a.enabled || a.pendingRemoval) ? (
                                  <>
                                    {busy === `off:${k}` && (
                                      <span style={{ color: 'var(--text-dim)', fontSize: 10 }}>Switching off…</span>
                                    )}
                                    {a.pendingRemoval && (
                                      <Button variant='danger' size='sm' disabled={!!busy || locked}
                                        onClick={() => handleToggle(p, a.agentId, name, false)}>
                                        Retry removal
                                      </Button>
                                    )}
                                    <Switch
                                      checked
                                      tone={a.pendingRemoval ? 'danger' : 'default'}
                                      loading={busy === `off:${k}`}
                                      disabled={!!busy || locked}
                                      title={why}
                                      ariaLabel={`${p.label ?? p.id} delivered to ${name}`}
                                      onChange={() => handleToggle(p, a.agentId, name, false)}
                                    />
                                  </>
                                ) : exists ? (
                                  <Button variant='danger' size='sm' loading={busy === `off:${k}`} disabled={!!busy || locked}
                                    onClick={() => handleToggle(p, a.agentId, name, false)}>
                                    {busy === `off:${k}` ? 'Switching off…' : 'Switch off'}
                                  </Button>
                                ) : (
                                  <Button variant='secondary' size='sm' loading={busy === `forget:${k}`} disabled={!!busy}
                                    onClick={() => handleToggle(p, a.agentId, name, false, true)}>
                                    {busy === `forget:${k}` ? 'Forgetting…' : 'Forget'}
                                  </Button>
                                )}
                              </div>
                              {exists && why && (
                                <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>{why}</div>
                              )}
                              {a.lastError && (
                                <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>
                                  {a.pendingRemoval ? 'Removal failed — the token may still be on this agent. ' : ''}{a.lastError}
                                </div>
                              )}
                            </div>
                          );
                        })}
                    </div>
                    );
                    })}
                </div>
              )}

              {/* Footer action */}
              <div style={{ padding: '10px 14px', marginTop: 'auto' }}>
                <Button
                  type="button"
                  variant={isConfigured ? 'ghost' : 'primary'}
                  size="sm"
                  disabled={!!busy}
                  onClick={() => setConfigureProviderId(provider.id)}
                >
                  {isConfigured ? '+ Add another' : 'Configure'}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Configure / Add Modal */}
      <AddEditModal
        open={!!configureProviderId}
        providers={providers}
        initialProviderId={configureProviderId ?? undefined}
        onClose={() => setConfigureProviderId(null)}
        onSaved={async () => { await refreshAfterChange(); setConfigureProviderId(null); showToast('Credential saved'); }}
      />

      {/* Edit Modal */}
      {editProfile && (
        <AddEditModal
          open
          providers={providers}
          editProfile={editProfile}
          lockPermissions={assignmentsFailed || assignments.some((a) => a.profileId === editProfile.id && (a.enabled || a.pendingRemoval))}
          onClose={() => setEditProfile(null)}
          onSaved={async (failed) => {
            await refreshAfterChange();
            setEditProfile(null);
            showToast(failed?.length ? `Credential updated, but not delivered to: ${failed.map((c) => agentInfo[c]?.displayName ?? c).join(', ')}` : 'Credential updated');
          }}
        />
      )}

      {/* Delete Confirm Modal */}
      <Modal open={!!deleteId} onClose={() => { if (!busy) setDeleteId(null); }} title="Delete Credential" maxWidth={440}>
        <p style={{ fontSize: 13, color: 'var(--text)', marginBottom: 20 }}>
          {profiles.find((p) => p.id === deleteId)?.providerId === CLOUDFLARE_PROVIDER_ID
            ? 'This will disconnect Cloudflare from every agent using this profile and delete the profile.'
            : 'This will permanently delete the credential and its secret. This cannot be undone.'}
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" size="sm" disabled={!!busy} onClick={() => setDeleteId(null)}>Cancel</Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={busy === `delete:${deleteId}`}
            disabled={!!busy}
            onClick={() => { if (deleteId) void handleDelete(deleteId); }}
          >
            {busy === `delete:${deleteId}` ? 'Deleting…' : 'Delete'}
          </Button>
        </div>
      </Modal>

      {toast && (
        <div style={{
          position: 'fixed', bottom: 24, right: 24, padding: '10px 16px',
          background: 'var(--bg2)', border: '1px solid var(--border)',
          fontSize: 13, color: 'var(--text)', zIndex: 9999,
        }}>
          {toast}
        </div>
      )}
    </Page>
  );
}

interface AddEditModalProps {
  open: boolean;
  providers: CredentialProviderDef[];
  initialProviderId?: string;
  editProfile?: CredentialProfile | null;
  lockPermissions?: boolean;
  onClose: () => void;
  /** May be async: the modal keeps its Save button spinning until it settles,
   *  so the dialog closes once the new data is on screen, not before. */
  onSaved: (redeliveryFailed?: string[]) => void | Promise<void>;
}

function AddEditModal({ open, providers, initialProviderId, editProfile, lockPermissions, onClose, onSaved }: AddEditModalProps) {
  const isEdit = !!editProfile;
  const [label, setLabel] = useState(editProfile?.label ?? '');
  const [fields, setFields] = useState<FieldValues>({});
  const [saving, setSaving] = useState(false);
  // Rule 6a: `saving` is read from the render that produced the click, so two
  // clicks landing before React commits the disabled button both see false and
  // both POST — and `createProfile` mints a fresh id each time, so both persist.
  const savingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState<CloudflarePreset>('Read');
  const [customScopes, setCustomScopes] = useState('');
  const [scopeError, setScopeError] = useState<string>();

  const providerId = editProfile?.providerId ?? initialProviderId ?? providers[0]?.id ?? '';
  const provider = providers.find((p) => p.id === providerId);

  useEffect(() => {
    if (open) {
      setLabel(editProfile?.label ?? '');
      setFields({});
      setError(null);
      setPreset(editProfile?.oauth?.preset ?? 'Read');
      setCustomScopes(editProfile?.oauth?.preset === 'Custom' ? editProfile.oauth.scope : '');
      setScopeError(undefined);
    }
  }, [open, editProfile]);

  const setField = (key: string, value: string) => setFields((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    if (!provider) return;
    if (!label.trim()) { setError('Label is required'); return; }
    const isOAuth = provider.authType === 'oauth-mcp';
    if (isOAuth && !lockPermissions) {
      try { cloudflareProfile(preset, customScopes); }
      catch (e) { setScopeError((e as Error).message); return; }
    }
    const credential = isOAuth ? (lockPermissions ? {} : { oauth: { preset, customScopes } }) : { secret: fields };
    if (!isEdit) {
      const missingField = provider.fields.find((f) => !fields[f.key]?.trim());
      if (missingField) { setError(`${missingField.label} is required`); return; }
    }

    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    let failedAgents: string[] | undefined;
    try {
      if (isEdit && editProfile) {
        const res = await fetch(`/api/credentials/${editProfile.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim(), ...credential }),
        });
        const json = await readMutation<{ redeliveryFailed?: string[] }>(res);
        failedAgents = json.redeliveryFailed;
      } else {
        const res = await fetch('/api/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, label: label.trim(), ...credential }),
        });
        await readMutation<{ id?: string }>(res);
      }
      await onSaved(failedAgents);
    } catch (e: unknown) {
      setError((e as Error).message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const modalTitle = isEdit
    ? `Edit — ${provider?.label ?? providerId}`
    : `Configure — ${provider?.label ?? providerId}`;

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} maxWidth={520}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {provider && (
          <div style={{ fontSize: 11, color: 'var(--text-dim)', padding: '6px 10px', background: 'var(--bg)', border: '1px solid var(--border)' }}>
            {provider.description}
          </div>
        )}

        <Input
          label="Label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={`e.g. Production ${provider?.label ?? ''}`}
        />

        {provider?.authType === 'oauth-mcp' && (
          <>
            <Select label="Permissions preset" value={preset}
              options={Object.keys(CLOUDFLARE_SCOPE_PRESETS).map((value) => ({ value, label: value }))}
              disabled={saving || lockPermissions}
              onChange={(e) => { setPreset(e.target.value as CloudflarePreset); setScopeError(undefined); }} />
            {preset === 'Custom' && (
              <Input label="Cloudflare scopes" value={customScopes} error={scopeError} maxLength={CLOUDFLARE_SCOPE_LIMIT}
                placeholder="Scope names separated by spaces or commas" disabled={saving || lockPermissions}
                onChange={(e) => { setCustomScopes(e.target.value); setScopeError(undefined); }} />
            )}
            {lockPermissions && <span>Switch this profile off on every agent to change its permissions.</span>}
          </>
        )}

        {provider?.fields.map((field) => {
          // Trello is the only provider whose second value is minted rather than
          // copied: the token comes back from an authorize URL built out of the
          // API key, so the control lives under the token field it fills, and
          // stays visible-but-disabled until the key it needs is there. Hiding
          // it until then made it appear out of nowhere, and left the token
          // field's hint pointing at a button that was not on screen.
          const isTrelloToken = provider.id === 'trello' && field.key === 'token';
          const apiKeyReady = (fields['apiKey'] ?? '').trim().length > 0;

          return (
            <div key={field.key}>
              <Input
                label={field.label}
                type={field.type}
                value={fields[field.key] ?? ''}
                onChange={(e) => setField(field.key, e.target.value)}
                placeholder={isEdit ? '(leave empty to keep current)' : field.placeholder}
                autoComplete="off"
              />
              {(field.hint || field.docsUrl) && (
                <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4 }}>
                  {field.hint}
                  {field.docsUrl && (
                    <a
                      href={field.docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--violet)', marginLeft: field.hint ? 6 : 0 }}
                    >
                      {field.docsLabel ?? 'docs'} ↗
                    </a>
                  )}
                </div>
              )}
              {isTrelloToken && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={!apiKeyReady}
                    onClick={() =>
                      window.open(
                        `https://trello.com/1/authorize?key=${encodeURIComponent(fields['apiKey'] ?? '')}&response_type=token&scope=read,write&expiration=never&name=Rev4a`,
                        '_blank',
                        'noopener,noreferrer',
                      )
                    }
                  >
                    Generate Trello Token ↗
                  </Button>
                  {!apiKeyReady && (
                    <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                      {isEdit
                        ? 'Re-enter the API Key to generate a new token'
                        : 'Fill in the API Key first'}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {error && (
          <div style={{ fontSize: 12, color: 'var(--red)', padding: '6px 10px', border: '1px solid var(--red)' }}>
            {error}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button type="button" variant="primary" size="sm" loading={saving} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : (isEdit ? 'Save Changes' : 'Save')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
