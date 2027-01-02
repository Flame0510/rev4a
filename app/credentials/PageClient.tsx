'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { GithubTokenNotice, mergeGithubTokenEntries, type GithubTokenEntry } from './GithubTokenNotice';
import { Page, PageHeader, Button, Modal, Input, Pill, RemoveButton, Switch, showToast } from '@/app/components/ui';
import { CredentialCardsSkeleton, AgentSyncRowsSkeleton } from '@/app/components/Skeleton';
import type { CredentialProfile } from '@/lib/credentials/vault';
import type { CredentialProviderDef } from '@/lib/credentials/providers';
import type { CredentialAssignment } from '@/lib/credentials/assignments';
import { CODEX_NOTE } from '@/lib/credentials/native';
import {
  CLOUDFLARE_PROVIDER_ID, CLOUDFLARE_REMOVED_NOTICE, CLOUDFLARE_REVOKE_WARNING, type CloudflareProfile,
} from '@/lib/credentials/cloudflare-profile';
import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { CloudflareProfileControls } from './CloudflareProfileControls';

interface ApiData {
  profiles: CredentialProfile[];
  providers: CredentialProviderDef[];
}

interface AgentInfo { container: string; displayName: string | null; running: boolean; busy: string | null }

interface AssignmentsResponse {
  assignments: CredentialAssignment[];
  /** False when Docker did not answer: the lists of agents are then empty and mean nothing. */
  agentsRead?: boolean;
  knownAgents?: string[];
  agents?: AgentInfo[];
}

interface DetectedAgent {
  container: string;
  agentId: string;
  displayName?: string;
  githubCliInstalled?: boolean;
  vercelCliInstalled?: boolean;
  supabaseCliInstalled?: boolean;
  mongoshVersion?: string;
  mongoshForeign?: boolean;
  codex?: boolean;
  matchedProfiles?: { profileId: string; providerId: string; label: string }[];
  installedProviders?: string[];
  credentials?: { providerId: string; present: boolean | null; profileId: string | null; profileIds: string[]; method: string | null; login?: string }[];
  error?: string;
}

type FieldValues = Record<string, string>;

/** Gap between two reads of the assignments while an agent is busy. */
const BUSY_POLL_MS = 5_000;
/** Answers in a row (about two minutes) that may miss a busy agent before it counts as gone. */
const MAX_MISSING_READS = 24;
const MAX_SWITCHES = 3;

const busyNote = (reason: string) => `Busy: ${reason} — updates by itself when it finishes`;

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

  // What is switched on for which agent. The assignments read also supplies the agent inventory.
  const [assignments, setAssignments] = useState<CredentialAssignment[]>([]);
  const [assignmentsLoaded, setAssignmentsLoaded] = useState(false);
  // Containers that exist (running or stopped): tells a stopped agent from a missing one.
  const [knownAgents, setKnownAgents] = useState<string[]>([]);
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  // Per agent container: display name, running flag and the job (if any) that owns it.
  const [githubTokenEntries, setGithubTokenEntries] = useState<GithubTokenEntry[]>([]);
  const [agentInfo, setAgentInfo] = useState<Record<string, AgentInfo>>({});

  const [detectData, setDetectData] = useState<DetectedAgent[]>([]);

  const [configureProviderId, setConfigureProviderId] = useState<string | null>(null);
  const [editProfile, setEditProfile] = useState<CredentialProfile | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // Whether a fleet detect has answered, including failure.
  const [detectLoaded, setDetectLoaded] = useState(false);

  // Distinct from `detectLoaded`, which only records that the call finished.
  // A failed call finishes too, leaving `detectData` empty — indistinguishable
  // from a fleet that genuinely holds nothing, which is what unlocked Delete on
  // every credential the moment the session expired or Docker went down.
  const [detectFailed, setDetectFailed] = useState(false);
  const [agentDetectFailures, setAgentDetectFailures] = useState<Set<string>>(new Set());

  // The assignments read failed (network, session, server). Without this flag every switch read
  // "off", which is a claim about the agents the page cannot make. While it is set the switches
  // are not rendered and a Retry is offered. `assignmentsRetrying` is the Retry button's own spinner.
  const [assignmentsFailed, setAssignmentsFailed] = useState(false);
  const [assignmentsRetrying, setAssignmentsRetrying] = useState(false);

  // Page actions are exclusive. Switch keys include the profile so only the acting row spins.
  const [busy, setBusy] = useState<string | null>(null);
  const [switchKeys, setSwitchKeys] = useState<Map<string, string>>(new Map());
  const switches = useRef(new Map<string, { key: string; controller: AbortController }>());
  const updateSwitchKeys = () => setSwitchKeys(new Map([...switches.current].map(([container, action]) => [container, action.key])));
  useEffect(() => () => {
    for (const { controller } of switches.current.values()) controller.abort();
    switches.current.clear();
  }, []);

  // The ref is the authoritative guard, the state only drives rendering.
  // `busy` is read from the render that produced the click, so two clicks
  // landing before React commits the disabled button would both see null and
  // both fire. A ref is updated synchronously, so the second one cannot.
  const busyRef = useRef<string | null>(null);
  const pageBusy = busy ?? (switchKeys.size ? 'switch' : null);
  const canOpenPageAction = () => !busyRef.current && !switches.current.size;
  const claimBusy = (key: string): boolean => {
    if (!canOpenPageAction()) return false;
    busyRef.current = key;
    setBusy(key);
    return true;
  };
  const releaseBusy = () => {
    busyRef.current = null;
    setBusy(null);
  };
  const switchDisabled = (container: string) => !!busy || switchKeys.has(container) || switchKeys.size >= MAX_SWITCHES;
  const switchTitle = (container: string, key: string) => {
    const active = switchKeys.get(container);
    if (active) return active.endsWith(`:${key}`) ? undefined : 'Another change on this agent is running';
    if (switchKeys.size >= MAX_SWITCHES) return 'Up to 3 changes can run at once';
  };

  const updateCloudflareProfile = useCallback((id: string, oauth: CloudflareProfile) => {
    setData((current) => current && ({
      ...current,
      profiles: current.profiles.map((profile) => profile.id === id ? { ...profile, oauth, secretMasked: oauth.summary } : profile),
    }));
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
        matchedProfiles: matched
          ? [...without, { profileId: profile.id, providerId: profile.providerId, label: profile.label }]
          : without,
        installedProviders: [...installed],
      };
    }));
  };

  /**
   * Show one answer. Returns whether an agent is still busy.
   *
   * When Docker did not answer, what is known about the agents stays. A busy agent
   * missing from the answer is usually being replaced (Recreate and Update remove the container
   * before they start the new one), so it stays busy until it is back or stays away too long.
   */
  const agentsRef = useRef<AgentInfo[]>([]);
  const missingReads = useRef(0);
  const applyAssignments = useCallback((json: AssignmentsResponse): boolean => {
    setAssignments(json.assignments);
    setAssignmentsLoaded(true);
    setAssignmentsFailed(false);
    if (json.agentsRead !== false) {
      setInventoryLoaded(true);
      const listed = json.agents ?? [];
      const missing = agentsRef.current.filter((a) => a.busy && !listed.some((x) => x.container === a.container));
      missingReads.current = missing.length ? missingReads.current + 1 : 0;
      const agents = missingReads.current > MAX_MISSING_READS ? listed : [...listed, ...missing];
      agentsRef.current = agents;
      setKnownAgents([...new Set([...(json.knownAgents ?? []), ...agents.map((a) => a.container)])]);
      setAgentInfo(Object.fromEntries(agents.map((a) => [a.container, a])));
    }
    return agentsRef.current.some((a) => a.busy);
  }, []);

  // Assignments are secondary: the cards render without them, but a failed read is said out loud
  // (`assignmentsFailed`) and the switches are withheld instead of reading as off.
  // Only the most recently started read may apply its answer, and a busy poll never
  // applies one when a read started after it.
  const assignmentsSeq = useRef(0);
  const assignmentsPending = useRef(false); // the newest read has not settled
  const assignmentsLatest = useRef<Promise<void> | null>(null);
  const assignmentsAbort = useRef<AbortController | null>(null);
  useEffect(() => () => assignmentsAbort.current?.abort(), []);
  const readAssignments = useCallback(async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    assignmentsAbort.current?.abort();
    const controller = new AbortController();
    assignmentsAbort.current = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort);
    const seq = ++assignmentsSeq.current;
    assignmentsPending.current = true;
    try {
      const a = await fetch('/api/credentials/assignments', { signal: controller.signal });
      if (!a.ok) throw new Error(`HTTP ${a.status}`);
      const json = await a.json() as AssignmentsResponse;
      if (!Array.isArray(json?.assignments)) throw new Error('Invalid assignments response');
      if (seq === assignmentsSeq.current && !controller.signal.aborted) applyAssignments(json);
    } catch {
      signal?.throwIfAborted();
      if (seq === assignmentsSeq.current && !controller.signal.aborted) setAssignmentsFailed(true);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (seq === assignmentsSeq.current) assignmentsPending.current = false;
    }
  }, [applyAssignments]);

  /** Settles once the newest read has: a caller superseded by another one still sees its own change. */
  const loadAssignments = useCallback(async (signal?: AbortSignal) => {
    let latest = readAssignments(signal);
    assignmentsLatest.current = latest;
    await latest;
    while (assignmentsLatest.current && assignmentsLatest.current !== latest) {
      latest = assignmentsLatest.current;
      await latest.catch(() => { /* reported to its own caller */ });
    }
    signal?.throwIfAborted();
  }, [readAssignments]);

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
    const profiles = await res.json() as ApiData;
    signal?.throwIfAborted();
    setData(profiles);
  }, []);

  // A fleet read can be current for one agent and stale for another. Use the same
  // sequence for reads and switch claims so an older answer cannot undo a write.
  const detectSeq = useRef(0);
  const agentSeq = useRef(new Map<string, number>());
  // Agents already asked for on their own because no fleet answer listed them (see below).
  const extraChecks = useRef(new Set<string>());
  const detectRequests = useRef(new Map<string | null, AbortController>());
  const [detectRefreshing, setDetectRefreshing] = useState<Map<string | null, number>>(new Map());
  useEffect(() => () => {
    for (const controller of detectRequests.current.values()) controller.abort();
    detectRequests.current.clear();
  }, []);

  const loadDetect = useCallback(async (container: string | null = null, signal?: AbortSignal) => {
    if (signal?.aborted) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort);
    const seq = ++detectSeq.current;
    const requests = detectRequests.current;
    if (container === null) {
      for (const previous of requests.values()) previous.abort();
      requests.clear();
    } else {
      requests.get(container)?.abort();
      agentSeq.current.set(container, seq);
    }
    requests.set(container, controller);
    setDetectRefreshing((prev) => new Map([
      ...(container === null ? [] : prev),
      [container, seq],
    ]));

    try {
      const query = container === null ? 'logins=0' : `agent=${encodeURIComponent(container)}&logins=0`;
      const res = await fetch(`/api/credentials/detect?${query}`, { signal: controller.signal });
      const gone = container !== null && res.status === 404;
      if (!res.ok && !gone) throw new Error(`HTTP ${res.status}`);
      const json = gone ? { agents: [] } : await res.json() as { agents?: DetectedAgent[] };
      if (controller.signal.aborted) return;
      if (!Array.isArray(json.agents)) throw new Error('Invalid agent status');
      if (container !== null) {
        const agent = json.agents.find((entry) => entry.container === container);
        if (gone) extraChecks.current.add(container);
        if (!gone && (!agent || agent.error)) throw new Error('Agent status unavailable');
        setDetectData((prev) => {
          if (!agent) return prev.filter((entry) => entry.container !== container);
          if (!prev.some((entry) => entry.container === container)) return [...prev, agent];
          return prev.map((entry) => entry.container === container ? agent : entry);
        });
        setAgentDetectFailures((prev) => {
          const next = new Set(prev);
          next.delete(container);
          return next;
        });
        // Stopped or deleted since the inventory was read: read it again, so its row says so.
        if (gone) void loadAssignments(signal).catch(() => { /* aborted */ });
      } else {
        const excluded = new Set(switches.current.keys());
        for (const [agent, latest] of agentSeq.current) if (latest > seq) excluded.add(agent);
        const reported = json.agents;
        const agents = reported.filter((entry) => !excluded.has(entry.container));
        const failed = new Set(agents.filter((entry) => entry.error).map((entry) => entry.container));
        setDetectData((prev) => {
          const retained = new Map(prev.filter((entry) => excluded.has(entry.container)).map((entry) => [entry.container, entry]));
          const merged = reported.flatMap((entry) => {
            if (!excluded.has(entry.container)) return [entry];
            const previous = retained.get(entry.container);
            retained.delete(entry.container);
            return previous ? [previous] : [];
          });
          return [...merged, ...retained.values()];
        });
        setAgentDetectFailures((prev) => new Set([...prev].filter((agent) => excluded.has(agent) || failed.has(agent))));
        setDetectFailed(false);
      }
    } catch {
      if (controller.signal.aborted) return;
      if (container === null) setDetectFailed(true);
      else setAgentDetectFailures((prev) => new Set(prev).add(container));
    } finally {
      signal?.removeEventListener('abort', abort);
      if (requests.get(container) === controller) {
        requests.delete(container);
        if (container === null && !controller.signal.aborted) setDetectLoaded(true);
        setDetectRefreshing((prev) => {
          const next = new Map(prev);
          next.delete(container);
          return next;
        });
      }
    }
  }, [loadAssignments]);

  /**
   * The busy flag is a snapshot, so while a job owns an agent the assignments are read again
   * until it ends: without this its switches stayed disabled until a page reload.
   *
   * This read is quiet: a failure changes nothing. It leaves the field to an ordinary read, in flight or started later.
   * Returns whether the answer was applied and no agent is busy.
   */
  const busyReadRef = useRef<AbortController | null>(null);
  useEffect(() => () => busyReadRef.current?.abort(), []);
  const refreshBusy = useCallback(async (): Promise<boolean> => {
    if (assignmentsPending.current) return false;
    busyReadRef.current?.abort();
    const controller = new AbortController();
    busyReadRef.current = controller;
    const seq = assignmentsSeq.current;
    try {
      const res = await fetch('/api/credentials/assignments', { signal: controller.signal });
      if (!res.ok) return false;
      const json = await res.json() as AssignmentsResponse;
      if (!Array.isArray(json?.assignments) || controller.signal.aborted || seq !== assignmentsSeq.current) return false;
      return !applyAssignments(json);
    } catch {
      return false;
    }
  }, [applyAssignments]);

  /**
   * Detect runs once, when no agent is busy any more, and not each time one of
   * them becomes free: the backup check reports an agent as busy when Docker is slow, and a
   * probe of every container on each flap would keep a loaded host loaded.
   */
  const anyBusy = Object.values(agentInfo).some((a) => a.busy);
  useVisiblePolling(async () => { await refreshBusy(); }, BUSY_POLL_MS, { enabled: anyBusy, immediate: false, gapAfterSettle: true });
  // Any read can be the one that sees the job end (a poll, or the read after a switch).
  const wasBusy = useRef(false);
  useEffect(() => {
    const ended = wasBusy.current && !anyBusy;
    wasBusy.current = anyBusy;
    if (ended) void loadDetect();
  }, [anyBusy, loadDetect]);

  // An agent that started between the inventory read and the fleet detect is checked once on its
  // own. Without an answer it stays unchecked and Delete stays locked. While a job runs nothing is
  // asked: the fleet read at its end covers every agent.
  useEffect(() => {
    if (anyBusy || !detectLoaded || detectFailed || detectRequests.current.has(null)) return;
    for (const { container, running } of Object.values(agentInfo)) {
      if (!running || detectData.some((d) => d.container === container)) extraChecks.current.delete(container);
      else if (!extraChecks.current.has(container) && !switches.current.has(container)) {
        extraChecks.current.add(container);
        void loadDetect(container);
      }
    }
  }, [agentInfo, anyBusy, detectData, detectLoaded, detectFailed, detectRefreshing, loadDetect]);

  const refreshCloudflareAgents = useCallback(async (signal: AbortSignal) => {
    await loadAssignments(signal);
    if (!signal.aborted) void loadDetect(null, signal);
  }, [loadAssignments, loadDetect]);

  // Profiles alone gate first paint. Assignments and detect populate the rows independently.
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      await loadProfiles(signal);
      setError(null);
    } catch (e: unknown) {
      if (signal?.aborted || (e as Error)?.name === 'AbortError') return;
      setError((e as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [loadProfiles]);

  /**
   * Refresh after a create, edit or delete.
   *
   * Await the profiles and assignments so the change is visible when the dialog
   * closes. Detect runs in the background.
   *
   * Never rejects. The mutation has already succeeded by the time this runs, so
   * letting a failed re-read propagate would surface as "save failed" on a saved
   * credential — and invite the user to create it a second time.
   */
  const refreshAfterChange = useCallback(async () => {
    const assignmentsRead = loadAssignments();
    try {
      await loadProfiles();
    } catch (e: unknown) {
      showToast(`Saved, but the list could not be refreshed: ${(e as Error).message}`);
    }
    await assignmentsRead;
    void loadDetect();
  }, [loadProfiles, loadAssignments, loadDetect]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    void loadAssignments(controller.signal).catch(() => { /* unmounted */ });
    void loadDetect(null, controller.signal);
    return () => controller.abort();
  }, [load, loadAssignments, loadDetect]);

  /**
   * Switch a credential on or off for one agent. One busy key per switch, e.g.
   * 'on:cred_1:agent_a'. On success the new assignment is applied at once: the server
   * has confirmed it, and the detect refresh that follows only corroborates it.
   */
  const handleToggle = async (profile: CredentialProfile, container: string, label: string, enable: boolean, forget = false, held?: boolean, intentOnly = false) => {
    if (busyRef.current || switches.current.has(container) || switches.current.size >= MAX_SWITCHES) return;
    const controller = new AbortController();
    const key = `${forget ? 'forget' : enable ? 'on' : 'off'}:${profile.id}:${container}`;
    switches.current.set(container, { key, controller });
    agentSeq.current.set(container, ++detectSeq.current);
    detectRequests.current.get(container)?.abort();
    updateSwitchKeys();
    try {
      const res = await fetch(`/api/credentials/${profile.id}/assignments`, {
        method: 'PUT',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: false, ...(forget ? { agent: container, forget: true }
          : enable ? { agent: container, enabled: true, mode: 'env' }
          // `held`: the page saw this token in the container, so the removal runs even without an enabled row.
          // `intentOnly`: the agent holds ANOTHER credential of this provider; only Rev4a's setting is cleared.
          : { agent: container, enabled: false, mode: 'env', held: held ?? false, ...(intentOnly ? { intentOnly: true } : {}) }) }),
      });
      const json = await readMutation<{
        results?: { container: string; status: string; error?: string; warning?: string; keptOther?: boolean; skipped?: boolean; githubTokenRemains?: true }[];
      }>(res);
      const result = json.results?.[0];
      // Every profile of the provider is re-read, not only this one: switching one on replaces
      // the other profile's assignment on that agent, and its row must say so.
      await loadAssignments(controller.signal);
      if (controller.signal.aborted) return;
      if (result?.status === 'ok') {
        // The server confirmed the change: the container now holds this credential (on) or none (off).
        // An intent-only clear changed nothing in the container: detect will say what it holds.
        // `keptOther`: the agent holds another credential of this provider, nothing was removed.
        if (!forget && !intentOnly && !result.keptOther && !result.skipped) applyMatchLocally(profile, container, enable);
        const done = forget ? `Forgot ${label}` : enable ? `Switched on for ${label}` : `Switched off for ${label}`;
        if (result.githubTokenRemains) {
          setGithubTokenEntries((entries) => mergeGithubTokenEntries(entries, [result.container], profile.id));
        }
        showToast(result.warning ? `${done} — ${result.warning}` : done);
      } else {
        showToast(result?.error ?? 'Failed');
      }
    } catch (e: unknown) {
      if (!controller.signal.aborted) {
        showToast((e as Error).message);
        // A job that started after the last read can refuse the write. Read its reason first.
        await refreshBusy();
      }
    } finally {
      if (!controller.signal.aborted) {
        switches.current.delete(container);
        updateSwitchKeys();
        void loadDetect(container);
      }
    }
  };

  const assignmentsReady = assignmentsLoaded && !assignmentsFailed;
  const statusUnavailable = detectFailed || agentDetectFailures.size > 0;
  // Deleting a Cloudflare profile revokes the grant and cuts the proxy, so it never depends on
  // the agents answering. A stored token stays in the agents: every one of them must be known.
  const canDelete = (profile: CredentialProfile) => assignmentsReady
    && (profile.providerId === CLOUDFLARE_PROVIDER_ID || (!statusUnavailable && detectLoaded && inventoryLoaded
      // The two startup reads can disagree: an agent that started in between was never checked.
      && !Object.values(agentInfo).some((a) => a.running && !detectData.some((d) => d.container === a.container))
      && !detectData.some((d) => d.error
        || d.matchedProfiles?.some((m) => m.profileId === profile.id)
        || !d.credentials?.some((c) => c.providerId === profile.providerId
          && c.present !== null && !c.profileIds.includes(profile.id)))
      && !assignments.some((a) => a.profileId === profile.id && (a.enabled || a.pendingRemoval))));

  const handleDelete = async (id: string) => {
    // Without this the confirm dialog stayed open and clickable for the whole
    // request — `setDeleteId(null)` ran only after the await — so the button
    // could be pressed repeatedly, firing a DELETE, a toast and a full reload
    // each time.
    const profile = data?.profiles.find((p) => p.id === id);
    if (!profile || !canDelete(profile) || !claimBusy(`delete:${id}`)) return;
    try {
      const res = await fetch(`/api/credentials/${id}`, { method: 'DELETE' });
      const result = await readMutation<{ warning?: string }>(res);
      setDeleteId(null);
      if (profile.providerId === CLOUDFLARE_PROVIDER_ID) {
        if (!result.warning?.startsWith(CLOUDFLARE_REVOKE_WARNING)) showToast(CLOUDFLARE_REMOVED_NOTICE, 'info');
        if (result.warning) showToast(result.warning, 'error');
      } else {
        showToast(result.warning ?? 'Credential deleted', result.warning ? 'error' : 'success');
      }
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
  const deletingProfile = profiles.find((p) => p.id === deleteId);
  const checkedAgents = detectData.filter((d) => !agentDetectFailures.has(d.container));
  const uncheckedAgents = Object.values(agentInfo).filter((a) => a.running
    && !checkedAgents.some((d) => d.container === a.container)
    && (!detectLoaded || detectFailed || agentDetectFailures.has(a.container) || detectRefreshing.has(a.container)));
  const isRefreshing = (container: string) => detectRefreshing.has(container)
    || ((detectRefreshing.get(null) ?? 0) > (agentSeq.current.get(container) ?? 0) && !switchKeys.has(container));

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
                    const connectFirst = isCloudflare && p.oauth?.state !== 'connected';

                    return (
                    <div key={p.id} style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 500, marginBottom: 2 }}>{p.label}</div>
                          {!isCloudflare && <div style={{ display: 'flex', gap: 10, fontSize: 11, color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                            <span>{p.secretMasked ?? '••••••••'}</span>
                            <span style={{ color: p.status === 'active' ? 'var(--green)' : 'var(--red)' }}>●</span>
                            <span>{p.lastSyncedAt ? `delivered ${formatRelative(p.lastSyncedAt)}` : 'Never delivered'}</span>
                          </div>}
                        </div>
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          <Button type="button" variant="ghost" size="sm" disabled={!!pageBusy || detectRefreshing.has(null)}
                            onClick={() => { if (canOpenPageAction()) setEditProfile(p); }}>Edit</Button>
                          {canDelete(p) && (
                            <RemoveButton label={p.label ?? p.id} disabled={!!pageBusy}
                              onClick={() => { if (canOpenPageAction()) setDeleteId(p.id); }} />
                          )}
                        </div>
                      </div>
                      {isCloudflare && (
                        <CloudflareProfileControls id={p.id} profile={p.oauth} busy={pageBusy}
                          claimBusy={claimBusy} releaseBusy={releaseBusy} updateProfile={updateCloudflareProfile}
                          refreshAgents={refreshCloudflareAgents} />
                      )}
                      {/* Protected mode (secret kept out of the agent, egress proxy) is a separate decision. */}
                      {!isCloudflare && <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--text-dim)' }}>
                        <span>Mode: environment variable</span>
                        <Button type="button" variant="ghost" size="sm" disabled title="Coming later">Protected — coming later</Button>
                      </div>}
                      {/* Agent detect status — all containers shown for every provider */}
                      {!assignmentsLoaded && !assignmentsFailed && <AgentSyncRowsSkeleton />}
                      {/* Said out loud rather than rendered as an empty fleet.
                          Silence here reads as "no agent holds this", which is
                          the one conclusion a failed probe cannot support. */}
                      {statusUnavailable && (
                        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--red)' }}>
                          <span>Agent status unavailable
                            {detectFailed && checkedAgents.length > 0 ? ' — showing the last known state' : ''}
                          </span>
                          <Button
                            type="button"
                            variant='secondary'
                            size='sm'
                            loading={detectRefreshing.has(null)}
                            disabled={detectRefreshing.size > 0 || !!pageBusy}
                            onClick={() => {
                              if (canOpenPageAction() && detectRequests.current.size === 0) void loadDetect(null);
                            }}
                          >
                            {detectRefreshing.has(null) ? 'Retrying…' : 'Retry'}
                          </Button>
                        </div>
                      )}
                      {assignmentsFailed && (
                        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--red)' }}>
                          <span>Could not read which agents have this credential switched on</span>
                          <Button
                            variant='secondary'
                            size='sm'
                            loading={assignmentsRetrying}
                            disabled={assignmentsRetrying || !!pageBusy}
                            onClick={() => void retryAssignments()}
                          >
                            {assignmentsRetrying ? 'Retrying…' : 'Retry'}
                          </Button>
                        </div>
                      )}
                      {assignmentsReady && uncheckedAgents.length > 0 && (
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
                          {uncheckedAgents.map((a) => {
                            const assignment = assignments.find((item) => item.profileId === p.id && item.agentId === a.container);
                            const label = a.displayName || a.container;
                            const checking = !detectFailed && !agentDetectFailures.has(a.container) && (!detectLoaded || isRefreshing(a.container));
                            const cloudflareCanSwitchOff = isCloudflare && !!assignment?.enabled && !assignment.pendingRemoval;
                            return (
                              <div key={a.container} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
                                <span style={{ flex: 1, color: 'var(--text-dim)' }}>
                                  {label}
                                  {checking && <span style={{ marginLeft: 6 }}>Checking…</span>}
                                </span>
                                <Switch checked={!!(assignment?.enabled || (!isCloudflare && assignment?.pendingRemoval))}
                                  tone={assignment?.pendingRemoval ? 'danger' : 'default'}
                                  loading={cloudflareCanSwitchOff && switchKeys.get(a.container) === `off:${p.id}:${a.container}`}
                                  disabled={!cloudflareCanSwitchOff || switchDisabled(a.container)}
                                  ariaLabel={`${p.label ?? p.id} delivered to ${label}`}
                                  title={cloudflareCanSwitchOff
                                    ? switchTitle(a.container, `${p.id}:${a.container}`) ?? 'Proxy access stops immediately. Retry config cleanup when the agent is available.'
                                    : checking ? 'Checking…' : 'Agent status unavailable'}
                                  onChange={() => {
                                    if (cloudflareCanSwitchOff) void handleToggle(p, a.container, label, false);
                                  }} />
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {assignmentsReady && checkedAgents.length > 0 && (
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
                          {checkedAgents.map((d) => {
                              const assignment = assignments.find((a) => a.profileId === p.id && a.agentId === d.container);
                              // Checked before anything else: on an error entry every other field is
                              // undefined, which made `cliOk` falsy and had the row announce "CLI not
                              // installed" — sending the user to rebuild a base image over what is
                              // really a container that did not answer.
                              if (d.error && !(isCloudflare && (assignment?.enabled || assignment?.pendingRemoval))) {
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
                              const missing = intentOn && !pending && ((!inContainer && !unknown) || (isCloudflare && !!assignment?.lastError));
                              const failed = missing && !!assignment?.lastError;
                              const native = inContainer && !pending && (!isCloudflare || (intentOn && !missing));
                              const heldByOther = otherHeld ? { label: otherLabel as string } : undefined;
                              // Only gh, vercel and supabase have a CLI that could be missing from the
                              // image. The token still reaches the agent as an environment variable, so
                              // this is a note and never blocks the switch. Trello and Notion are used
                              // through their REST API, so nothing about a CLI applies to them.
                              const cliMissing = (isGithub && !d.githubCliInstalled)
                                || (isVercel && !d.vercelCliInstalled)
                                || (isSupabase && !d.supabaseCliInstalled);
                              const key = `${p.id}:${d.container}`;
                              const busy = switchKeys.get(d.container);
                              const disabled = switchDisabled(d.container);
                              const limitTitle = switchTitle(d.container, key);
                              // The switch spins only when no button beside it already carries this action's spinner.
                              const switchLoading = (busy === `on:${key}` && !missing) ||
                                (busy === `off:${key}` && (native || ((isCloudflare || unknown) && intentOn)) && !pending);
                              const label = d.displayName || d.agentId;
                              // An update, recreate, edit or backup owns this agent: its switch waits for the job.
                              const jobBusy = agentInfo[d.container]?.busy ?? null;
                              const dim = { opacity: isRefreshing(d.container) ? 0.4 : 1, transition: 'opacity 0.15s' } as const;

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
                                      {d.error && <span style={{ marginLeft: 6, color: 'var(--red)', fontSize: 10 }}>unreachable</span>}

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
                                          disabled={disabled || !!jobBusy}
                                          title={jobBusy ? busyNote(jobBusy) : limitTitle}
                                          onClick={() => handleToggle(p, d.container, label, false)}
                                        >
                                          {busy === `off:${key}` ? 'Retrying…' : 'Retry removal'}
                                        </Button>
                                      )}

                                      {missing && (
                                        <Button
                                          variant='primary'
                                          size='sm'
                                          loading={busy === `on:${key}`}
                                          disabled={disabled || !!jobBusy || !!d.error || connectFirst}
                                          title={jobBusy ? busyNote(jobBusy) : connectFirst ? 'Connect the profile first' : limitTitle}
                                          onClick={() => handleToggle(p, d.container, label, true)}
                                        >
                                          {busy === `on:${key}` ? 'Redelivering…' : 'Redeliver'}
                                        </Button>
                                      )}
                                      {missing && !isCloudflare && (
                                        <Button
                                          variant='danger'
                                          size='sm'
                                          loading={busy === `off:${key}`}
                                          disabled={disabled || !!jobBusy}
                                          title={otherHeld
                                            ? `Clears Rev4a's setting only; the agent keeps ${otherLabel}`
                                            : jobBusy ? busyNote(jobBusy) : limitTitle}
                                          onClick={() => handleToggle(p, d.container, label, false, false, false, otherHeld)}
                                        >
                                          {busy === `off:${key}` ? 'Switching off…' : 'Remove'}
                                        </Button>
                                      )}
                                      <Switch
                                        checked={isCloudflare ? intentOn : native || pending || (unknown && intentOn)}
                                        tone={pending ? 'danger' : 'default'}
                                        loading={switchLoading}
                                        disabled={disabled || (isCloudflare
                                          ? !intentOn && (!!jobBusy || connectFirst || pending || !!heldByOther || !!d.error)
                                          : !!jobBusy)}
                                        ariaLabel={`${p.label ?? p.id} delivered to ${label}`}
                                        title={isCloudflare && intentOn
                                          ? 'Switch off to stop Cloudflare access immediately'
                                          : connectFirst ? 'Connect the profile first' : jobBusy
                                          ? busyNote(jobBusy)
                                          : heldByOther
                                          ? isCloudflare ? 'Switch off the other Cloudflare profile first.'
                                            : `Replaces the credential from “${heldByOther.label}” on this agent`
                                          : limitTitle}
                                        onChange={(next) => handleToggle(p, d.container, label, next, false, native)}
                                      />
                                    </div>
                                  </div>
                                  {jobBusy && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>{busyNote(jobBusy)}</div>
                                  )}
                                  {connectFirst && !intentOn && !pending && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)' }}>Connect the profile first</div>
                                  )}
                                  {provider.switchOnNote && busy === `on:${key}` && !(p.providerId === 'mongodb' && d.mongoshForeign) && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>{provider.switchOnNote}</div>
                                  )}
                                  {p.providerId === 'mongodb' && native && (
                                    <div style={{ marginLeft: 18, color: (d.mongoshForeign || d.mongoshVersion) ? 'var(--text-dim)' : 'var(--red)', fontSize: 10 }}>
                                      {d.mongoshForeign ? 'mongosh installed outside Rev4a'
                                        : d.mongoshVersion ? `mongosh ${d.mongoshVersion}` : 'mongosh missing — switch MongoDB off and on'}
                                    </div>
                                  )}
                                  {missing && (
                                    <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>
                                      {failed ? assignment?.lastError : 'Not found in the agent'}
                                      {otherHeld ? ` — the agent holds ${otherLabel} instead` : ''}
                                    </div>
                                  )}

                                  {unknown && (
                                    <div style={{ marginLeft: 18, color: 'var(--text-dim)', fontSize: 10 }}>
                                      Could not read the agent's credentials — showing Rev4a's setting
                                    </div>
                                  )}
                                  {pending && assignment?.lastError && (
                                    <div style={{ marginLeft: 18, color: 'var(--red)', fontSize: 10 }}>
                                      {isCloudflare ? 'Config cleanup failed.' : 'Removal failed — the token may still be on this agent.'} {assignment.lastError}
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
                      {/* Cloudflare rows also show before the Docker inventory arrives (or when it failed), as in
                          1.51.2: proxy access can be revoked without it. */}
                      {assignmentsReady && (inventoryLoaded || isCloudflare) && assignments
                        .filter((a) => a.profileId === p.id && (a.enabled || a.pendingRemoval || a.lastError)
                          && !checkedAgents.some((d) => d.container === a.agentId)
                          && !uncheckedAgents.some((agent) => agent.container === a.agentId))
                        .map((a) => {
                          const exists = knownAgents.includes(a.agentId);
                          const info = agentInfo[a.agentId];
                          const name = info?.displayName || a.agentId;
                          const stopped = exists && !(info?.running ?? false);
                          const jobBusy = info?.busy ?? null;
                          const why = jobBusy
                            ? busyNote(jobBusy)
                            : stopped ? 'Not running — start the agent to change its credentials' : undefined;
                          const locked = !!why;
                          const cloudflareCanSwitchOff = isCloudflare && a.enabled && !a.pendingRemoval;
                          const k = `${p.id}:${a.agentId}`;
                          const busy = switchKeys.get(a.agentId);
                          const disabled = switchDisabled(a.agentId);
                          const limitTitle = switchTitle(a.agentId, k);
                          return (
                            <div key={a.agentId} style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span style={{ color: 'var(--yellow)', fontWeight: 700 }}>◆</span>
                                <span style={{ color: 'var(--text-dim)', flex: 1 }} title={name !== a.agentId ? a.agentId : undefined}>
                                  {name}
                                  {name !== a.agentId && <span style={{ marginLeft: 6, fontSize: 10 }}>{a.agentId}</span>}
                                  <span style={{ marginLeft: 6, fontSize: 10 }}>
                                    {!inventoryLoaded ? 'status unknown' : !exists ? 'no longer exists' : jobBusy ? 'busy' : 'not running'}
                                  </span>
                                </span>
                                {(exists || cloudflareCanSwitchOff) && (a.enabled || a.pendingRemoval) ? (
                                  <>
                                    {busy === `off:${k}` && !a.pendingRemoval && (
                                      <span style={{ color: 'var(--text-dim)', fontSize: 10 }}>Switching off…</span>
                                    )}
                                    {a.pendingRemoval && (
                                      <Button variant='danger' size='sm' loading={busy === `off:${k}`} disabled={disabled || locked}
                                        title={why ?? limitTitle}
                                        onClick={() => handleToggle(p, a.agentId, name, false)}>
                                        {busy === `off:${k}` ? 'Retrying…' : 'Retry removal'}
                                      </Button>
                                    )}
                                    <Switch
                                      checked={!isCloudflare || a.enabled}
                                      tone={a.pendingRemoval ? 'danger' : 'default'}
                                      loading={busy === `off:${k}` && !a.pendingRemoval}
                                      disabled={disabled || (isCloudflare ? !cloudflareCanSwitchOff : locked)}
                                      title={cloudflareCanSwitchOff && locked
                                        ? 'Proxy access stops immediately. Retry config cleanup when the agent is available.' : why ?? limitTitle}
                                      ariaLabel={`${p.label ?? p.id} delivered to ${name}`}
                                      onChange={() => handleToggle(p, a.agentId, name, false)}
                                    />
                                  </>
                                ) : exists ? (
                                  <Button variant='danger' size='sm' loading={busy === `off:${k}`} disabled={disabled || locked}
                                    title={why ?? limitTitle}
                                    onClick={() => handleToggle(p, a.agentId, name, false)}>
                                    {busy === `off:${k}` ? 'Switching off…' : 'Switch off'}
                                  </Button>
                                ) : !inventoryLoaded ? null : (
                                  <Button variant='secondary' size='sm' loading={busy === `forget:${k}`} disabled={disabled} title={limitTitle}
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
                                  {a.pendingRemoval && (isCloudflare ? 'Config cleanup failed. ' : 'Removal failed — the token may still be on this agent. ')}{a.lastError}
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
                  disabled={!!pageBusy}
                  onClick={() => { if (canOpenPageAction()) setConfigureProviderId(provider.id); }}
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
        busy={pageBusy}
        claimBusy={claimBusy}
        releaseBusy={releaseBusy}
        onClose={() => setConfigureProviderId(null)}
        onSaved={async () => { await refreshAfterChange(); setConfigureProviderId(null); showToast('Credential saved'); }}
      />

      {/* Edit Modal */}
      {editProfile && (
        <AddEditModal
          open
          providers={providers}
          editProfile={editProfile}
          busy={pageBusy}
          claimBusy={claimBusy}
          releaseBusy={releaseBusy}
          onClose={() => setEditProfile(null)}
          onSaved={async (failed, githubTokenRemains) => {
            await refreshAfterChange();
            setEditProfile(null);
            if (githubTokenRemains?.length) {
              setGithubTokenEntries((entries) => mergeGithubTokenEntries(entries, githubTokenRemains, editProfile.id));
            }
            showToast(failed?.length ? `Credential updated, but not delivered to: ${failed.map((c) => agentInfo[c]?.displayName ?? c).join(', ')}` : 'Credential updated');
          }}
        />
      )}

      <GithubTokenNotice
        entries={githubTokenEntries}
        agents={agentInfo}
        onClear={() => setGithubTokenEntries([])}
        onComplete={(completed) => setGithubTokenEntries((entries) => entries.filter((entry) => !completed.includes(entry)))}
      />

      {/* Delete Confirm Modal */}
      <Modal open={!!deleteId} onClose={() => { if (!pageBusy) setDeleteId(null); }} title="Delete Credential" maxWidth={440}>
        <p style={{ fontSize: 13, color: 'var(--text)', marginBottom: 20 }}>
          {profiles.find((p) => p.id === deleteId)?.providerId === CLOUDFLARE_PROVIDER_ID
            ? `Rev4a revokes its access to Cloudflare and switches Cloudflare off on ${assignments.filter((a) => a.profileId === deleteId && (a.enabled || a.pendingRemoval)).length} agents.`
            : 'This will permanently delete the credential and its secret. This cannot be undone.'}
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button type="button" variant="secondary" size="sm" disabled={!!pageBusy} onClick={() => setDeleteId(null)}>Cancel</Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={busy === `delete:${deleteId}`}
            disabled={!!pageBusy || !deletingProfile || !canDelete(deletingProfile)}
            onClick={() => { if (deleteId) void handleDelete(deleteId); }}
          >
            {busy === `delete:${deleteId}` ? 'Deleting…' : 'Delete'}
          </Button>
        </div>
      </Modal>

    </Page>
  );
}

interface AddEditModalProps {
  open: boolean;
  providers: CredentialProviderDef[];
  initialProviderId?: string;
  editProfile?: CredentialProfile | null;
  busy: string | null;
  claimBusy: (key: string) => boolean;
  releaseBusy: () => void;
  onClose: () => void;
  /** May be async: the modal keeps its Save button spinning until it settles,
   *  so the dialog closes once the new data is on screen, not before. */
  onSaved: (redeliveryFailed?: string[], githubTokenRemains?: string[]) => void | Promise<void>;
}

function AddEditModal({ open, providers, initialProviderId, editProfile, busy, claimBusy, releaseBusy, onClose, onSaved }: AddEditModalProps) {
  const isEdit = !!editProfile;
  const [label, setLabel] = useState(editProfile?.label ?? '');
  const [fields, setFields] = useState<FieldValues>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providerId = editProfile?.providerId ?? initialProviderId ?? providers[0]?.id ?? '';
  const provider = providers.find((p) => p.id === providerId);

  useEffect(() => {
    if (open) {
      setLabel(editProfile?.label ?? '');
      setFields({});
      setError(null);
    }
  }, [open, editProfile]);

  const setField = (key: string, value: string) => setFields((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    if (!provider) return;
    if (!label.trim()) { setError('Label is required'); return; }
    const credential = provider.authType === 'oauth-mcp' ? {} : { secret: fields };
    if (!isEdit) {
      const missingField = provider.fields.find((f) => !fields[f.key]?.trim());
      if (missingField) { setError(`${missingField.label} is required`); return; }
    }

    if (!claimBusy(isEdit ? `edit:${editProfile.id}` : `add:${providerId}`)) return;
    setSaving(true);
    setError(null);
    let failedAgents: string[] | undefined;
    let githubTokenRemains: string[] | undefined;
    try {
      if (isEdit && editProfile) {
        const res = await fetch(`/api/credentials/${editProfile.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim(), ...credential }),
        });
        const json = await readMutation<{ redeliveryFailed?: string[]; githubTokenRemains?: string[] }>(res);
        failedAgents = json.redeliveryFailed;
        githubTokenRemains = json.githubTokenRemains;
      } else {
        const res = await fetch('/api/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, label: label.trim(), ...credential }),
        });
        await readMutation<{ id?: string }>(res);
      }
      await onSaved(failedAgents, githubTokenRemains);
    } catch (e: unknown) {
      setError((e as Error).message);
    } finally {
      releaseBusy();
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
          <Button type="button" variant="primary" size="sm" loading={saving} disabled={!!busy} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : (isEdit ? 'Save Changes' : 'Save')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
