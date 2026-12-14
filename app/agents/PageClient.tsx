'use client';

import { Activity, useEffect, useLayoutEffect, useState, useMemo, useCallback, useRef, type ComponentProps } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { SkeletonLines } from '../components/Skeleton';
import { Accordion, Button, AgentCard, AgentStartDialog, Badge, ConfirmModal, FilterBar, Input, ListItemSeparator, Pill, Select, Surface, Tabs, type AgentStartPrompt, type Tone } from '../components/ui';
import { showToast } from '../components/ui/Toast';
import PasswordInput from '../components/PasswordInput';
import ImageDownloadBanner, { useImageReady } from './ImageDownloadBanner';
import ChannelManager from './ChannelManager';
import ModelSection from './ModelSection';
import ModelSetupModal from './ModelSetupModal';
import AgentOverview, { AgentModelSummary, cardModelHealth, type AgentModelSummaryRow } from './AgentOverview';
import CostSection from './CostSection';
import { AgentSpendAlerts } from '../system/AgentSpendAlerts';
import ResourceSection from './ResourceSection';
import PackagesSection from './PackagesSection';
import CredentialsSection from './CredentialsSection';
import PortsSection from './PortsSection';
import BrowserAccessSection, { Elapsed, OpenControlUiButton, type GatewayState } from './BrowserAccessSection';
import UpdateSection from './UpdateSection';
import { useAgentsLive } from './useAgentsLive';
import { formatAgentsLiveTitle, formatRunningSessions, formatSpendToday, isSpendFromToday, LIVE_SNAPSHOT_FRESH_MS, spendTodayFor } from '@/lib/agent-live';
import { validatePortInput, type PortBindings } from '@/lib/agent-ports';
import { agentPortsLabel, requestAgentLifecycle } from '@/lib/agent-start';
import { backupArchiveDetails, formatBackupSize, type BackupArchiveDetails } from '@/lib/backups-names';
import { needsModelSetup } from '@/lib/agent-model-setup';
import {
  emptyListMessage, matchesSearch, needsAttention, parseAgentFilter, parseAgentSort, sortAgents,
  type AgentFilter, type AgentSort,
} from '@/lib/agent-list-order';
import { AGENT_PANEL_TABS, agentPanelUrl, hasLegacyModelLink, parseAgentPanelTab, visitAgentPanelTab, type AgentPanelTab } from '@/lib/agent-panel-tabs';
import { modelLabel } from '@/lib/model-label';
import type { AgentListPrefs } from '@/lib/rev4a-settings';
import { GATEWAY_POLL_STUCK_MS, skipGatewayTick } from '@/lib/gateway-state';
import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import {
  InfoIcon, BracesIcon, KeyIcon, TrashIcon, TerminalIcon,
  LinkIcon, ArchiveIcon, RotateIcon, PackageIcon,
} from '../components/Icons';

/** Section header with an identifying icon. `danger` switches to the red palette. */
function SectionHeader({ icon, label, danger = false }: { icon: React.ReactNode; label: string; danger?: boolean }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 7,
      padding: '8px 14px',
      borderBottom: `1px solid ${danger ? 'rgba(239,68,68,0.15)' : 'var(--border)'}`,
      color: danger ? '#ef4444' : 'var(--violet)',
      fontSize: 10, letterSpacing: '0.08em',
    }}>
      <span style={{ display: 'inline-flex', flexShrink: 0 }}>{icon}</span>
      {label}
    </div>
  );
}

interface Agent {
  id: string;
  agentId: string;
  name: string;
  displayName?: string;
  image: string;
  imageTag: string;
  template: string | null;
  status: string;
  state: string;
  ports: string;
  ip: string | null;
  created: string | null;
  env: string[];
  controlPort: string | null;
  /** Host address the Control UI port is published on; null/0.0.0.0 = every interface. Never a token. */
  controlUiHostIp?: string | null;
  publicUrl?: string | null;
  domainConfigured?: boolean;
  portBindings?: PortBindings;
  portsDiffer?: boolean;
  /** OpenClaw version the agent runs; null when it cannot be read (stopped agent on an unlabelled image). */
  openclawVersion?: string | null;
  /** A newer supported OpenClaw version is downloaded. */
  updateAvailable?: boolean;
  /** Its OpenClaw is older than every version this Rev4a supports. */
  versionRetired?: boolean;
  /** The build this release pins for the agent's version is downloaded and the agent runs another image. */
  newBuildAvailable?: boolean;
}

/**
 * The floating Wizard and Pulse buttons are `position: fixed` over the bottom of the content
 * (44 px high, up to ~44 px above its end): the scroll regions end with this much padding so the
 * last content scrolls clear of them.
 */
const FLOATING_CLEARANCE = 64;

const AGENT_FILTER_KEY = 'rev4a.agents.filter';
const AGENT_FILTERS: { value: AgentFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'running', label: 'Running' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'attention', label: 'Needs attention' },
];
const AGENT_SORTS = [
  { value: 'name', label: 'Name' },
  { value: 'status', label: 'Status' },
];

type AgentListChange = { sort: AgentSort } | { agentId: string; pinned: boolean };

function fmtCreated(created: string | null): string {
  if (!created) return '-';
  const ms = Date.now() - new Date(created).getTime();
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h > 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function NoProviderBanner() {
  return (
    <Surface as="aside" compact>
      No API keys yet — agents can use your ChatGPT or Claude subscription, or add a key in the{' '}
      <a href="/gateway" className="ui-link">Gateway</a>.
    </Surface>
  );
}

function ConnectSubscriptionButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="primary" size="sm" onClick={(event) => {
      event.stopPropagation();
      onClick();
    }}>
      Connect subscription
    </Button>
  );
}

function clearSetupParam() {
  const url = new URL(window.location.href);
  url.searchParams.delete('setup');
  window.history.replaceState(null, '', url);
}

function replaceAgentPanelUrl(agentId: string | null, tab: AgentPanelTab | null) {
  const href = agentPanelUrl(window.location.href, agentId, tab);
  window.history.replaceState(null, '', href);
}

/**
 * The image as the card shows it. An agent whose image lost its tag reports a bare digest
 * (`sha256:<64 hex>`): show the OpenClaw version when known, else the first 12 hex digits.
 */
function imageLabel(agent: Agent): string {
  const image = agent.image || '';
  if (/^sha256:/i.test(image)) {
    if (agent.openclawVersion) return `OpenClaw ${agent.openclawVersion}`;
    return `sha256:${image.slice('sha256:'.length, 'sha256:'.length + 12)}`;
  }
  return image.includes('/') ? image.split('/').pop() ?? image : image;
}

/**
 * Publish mappings as the card shows them: consecutive host and container ports (same protocol)
 * become one range, `3710–3715 → 3000–3005`; mappings that do not continue a run stay listed.
 */
function compactPorts(ports: string): string {
  const parsed = (ports || '').split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = /^(\d+):(\d+)(\/\w+)?$/.exec(p);
    return m ? { raw: p, host: +m[1], cont: +m[2], proto: m[3] ?? '' } : { raw: p, host: NaN, cont: NaN, proto: '' };
  });
  // Numeric order by host port; the sort is stable, and unparseable entries keep their order, after the others.
  parsed.sort((x, y) => {
    if (Number.isNaN(x.host) || Number.isNaN(y.host)) return Number.isNaN(x.host) === Number.isNaN(y.host) ? 0 : Number.isNaN(x.host) ? 1 : -1;
    return x.host - y.host || x.cont - y.cont;
  });
  const out: string[] = [];
  let i = 0;
  while (i < parsed.length) {
    const a = parsed[i];
    if (Number.isNaN(a.host)) { out.push(a.raw); i++; continue; }
    let j = i;
    while (j + 1 < parsed.length && parsed[j + 1].host === parsed[j].host + 1 && parsed[j + 1].cont === parsed[j].cont + 1 && parsed[j + 1].proto === a.proto) j++;
    const b = parsed[j];
    out.push(j === i ? `${a.host} → ${a.cont}${a.proto}` : `${a.host}–${b.host} → ${a.cont}–${b.cont}${a.proto}`);
    i = j + 1;
  }
  return out.join(', ');
}

/** One agent's Gateway state from `/api/agents/gateway`. */
type GatewayInfo = { state: GatewayState; startedAtMs: number | null; blocksOpen?: boolean };

type AgentActivity = {
  kind: 'backup' | 'restore' | 'recreate' | 'update' | 'edit';
  file?: string | null;
  version?: string | null;
  percent?: number | null;
};

/** Shared agent list-item used in both mobile and desktop views. */
function AgentListItem({
  agent,
  live,
  loading,
  pinned,
  pinSaving,
  pinDisabled,
  pinError,
  onPinToggle,
  selected,
  channelSummary,
  modelSummary,
  deviceSummary,
  backupSummary,
  gatewaySummary,
  busy,
  onClick,
  onLifecycle,
  onSetupModel,
}: {
  agent: Agent;
  live: ComponentProps<typeof AgentCard>['live'];
  loading: boolean;
  pinned: boolean;
  pinSaving: boolean;
  pinDisabled: boolean;
  /** The last pin change of this agent failed. */
  pinError: boolean;
  onPinToggle: () => void;
  selected?: boolean;
  channelSummary: Record<string, { telegram: boolean }>;
  modelSummary: Record<string, AgentModelSummaryRow>;
  /** Browsers waiting for approval, per agent. */
  deviceSummary: Record<string, { pending: number }>;
  /** Gateway readiness, per agent (STARTING / NOT READY chip, Open button). */
  gatewaySummary: Record<string, GatewayInfo>;
  /** Cold backup currently running, per agent (chip on the card). */
  /** The long operation in progress, per agent (chip on the card). */
  backupSummary: Record<string, AgentActivity>;
  /** Any long operation running on this agent: the lifecycle toggle is disabled. */
  busy?: boolean;
  onClick: () => void;
  onLifecycle: () => void;
  onSetupModel: () => void;
}) {
  const row = modelSummary[agent.agentId];
  const modelMissing = needsModelSetup(row);
  const pending = deviceSummary[agent.agentId]?.pending ?? 0;
  const b = backupSummary[agent.agentId];
  const activity = !b ? null
    : b.kind === 'backup' ? (b.percent !== null && b.percent !== undefined ? `BACKUP ${b.percent}%` : 'BACKUP…')
    : b.kind === 'restore' ? 'RESTORING'
    : b.kind === 'recreate' ? 'RECREATING'
    : b.kind === 'edit' ? 'EDITING'
    : 'UPDATING';
  const gw = agent.state === 'running' ? gatewaySummary[agent.agentId] : undefined;
  const hasChips = agent.portsDiffer || !!b || gw?.state === 'starting' || gw?.state === 'not_ready' || channelSummary[agent.agentId]?.telegram || pending > 0 || agent.updateAvailable || agent.newBuildAvailable;
  const chips = hasChips || pinError ? (
    <>
      {pinError && <Badge tone="danger"><span style={{ fontSize: 8, padding: '1px 6px' }}>PIN NOT SAVED</span></Badge>}
      {agent.portsDiffer && <Pill tone="warning" title="Recreate to apply the Remote access setting">Ports: {agentPortsLabel(agent.controlUiHostIp)}</Pill>}
      {activity && <Badge tone="neutral"><span style={{ fontSize: 8, padding: '1px 6px' }}>{activity}</span></Badge>}
      {gw?.state === 'starting' && (
        <Badge tone="neutral"><span style={{ fontSize: 8, padding: '1px 6px' }}>STARTING <Elapsed startedAtMs={gw.startedAtMs} /></span></Badge>
      )}
      {gw?.state === 'not_ready' && (
        <Badge tone="danger"><span style={{ fontSize: 8, padding: '1px 6px' }}>NOT READY</span></Badge>
      )}
      {channelSummary[agent.agentId]?.telegram && (
        <Badge tone="success"><span style={{ fontSize: 8, padding: '1px 6px' }}>TG</span></Badge>
      )}
      {pending > 0 && (
        <Badge tone="warning">
          <span style={{ fontSize: 8, padding: '1px 6px' }}>{pending === 1 ? 'BROWSER WAITING' : `${pending} BROWSERS WAITING`}</span>
        </Badge>
      )}
      {(agent.updateAvailable || agent.newBuildAvailable) && (
        <Badge tone="warning"><span style={{ fontSize: 8, padding: '1px 6px' }}>{agent.updateAvailable ? 'UPDATE AVAILABLE' : 'NEW BUILD'}</span></Badge>
      )}
    </>
  ) : null;

  return (
    <AgentCard
      name={agent.displayName || agent.name}
      pinned={pinned}
      onPinToggle={onPinToggle}
      pinSaving={pinSaving}
      pinDisabled={pinDisabled}
      template={agent.template}
      running={agent.state === 'running'}
      toggling={loading}
      toggleDisabled={agent.state === 'unknown' || !!busy}
      onToggle={() => { void onLifecycle(); }}
      action={modelMissing ? <ConnectSubscriptionButton onClick={onSetupModel} />
        : agent.state === 'running' && agent.controlPort ? <OpenControlUiButton agentId={agent.agentId} hostIp={agent.controlUiHostIp} publicUrl={agent.domainConfigured === false ? undefined : agent.publicUrl} stopPropagation gateway={gw?.state} blocksOpen={gw?.blocksOpen} /> : undefined}
      meta={[
        imageLabel(agent),
        compactPorts(agent.ports),
      ]}
      live={live}
      model={modelMissing || row?.primary ? <AgentModelSummary row={row} /> : null}
      chips={chips}
      selected={selected}
      onSelect={onClick}
    />
  );
}

export default function AgentsPageClient() {
  const router = useRouter();
  const live = useAgentsLive();
  const liveTitle = live ? formatAgentsLiveTitle(live.snapshot, live.nowMs) : undefined;
  const liveStale = live ? live.nowMs - live.snapshot.asOf > LIVE_SNAPSHOT_FRESH_MS : false;
  const liveCosts = live && isSpendFromToday(live.snapshot, live.nowMs) ? live.snapshot.costs : null;
  // "+ New" navigates with router.push, which prefetches nothing: warm the route up front,
  // so the click shows Create Agent (or its loading frame) at once.
  useEffect(() => { router.prefetch('/agents/create'); }, [router]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<AgentFilter>('all');
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [sort, setSort] = useState<AgentSort>('name');
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [prefsReady, setPrefsReady] = useState(false);
  const [savingListChange, setSavingListChange] = useState<AgentListChange | null>(null);
  const prefsSaveRef = useRef<AbortController | null>(null);
  const [sortError, setSortError] = useState('');
  // Kept apart from sortError: a failed first load is not a failed sort save, and any later
  // successful save proves the server answers again.
  const [prefsLoadError, setPrefsLoadError] = useState('');
  const [pinErrorId, setPinErrorId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelTab, setPanelTab] = useState<AgentPanelTab>('overview');
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const [setupAgentId, setSetupAgentId] = useState<string | null>(null);
  const [scrollModelFor, setScrollModelFor] = useState<string | null>(null);
  const [modelRevisions, setModelRevisions] = useState<Record<string, number>>({});
  const [isMobile, setIsMobile] = useState(false);
  const [showList, setShowList] = useState(true);
  const [chSummary, setChSummary] = useState<Record<string, { telegram: boolean }>>({});
  const [mdSummary, setMdSummary] = useState<Record<string, AgentModelSummaryRow>>({});
  const [modelSummaryLoaded, setModelSummaryLoaded] = useState(false);
  const [dvSummary, setDvSummary] = useState<Record<string, { pending: number }>>({});
  const [bkSummary, setBkSummary] = useState<Record<string, AgentActivity>>({});
  const [gwSummary, setGwSummary] = useState<Record<string, GatewayInfo>>({});
  // Which "Needs attention" inputs have answered at least once: until all three have, an empty
  // attention list means "still checking", never "nothing needs attention".
  const [attentionChecked, setAttentionChecked] = useState({ model: false, devices: false, gateway: false });
  const markChecked = useCallback((key: 'model' | 'devices' | 'gateway') => {
    setAttentionChecked((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);
  /** Poll the Gateway state every 3 s until this time (an agent was just started here). */
  const [gwBoostUntil, setGwBoostUntil] = useState(0);
  const gwAbortRef = useRef<AbortController | null>(null);
  /** Consecutive failed Gateway fetches: three clear the stored states, so a stale lock cannot linger. */
  const gwFailures = useRef(0);
  /** When the Gateway request in flight started (null: none): interval ticks skip instead of aborting it. */
  const gwInFlight = useRef<number | null>(null);
  const imageReady = useImageReady();
  // Unknown status keeps the banner hidden while the agent list loads independently.
  const [providersConfigured, setProvidersConfigured] = useState<boolean | null>(null);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [gatewayToken, setGatewayToken] = useState('');
  const [tokenLoading, setTokenLoading] = useState(true);
  const [tokenSaving, setTokenSaving] = useState(false);
  const [tokenStatus, setTokenStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [lifecycleLoading, setLifecycleLoading] = useState<string | null>(null);
  const lifecycleBusyRef = useRef(false);
  const lifecycleAbortRef = useRef<AbortController | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const listLoads = useRef(0);
  const chSummaryAbortRef = useRef<AbortController | null>(null);
  const mdSummaryAbortRef = useRef<AbortController | null>(null);
  const dvSummaryAbortRef = useRef<AbortController | null>(null);
  const bkSummaryAbortRef = useRef<AbortController | null>(null);
  const [startPrompt, setStartPrompt] = useState<AgentStartPrompt | null>(null);
  const [lifecycleError, setLifecycleError] = useState('');
  const abortSummaries = useCallback(() => {
    chSummaryAbortRef.current?.abort();
    mdSummaryAbortRef.current?.abort();
    dvSummaryAbortRef.current?.abort();
    bkSummaryAbortRef.current?.abort();
  }, []);
  useEffect(() => () => {
    lifecycleAbortRef.current?.abort();
    listAbortRef.current?.abort();
    abortSummaries();
  }, [abortSummaries]);
  const skipNextPoll = useRef(false);

  const refreshChannelSummary = useCallback(async () => {
    chSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    chSummaryAbortRef.current = controller;
    try {
      const res = await fetch('/api/agents/channels-summary', { signal: controller.signal });
      if (!res.ok) return;
      const payload = await res.json();
      if (!controller.signal.aborted) setChSummary(payload);
    } catch { /* badges are optional */ }
  }, []);

  /**
   * Refresh the per-agent model rows that feed the card chips.
   *
   * Shared by the 15s poll and by a save in the detail panel: without the second
   * caller the chip kept showing the previous model until the next poll, which
   * reads as "the save did not work".
   *
   * A save can overlap the poll. Cancel the earlier read so it cannot restore stale chips.
   */
  const refreshModelSummary = useCallback(async () => {
    mdSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    mdSummaryAbortRef.current = controller;
    try {
      const res = await fetch('/api/agents/models-summary', { signal: controller.signal });
      if (!res.ok) return;
      const payload = await res.json();
      if (controller.signal.aborted) return;
      const byId: Record<string, AgentModelSummaryRow> = {};
      for (const row of payload.agents ?? []) byId[row.agentId] = row;
      setMdSummary(byId);
      markChecked('model');
    } catch { /* badges are optional */ }
    finally {
      if (!controller.signal.aborted) setModelSummaryLoaded(true);
    }
  }, [markChecked]);

  /**
   * Refresh the "browser waiting" badges. Shared by the poll and by an approve,
   * reject or revoke in the detail panel. Cancel superseded reads.
   */
  const refreshDeviceSummary = useCallback(async () => {
    dvSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    dvSummaryAbortRef.current = controller;
    try {
      const res = await fetch('/api/agents/devices-summary', { signal: controller.signal });
      if (!res.ok) return;
      const payload = await res.json();
      if (controller.signal.aborted) return;
      // A row whose read failed carries `error: true` and no count: keep the previous
      // value instead of writing zero, which would hide a request that is really waiting.
      setDvSummary((prev) => {
        const next: Record<string, { pending: number }> = {};
        for (const row of payload.agents ?? []) {
          if (row.error === true) {
            if (prev[row.agentId]) next[row.agentId] = prev[row.agentId];
            continue;
          }
          next[row.agentId] = { pending: row.pending ?? 0 };
        }
        return next;
      });
      markChecked('devices');
    } catch { /* badges are optional */ }
  }, [markChecked]);

  /**
   * Refresh the activity chips (`BACKUP nn%`, `RESTORING`, `RECREATING`, `EDITING`, `UPDATING`)
   * from `/api/agents/activity-summary`. Cancel superseded reads.
   */
  const refreshBackupSummary = useCallback(async () => {
    bkSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    bkSummaryAbortRef.current = controller;
    try {
      const res = await fetch('/api/agents/activity-summary', { signal: controller.signal });
      if (!res.ok) return;
      const payload = await res.json();
      if (controller.signal.aborted) return;
      const byId: Record<string, AgentActivity> = {};
      for (const row of payload.agents ?? []) byId[row.agentId] = row;
      setBkSummary(byId);
    } catch { /* badges are optional */ }
  }, []);

  /**
   * A long job just started from the detail panel. Shows its chip at once instead of
   * waiting for the next list poll, then lets `refreshBackupSummary()` confirm it.
   */
  const notifyActivity = useCallback((agentId: string, kind: AgentActivity['kind']) => {
    setBkSummary((prev) => ({ ...prev, [agentId]: { kind } }));
    setGwBoostUntil(Date.now() + 20000);
    void refreshBackupSummary();
  }, [refreshBackupSummary]);

  // While any backup runs the chips follow the live percent at 2s; when none
  // runs the dedicated timer stops and the summary only rides the 15s poll.
  const anyBackupRunning = Object.keys(bkSummary).length > 0;
  useEffect(() => {
    if (!anyBackupRunning) return;
    const i = setInterval(() => { void refreshBackupSummary(); }, 2000);
    return () => clearInterval(i);
  }, [anyBackupRunning, refreshBackupSummary]);
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  useEffect(() => {
    try { setFilter(parseAgentFilter(window.localStorage.getItem(AGENT_FILTER_KEY))); }
    catch { /* The filter still works when storage is unavailable. */ }
  }, []);

  function changeFilter(next: AgentFilter) {
    setFilter(next);
    try { window.localStorage.setItem(AGENT_FILTER_KEY, next); }
    catch { /* The current filter still applies. */ }
  }

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch('/api/settings/agent-list', { signal: controller.signal });
        if (!res.ok) throw new Error('load failed');
        const prefs: AgentListPrefs = await res.json();
        if (controller.signal.aborted) return;
        setSort(prefs.sort);
        setPinnedIds(prefs.pinned);
      } catch {
        // The list renders with the defaults; say so, or a saved order and pins would silently look lost.
        if (!controller.signal.aborted) setPrefsLoadError('Could not load the saved order and pins.');
      } finally {
        if (!controller.signal.aborted) setPrefsReady(true);
      }
    })();
    return () => {
      controller.abort();
      prefsSaveRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing
        || event.altKey || event.ctrlKey || event.metaKey) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && (focused.matches('input, textarea, select') || focused.isContentEditable)) return;
      if (document.querySelector('.ui-modal-overlay, [aria-modal="true"], dialog[open]')) return;
      // Only where the list is on screen: on the mobile detail view `/` does nothing.
      if (searchRef.current) {
        event.preventDefault();
        searchRef.current.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  async function saveListChange(change: AgentListChange) {
    if (!prefsReady || prefsSaveRef.current) return;
    const controller = new AbortController();
    prefsSaveRef.current = controller;
    setSavingListChange(change);
    if ('sort' in change) {
      setSort(change.sort);
      setSortError('');
    } else {
      setPinErrorId(null);
    }
    try {
      const res = await fetch('/api/settings/agent-list', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('Save failed');
      const prefs: AgentListPrefs = await res.json();
      if (!controller.signal.aborted) {
        setPinnedIds(prefs.pinned);
        setPrefsLoadError('');
        // Keep a locally chosen order after a failed sort save, even when a pin saves later.
        if ('sort' in change || !sortError) setSort(prefs.sort);
      }
    } catch {
      if (!controller.signal.aborted) {
        if ('sort' in change) setSortError('Could not save sort order.');
        else setPinErrorId(change.agentId);
      }
    } finally {
      prefsSaveRef.current = null;
      if (!controller.signal.aborted) setSavingListChange(null);
    }
  }

  /**
   * Gateway readiness per agent. Decorates the cards and the Open buttons, so a failure
   * leaves the last answer in place and never blocks anything. An explicit call aborts the
   * one still in flight; an interval tick (`fromTimer`) skips instead, so a slow probe is
   * never aborted every tick and its answer can arrive. A request older than 20 s counts as stuck:
   * it is aborted and counted as a failure, so three of them clear the states and Open is enabled.
   */
  const refreshGateway = useCallback(async (fromTimer = false) => {
    if (fromTimer && skipGatewayTick(gwInFlight.current, Date.now())) return;
    const since = gwInFlight.current;
    if (since !== null && Date.now() - since >= GATEWAY_POLL_STUCK_MS
      && ++gwFailures.current >= 3) setGwSummary((prev) => (Object.keys(prev).length ? {} : prev));
    gwAbortRef.current?.abort();
    const controller = new AbortController();
    gwAbortRef.current = controller;
    gwInFlight.current = Date.now();
    try {
      const res = await fetch('/api/agents/gateway', { signal: controller.signal });
      if (!res.ok) throw new Error(`Error ${res.status}`);
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!data || typeof data.agents !== 'object' || !data.agents) throw new Error('Invalid response');
      gwFailures.current = 0;
      setGwSummary(data.agents);
      markChecked('gateway');
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
      if (++gwFailures.current >= 3) setGwSummary((prev) => (Object.keys(prev).length ? {} : prev));
    } finally {
      // Only the newest request owns the flag: an aborted older one must not clear it.
      if (gwAbortRef.current === controller) gwInFlight.current = null;
    }
  }, [markChecked]);

  /** An agent was just (re)started from this page: poll fast for a while and look at once. */
  const boostGateway = useCallback(() => {
    setGwBoostUntil(Date.now() + 20000);
    void refreshGateway();
  }, [refreshGateway, refreshModelSummary, refreshDeviceSummary, refreshBackupSummary]);

  const anyGatewayStarting = Object.values(gwSummary).some((g) => g.state === 'starting');
  const gwFast = anyGatewayStarting || gwBoostUntil > 0;
  // The gateway reader owns its in-flight deadline so a stuck probe can be replaced.
  useVisiblePolling(() => { void refreshGateway(true); }, gwFast ? 3000 : 30000);
  useEffect(() => () => gwAbortRef.current?.abort(), []);
  useEffect(() => {
    if (gwBoostUntil === 0) return;
    const t = setTimeout(() => setGwBoostUntil(0), Math.max(0, gwBoostUntil - Date.now()));
    return () => clearTimeout(t);
  }, [gwBoostUntil]);

  const load = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    try {
      const res = await fetch('/api/agents', { signal: controller.signal });
      if (!res.ok) throw new Error(`Error ${res.status}`);
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!Array.isArray(data)) throw new Error('Invalid response');
      listLoads.current += 1;
      setAgents(data);
      setError('');

      // Optional badges refresh independently of the list and of one another.
      setLoading(false);
      if (document.hidden) return;
      // Like a tick: the 15 s list poll must not abort a slow Gateway request that is still young.
      void refreshGateway(true);
      void refreshChannelSummary();
      void refreshModelSummary();
      void refreshDeviceSummary();
      void refreshBackupSummary();
    } catch (e: any) {
      if (controller.signal.aborted || e?.name === 'AbortError') return;
      setError(e.message || 'Loading error');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [refreshBackupSummary, refreshChannelSummary, refreshDeviceSummary, refreshGateway, refreshModelSummary]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (!document.hidden) return;
      skipNextPoll.current = false;
      listAbortRef.current?.abort();
      abortSummaries();
      gwAbortRef.current?.abort();
      gwInFlight.current = null;
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [abortSummaries]);
  useVisiblePolling(() => {
    if (skipNextPoll.current) {
      skipNextPoll.current = false;
      return;
    }
    return load();
  }, 15_000);

  // Check if any upstream provider is configured in the Gateway.
  useEffect(() => {
    const controller = new AbortController();
    // summary=1: skips the live-pricing round trip we don't need here.
    fetch('/api/gateway/provider?summary=1', { signal: controller.signal })
      .then((r) => r.ok ? r.json() : null)
      .then((d: { providers?: Array<{ provider: string; configured: boolean }> } | null) => {
        if (!controller.signal.aborted && Array.isArray(d?.providers)) {
          setProvidersConfigured(d.providers.some((p) => p.configured && p.provider !== 'rev4a'));
        }
      })
      .catch(() => { /* the banner is optional */ });
    return () => controller.abort();
  }, []);

  // Load gateway token
  const loadToken = useCallback(async () => {
    try {
      const res = await fetch('/api/agents/token');
      if (!res.ok) throw new Error(`Error ${res.status}`);
      const data = await res.json();
      setGatewayToken(typeof data.token === 'string' ? data.token : '');
    } catch {
      // token not available
    } finally {
      setTokenLoading(false);
    }
  }, []);

  useEffect(() => { loadToken(); }, [loadToken]);

  // Auto-clear token status after 4 seconds
  // A warning (agents left on the old token) stays until the next save.
  useEffect(() => {
    if (!tokenStatus || tokenStatus.type !== 'success') return;
    const t = setTimeout(() => setTokenStatus(null), 4000);
    return () => clearTimeout(t);
  }, [tokenStatus]);

  const handleLifecycle = useCallback(async (agent: Agent) => {
    if (lifecycleBusyRef.current || startPrompt) return;
    lifecycleBusyRef.current = true;
    const action = agent.state === 'running' ? 'stop' : 'start';
    setLifecycleLoading(agent.agentId);
    setLifecycleError('');
    lifecycleAbortRef.current?.abort();
    const controller = new AbortController();
    lifecycleAbortRef.current = controller;
    try {
      const result = await requestAgentLifecycle(agent.agentId, action, controller.signal);
      if (controller.signal.aborted) return;
      if (result.kind === 'ports_differ') {
        setStartPrompt({ agentId: agent.agentId, name: agent.displayName || agent.name, hostIp: agent.controlUiHostIp, setting: result.setting });
        return;
      }
      // Refresh agent list to pick up new state; skip the next polling cycle
      skipNextPoll.current = true;
      if (action === 'start') boostGateway();
      void load();
    } catch (e: unknown) {
      if (!controller.signal.aborted && (e as Error).name !== 'AbortError') setLifecycleError((e as Error).message);
    } finally {
      lifecycleBusyRef.current = false;
      setLifecycleLoading(null);
    }
  }, [load, boostGateway, startPrompt]);

  const lifecycleFeedback = <>
    {lifecycleError && <p role="alert">{lifecycleError}</p>}
    {startPrompt && <AgentStartDialog key={startPrompt.agentId} prompt={startPrompt}
      onClose={() => setStartPrompt(null)} onStarted={() => { boostGateway(); void refreshBackupSummary(); }}
      onComplete={() => { setStartPrompt(null); boostGateway(); void load(); }} />}
  </>;

  async function saveToken() {
    setTokenSaving(true);
    setTokenStatus(null);
    try {
      const res = await fetch('/api/agents/token', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: gatewayToken }),
      });
      const data = await res.json();
      // No per-agent outcome (Docker unreachable, bad payload): show the error alone.
      if (typeof data.containersUpdated !== 'number') throw new Error(data.error || 'Save failed');
      const parts = [`${data.containersUpdated} running agent(s) restarted`];
      if (data.stoppedUpdated) parts.push(`${data.stoppedUpdated} stopped agent(s) updated, applied at their next start`);
      if (data.skipped?.length) parts.push(`not updated (busy or paused, save again later): ${data.skipped.join(', ')}`);
      if (data.failed?.length) parts.push(`failed: ${data.failed.map((f: { container: string }) => f.container).join(', ')}`);
      const clean = data.success && !data.skipped?.length;
      setTokenStatus({ type: clean ? 'success' : 'error', message: `Saved: ${parts.join('; ')}.${clean ? '' : ' Agents not updated still accept the old token.'}` });
    } catch (e: any) {
      setTokenStatus({ type: 'error', message: e.message || 'Save failed' });
    } finally {
      setTokenSaving(false);
    }
  }

  const attentionAgents = useMemo(() => new Set(agents.filter((agent) => {
    const model = mdSummary[agent.agentId];
    return needsAttention({
      state: agent.state,
      modelMissing: needsModelSetup(model),
      modelHealth: cardModelHealth(model),
      gatewayState: gwSummary[agent.agentId]?.state,
      pendingBrowsers: dvSummary[agent.agentId]?.pending,
      portsDiffer: agent.portsDiffer,
      versionRetired: agent.versionRetired,
    });
  }).map((agent) => agent.agentId)), [agents, mdSummary, dvSummary, gwSummary]);

  const runningCount = agents.filter((agent) => agent.state === 'running').length;
  const filterCounts: Record<AgentFilter, number> = {
    all: agents.length,
    running: runningCount,
    stopped: agents.length - runningCount,
    attention: attentionAgents.size,
  };
  const { pinned, others } = useMemo(() => {
    const visible = agents.filter((agent) => {
      if (filter === 'running' && agent.state !== 'running') return false;
      if (filter === 'stopped' && agent.state === 'running') return false;
      if (filter === 'attention' && !attentionAgents.has(agent.agentId)) return false;
      const primary = mdSummary[agent.agentId]?.primary;
      return matchesSearch(agent, query, primary, primary ? modelLabel(primary) : undefined);
    });
    return sortAgents(visible, sort, pinnedIds);
  }, [agents, attentionAgents, filter, mdSummary, pinnedIds, query, sort]);

  // Derive the selected agent from the live list rather than holding a snapshot.
  // A snapshot goes stale on every 15s poll (status, ports, version) and
  // survives deletion; deriving means a rename shows up on the next load() and a
  // deleted agent can't leave a detail panel pointing at something that's gone.
  const selected = useMemo(
    () => (selectedId ? agents.find((a) => a.agentId === selectedId) ?? null : null),
    [agents, selectedId],
  );

  // The selection can vanish under us — deleted here, or from another tab/CLI
  // and picked up by the poll. Drop it so mobile falls back to the list instead
  // of rendering a dead detail view.
  useEffect(() => {
    if (selectedId && !agents.some((a) => a.agentId === selectedId)) {
      setSelectedId(null);
      setScrollModelFor(null);
      setShowList(true);
      replaceAgentPanelUrl(null, null);
    }
  }, [agents, selectedId]);

  // Deep link `/agents?agent=<id>` (the Subscriptions page uses it): select that agent once the
  // list has loaded, one time only, so the operator's own later choice is never overridden.
  const deepLinked = useRef(false);
  const setupDeepLink = useRef<string | null>(null);
  // Opened by the operator: a `?setup=1` link still waiting for its agent must not replace this dialog later.
  const openSetup = useCallback((agentId: string) => {
    if (setupDeepLink.current) {
      setupDeepLink.current = null;
      clearSetupParam();
    }
    setSetupAgentId(agentId);
  }, []);
  useEffect(() => {
    if (deepLinked.current) return;
    const url = new URL(window.location.href);
    const wanted = url.searchParams.get('agent');
    const hit = wanted ? agents.find((a) => a.agentId === wanted) : null;
    if (url.searchParams.get('setup') === '1') {
      setupDeepLink.current = wanted;
      if (!hit) {
        if (wanted && listLoads.current < 3) return;
        setupDeepLink.current = null;
        clearSetupParam();
      }
    } else if (agents.length === 0) {
      return;
    }
    deepLinked.current = true;
    if (hit) {
      // A remembered filter must not hide the row of the agent the link opens.
      setFilter('all');
      setSelectedId(hit.agentId);
      setShowList(false);
      const legacyModel = hasLegacyModelLink(url);
      const tab = legacyModel ? 'model' : parseAgentPanelTab(url.searchParams.get('tab'));
      setPanelTab(tab);
      if (legacyModel) setScrollModelFor(hit.agentId);
      else replaceAgentPanelUrl(hit.agentId, tab);
    }
  }, [agents]);

  useEffect(() => {
    const agentId = setupDeepLink.current;
    if (!agentId || selectedId !== agentId || !agents.some((agent) => agent.agentId === agentId)) return;
    const row = mdSummary[agentId];
    if (!row?.health || row.health === 'unknown') return;
    setupDeepLink.current = null;
    if (needsModelSetup(row)) setSetupAgentId(agentId);
    clearSetupParam();
  }, [agents, mdSummary, selectedId]);

  useEffect(() => {
    if (!scrollModelFor || scrollModelFor !== selectedId || panelTab !== 'model' || loading || error || (isMobile && showList)) return;
    const scrollRegion = detailScrollRef.current;
    const section = scrollRegion?.querySelector('#model-section');
    const header = scrollRegion?.querySelector('.agent-panel__header');
    if (!scrollRegion || !section || !header) return;
    // Position the existing anchor below the sticky header, without moving the shell or list.
    const offset = section.getBoundingClientRect().top - scrollRegion.getBoundingClientRect().top;
    scrollRegion.scrollTop += offset - header.getBoundingClientRect().height;
    setScrollModelFor(null);
    replaceAgentPanelUrl(scrollModelFor, 'model');
  }, [scrollModelFor, selectedId, panelTab, loading, error, isMobile, showList]);

  /** An agent was deleted: drop it optimistically, then reconcile with the server. */
  const handleAgentDeleted = useCallback((agentId: string) => {
    // The DELETE already succeeded server-side, so removing it here is safe and
    // spares the user the round trip — the API tears down container, volume and
    // backups before it answers, which takes seconds.
    setAgents((prev) => prev.filter((a) => a.agentId !== agentId));
    setPinnedIds((prev) => prev.filter((id) => id !== agentId));
    void load();
  }, [load]);

  function cancelSetupDeepLink() {
    if (!setupDeepLink.current) return;
    clearSetupParam();
    setupDeepLink.current = null;
    deepLinked.current = true;
  }

  function selectAgent(agent: Agent, tab = panelTab) {
    cancelSetupDeepLink();
    deepLinked.current = true;
    setScrollModelFor(null);
    if (detailScrollRef.current && (selectedId !== agent.agentId || panelTab !== tab)) detailScrollRef.current.scrollTop = 0;
    setSelectedId(agent.agentId);
    setPanelTab(tab);
    setShowList(false);
    replaceAgentPanelUrl(agent.agentId, tab);
  }

  function changePanelTab(tab: AgentPanelTab) {
    if (!selected || tab === panelTab) return;
    selectAgent(selected, tab);
  }

  function backToList() {
    cancelSetupDeepLink();
    setScrollModelFor(null);
    setSelectedId(null);
    setShowList(true);
    replaceAgentPanelUrl(null, null);
  }

  const setupAgent = agents.find((agent) => agent.agentId === setupAgentId);
  function modelSaved(agentId: string) {
    // The save confirms a primary exists. Catalogue health will come from the next read.
    setMdSummary((previous) => {
      const row = previous[agentId];
      return needsModelSetup(row) ? { ...previous, [agentId]: { ...row, health: 'unknown' } } : previous;
    });
    void refreshModelSummary();
  }

  function finishModelSetup(agentId: string) {
    setSetupAgentId(null);
    setModelRevisions((previous) => ({ ...previous, [agentId]: (previous[agentId] ?? 0) + 1 }));
  }

  const setupModal = setupAgent && (
    <ModelSetupModal
      key={setupAgent.agentId}
      agentId={setupAgent.agentId}
      agentName={setupAgent.displayName || setupAgent.name}
      onClose={() => setSetupAgentId(null)}
      onDone={() => {
        finishModelSetup(setupAgent.agentId);
        modelSaved(setupAgent.agentId);
      }}
      onChoose={() => {
        selectAgent(setupAgent, 'model');
        setScrollModelFor(setupAgent.agentId);
        finishModelSetup(setupAgent.agentId);
        void refreshModelSummary();
      }}
    />
  );
  // Keep panel state tied to the agent. Changing selection discards its pending
  // actions and dialogs. Setup only remounts the model picker after a sign-in or save.
  const pendingPin = savingListChange && 'agentId' in savingListChange ? savingListChange : null;
  const prefsDisabled = !prefsReady || savingListChange !== null;
  const detailPanel = selected && (
    <DetailPanel
      key={selected.agentId}
      agent={selected}
      tab={panelTab}
      onTabChange={changePanelTab}
      notices={isMobile && <>
        <ImageDownloadBanner />
        {providersConfigured === false && <NoProviderBanner />}
      </>}
      activity={bkSummary[selected.agentId]}
      gateway={gwSummary[selected.agentId]}
      modelSummary={mdSummary[selected.agentId]}
      modelSummaryLoaded={modelSummaryLoaded}
      attentionReady={attentionChecked.model && attentionChecked.devices && attentionChecked.gateway}
      pendingBrowsers={dvSummary[selected.agentId]?.pending ?? 0}
      modelRevision={modelRevisions[selected.agentId] ?? 0}
      onSetupModel={() => openSetup(selected.agentId)}
      onDeleted={handleAgentDeleted}
      onChanged={load}
      onModelSaved={() => modelSaved(selected.agentId)}
      onAccessChanged={refreshDeviceSummary}
      onActivity={notifyActivity}
      onRestarted={boostGateway}
    />
  );

  const listControls = (
    <div className="agents-list-controls">
      <FilterBar options={AGENT_FILTERS} active={filter} onChange={changeFilter} counts={filterCounts} />
      <div className="agents-list-controls__fields">
        <Input
          ref={searchRef}
          // type="text" on purpose: Safari clears type="search" on Escape through an event React never sees (see app/gateway/PageClient.tsx).
          type="text"
          placeholder="Search agents"
          aria-label="Search agents"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              setQuery('');
            }
          }}
        />
        <Select
          options={AGENT_SORTS}
          value={sort}
          aria-label="Sort agents"
          aria-busy={!!savingListChange && 'sort' in savingListChange}
          disabled={prefsDisabled}
          onChange={(event) => void saveListChange({ sort: parseAgentSort(event.target.value) })}
        />
      </div>
      {(sortError || prefsLoadError) && <div className="agents-list-error" role="alert">{sortError || prefsLoadError}</div>}
    </div>
  );

  function renderAgentRow(agent: Agent, isPinned: boolean) {
    const running = agent.state === 'running';
    const today = liveCosts === null ? null : spendTodayFor(liveCosts, agent.agentId, agent.name);
    const spend = formatSpendToday(today, running);
    const sessions = live?.snapshot.sessions;
    const sessionRow = sessions && Object.hasOwn(sessions, agent.name) ? sessions[agent.name] : null;
    const activity = live ? formatRunningSessions(running, sessionRow, live.nowMs) : null;
    return (
      <AgentListItem
        key={agent.agentId}
        agent={agent}
        live={running || spend ? {
          title: activity?.title ? `${liveTitle}\n${activity.title}` : liveTitle,
          stale: liveStale,
          content: live ? (
            <>
              {spend}
              {spend && activity ? ' · ' : null}
              {activity && (
                <span className={activity.active ? 'agent-card__live-active' : undefined}>{activity.text}</span>
              )}
            </>
          ) : '…',
        } : undefined}
        loading={lifecycleLoading === agent.agentId}
        pinned={pendingPin?.agentId === agent.agentId ? pendingPin.pinned : isPinned}
        pinSaving={pendingPin?.agentId === agent.agentId}
        pinDisabled={prefsDisabled}
        pinError={pinErrorId === agent.agentId}
        onPinToggle={() => void saveListChange({ agentId: agent.agentId, pinned: !isPinned })}
        selected={!isMobile && selectedId === agent.agentId}
        channelSummary={chSummary}
        modelSummary={mdSummary}
        deviceSummary={dvSummary}
        backupSummary={bkSummary}
        gatewaySummary={gwSummary}
        busy={!!bkSummary[agent.agentId] || !!lifecycleLoading || !!startPrompt}
        onClick={() => selectAgent(agent)}
        onLifecycle={() => handleLifecycle(agent)}
        onSetupModel={() => openSetup(agent.agentId)}
      />
    );
  }

  const listRows = [
    ...(pinned.length ? [
      <ListItemSeparator key="group:pinned" label="Pinned" />,
      ...pinned.map((agent) => renderAgentRow(agent, true)),
      ...(others.length ? [<ListItemSeparator key="group:all" label="All agents" />] : []),
    ] : []),
    ...others.map((agent) => renderAgentRow(agent, false)),
  ];
  const listStatus = (
    <div className="agents-list-empty" role="status" aria-live="polite">
      {listRows.length === 0 && emptyListMessage({
        query,
        filter,
        counts: filterCounts,
        agentsTotal: agents.length,
        attentionChecked: attentionChecked.model && attentionChecked.devices && attentionChecked.gateway,
      })}
    </div>
  );

  const tokenSection = (
    <Accordion title="Gateway token" open={tokenOpen} onToggle={() => setTokenOpen((open) => !open)}>
      <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 8, lineHeight: 1.4 }}>
        Shared token injected into all agent containers as OPENCLAW_GATEWAY_TOKEN. Agents use it to protect their OpenClaw Gateway.
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <PasswordInput
          value={gatewayToken}
          onChange={setGatewayToken}
          placeholder="Gateway Token"
          disabled={tokenSaving || tokenLoading}
          showGenerate
          style={{ flex: '1 1 280px', minWidth: 180 }}
        />
        <Button variant="primary" size="sm" loading={tokenSaving} disabled={tokenLoading || !gatewayToken.trim()} onClick={saveToken}>
          {tokenSaving ? 'Saving...' : 'Save & Sync'}
        </Button>
      </div>
      {tokenStatus && (
        <div style={{ marginTop: 8, fontSize: 11, color: tokenStatus.type === 'success' ? 'var(--green)' : 'var(--red)' }}>
          {tokenStatus.message}
        </div>
      )}
    </Accordion>
  );

  if (loading) {
    return (
      <div style={{ padding: 14, display: 'grid', gap: 14 }}>
        {lifecycleFeedback}
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} style={{ border: '1px solid var(--border)', background: 'var(--bg2)', padding: 12 }}>
            <SkeletonLines count={4} />
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: 40, textAlign: 'center' }}>
        {lifecycleFeedback}
        <div style={{ color: '#ef4444', fontSize: 14, marginBottom: 10 }}>{error}</div>
        <Button variant="secondary" size="sm" onClick={() => load()}>
          RETRY
        </Button>
      </div>
    );
  }

  // ─── Mobile: show list or detail ───
  if (isMobile) {
    if (!showList && selected) {
      return (
        <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', background: 'var(--bg)', color: 'var(--text)', fontFamily: 'var(--font-mono-stack)', display: 'flex', flexDirection: 'column' }}>
          {lifecycleFeedback}
          {setupModal}
          {/* Mobile header back - fixed top */}
          <div style={{ height: 48, padding: '0 14px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" onClick={backToList}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M9 2L4 7l5 5"/></svg>
              BACK
            </Button>
            <span style={{ fontSize: 12, color: 'var(--violet)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selected.displayName || selected.name}</span>
          </div>
          {/* One scrolling region below Back, with the detail header sticky within it. */}
          <div ref={detailScrollRef} className="agent-detail-scroll" style={{ paddingBottom: FLOATING_CLEARANCE }} data-testid="agent-detail-scroll">
            {detailPanel}
          </div>
        </div>
      );
    }

    // Mobile: list
    return (
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', background: 'var(--bg)', color: 'var(--text)', fontFamily: 'var(--font-mono-stack)', display: 'flex', flexDirection: 'column' }}>
        {lifecycleFeedback}
        {setupModal}
        <div style={{ height: 48, padding: '0 14px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
          <span style={{ fontFamily: 'var(--font-serif-stack)', fontSize: '20px', letterSpacing: '4px', color: 'var(--violet)' }}>AGENTS</span>
          <span style={{ fontSize: 11, color: '#888' }}>{agents.length}</span>
          <Button variant="primary" size="sm" disabled={!imageReady} onClick={() => router.push('/agents/create')} title={!imageReady ? 'Agent base image not built yet' : undefined}>
            + NEW
          </Button>
        </div>
        {listControls}
        {/* One scrolling region: banners, the gateway token form, then the list. Header and filters stay put; the form scrolls away with the rest. */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', WebkitOverflowScrolling: 'touch', paddingBottom: FLOATING_CLEARANCE }} data-testid="agents-list-scroll">
          <ImageDownloadBanner />
          {providersConfigured === false && <NoProviderBanner />}
          {tokenSection}
          {listStatus}
          {listRows}
        </div>
      </div>
    );
  }

  // ─── Desktop: split view ───
  return (
    <div style={{ flex: 1, background: 'var(--bg)', color: 'var(--text)', fontFamily: 'var(--font-mono-stack)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {lifecycleFeedback}
      {setupModal}
      <div style={{ height: 48, padding: '0 14px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontFamily: 'var(--font-serif-stack)', fontSize: '20px', letterSpacing: '4px', color: 'var(--violet)' }}>AGENTS</span>
          <span style={{ fontSize: 11, color: '#888' }}>{agents.length} agents · {runningCount} running</span>
          <Button variant="primary" size="sm" disabled={!imageReady} onClick={() => router.push('/agents/create')} title={!imageReady ? 'Agent base image not built yet' : undefined}>
            + NEW
          </Button>
        </div>
      </div>
      {listControls}
      <ImageDownloadBanner />
      {providersConfigured === false && <NoProviderBanner />}
      {tokenSection}
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <div style={{ width: 340, minWidth: 300, flexShrink: 0, borderRight: '1px solid var(--border)', overflow: 'auto' }}>
          {listStatus}
          {listRows}
        </div>
        <div ref={detailScrollRef} className="agent-detail-scroll">
          {detailPanel ?? (
            <div style={{ color: '#666', fontSize: 12, padding: 20 }}>Select an agent for details</div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Edit Agent modal ───

/** The host range an agent publishes for its gateway (container ports 3000+), e.g. "3710-3719". */
function currentPortRange(ports: string): string {
  const hosts = (ports || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [host, container] = p.split(':');
      const c = parseInt((container || '').replace(/\/.*$/, ''), 10);
      return Number.isInteger(c) && c >= 3000 ? parseInt(host, 10) : NaN;
    })
    .filter((n): n is number => Number.isInteger(n));
  if (hosts.length === 0) return '';
  const min = Math.min(...hosts);
  const max = Math.max(...hosts);
  return min === max ? `${min}` : `${min}-${max}`;
}

/** The agent's own published host ports, from the `3700:3000, 3701:3001` string. */
function ownHostPorts(ports: string): number[] {
  return (ports || '')
    .split(',')
    .map((p) => parseInt(p.trim().split(':')[0] ?? '', 10))
    .filter((n) => Number.isInteger(n));
}

function EditAgentModal({ agent, onClose, onSaved, onStarted }: {
  agent: Agent;
  onClose: () => void;
  /** Rename succeeded — the parent refetches so the new name propagates. */
  onSaved: () => void;
  /** The edit job started — show the EDITING chip at once. */
  onStarted?: () => void;
}) {
  const initialName = agent.displayName || agent.name;
  const initialPorts = currentPortRange(agent.ports);
  const ownPorts = useMemo(() => ownHostPorts(agent.ports), [agent.ports]);
  const [displayName, setDisplayName] = useState(initialName);
  const [portRange, setPortRange] = useState(initialPorts);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // The ports other containers hold, fetched when the panel opens: the same set the
  // create form gets as a page prop, from the same lookup (`GET /api/agents/ports`).
  const [usedPorts, setUsedPorts] = useState<Set<number> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/agents/ports', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ports?: number[] } | null) => {
        if (data && Array.isArray(data.ports)) setUsedPorts(new Set(data.ports));
      })
      .catch((e: unknown) => { if ((e as Error)?.name !== 'AbortError') setUsedPorts(null); });
    return () => controller.abort();
  }, []);

  // The same rules and messages as agent creation (lib/agent-ports.ts). This agent's own
  // block is excluded, so keeping or shifting it is not a conflict with itself; every
  // other container counts, running or stopped.
  const nameError = displayName.trim() ? '' : 'Display name must not be empty';
  const portError = useMemo(() => {
    if (!portRange.trim()) return '';
    const others = new Set(usedPorts ?? []);
    for (const p of ownPorts) others.delete(p);
    const r = validatePortInput(portRange, others);
    return r.valid ? '' : r.error;
  }, [portRange, usedPorts, ownPorts]);

  const nameChanged = displayName.trim() !== initialName;
  const portsChanged = portRange.trim() !== initialPorts;
  const nothingChanged = !nameChanged && !portsChanged;

  const handleSave = async () => {
    if (nothingChanged) {
      setError('Nothing to change');
      return;
    }
    if (nameError || portError) {
      setError('');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const body: { displayName?: string; portRange?: string } = {};
      if (nameChanged) body.displayName = displayName.trim();
      if (portsChanged) body.portRange = portRange.trim();
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.agentId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update');
      // The job is async (202): show the chip now, and refetch the list so the new
      // display name propagates once the rebuild finishes.
      onStarted?.();
      onSaved();
      onClose();
    } catch (e: unknown) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  return (
    <>
      <div
        style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 100,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
        }}
        onClick={saving ? undefined : onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Edit agent"
          style={{
            background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 0,
            maxWidth: 400, width: '100%', maxHeight: '90vh', overflow: 'auto',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 14px', borderBottom: '1px solid var(--border)', fontSize: 12, fontWeight: 500, color: 'var(--violet)', letterSpacing: '0.05em' }}>
            <span>EDIT AGENT</span>
            <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>✕</Button>
          </div>
          <div style={{ padding: '16px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <Input
                label="Display Name"
                value={displayName}
                onChange={(e) => { setDisplayName(e.target.value); setError(''); }}
                placeholder="My Agent 🚀"
                error={nameError}
                disabled={saving}
              />
            </div>
            <div>
              <Input
                label="Host Port"
                value={portRange}
                onChange={(e) => { setPortRange(e.target.value.replace(/[^0-9-]/g, '').slice(0, 11)); setError(''); }}
                placeholder="3700-3709"
                error={portError}
                disabled={saving}
              />
              <div style={{ fontSize: 10, color: '#666', marginTop: 4 }}>
                Port range (e.g. 3700-3709) or single port (e.g. 3700). Maps onto the container's port 3000; the Control UI URL changes with it.
              </div>
            </div>
            <div style={{ fontSize: 10, color: '#666' }}>
              Container: {agent.name} · This recreates the container without a backup. Sessions and workspace are preserved.
            </div>
            {error && <div style={{ fontSize: 11, color: '#ef4444' }}>{error}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={handleSave} disabled={saving || !!nameError || !!portError}>
                {saving ? 'Saving...' : 'Save & Recreate'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

// ─── Config modal ───
function ConfigModal({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const [raw, setRaw] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`/api/agents/config-json?name=${agent.name}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
        setRaw(JSON.stringify(data.config, null, 2));
      } catch (e: unknown) {
        setErr((e as Error).message || 'Failed to load config');
      } finally {
        setLoading(false);
      }
    })();
  }, [agent.name]);

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 9999,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,0.65)', padding: 20,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Agent configuration"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: 800, width: '100%', maxHeight: '85vh',
          background: '#111', border: '1px solid var(--border)',
          borderRadius: 0, display: 'flex', flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '10px 14px', borderBottom: '1px solid var(--border)',
        }}>
          <span style={{ fontSize: 12, color: 'var(--violet)' }}>openclaw.json - {agent.displayName || agent.agentId || agent.name}</span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            ✕
          </Button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 14 }}>
          {loading && (
            <div style={{ textAlign: 'center', color: '#888', fontSize: 12, padding: 20 }}>Loading config...</div>
          )}
          {err && (
            <div style={{ color: '#ef4444', fontSize: 12 }}>{err}</div>
          )}
          {raw && (
            <pre style={{
              margin: 0, fontSize: 11, lineHeight: 1.5, color: '#ccc',
              whiteSpace: 'pre-wrap', wordBreak: 'break-all',
              fontFamily: 'var(--font-mono-stack)',
            }}>{raw}</pre>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Detail panel (shared between mobile & desktop) ───
/* ─── Edit banner - shown while a rename/port change rebuilds the container ─── */

interface EditJob {
  status: 'rebuilding' | 'done' | 'failed' | 'interrupted';
  displayName: string | null;
  portRange: string | null;
  wasRunning?: boolean | null;
  error: string | null;
}

/**
 * Visible while `PATCH /api/agents/[id]` is rebuilding the container, and resumed on
 * mount so a reload or a navigation shows the running edit instead of allowing a second.
 * The server answers 409 to any new edit anyway.
 */
function EditBanner({ agentId, onChanged, ping }: { agentId: string; onChanged: () => void; ping: number }) {
  const [job, setJob] = useState<EditJob | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Held in a ref: calling it must not re-run the effect (the parent may hand a new one
  // every render), which would restart the poll on every render.
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    let alive = true;
    // An edit started here counts as shown: on a stopped agent it can end before the first poll.
    let shown = ping > 0;
    let fetching = false;
    const tick = async () => {
      if (fetching || !alive) return;
      fetching = true;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (!alive || controller.signal.aborted) return;
        const cur: EditJob | null = data.edit ?? null;
        if (cur?.status === 'rebuilding') { shown = true; setJob(cur); return; }
        if (shown) {
          shown = false;
          setJob(cur?.error ? cur : null);
          if (cur && (cur.status === 'done' || cur.status === 'failed')) onChangedRef.current();
        }
        else setJob(cur?.error ? cur : null);
      } catch { /* aborted or transient — the next tick retries */ }
      finally { fetching = false; }
    };
    // `ping` changes when an edit is started here, so the banner appears at once; the
    // 5 s poll then keeps it fresh and clears it when the job finishes.
    void tick();
    const timer = setInterval(() => { if (alive) void tick(); }, 5000);
    return () => { alive = false; clearInterval(timer); abortRef.current?.abort(); };
  }, [agentId, ping]);

  if (!job) return null;
  if (job.status !== 'rebuilding') return <div role="status"><Badge tone={job.status === 'done' ? 'warning' : 'danger'}>{job.error}</Badge></div>;
  return (
    <div style={{
      padding: '8px 12px',
      fontSize: 11,
      fontFamily: 'var(--font-mono)',
      color: 'var(--violet)',
      background: 'rgba(146,91,252,0.08)',
      border: '1px solid rgba(146,91,252,0.25)',
      display: 'flex',
      alignItems: 'center',
      gap: 8,
    }}>
      <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: 'var(--violet)', animation: 'pulse 1s infinite', flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
        Rebuilding the container{job.displayName ? ` as ${job.displayName}` : ''}
        <span style={{ whiteSpace: 'nowrap' }}> ({job.wasRunning === false ? 'the agent stays stopped' : 'the agent restarts when done'})</span>
        {job.error && <span style={{ display: 'block', color: 'var(--yellow)' }}>{job.error}</span>}
      </span>
    </div>
  );
}

function DetailPanel({
  agent, tab, onTabChange, notices,
  activity, gateway, modelSummary, modelSummaryLoaded, attentionReady, pendingBrowsers, modelRevision, onSetupModel, onDeleted, onChanged,
  onModelSaved, onAccessChanged, onActivity, onRestarted,
}: {
  agent: Agent;
  tab: AgentPanelTab;
  onTabChange: (tab: AgentPanelTab) => void;
  notices?: React.ReactNode;
  modelSummary?: AgentModelSummaryRow;
  modelSummaryLoaded: boolean;
  attentionReady: boolean;
  pendingBrowsers: number;
  modelRevision: number;
  onSetupModel: () => void;
  /** The agent is gone — the parent drops it from the list. */
  onDeleted: (agentId: string) => void;
  /** The agent changed in place (renamed, recreated) — refetch the list. */
  onChanged: () => void;
  /**
   * The model changed. Narrower than `onChanged` on purpose: only the card chip
   * needs refreshing, so this avoids refetching the whole list plus the channel
   * summary for a field the parent already knows how to reload on its own.
   */
  onModelSaved: () => void;
  /** A browser was approved, rejected or revoked — refresh the list badges. */
  onAccessChanged: () => void;
  /** A long job started here — show its chip at once (page-level notifyActivity). */
  onActivity: (agentId: string, kind: AgentActivity['kind']) => void;
  /** The container was restarted from the panel — poll the Gateway state at once. */
  onRestarted: () => void;
  /** This agent has a long operation running. */
  activity?: AgentActivity;
  /** The Gateway state, once `/api/agents/gateway` has answered. */
  gateway?: GatewayInfo;
}) {
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [showConfig, setShowConfig] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const restartingRef = useRef(false);
  const [restartPrompt, setRestartPrompt] = useState<AgentStartPrompt | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  /** Bumped when an edit starts here, so the banner refetches at once. */
  const [editPing, setEditPing] = useState(0);
  const [backupsChanged, setBackupsChanged] = useState(0);
  const refreshRollbackAvailability = useCallback(() => setBackupsChanged((n) => n + 1), []);
  const [previousTab, setPreviousTab] = useState(tab);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<AgentPanelTab>>(() => new Set([tab]));
  if (tab !== previousTab) {
    setPreviousTab(tab);
    setVisitedTabs(visitAgentPanelTab(visitedTabs, tab));
  }

  const modelMissing = needsModelSetup(modelSummary);
  const busy = Boolean(activity);
  const activityLabel = !activity ? null
    : activity.kind === 'backup' ? (activity.percent == null ? 'Backing up…' : `Backup ${activity.percent}%`)
    : activity.kind === 'restore' ? 'Restoring…'
    : activity.kind === 'recreate' ? 'Recreating…'
    : activity.kind === 'edit' ? 'Editing…'
    : 'Updating…';

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError('');
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.agentId)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setDeleteError(data.error || 'Delete failed');
        setDeleting(false);
        return;
      }
      setShowDeleteConfirm(false);
      // No setDeleting(false): the parent drops the agent and this panel
      // unmounts. Clearing state on an unmounted component would warn.
      onDeleted(agent.agentId);
    } catch (e: unknown) {
      setDeleteError((e as Error).message || 'Network error');
      setDeleting(false);
    }
  };

  // The POST and its port choice belong to the panel, so switching tabs keeps both alive.
  async function handleRestart() {
    if (restartingRef.current || restartPrompt) return;
    restartingRef.current = true;
    setRestarting(true);
    const name = agent.displayName || agent.name;
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.agentId)}/restart`, { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        onRestarted();
        if (mountedRef.current) showToast('Container restarted', 'success');
      } else if (res.status === 409 && data?.code === 'ports_differ' && mountedRef.current) {
        setRestartPrompt({ agentId: agent.agentId, name, hostIp: agent.controlUiHostIp, setting: data.setting });
      } else {
        showToast(`Restart failed for ${name}. ${data?.error || 'Could not restart the container.'}`, 'error');
      }
    } catch (error) {
      showToast(`Restart failed for ${name}. ${(error as Error).message || 'Network error'}`, 'error');
    } finally {
      restartingRef.current = false;
      if (mountedRef.current) setRestarting(false);
    }
  }

  function selectOverviewLink(nextTab: AgentPanelTab) {
    onTabChange(nextTab);
    document.getElementById(`agent-tab-${nextTab}`)?.focus();
  }

  function renderTab(key: AgentPanelTab) {
    const active = key === tab;
    switch (key) {
      case 'overview':
        return (
          <AgentOverview
            active={active}
            agent={agent}
            model={modelSummary}
            modelSummaryLoaded={modelSummaryLoaded}
            attentionReady={attentionReady}
            modelRevision={modelRevision}
            activityLabel={activityLabel}
            image={imageLabel(agent)}
            ports={compactPorts(agent.ports)}
            gatewayState={gateway?.state}
            pendingBrowsers={pendingBrowsers}
            onTabChange={selectOverviewLink}
          />
        );
      case 'model':
        return (
          <>
            {/* Model - primary + fallbacks (moved here from the Gateway page) */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<BracesIcon size={12} />} label="MODEL" />
              <ModelSection active={active} revision={modelRevision} agentId={agent.agentId} onSaved={onModelSaved} agentBusy={busy} />
            </div>
            <Link href="/subscriptions" className="ui-link agent-panel__subscription-link">Manage subscriptions</Link>
          </>
        );
      case 'access':
        return (
          <>
            {/* Channels - Telegram */}
            <ChannelSection active={active} agentId={agent.agentId} displayName={agent.displayName || agent.name} modelMissing={modelMissing} />

            {/* Browser access - open the Control UI, approve and revoke browsers */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<KeyIcon size={12} />} label="BROWSER ACCESS" />
              <div style={{ padding: '12px 14px' }}>
                {(modelMissing || (agent.state === 'running' && agent.controlPort)) && (
                  <div style={{ marginBottom: 8 }}>
                    {modelMissing ? <ConnectSubscriptionButton onClick={onSetupModel} /> : (
                      <OpenControlUiButton active={active} agentId={agent.agentId} hostIp={agent.controlUiHostIp} publicUrl={agent.domainConfigured === false ? undefined : agent.publicUrl} label="Open Control UI ↗" gateway={gateway?.state} blocksOpen={gateway?.blocksOpen} />
                    )}
                    {gateway?.state === 'starting' && (
                      <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 6 }}>Gateway starting… {active && <Elapsed startedAtMs={gateway.startedAtMs} />}</div>
                    )}
                    {gateway?.state === 'not_ready' && (
                      <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 6 }}>Gateway not ready after 10 minutes</div>
                    )}
                  </div>
                )}
                <BrowserAccessSection active={active} agentId={agent.agentId} running={agent.state === 'running'} modelMissing={modelMissing} onChanged={onAccessChanged} />
              </div>
            </div>

            <PortsSection active={active} agentId={agent.agentId} bindings={agent.portBindings} running={agent.state === 'running'} gateway={gateway?.state} blocksOpen={gateway?.blocksOpen} modelMissing={modelMissing} />

            {/* Credentials - switched on for this agent */}
            <IntegrationSection active={active} agentName={agent.name} />
          </>
        );
      case 'resources':
        return (
          <>
            {/* Costs - what this agent spent, as its own OpenClaw priced it */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<BracesIcon size={12} />} label="COSTS" />
              <CostSection active={active} container={agent.name} />
              <Activity mode={active ? 'visible' : 'hidden'}>
                <AgentSpendAlerts container={agent.name} agentId={agent.agentId} />
              </Activity>
            </div>

            {/* Resources - what this agent's container consumes (history on the System page) */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<BracesIcon size={12} />} label="RESOURCES" />
              <ResourceSection
                active={active}
                container={agent.name}
                agentId={agent.agentId}
                openclawVersion={agent.openclawVersion}
                agentBusy={busy}
                onStarted={() => { setEditPing(Date.now()); onActivity(agent.agentId, 'edit'); }}
              />
            </div>

            {/* System packages - what the agent installed with apt and whether the last restore brought it back */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<BracesIcon size={12} />} label="SYSTEM PACKAGES" />
              <PackagesSection active={active} agentId={agent.agentId} />
            </div>
          </>
        );
      case 'maintenance':
        return (
          <>
            {/* OpenClaw version and the Update action */}
            <div style={{ marginBottom: 12, border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<RotateIcon size={12} />} label="OPENCLAW VERSION" />
              <div style={{ padding: '12px 14px' }}>
                <UpdateSection visible={active} backupsChanged={backupsChanged} agentId={agent.agentId} displayName={agent.displayName || agent.name} running={agent.state === 'running'} onChanged={onChanged} onStarted={() => onActivity(agent.agentId, 'update')} />
              </div>
            </div>

            {/* Backup - persistent volume backup & restore */}
            <BackupSection active={active} agentName={agent.name} agentId={agent.agentId} agentBusy={busy} onChanged={refreshRollbackAvailability} onStarted={(kind) => onActivity(agent.agentId, kind)} />

            {/* Restart */}
            <RestartSection restarting={restarting} disabled={busy || !!restartPrompt} onRestart={handleRestart} />

            <RecreateSection active={active} portsDiffer={agent.portsDiffer} hostIp={agent.controlUiHostIp} agentRunning={agent.state === 'running'} agentName={agent.name} displayName={agent.displayName || agent.name} agentBusy={busy} newBuildVersion={agent.newBuildAvailable ? agent.openclawVersion ?? null : null} onRecreated={onChanged} onStarted={() => onActivity(agent.agentId, 'recreate')} />
          </>
        );
      case 'info':
        return (
          <>
            {/* Properties */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<InfoIcon size={12} />} label="PROPERTIES" />
              {([
                ['Display Name', agent.displayName || agent.name],
                ['Agent ID', agent.agentId],
                ['Container', agent.name],
                ['Image', agent.image],
                ['Tag', agent.imageTag],
                ['OpenClaw', agent.openclawVersion || 'unknown'],
                ['Template', agent.template || '-'],
                ['State', agent.state === 'created' ? 'stopped' : agent.state],
                ['Ports', agent.ports || '-'],
                ['Internal IP', agent.ip || '-'],
                ['Created', fmtCreated(agent.created)],
              ] as const).map(([label, value]) => (
                <div key={label} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 14px', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                  <span style={{ color: '#888' }}>{label}</span>
                  <span style={{ color: 'var(--text)', textAlign: 'right', maxWidth: '60%', wordBreak: 'break-word' }}>{value}</span>
                </div>
              ))}
            </div>

            {/* Config - View openclaw.json */}
            <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
              <SectionHeader icon={<BracesIcon size={12} />} label="CONFIG" />
              <div style={{ padding: '12px 14px' }}>
                <Button variant="secondary" size="sm" onClick={() => setShowConfig(true)}>
                  View openclaw.json
                </Button>
                <div style={{ fontSize: 10, color: '#666', marginTop: 6 }}>
                  Inspect the full container config - providers, models, auth mode.
                </div>
              </div>
            </div>

            {/* Env */}
            {agent.env.length > 0 && (
              <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
                <SectionHeader icon={<TerminalIcon size={12} />} label="ENV (AGENT_ / MODEL_)" />
                {agent.env.map((e) => (
                  <div key={e} style={{ padding: '6px 14px', borderBottom: '1px solid var(--border)', fontSize: 11, color: '#aaa', fontFamily: 'var(--font-mono-stack)' }}>
                    {e.split('=').map((v, i) => i === 1 && v.length > 0 ? `${v.slice(0, 20)}${v.length > 20 ? '...' : ''}` : v).join('=')}
                  </div>
                ))}
              </div>
            )}

            {/* Delete */}
            <div style={{ border: '1px solid rgba(239,68,68,0.3)', borderRadius: 0, background: 'rgba(239,68,68,0.04)', overflow: 'hidden' }}>
              <SectionHeader icon={<TrashIcon size={12} />} label="DANGER ZONE" danger />
              <div style={{ padding: '12px 14px' }}>
                <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
                  Permanently delete this agent: container, persistent volume, and all backups. This cannot be undone.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button variant="danger" size="sm" loading={deleting} onClick={() => setShowDeleteConfirm(true)}>
                    {deleting ? 'Deleting...' : 'Delete Agent'}
                  </Button>
                </div>
              </div>
            </div>
          </>
        );
    }
  }

  return (
    <div className="agent-panel">
      <header className="agent-panel__header">
        <div className="agent-panel__header-content">
          <span className="agent-panel__bullet" data-state={agent.state} aria-hidden="true" />
          <div className="agent-panel__identity">
            <h2 className="agent-panel__name" title={agent.displayName || agent.name}>{agent.displayName || agent.name}</h2>
            <div className="agent-panel__meta agent-panel__container ui-muted" title={agent.name}>{agent.name}</div>
            <div className="agent-panel__meta ui-muted">
              {/* A stopped agent that was edited has a container Docker calls "created". */}
              {agent.state === 'created' ? 'Stopped' : agent.status || agent.state}{agent.openclawVersion && ` · OpenClaw ${agent.openclawVersion}`}
            </div>
          </div>
          <div className="agent-panel__actions">
            {modelMissing ? <ConnectSubscriptionButton onClick={onSetupModel} />
              : agent.state === 'running' && agent.controlPort ? <OpenControlUiButton agentId={agent.agentId} hostIp={agent.controlUiHostIp} publicUrl={agent.domainConfigured === false ? undefined : agent.publicUrl} stopPropagation gateway={gateway?.state} blocksOpen={gateway?.blocksOpen} /> : null}
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => setShowEdit(true)} aria-label="Edit agent settings" title={busy ? 'An operation is running on this agent' : 'Edit agent settings'}>
              ✎
            </Button>
          </div>
          {activityLabel && <div className="agent-panel__activity" role="status"><Pill>{activityLabel}</Pill></div>}
        </div>
        {/* The tab bar is part of the sticky header, so it stays reachable while a long tab scrolls. */}
        <div className="agent-panel__tabs">
          <Tabs
            ariaLabel="Agent details"
            variant="scroll"
            items={AGENT_PANEL_TABS.map(({ key, label }) => ({
              label, active: key === tab, id: `agent-tab-${key}`,
              'aria-controls': `agent-panel-${key}`, onClick: () => onTabChange(key),
            }))}
          />
        </div>
      </header>
      <div className="agent-panel__content">
        {notices}
        {modelMissing && (
          <Surface compact tone="warning">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>No model. Connect a subscription or add an API key.</span>
              <ConnectSubscriptionButton onClick={onSetupModel} />
            </div>
          </Surface>
        )}

        {/* Rename / ports rebuild, resumed on mount */}
        <EditBanner agentId={agent.agentId} onChanged={onChanged} ping={editPing} />
        {deleting && <div role="status"><Surface compact>Deleting…</Surface></div>}
        {deleteError && <div role="alert"><Surface compact tone="danger">{deleteError}</Surface></div>}
        {AGENT_PANEL_TABS.map(({ key }) => (
          <div key={key} className="agent-panel__body" id={`agent-panel-${key}`} role="tabpanel" aria-labelledby={`agent-tab-${key}`} hidden={key !== tab} tabIndex={0}>
            {visitedTabs.has(key) ? renderTab(key) : null}
          </div>
        ))}
      </div>
      {/* Config modal */}
      {showConfig && <ConfigModal agent={agent} onClose={() => setShowConfig(false)} />}

      {/* Edit agent modal */}
      {showEdit && <EditAgentModal agent={agent} onClose={() => setShowEdit(false)} onSaved={onChanged} onStarted={() => { setEditPing(Date.now()); onActivity(agent.agentId, 'edit'); }} />}

      {restartPrompt && <AgentStartDialog prompt={restartPrompt} onClose={() => setRestartPrompt(null)}
        onStarted={onRestarted} onComplete={() => { setRestartPrompt(null); onRestarted(); }} />}

      {/* Delete confirmation */}
      <ConfirmModal
        open={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        onConfirm={() => { setShowDeleteConfirm(false); handleDelete(); }}
        title={`Delete ${agent.displayName || agent.name}?`}
        message="This permanently deletes the container, its persistent volume, and ALL its backups. This cannot be undone."
        confirmLabel="Delete Agent"
        cancelLabel="Cancel"
        tone="danger"
      />
    </div>
  );
}

/* ─── Credentials section - what the Credentials page switched on for this agent (read-only) ─── */

function IntegrationSection({ active, agentName }: { active: boolean; agentName: string }) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
      <SectionHeader icon={<LinkIcon size={12} />} label="CREDENTIALS" />
      <CredentialsSection active={active} agentName={agentName} />
    </div>
  );
}

/* ─── Backup section - persistent volume backup & restore (cold backup) ─── */

interface ColdBackupJob {
  status: 'running' | 'succeeded' | 'failed';
  helperId: string;
  file: string;
  kind?: string;
  percent: number | null;
  error: string | null;
}

interface RestoreJob {
  id: number;
  status: 'restoring' | 'unresolved' | 'done' | 'failed' | 'interrupted';
  file: string | null;
  error: string | null;
  phase?: string | null;
  recoveryFile?: string | null;
}

interface BackupFile {
  name: string;
  size: string;
  sizeBytes: number;
  date: string;
  kind?: BackupArchiveDetails['kind'];
  version?: string | null;
}

function backupKindLabel(file: BackupFile): string {
  const { kind, version } = file.kind ? file : backupArchiveDetails(file.name);
  switch (kind) {
    case 'manual': return 'Manual';
    case 'before-update': return version ? `Before update from ${version}` : 'Before update';
    case 'before-recreate': return 'Before recreate';
    case 'before-restore': return 'Before restore';
    default: return 'Other';
  }
}

function BackupSection({ active, agentName, agentId, agentBusy, onStarted, onChanged }: { active: boolean; agentName: string; agentId: string; agentBusy?: boolean; onStarted?: (kind: 'backup' | 'restore') => void; onChanged?: () => void }) {
  const [backups, setBackups] = useState<BackupFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [backup, setBackup] = useState<ColdBackupJob | null>(null);
  const [restore, setRestore] = useState<RestoreJob | null>(null);
  /** The one action in flight, and the file it is working on (keyed busy state). */
  const [busy, setBusy] = useState<{ kind: 'starting' | 'cancelling' | 'restoring' | 'resolving' | 'checking-delete' | 'deleting'; file?: string } | null>(null);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);
  const [resolveConfirm, setResolveConfirm] = useState<number | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState<string | null>(null);
  /** The file whose Delete is being confirmed, and the rollback it would make impossible (if any). */
  const [deleteConfirm, setDeleteConfirm] = useState<{ file: string; rollbackTo: string | null } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const discoveringBackup = useRef(false);
  const lifecycleRef = useRef({ generation: 0, mounted: false });
  const activeRef = useRef(active);
  useLayoutEffect(() => { activeRef.current = active; }, [active]);
  const isCurrent = useCallback((generation: number) =>
    lifecycleRef.current.mounted && lifecycleRef.current.generation === generation, []);
  const actionRef = useRef<{ generation: number; action: NonNullable<typeof busy> } | null>(null);
  const beginAction = useCallback((action: NonNullable<typeof busy>) => {
    const generation = lifecycleRef.current.generation;
    if (!isCurrent(generation) || actionRef.current) return null;
    const claim = { generation, action };
    actionRef.current = claim;
    setBusy(action);
    return claim;
  }, [isCurrent]);
  const endAction = useCallback((claim: NonNullable<typeof actionRef.current>) => {
    if (actionRef.current !== claim) return;
    actionRef.current = null;
    if (isCurrent(claim.generation)) setBusy(null);
  }, [isCurrent]);

  const showBackupToast = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    const generation = lifecycleRef.current.generation;
    if (!isCurrent(generation)) return;
    if (!activeRef.current) {
      showToast(msg, type);
      return;
    }
    setToast({ msg, type });
    setTimeout(() => { if (isCurrent(generation)) setToast(null); }, 4000);
  }, [isCurrent]);

  const stopPolling = useCallback(() => {
    discoveringBackup.current = false;
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
  }, []);

  const loadBackups = useCallback(async () => {
    const generation = lifecycleRef.current.generation;
    if (!isCurrent(generation)) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const res = await fetch(`/api/agents/${agentName}/backup`, { signal: controller.signal });
      if (res.ok && !controller.signal.aborted && abortRef.current === controller) {
        const data: { backups: BackupFile[] } = await res.json();
        if (!isCurrent(generation) || controller.signal.aborted || abortRef.current !== controller) return;
        setBackups(data.backups ?? []);
      }
    } catch { /* aborted or transient — the list stays as it is */ }
    if (isCurrent(generation) && abortRef.current === controller) setLoading(false);
  }, [agentName, isCurrent]);

  /* Poll a running job every 2s until it finishes; the job lives in Docker
     (a detached helper container), so this resumes cleanly after a reload. */
  const startPolling = useCallback((discovering = false) => {
    const generation = lifecycleRef.current.generation;
    if (!isCurrent(generation) || (discovering && pollRef.current !== null)) return;
    stopPolling();
    discoveringBackup.current = discovering;
    // A slow status read (Docker busy) must be allowed to finish: a tick that finds the previous
    // read still in flight is skipped instead of aborting it, or no answer would ever arrive.
    let inFlight = false;
    pollRef.current = setInterval(async () => {
      if (!isCurrent(generation) || inFlight) return;
      inFlight = true;
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const res = await fetch(`/api/agents/${agentName}/cold-backup`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (!isCurrent(generation) || pollAbortRef.current !== controller || controller.signal.aborted) return;
        const job: ColdBackupJob | null = data.backup ?? null;
        if (job?.status === 'running') {
          discovering = false;
          discoveringBackup.current = false;
          setBackup(job);
          return;
        }
        stopPolling();
        if (discovering) return;
        setBackup(null);
        if (job?.status === 'succeeded') showBackupToast('Backup completed: ' + job.file);
        else if (job?.status === 'failed') showBackupToast('Backup failed: ' + (job.error ?? 'unknown error'), 'error');
        await loadBackups();
        if (isCurrent(generation)) onChanged?.();
      } catch { /* aborted or transient network error — the next tick retries */ }
      finally { inFlight = false; }
    }, 2000);
  }, [agentName, isCurrent, loadBackups, onChanged, showBackupToast, stopPolling]);

  /* Poll a running restore every 2s; the job is recorded server-side, so this resumes
     after a reload and a second restore cannot start meanwhile (the server answers 409). */
  const startRestorePolling = useCallback(() => {
    const generation = lifecycleRef.current.generation;
    if (!isCurrent(generation)) return;
    stopPolling();
    pollRef.current = setInterval(async () => {
      if (!isCurrent(generation)) return;
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const res = await fetch(`/api/agents/${agentName}/restore`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (!isCurrent(generation) || pollAbortRef.current !== controller || controller.signal.aborted) return;
        const job: RestoreJob | null = data.restore ?? null;
        if (job?.status === 'restoring') {
          setRestore(job);
          return;
        }
        stopPolling();
        setRestore(job);
        if (job?.status === 'done') showBackupToast('Restored from ' + (job.file ?? 'the backup'));
        else if (job?.status === 'failed' || job?.status === 'unresolved') showBackupToast('Restore failed: ' + (job.error ?? 'unknown error'), 'error');
        await loadBackups();
      } catch { /* aborted or transient network error — the next tick retries */ }
    }, 2000);
  }, [agentName, isCurrent, loadBackups, showBackupToast, stopPolling]);

  useEffect(() => {
    const generation = lifecycleRef.current.generation + 1;
    lifecycleRef.current = { generation, mounted: true };
    actionRef.current = null;
    setRestore(null);
    setBackup(null);
    setBusy(null);
    setToast(null);
    setRestoreConfirm(null);
    setResolveConfirm(null);
    setDeleteConfirm(null);
    return () => {
      lifecycleRef.current = { generation: generation + 1, mounted: false };
      actionRef.current = null;
      abortRef.current?.abort();
      stopPolling();
    };
  }, [agentName, stopPolling]);

  // On each entry, pick up a job started elsewhere without replacing polling for a job we follow.
  useEffect(() => {
    if (!active || pollRef.current || actionRef.current) return;
    const generation = lifecycleRef.current.generation;
    const controller = new AbortController();
    const canDiscover = () => isCurrent(generation) && !controller.signal.aborted
      && !pollRef.current && !actionRef.current;
    void (async () => {
      try {
        // A restore's cold recovery copy belongs to that restore, not a separate backup action.
        const rRes = await fetch(`/api/agents/${agentName}/restore`, { signal: controller.signal });
        if (rRes.ok && canDiscover()) {
          const rData = await rRes.json();
          if (!canDiscover()) return;
          setRestore(rData.restore ?? null);
          if (rData.restore?.status === 'restoring') {
            startRestorePolling();
            return;
          }
        }
        if (!canDiscover()) return;
        try {
          const res = await fetch(`/api/agents/${agentName}/cold-backup`, { signal: controller.signal });
          if (!canDiscover()) return;
          if (!res.ok) {
            startPolling(true);
            return;
          }
          const data = await res.json();
          if (!canDiscover()) return;
          if (data.backup?.status === 'running') {
            setBackup(data.backup);
            startPolling();
          }
        } catch {
          if (canDiscover()) startPolling(true);
        }
      } catch { /* ignore */ }
    })();
    return () => {
      controller.abort();
      if (discoveringBackup.current) stopPolling();
    };
  }, [active, agentName, isCurrent, startPolling, startRestorePolling, stopPolling]);

  useEffect(() => {
    if (!active) return;
    void loadBackups();
    return () => abortRef.current?.abort();
  }, [active, agentBusy, loadBackups]);

  const handleBackup = async () => {
    const claim = beginAction({ kind: 'starting' });
    if (!claim) return;
    const { generation } = claim;
    try {
      const res = await fetch(`/api/agents/${agentName}/cold-backup`, { method: 'POST' });
      const data = await res.json();
      if (!isCurrent(generation)) return;
      if (res.status === 202 && data.started) {
        setBackup({ status: 'running', helperId: data.helperId, file: data.file, percent: null, error: null });
        onStarted?.('backup');
        startPolling();
      } else {
        showBackupToast(data.error || 'Backup failed to start', 'error');
      }
    } catch (e: unknown) {
      if (isCurrent(generation)) showBackupToast((e as Error).message, 'error');
    } finally {
      endAction(claim);
    }
  };

  const handleCancelBackup = async () => {
    if (!backup) return;
    // A server older than this page (a rollback with the tab left open) sends no helper id:
    // say what to do instead of a button that silently does nothing.
    if (!backup.helperId) {
      showBackupToast('Reload the page to cancel this backup.', 'error');
      return;
    }
    const claim = beginAction({ kind: 'cancelling' });
    if (!claim) return;
    const { generation } = claim;
    try {
      const res = await fetch(`/api/agents/${agentName}/cold-backup?helperId=${encodeURIComponent(backup.helperId)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!isCurrent(generation)) return;
      if (!res.ok) {
        showBackupToast(data.error || 'Cancel failed', 'error');
      } else {
        stopPolling();
        setBackup(null);
        showBackupToast('Backup cancelled');
        await loadBackups();
      }
    } catch (e: unknown) {
      if (isCurrent(generation)) showBackupToast((e as Error).message, 'error');
    } finally {
      endAction(claim);
    }
  };

  const executeRestore = async () => {
    const file = restoreConfirm;
    if (!file) return;
    const claim = beginAction({ kind: 'restoring', file });
    if (!claim) return;
    const { generation } = claim;
    setRestoreConfirm(null);
    try {
      const res = await fetch(`/api/agents/${agentName}/restore?file=${encodeURIComponent(file)}`, { method: 'POST' });
      const data = await res.json();
      if (!isCurrent(generation)) return;
      if (res.status === 202 && data.started) {
        setRestore({ id: data.id, status: 'restoring', file, error: null });
        onStarted?.('restore');
        onChanged?.();
        startRestorePolling();
      } else {
        showBackupToast(data.error || 'Restore failed to start', 'error');
      }
    } catch (e: unknown) {
      if (isCurrent(generation)) showBackupToast((e as Error).message, 'error');
    } finally {
      endAction(claim);
    }
  };

  /** Ask before deleting; when this is the backup the latest update's Roll back needs, say so. */
  const askDeleteBackup = async (file: string) => {
    const claim = beginAction({ kind: 'checking-delete', file });
    if (!claim) return;
    const { generation } = claim;
    let rollbackTo: string | null = null;
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/update`, { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { update?: { backupFile: string | null; fromVersion: string | null; status: string; resolvedAtMs: number | null; backupAvailable: boolean | null } | null };
        const u = data.update;
        const offered = !!u && u.backupFile === file && !!u.fromVersion && u.backupAvailable !== false
          && ['done', 'failed', 'interrupted', 'rollback_failed'].includes(u.status);
        if (offered && u) rollbackTo = u.fromVersion;
      }
    } catch { /* unknown: the plain confirmation */ }
    if (isCurrent(generation)) setDeleteConfirm({ file, rollbackTo });
    endAction(claim);
  };

  const handleDeleteBackup = async (file: string) => {
    const claim = beginAction({ kind: 'deleting', file });
    if (!claim) return;
    const { generation } = claim;
    try {
      const res = await fetch(`/api/agents/${agentName}/backup?file=${encodeURIComponent(file)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!isCurrent(generation)) return;
      if (!res.ok || !data.success) {
        showBackupToast(data.error || 'Delete failed', 'error');
      }
      await loadBackups();
      if (isCurrent(generation)) onChanged?.();
    } catch (e: unknown) {
      if (isCurrent(generation)) showBackupToast((e as Error).message, 'error');
    } finally {
      endAction(claim);
    }
  };

  const handleResolveRestore = async (restoreId: number) => {
    const claim = beginAction({ kind: 'resolving' });
    if (!claim) return;
    const { generation } = claim;
    try {
      const res = await fetch(`/api/agents/${agentName}/restore/resolve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ restoreId }),
      });
      const data = await res.json();
      if (!isCurrent(generation)) return;
      if (!res.ok) { showBackupToast(data.error ?? 'Restore resolution failed; reservation retained', 'error'); return; }
      setRestore(data.restore ?? null);
      showBackupToast('Restore reservation released. Review the current volume before starting the agent.');
      await loadBackups();
      if (isCurrent(generation)) onChanged?.();
    } catch (error) {
      if (isCurrent(generation)) showBackupToast((error as Error).message, 'error');
    } finally { endAction(claim); }
  };

  const running = backup?.status === 'running';
  const restoring = restore?.status === 'restoring';
  const actionsLocked = running || restoring || restore?.status === 'unresolved' || busy !== null || !!agentBusy;
  const backupBytes = backups.reduce((total, file) => total + file.sizeBytes, 0);

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
      <SectionHeader icon={<ArchiveIcon size={12} />} label="BACKUP" />
      <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {restore?.status === 'done' && restore.phase !== 'complete' && (
          <div role="status" style={{ fontSize: 11, color: 'var(--yellow)' }}>
            This older restore did not record Gateway readiness. Check the agent's current status before relying on the restored data.
          </div>
        )}
        {(restore?.status === 'failed' || restore?.status === 'interrupted' || restore?.status === 'unresolved') && (
          <div role="status" style={{ fontSize: 11, color: 'var(--yellow)', overflowWrap: 'anywhere' }}>
            Restore needs attention: {restore.error ?? 'Check the agent and its backup before retrying.'}
            {restore.recoveryFile && !restore.error?.includes(restore.recoveryFile) && <> Recovery backup: {restore.recoveryFile}.</>}
          </div>
        )}
        {restore?.status === 'unresolved' && (
          <Button variant="secondary" size="sm" disabled={busy !== null || running || restoring}
            loading={busy?.kind === 'resolving'} onClick={() => setResolveConfirm(restore.id)}>
            {busy?.kind === 'resolving' ? 'Resolving…' : 'Resolve restore'}
          </Button>
        )}
        {running && (
          <div style={{
            padding: '8px 12px',
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--violet)',
            background: 'rgba(146,91,252,0.08)',
            border: '1px solid rgba(146,91,252,0.25)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}>
            <span style={{
              display: 'inline-block',
              width: 8, height: 8,
              borderRadius: '50%',
              background: 'var(--violet)',
              animation: 'pulse 1s infinite',
              flexShrink: 0,
            }} />
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
              Backing up {backup?.file}
              {/* Inline and nowrap: the file name may break, but the percentage and the
                  note move to the next line as one piece instead of splitting "5" / "3%". */}
              <span style={{ whiteSpace: 'nowrap' }}>
                {' '}{backup?.percent !== null && backup?.percent !== undefined ? `— ${backup.percent}% ` : ''}(the agent restarts when done)
              </span>
            </span>
            <span style={{ flexShrink: 0 }}>
              <Button
                variant="secondary"
                size="sm"
                loading={busy?.kind === 'cancelling'}
                disabled={busy !== null}
                onClick={handleCancelBackup}
              >
                {busy?.kind === 'cancelling' ? 'Cancelling…' : 'Cancel'}
              </Button>
            </span>
          </div>
        )}
        {restoring && (
          <div style={{
            padding: '8px 12px',
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--violet)',
            background: 'rgba(146,91,252,0.08)',
            border: '1px solid rgba(146,91,252,0.25)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}>
            <span style={{
              display: 'inline-block',
              width: 8, height: 8,
              borderRadius: '50%',
              background: 'var(--violet)',
              animation: 'pulse 1s infinite',
              flexShrink: 0,
            }} />
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
              {restore?.phase === 'preflight' ? 'Checking backup' : restore?.phase === 'backing_up' ? 'Saving current state before restore' : restore?.phase === 'awaiting_ready' ? 'Waiting for the restored Gateway' : 'Restoring'} {restore?.file}
              <span style={{ whiteSpace: 'nowrap' }}> (completion requires a ready Gateway)</span>
            </span>
          </div>
        )}
        {loading && backups.length === 0 && <div style={{ fontSize: 11, color: '#888' }}>Loading...</div>}
        {!loading && backups.length === 0 && (
          <div style={{ fontSize: 11, color: '#888' }}>No backups yet.</div>
        )}
        {backups.length > 0 && (
          <div style={{ fontSize: 11, color: 'var(--text)' }}>
            {backups.length} {backups.length === 1 ? 'archive' : 'archives'} · {formatBackupSize(backupBytes)}
          </div>
        )}
        <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
          Rev4a keeps the newest two archives made before an update and the newest two made before a recreate.
          Older ones are removed after a successful update or after a recreate. Manual backups stay until you delete them.
        </div>
        {backups.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
              Restore puts an archive&apos;s data back on this agent&apos;s current OpenClaw version.
              Compatible older archives migrate on start. Archives from newer OpenClaw versions are refused.
              To return to an older version, use Roll back under OpenClaw Version.
            </div>
            {backups.map((b) => (
              // Wraps instead of crushing the name: the name asks for a 220px basis and
              // grows; when the row can no longer fit size, date and the buttons beside
              // it, they move to a second line rather than squeezing the name to one
              // character per line.
              <div key={b.name} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 11, fontFamily: 'var(--font-mono)', padding: '4px 0' }}>
                <div style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
                  <div style={{ color: 'var(--text)' }}>{b.name}</div>
                  <div style={{ color: 'var(--text-dim)' }}>{backupKindLabel(b)}</div>
                </div>
                <span style={{ color: '#888', whiteSpace: 'nowrap', flexShrink: 0 }}>{b.size}</span>
                <span style={{ color: '#666', whiteSpace: 'nowrap', flexShrink: 0 }}>{b.date}</span>
                <span style={{ display: 'flex', gap: 8, flexShrink: 0, marginLeft: 'auto' }}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={actionsLocked}
                    loading={busy?.kind === 'restoring' && busy.file === b.name}
                    onClick={() => setRestoreConfirm(b.name)}
                  >
                    {busy?.kind === 'restoring' && busy.file === b.name ? 'Restoring…' : 'Restore'}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={actionsLocked}
                    loading={(busy?.kind === 'checking-delete' || busy?.kind === 'deleting') && busy.file === b.name}
                    onClick={() => { void askDeleteBackup(b.name); }}
                  >
                    {busy?.file === b.name && busy.kind === 'checking-delete' ? 'Checking…' : busy?.file === b.name && busy.kind === 'deleting' ? 'Deleting…' : 'Delete'}
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="secondary" size="sm" disabled={actionsLocked} loading={busy?.kind === 'starting'} onClick={handleBackup}>
            {busy?.kind === 'starting' ? 'Starting…' : 'Backup Now'}
          </Button>
        </div>
      </div>
      {toast && (
        <div style={{ padding: '8px 14px', borderTop: '1px solid var(--border)', fontSize: 11, color: toast.type === 'success' ? '#22c55e' : '#ef4444' }}>
          {toast.msg}
        </div>
      )}
      <ConfirmModal
        open={active && resolveConfirm !== null}
        onClose={() => setResolveConfirm(null)}
        onConfirm={() => { const id = resolveConfirm; setResolveConfirm(null); if (id !== null) void handleResolveRestore(id); }}
        title="Resolve Restore"
        message="Stop and remove only this restore's labelled extraction helpers and release its reservation? The agent container is left untouched. The volume may contain partial data: review it before starting the agent or restoring the recovery backup."
        confirmLabel="Resolve restore"
        tone="warning"
      />
      <ConfirmModal
        open={active && deleteConfirm !== null}
        onClose={() => setDeleteConfirm(null)}
        onConfirm={() => { const file = deleteConfirm?.file; setDeleteConfirm(null); if (file) void handleDeleteBackup(file); }}
        title="Delete Backup"
        message={`Delete ${deleteConfirm?.file ?? ''}? This cannot be undone.` +
          (deleteConfirm?.rollbackTo ? `\n\nThis is the backup the Roll back to OpenClaw ${deleteConfirm.rollbackTo} needs: after deleting it you can no longer go back.` : '')}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
      />
      <ConfirmModal
        open={active && restoreConfirm !== null}
        onClose={() => setRestoreConfirm(null)}
        onConfirm={executeRestore}
        title="Restore Backup"
        message={`Restore from ${restoreConfirm || ''}?\n\nThe agent container will be stopped, restored, and restarted. The agent stays on its current OpenClaw version.`}
        confirmLabel="Restore"
        cancelLabel="Cancel"
        tone="warning"
      />
    </div>
  );
}

/* ─── Restart section - simple container restart ─── */

function RestartSection({ restarting, disabled, onRestart }: {
  restarting: boolean; disabled: boolean; onRestart: () => void;
}) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
      <SectionHeader icon={<RotateIcon size={12} />} label="RESTART" />
      <div style={{ padding: '12px 14px' }}>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
          Restart the container without losing any data.
        </div>
        <Button variant="secondary" size="sm" loading={restarting} disabled={restarting || disabled} onClick={onRestart}>
          {restarting ? 'Restarting…' : 'Restart Container'}
        </Button>
      </div>
    </div>
  );
}

/* ─── Recreate section - rebuild container on the current build of its version, keeping the volume ─── */

interface RecreateJob {
  status: 'backing_up' | 'recreating' | 'done' | 'failed' | 'interrupted';
  image: string | null;
  backupFile: string | null;
  backupPercent: number | null;
  error: string | null;
}

function RecreateSection({ active, agentName, displayName, agentBusy, portsDiffer, hostIp, agentRunning, newBuildVersion = null, onRecreated, onStarted }: {
  active: boolean;
  portsDiffer?: boolean;
  hostIp?: string | null;
  agentRunning?: boolean;
  agentName: string;
  /** The agent display name, for texts the user reads; agentName is the container, for URLs. */
  displayName?: string;
  /** The OpenClaw version of this agent when a newer build of it is downloaded (the NEW BUILD badge): the section says so. */
  newBuildVersion?: string | null;
  /** A long operation is running on this agent. */
  agentBusy?: boolean;
  /** The container was rebuilt — the parent refetches (new id, fresh image). */
  onRecreated: () => void;
  /** The recreate job started — show the RECREATING chip at once. */
  onStarted?: () => void;
}) {
  const [job, setJob] = useState<RecreateJob | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seenDone = useRef(false);
  const aliveRef = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    abortRef.current?.abort();
  }, []);

  /* Poll the job every 2s while it runs. The job is recorded in `agent_recreates`
     and the steps run in the Rev4a process, so a reload resumes from the row. */
  const startPolling = useCallback(() => {
    if (!aliveRef.current) return;
    stopPolling();
    let fetching = false;
    pollRef.current = setInterval(async () => {
      if (fetching) return;
      fetching = true;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await fetch(`/api/agents/${agentName}/recreate`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        const current: RecreateJob | null = data.recreate ?? null;
        if (controller.signal.aborted) return;
        setWarning(current?.status !== 'failed' && current?.status !== 'interrupted' ? current?.error ?? null : null);
        if (current && (current.status === 'backing_up' || current.status === 'recreating')) {
          setJob(current);
          return;
        }
        stopPolling();
        setJob(null);
        if (current?.status === 'done') {
          if (!seenDone.current) {
            seenDone.current = true;
            showToast('Container recreated successfully', 'success');
            onRecreated();
          }
        } else if (current?.status === 'failed' || current?.status === 'interrupted') {
          setError(current.error || 'Recreate failed');
        }
      } catch { /* aborted or transient network error — the next tick retries */ }
      finally { fetching = false; }
    }, 2000);
  }, [agentName, onRecreated, stopPolling]);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; stopPolling(); };
  }, [agentName, stopPolling]);

  /* On each entry, pick up a recreate that is already running. */
  useEffect(() => {
    if (!active || pollRef.current || startingRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    void (async () => {
      try {
        const res = await fetch(`/api/agents/${agentName}/recreate`, { signal: controller.signal });
        if (res.ok && !controller.signal.aborted) {
          const data = await res.json();
          if (controller.signal.aborted) return;
          setWarning(data.recreate?.status !== 'failed' && data.recreate?.status !== 'interrupted' ? data.recreate?.error ?? null : null);
          if (data.recreate?.status === 'failed' || data.recreate?.status === 'interrupted') {
            setError((previous) => previous || data.recreate.error || 'Recreate failed');
          }
          if (data.recreate && (data.recreate.status === 'backing_up' || data.recreate.status === 'recreating')) {
            seenDone.current = false;
            setJob(data.recreate);
            startPolling();
          }
        }
      } catch { /* ignore */ }
    })();
    return () => controller.abort();
  }, [active, agentName, startPolling]);

  const handleRecreate = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setShowConfirm(false);
    // A discovery read still in flight describes the previous job: it must not paint its
    // failure over this new run (abortRef is the mount discovery's controller here).
    abortRef.current?.abort();
    setStarting(true);
    setError('');
    setWarning(null);
    try {
      const res = await fetch(`/api/agents/${agentName}/recreate`, { method: 'POST' });
      const data = await res.json();
      if (res.status === 202 && data.started) {
        onStarted?.();
        if (!aliveRef.current) return;
        seenDone.current = false;
        setJob({ status: 'backing_up', image: null, backupFile: null, backupPercent: null, error: null });
        startPolling();
      } else if (aliveRef.current) {
        setError(data.error || 'Recreate failed');
      }
    } catch (e: unknown) {
      if (aliveRef.current) setError((e as Error).message || 'Network error');
    }
    startingRef.current = false;
    if (aliveRef.current) setStarting(false);
  };

  const running = job !== null;


  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
      <SectionHeader icon={<PackageIcon size={12} />} label="RECREATE" />
      {newBuildVersion && (
        <div style={{ padding: '8px 14px', fontSize: 11, color: 'var(--yellow)', borderBottom: '1px solid var(--border)' }}>
          ⚠ A newer build of OpenClaw {newBuildVersion} is downloaded. Recreate this agent to use it (a cold backup is taken first).
        </div>
      )}
      <div style={{ padding: '12px 14px' }}>
        {running && (
          <div style={{
            padding: '8px 12px',
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--violet)',
            background: 'rgba(146,91,252,0.08)',
            border: '1px solid rgba(146,91,252,0.25)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginBottom: 8,
          }}>
            <span style={{
              display: 'inline-block',
              width: 8, height: 8,
              borderRadius: '50%',
              background: 'var(--violet)',
              animation: 'pulse 1s infinite',
              flexShrink: 0,
            }} />
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
              {job.status === 'backing_up' ? (
                <>
                  Backing up {job.backupFile ?? '…'}
                  <span style={{ whiteSpace: 'nowrap' }}>
                    {' '}{job.backupPercent !== null ? `— ${job.backupPercent}% ` : ''}(the agent restarts when done)
                  </span>
                </>
              ) : 'Recreating container…'}
            </span>
          </div>
        )}
        <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
          Takes an automatic cold backup — the agent stops for it — then rebuilds the container on the same OpenClaw version, keeping workspace, config, credentials and state. To move to a newer OpenClaw version, use Update above.
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          {portsDiffer && <Pill tone="warning" title="Recreate to apply the Remote access setting">Ports: {agentPortsLabel(hostIp)}</Pill>}
          {(!portsDiffer || agentRunning) && <Button type="button" variant="secondary" size="sm" loading={running || starting} disabled={running || starting || !!agentBusy} onClick={() => setShowConfirm(true)}>
            {starting ? 'Starting…' : running ? 'Recreating…' : 'Recreate Container'}
          </Button>}
        </div>
        {error && <div style={{ fontSize: 11, color: '#ef4444', marginTop: 6 }}>{error}</div>}
        {warning && <div role="status" style={{ fontSize: 11, color: 'var(--yellow)', marginTop: 6 }}>{warning}</div>}
      </div>
      <ConfirmModal
        open={active && showConfirm}
        onClose={() => setShowConfirm(false)}
        onConfirm={handleRecreate}
        title="Recreate Container"
        message={`Recreate the container of "${displayName || agentName}"?\n\nAn automatic cold backup is taken first — the agent stops for it — then the container is rebuilt on the current build of its OpenClaw version (a newer build if one was downloaded). Workspace, credentials, and state are preserved in the persistent volume. If the backup fails, the recreate is aborted and the agent is started again.`}
        confirmLabel="Recreate"
        cancelLabel="Cancel"
        tone="warning"
      />
    </div>
  );
}

/* ─── Channel section - Telegram ─── */

function ChannelSection({ active, agentId, displayName, modelMissing }: { active: boolean; agentId: string; displayName: string; modelMissing: boolean }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ telegram: boolean } | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  const doFetchPreview = useCallback(() => {
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    fetch(`/api/agents/${encodeURIComponent(agentId)}/channels`, { signal: controller.signal })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data && !controller.signal.aborted) {
          setPreview({
            telegram: data.telegram?.connected === true,
          });
        }
      })
      .catch((e: any) => {
        if (e?.name !== 'AbortError') { /* ignore aborted */ }
      });
  }, [agentId]);

  useEffect(() => {
    if (!active) return;
    doFetchPreview();
    return () => { previewAbortRef.current?.abort(); };
  }, [active, doFetchPreview]);

  return (
    <>
      <div style={{ border: '1px solid var(--border)', borderRadius: 0, background: 'var(--bg)', overflow: 'hidden' }}>
        <SectionHeader icon={<LinkIcon size={12} />} label="CHANNELS" />
        <div style={{ padding: '12px 14px' }}>
          <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {preview === null ? (
              <span style={{ color: 'var(--text-dim)' }}>Loading...</span>
            ) : (
              <>
                <Badge tone={preview.telegram ? 'success' : 'neutral'}>
                  <span style={{ fontSize: 9 }}>{preview.telegram ? 'TG: Connected' : 'TG: Not Set'}</span>
                </Badge>
              </>
            )}
          </div>
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Manage Channels
          </Button>
        </div>
      </div>
      <ChannelManager
        active={active}
        agentId={agentId}
        displayName={displayName}
        modelMissing={modelMissing}
        open={open}
        onClose={() => { setOpen(false); doFetchPreview(); }}
      />
    </>
  );

}
