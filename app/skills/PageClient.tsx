'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useResponsive } from '../design-system';
import { Button, Pill, LoadingSpinner, ListContainer, ListItem, ConfirmModal } from '../components/ui';

type BadgeColor = 'green' | 'red' | 'gray' | 'violet' | 'blue';

function Badge({ children, color }: { children: React.ReactNode; color: BadgeColor }) {
  const toneMap: Record<BadgeColor, 'success' | 'danger' | 'neutral' | 'accent' | 'info'> = {
    green: 'success', red: 'danger', gray: 'neutral', violet: 'accent', blue: 'info',
  };
  return <Pill tone={toneMap[color]}>{children}</Pill>;
}

function PanelTitle({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      padding: '10px 20px',
      fontSize: 10,
      letterSpacing: 2,
      color: 'var(--violet)',
      borderBottom: '1px solid var(--border)',
      background: 'var(--bg2)',
      textTransform: 'uppercase',
      flexShrink: 0,
      fontFamily: 'var(--font-mono-stack)',
    }}>
      {children}
    </div>
  );
}

function EmptyState({ message }: { message: string }) {
  return <div className="empty-state">{message}</div>;
}

function ErrorState({ message }: { message: string }) {
  return <div className="error-state">⚠ {message}</div>;
}

function LoadingState() {
  return <LoadingSpinner label="LOADING" compact />;
}

// ─── Skill type ──────────────────────────────────────────────────────────────

interface Skill {
  name: string;
  type: 'shared' | 'workspace' | 'bundled';
  description?: string;
  version?: string;
  path?: string;
  skillMdPath?: string;
  agentId?: string;
  containerName?: string;
  /** The agent's display name (AGENT_NAME); null when it has none. */
  agentName?: string | null;
  /** Rev4a's own shared skill: read-only here. */
  managed?: boolean;
}

// ─── SKILL.md read and draft ─────────────────────────────────────────────────

/** One SKILL.md on disk. Two agents can hold skills with the same name, so the name identifies nothing. */
interface SkillFile {
  path: string;
  containerName?: string;
}

/** The read of the selected skill's SKILL.md. Only `loaded` carries text, and that text may be empty. */
type SkillRead =
  | { status: 'loading'; file: SkillFile }
  | { status: 'loaded'; file: SkillFile; text: string }
  | { status: 'failed'; file: SkillFile; message: string };

/** The open editor: its text started as `source.text`, and SAVE writes to `source.file`. */
interface SkillDraft {
  skill: Skill;
  source: Extract<SkillRead, { status: 'loaded' }>;
  text: string;
}

function fileOf(skill: Skill): SkillFile | null {
  return skill.skillMdPath ? { path: skill.skillMdPath, containerName: skill.containerName } : null;
}

function sameFile(a: SkillFile | null | undefined, b: SkillFile | null | undefined): boolean {
  return !!a && !!b && a.path === b.path && (a.containerName || '') === (b.containerName || '');
}

function skillResponseError(message: unknown, status: number): string {
  return typeof message === 'string' && message.trim() ? message : `HTTP ${status}`;
}

export default function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Skill | null>(null);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [read, setRead] = useState<SkillRead | null>(null);
  const [draft, setDraft] = useState<SkillDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const isMobile = useResponsive('lg');
  const [mobileStep, setMobileStep] = useState(1);
  const [promoting, setPromoting] = useState<string | null>(null);
  const [deleteModalSkill, setDeleteModalSkill] = useState<Skill | null>(null);
  const [deleting, setDeleting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const readAbortRef = useRef<AbortController | null>(null);
  // Mirrors `read`, for the answers that arrive after the render that asked for them.
  const readRef = useRef<SkillRead | null>(null);
  const savingRef = useRef(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const mergedSignal = signal || controller.signal;
    try {
      const res = await fetch('/api/skills', { credentials: 'same-origin', signal: mergedSignal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!mergedSignal.aborted) setSkills(data.skills || []);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError((e as Error).message);
    } finally {
      if (!mergedSignal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => () => {
    readAbortRef.current?.abort();
    readRef.current = null;
  }, []);

  const searchLower = search.toLowerCase();
  const filtered = skills.filter(s => {
    const typeMatch = filter === 'all' || s.type === filter;
    if (!typeMatch) return false;
    if (!searchLower) return true;
    return s.name.toLowerCase().includes(searchLower) ||
      (s.description && s.description.toLowerCase().includes(searchLower));
  });

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3500);
  };

  const showRead = (next: SkillRead | null) => {
    readRef.current = next;
    setRead(next);
  };

  // Every read goes through here: it closes the editor and supersedes the read in flight.
  const startRead = async (file: SkillFile | null) => {
    readAbortRef.current?.abort();
    const controller = new AbortController();
    readAbortRef.current = controller;
    setDraft(null);
    showRead(file ? { status: 'loading', file } : null);
    if (!file) return;

    let result: SkillRead;
    try {
      const params = new URLSearchParams({ path: file.path });
      if (file.containerName) params.set('containerName', file.containerName);
      const res = await fetch(`/api/skills/save?${params.toString()}`, {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null);
      result = res.ok && typeof data?.content === 'string'
        ? { status: 'loaded', file, text: data.content }
        : { status: 'failed', file, message: skillResponseError(data?.error, res.status) };
    } catch (e) {
      result = { status: 'failed', file, message: (e as Error).message };
    }
    // A superseded or aborted read changes nothing.
    if (readAbortRef.current !== controller || controller.signal.aborted) return;
    showRead(result);
  };

  const handleSelect = (skill: Skill) => {
    setSelected(skill);
    if (isMobile) setMobileStep(2);
    startRead(fileOf(skill));
  };

  const handleRetry = () => {
    if (readRef.current?.status === 'failed') startRead(readRef.current.file);
  };

  const handleEdit = () => {
    const current = readRef.current;
    if (!selected || selected.type === 'bundled' || selected.managed) return;
    if (current?.status !== 'loaded' || !sameFile(current.file, fileOf(selected))) return;
    setDraft({ skill: selected, source: current, text: current.text });
  };

  const handleSave = async () => {
    if (!draft || savingRef.current) return;
    const { skill, source, text } = draft;
    savingRef.current = true;
    setSaving(true);
    let failure: string | null = null;
    try {
      const body: { skillPath: string; content: string; containerName?: string } = { skillPath: source.file.path, content: text };
      if (source.file.containerName) body.containerName = source.file.containerName;
      const res = await fetch('/api/skills/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok !== true) failure = skillResponseError(data?.error, res.status);
    } catch (e) {
      failure = (e as Error).message;
    }
    savingRef.current = false;
    setSaving(false);

    // The operator may have moved on while the save ran: only the file and read it started from are updated.
    const current = readRef.current;
    const onScreen = sameFile(current?.file, source.file);
    const label = `SKILL.md of "${skill.name}" (${typeLabel(skill)})`;
    if (failure !== null) {
      showToast(onScreen ? `Error: ${failure}` : `Error saving ${label}: ${failure}`);
      return;
    }
    showToast(onScreen ? 'SKILL.md saved' : `${label} saved`);
    if (current === source) {
      setDraft(null);
      showRead({ status: 'loaded', file: source.file, text });
    } else if (onScreen) {
      // Left and came back during the save: what was read meanwhile may be older than it.
      startRead(source.file);
    }
  };

  const handleDelete = async () => {
    if (!deleteModalSkill) return;
    setDeleting(true);
    try {
      const body: { skillName: string; containerName?: string } = { skillName: deleteModalSkill.name };
      if (deleteModalSkill.type === 'workspace' && deleteModalSkill.containerName) {
        body.containerName = deleteModalSkill.containerName;
      }
      const res = await fetch('/api/skills/delete', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.ok) {
        const label = deleteModalSkill.type === 'workspace' ? 'agent workspace' : 'shared skills';
        showToast(`Deleted "${deleteModalSkill.name}" from ${label}`);
        const gone = fileOf(deleteModalSkill);
        setSelected(current => current && (current === deleteModalSkill || sameFile(fileOf(current), gone)) ? null : current);
        if (sameFile(readRef.current?.file, gone)) startRead(null);
        await load();
      } else {
        showToast(`Error: ${data.error}`);
      }
    } catch (e) {
      showToast(`Error: ${(e as Error).message}`);
    } finally {
      setDeleting(false);
      setDeleteModalSkill(null);
    }
  };

  const handlePromote = async (skill: Skill) => {
    if (!skill.containerName) {
      showToast('Only agent workspace skills can be promoted');
      return;
    }
    setPromoting(skill.name);
    try {
      const res = await fetch('/api/skills/promote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ containerName: skill.containerName, skillName: skill.name }),
      });
      const data = await res.json();
      if (data.ok) {
        let message = `Promoted "${skill.name}" to shared skills${data.overwritten ? ' (overwritten)' : ''}`;
        if (data.skippedCount > 0) {
          const sample: string[] = data.skipped ?? [];
          message += ` — ${data.skippedCount} file${data.skippedCount === 1 ? '' : 's'} skipped`;
          if (sample.length) message += `: ${sample.join(', ')}${data.skippedCount > sample.length ? ', …' : ''}`;
        }
        showToast(message);
        await load();
      } else {
        showToast(`Error: ${data.error}`);
      }
    } catch (e) {
      showToast(`Error: ${(e as Error).message}`);
    } finally {
      setPromoting(null);
    }
  };

  const typeColor: Record<string, BadgeColor> = { shared: 'violet', workspace: 'green', bundled: 'blue' };

  const typeLabel = (s: Skill) => {
    if (s.agentId) return `agent:${s.agentName || s.agentId}`;
    return s.type;
  };

  const filters = ['all', 'shared', 'workspace', 'bundled'] as const;

  const filterCounts: Record<string, number> = {
    all: skills.length,
    shared: skills.filter(s => s.type === 'shared').length,
    workspace: skills.filter(s => s.type === 'workspace').length,
    bundled: skills.filter(s => s.type === 'bundled').length,
  };

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      flex: 1,
      background: 'var(--bg)',
      color: 'var(--text)',
      overflow: 'hidden',
    }}>
      <div style={{
        display: 'flex',
        alignItems: 'center',
        padding: '0 14px',
        height: 48,
        borderBottom: '1px solid var(--border)',
        background: 'var(--bg)',
        flexShrink: 0,
        boxSizing: 'border-box',
      }}>
        <span style={{ fontFamily: 'var(--font-serif-stack)', fontSize: '20px', letterSpacing: '4px', color: 'var(--violet)' }}>SKILLS</span>
      </div>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {isMobile && (
          <div style={{ display: 'flex', gap: 8, padding: '8px 10px', borderBottom: '1px solid var(--border)', background: 'var(--bg2)' }}>
            <Button variant={mobileStep === 1 ? 'primary' : 'ghost'} size="sm" onClick={() => setMobileStep(1)}>LIST</Button>
            <Button variant={mobileStep === 2 ? 'primary' : 'ghost'} size="sm" disabled={!selected} onClick={() => setMobileStep(2)}>EDITOR</Button>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', flex: 1, overflow: 'hidden' }}>
          {/* Side panel */}
          <ListContainer className={isMobile ? 'skills-list-pane--column' : undefined} style={{
            width: isMobile ? '100%' : 320,
            borderRight: isMobile ? 'none' : '1px solid var(--border)',
            borderBottom: isMobile ? '1px solid var(--border)' : 'none',
            display: isMobile && mobileStep !== 1 ? 'none' : 'flex',
            flexDirection: 'column',
          }}>
            <div className="ui-filter-bar" style={{ borderBottom: '1px solid var(--border)', padding: '8px 12px' }}>
              {filters.map(f => (
                <Button
                  key={f}
                  variant={filter === f ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setFilter(f)}
                >
                  {f.toUpperCase()} ({filterCounts[f] ?? 0})
                </Button>
              ))}
            </div>

            <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
              <input
                type="text"
                placeholder="Search skills…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                style={{
                  width: '100%',
                  padding: '6px 10px',
                  background: 'var(--bg)',
                  border: '1px solid var(--border)',
                  borderRadius: 0,
                  color: 'var(--text)',
                  fontFamily: 'var(--font-mono-stack)',
                  fontSize: 11,
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            <div className="skills-list-pane__items">
              {loading && <LoadingState />}
              {!loading && error && <ErrorState message={error} />}
              {!loading && !error && filtered.length === 0 && (
                <EmptyState message={search ? 'no skills match your search' : 'no skills found'} />
              )}
              {!loading && !error && filtered.map(s => (
                <ListItem
                  key={`${s.type}:${s.name}`}
                  active={selected?.name === s.name && selected?.type === s.type}
                  onClick={() => handleSelect(s)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.name}
                    </span>
                    <Badge color={typeColor[s.type] ?? 'gray'}>{typeLabel(s)}</Badge>
                  </div>
                  {s.description && (
                    <div style={{ fontSize: 10, color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>
                      {s.description}
                    </div>
                  )}
                </ListItem>
              ))}
            </div>
          </ListContainer>

          {/* Detail / Editor */}
          <div style={{ flex: 1, display: isMobile && mobileStep !== 2 ? 'none' : 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {!selected ? (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-dim)', fontFamily: 'var(--font-mono-stack)', fontSize: 12, padding: '24px 16px' }}>
                ← select a skill
              </div>
            ) : (
              <>
                <PanelTitle>SKILL — {selected.name}</PanelTitle>
                <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', background: 'var(--bg)' }}>
                  {selected.version && <div style={{ marginBottom: 8 }}><Badge color="gray">v{selected.version}</Badge></div>}
                  {selected.description && (
                    <div style={{ fontFamily: 'var(--font-mono-stack)', fontSize: 11, color: 'var(--text-dim)', marginBottom: 8, lineHeight: 1.5 }}>
                      {selected.description}
                    </div>
                  )}
                  {(selected.agentId || selected.containerName) && (
                    <div style={{ marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                      {selected.agentId && <Badge color="green">agent:{selected.agentName || selected.agentId}</Badge>}
                      {selected.containerName && (
                        <span title="Container name" style={{ fontFamily: 'var(--font-mono-stack)', fontSize: 10, color: 'var(--text-dim)' }}>
                          {selected.containerName}
                        </span>
                      )}
                    </div>
                  )}
                  {selected.path && (
                    <div style={{ fontFamily: 'var(--font-mono-stack)', fontSize: 10, color: 'var(--text-dim)', marginBottom: 10 }}>
                      {selected.path}
                    </div>
                  )}

                  {selected.managed && (
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 10 }}>Managed by Rev4a</div>
                  )}

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {!draft && selected.skillMdPath && selected.type !== 'bundled' && !selected.managed && (
                      <Button variant="secondary" size="sm" disabled={read?.status !== 'loaded'} onClick={handleEdit}>
                        EDIT SKILL.MD
                      </Button>
                    )}
                    {draft && (
                      <>
                        <Button variant="primary" size="sm" loading={saving} onClick={handleSave}>
                          {saving ? 'SAVING…' : 'SAVE'}
                        </Button>
                        <Button variant="secondary" size="sm" disabled={saving} onClick={() => setDraft(null)}>
                          CANCEL
                        </Button>
                      </>
                    )}
                    {selected.type === 'bundled' && selected.skillMdPath && (
                      <Badge color="gray">read-only (bundled)</Badge>
                    )}
                    {(selected.type === 'shared' || (selected.type === 'workspace' && selected.containerName)) && !selected.managed && !draft && (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => setDeleteModalSkill(selected)}
                      >
                        DELETE
                      </Button>
                    )}
                    {selected.type === 'workspace' && selected.containerName && !draft && (
                      <Button
                        variant="primary"
                        size="sm"
                        loading={promoting === selected.name}
                        onClick={() => handlePromote(selected)}
                      >
                        {promoting === selected.name ? 'PROMOTING…' : 'PROMOTE TO SHARED'}
                      </Button>
                    )}
                  </div>
                </div>

                <ConfirmModal
                  open={deleteModalSkill !== null}
                  onClose={() => setDeleteModalSkill(null)}
                  onConfirm={handleDelete}
                  title={`Delete ${deleteModalSkill?.type === 'workspace' ? 'workspace' : 'shared'} skill`}
                  message={`Are you sure you want to delete "${deleteModalSkill?.name ?? ''}"?\n\n` + (deleteModalSkill?.type === 'workspace' ? 'This will remove the skill from the agent\'s workspace.' : 'This will remove the skill from shared skills.') + `\n\nThis action cannot be undone.`}
                  confirmLabel={deleting ? 'DELETING…' : 'DELETE'}
                  cancelLabel="Cancel"
                  tone="danger"
                />

                <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                  {read?.status === 'loading' && <LoadingState />}
                  {read?.status === 'failed' && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: 16, overflowWrap: 'anywhere' }}>
                      <div role="alert">
                        <ErrorState message={`Could not read SKILL.md: ${read.message}`} />
                      </div>
                      <Button type="button" variant="secondary" size="sm" onClick={handleRetry}>Retry</Button>
                    </div>
                  )}
                  {draft && (
                    <textarea
                      value={draft.text}
                      onChange={e => setDraft({ ...draft, text: e.target.value })}
                      disabled={saving}
                      spellCheck={false}
                      style={{
                        flex: 1,
                        background: 'var(--bg)',
                        color: 'var(--text)',
                        fontFamily: 'var(--font-mono-stack)',
                        fontSize: 12,
                        border: 'none',
                        outline: 'none',
                        padding: 16,
                        resize: 'none',
                        lineHeight: 1.6,
                      }}
                    />
                  )}
                  {!draft && read?.status === 'loaded' && read.text !== '' && (
                    <pre style={{
                      flex: 1,
                      overflowY: 'auto',
                      margin: 0,
                      padding: 16,
                      fontFamily: 'var(--font-mono-stack)',
                      fontSize: 11,
                      color: 'var(--text-dim)',
                      lineHeight: 1.6,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}>
                      {read.text}
                    </pre>
                  )}
                  {!draft && read?.status === 'loaded' && read.text === '' && (
                    <EmptyState message="SKILL.md is empty" />
                  )}
                  {!selected.skillMdPath && (
                    <EmptyState message="no SKILL.md found for this skill" />
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {toastMsg && (
          <div style={{
            position: 'fixed', bottom: 24, right: 24,
            background: 'var(--bg2)', border: '1px solid var(--violet)',
            color: 'var(--text)', fontFamily: 'var(--font-mono-stack)',
            fontSize: 12, padding: '10px 18px', borderRadius: 0,
            zIndex: 1000,
          }}>
            {toastMsg}
          </div>
        )}
      </div>
    </div>
  );
}
