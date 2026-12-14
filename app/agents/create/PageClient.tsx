'use client';

import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { Button, CpuLimitPicker, Input, MemoryLimitPicker, Select, Surface, Switch, TemplateOption, readCpuLimitInput, showToast, useDockerTotalMb } from '../../components/ui';
import { OpenControlUiButton, useControlUiPublicUrl } from '../BrowserAccessSection';
import { DEFAULT_BLOCK_SIZE, findAvailablePortBlock, validatePortInput } from '@/lib/agent-ports';
import { gb, memoryLimitPolicyError } from '@/lib/agent-resource-policy';
import type { AgentResourcePreview } from '@/lib/agent-resource-preflight';
import type { CreateWarning } from '@/lib/agent-create-warnings';
import { apiFetch } from '@/lib/apiFetch';

interface TemplateInfo {
  id: string;
  files: string[];
}

interface ModelInfo {
  id: string;
  name: string;
  provider: string;
}

interface Props {
  templates: TemplateInfo[];
  models: ModelInfo[];
  usedNames: string[];
  usedPorts: number[];
  /** The global default (Configuration page): only prefills the memory limit field. */
  defaultMemoryLimitMb?: number | null;
  openclawVersion: string | null;
}

type Step = 'template' | 'config' | 'creating' | 'done' | 'error';

const WARNING_ACTIONS: Record<CreateWarning['step'], { label: string; href: (agentPath: string) => string }> = {
  // setup=1 opens model setup when the agent has no primary; the hash scrolls to the Model section otherwise.
  config: { label: 'Check the model', href: (agentPath) => `${agentPath}&setup=1#model-section` },
  runtime: { label: 'Open the agent', href: (agentPath) => agentPath },
  provider: { label: 'Open Gateway', href: () => '/gateway' },
  token: { label: 'Open Agents', href: () => '/agents' },
};

const REV4A_PORT = 3740;


// ─── Toast ───
function Toast({ message, type, onClose }: { message: string; type: 'success' | 'error'; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 4000);
    return () => clearTimeout(timer);
  }, [onClose]);

  return (
    <div style={{
      position: 'fixed', bottom: 24, right: 24, zIndex: 9999,
      padding: '12px 20px', borderRadius: 0, fontSize: 13,
      background: type === 'success' ? '#1a3a1a' : '#3a1a1a',
      border: `1px solid ${type === 'success' ? '#22c55e' : '#ef4444'}`,
      color: type === 'success' ? '#bbf7d0' : '#fecaca',
      boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
      animation: 'fadeIn 0.3s ease',
      maxWidth: 400,
    }}>
      <style>{`@keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }`}</style>
      {type === 'success' ? '✓ ' : '✗ '}{message}
    </div>
  );
}

export default function CreatePageClient({ templates, models, usedNames, usedPorts: initialUsedPorts, defaultMemoryLimitMb = null, openclawVersion }: Props) {
  const router = useRouter();

  const [step, setStep] = useState<Step>('template');
  // The create response is not streamed: after 60 s of waiting, say the start is slow, not stuck.
  const [slowCreate, setSlowCreate] = useState(false);
  useEffect(() => {
    if (step !== 'creating') { setSlowCreate(false); return; }
    const t = setTimeout(() => setSlowCreate(true), 60_000);
    return () => clearTimeout(t);
  }, [step]);
  const [selectedTemplate, setSelectedTemplate] = useState<string>('');
  const [agentName, setAgentName] = useState('');
  const [portRangeOverride, setPortRangeOverride] = useState<string | null>(null);
  // null means no limit. The picker opens on the global default, which is none unless set.
  const [memoryLimitMb, setMemoryLimitMb] = useState<number | null>(defaultMemoryLimitMb ?? null);
  const [memoryError, setMemoryError] = useState('');
  const [cpuDefaults, setCpuDefaults] = useState<{ cpuLimitCores: number | null; hostCores: number | null } | null>();
  const [cpuOverride, setCpuOverride] = useState<string | null>(null);
  const cpuValue = cpuOverride ?? cpuDefaults?.cpuLimitCores?.toString() ?? '';
  const hostCores = cpuDefaults?.hostCores ?? null;
  const cpuLimit = readCpuLimitInput(cpuValue, hostCores);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch('/api/agent-defaults', { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Error ${res.status}`);
        const defaults = await res.json();
        if (!controller.signal.aborted) setCpuDefaults(defaults);
      })
      .catch(() => { if (!controller.signal.aborted) setCpuDefaults(null); });
    return () => controller.abort();
  }, []);
  const dockerTotalMb = useDockerTotalMb();
  const [memoryCheck, setMemoryCheck] = useState<AgentResourcePreview | null>(null);
  const [checkingMemory, setCheckingMemory] = useState<'automatic' | 'retry' | null>('automatic');
  const [newAgentNonce, setNewAgentNonce] = useState(0);
  const memoryCheckAbort = useRef<AbortController | null>(null);
  const checkMemory = useCallback(async (limitMb: number | null, signal: AbortSignal) => {
    if (signal.aborted) return;
    const query = limitMb === null ? '' : `?limitMb=${limitMb}`;
    const checkError = 'Could not check Docker memory. Try again later.';
    try {
      const response = await fetch(`/api/agents/create/resources${query}`, { signal, cache: 'no-store' });
      const data: AgentResourcePreview | null = await response.json();
      if (signal.aborted) return;
      const validSuccess = data?.ok === true && Number.isFinite(data.breakdown?.requiredMb)
        && Number.isFinite(data.breakdown?.dockerTotalMb);
      if (response.ok && (data?.ok === false || validSuccess)) {
        setMemoryCheck(data);
      } else {
        setMemoryCheck({ ok: false, code: 'request-failed', error: (data?.ok === false && data.error) || checkError });
      }
    } catch (error) {
      if (!signal.aborted && (error as Error).name !== 'AbortError') {
        setMemoryCheck({ ok: false, code: 'request-failed', error: checkError });
      }
    } finally {
      if (!signal.aborted) setCheckingMemory(null);
    }
  }, []);

  useEffect(() => {
    if (memoryError) {
      setMemoryCheck(null);
      return;
    }
    const controller = new AbortController();
    memoryCheckAbort.current = controller;
    setCheckingMemory('automatic');
    const timer = setTimeout(() => void checkMemory(memoryLimitMb, controller.signal), 400);
    return () => {
      clearTimeout(timer);
      memoryCheckAbort.current?.abort();
    };
  }, [checkMemory, memoryLimitMb, memoryError, newAgentNonce]);

  const checkMemoryAgain = () => {
    memoryCheckAbort.current?.abort();
    const controller = new AbortController();
    memoryCheckAbort.current = controller;
    setCheckingMemory('retry');
    void checkMemory(memoryLimitMb, controller.signal);
  };

  const memoryRefusal = memoryCheck?.ok === false && memoryCheck.code === 'insufficient-host' ? memoryCheck.breakdown : undefined;
  const retryMemoryButton = (
    <Button type="button" size="sm" onClick={checkMemoryAgain} loading={checkingMemory === 'retry'}>
      {checkingMemory === 'retry' ? 'Checking…' : 'Check again'}
    </Button>
  );
  // The picker remounts when the step is revisited and opens on the chosen size (none if it was invalid): drop the stale error.
  useEffect(() => { if (step !== 'config') setMemoryError(''); }, [step]);
  // The server render seeds this; the same endpoint the Edit panel uses refreshes it, so
  // both flows validate against the same numbers (every container, running or stopped).
  // On reset, leave the range blank until the refreshed ports arrive.
  const [usedPorts, setUsedPorts] = useState<number[] | null>(initialUsedPorts);
  const portsAbort = useRef<AbortController | null>(null);
  const defaultPort = useMemo(() => usedPorts ? findAvailablePortBlock(new Set(usedPorts)) : null, [usedPorts]);
  const portRange = portRangeOverride ?? (defaultPort === null ? '' : `${defaultPort}-${defaultPort + DEFAULT_BLOCK_SIZE - 1}`);

  useEffect(() => {
    const controller = new AbortController();
    portsAbort.current = controller;
    fetch('/api/agents/ports', { signal: controller.signal, cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ports?: number[] } | null) => {
        if (!controller.signal.aborted && data && Array.isArray(data.ports)) setUsedPorts(data.ports);
      })
      .catch(() => { /* the server still validates on submit */ });
    return () => controller.abort();
  }, [newAgentNonce]);
  const [selectedModel, setSelectedModel] = useState(models[0]?.id ?? '');
  const [noModel, setNoModel] = useState(false);
  const [fallbacks] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [result, setResult] = useState<{ containerName: string; displayName: string; containerId: string; port: number; noModel: boolean; warnings: CreateWarning[] } | null>(null);
  const publicUrl = useControlUiPublicUrl(result?.noModel ? undefined : result?.containerName);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const handleSelectTemplate = (id: string) => {
    setSelectedTemplate(id);
    setAgentName('');
    setPortRangeOverride(null);
  };

  const nameError = useMemo(() => {
    if (!agentName) return '';
    if (agentName.length > 128) return 'Name too long (max 128 chars)';
    if (usedNames.includes(agentName)) return 'Name is already in use by another agent';
    return '';
  }, [agentName, usedNames]);

  const portError = useMemo(() => {
    if (!portRange.trim()) return '';
    const res = validatePortInput(portRange, new Set(usedPorts));
    return res.valid ? '' : res.error;
  }, [portRange, usedPorts]);

  const canProceed = (): boolean => {
    if (step === 'template') return selectedTemplate !== '';
    if (step === 'config') return agentName.length > 0 && !nameError && !portError && !memoryError && !memoryLimitPolicyError(openclawVersion, memoryLimitMb)
      && !cpuLimit.error && (cpuDefaults !== undefined || cpuOverride !== null);
    return false;
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setStep('creating');
    setErrorMsg('');

    try {
      const body: Record<string, unknown> = {
        name: agentName,
        template: selectedTemplate,
      };
      // Only a range the user typed: the suggestion may be taken by another create meanwhile, and the server
      // then picks the next free block instead of refusing.
      if (portRangeOverride?.trim()) body.portRange = portRangeOverride.trim();
      if (noModel || models.length === 0) {
        body.noModel = true;
      } else {
        // Always one of the models on screen: a stale selection never reaches the server.
        const model = models.some((m) => m.id === selectedModel) ? selectedModel : models[0]?.id;
        if (model) body.model = model;
        if (fallbacks.length > 0) body.fallbacks = fallbacks;
      }
      if (memoryLimitMb !== null) body.memoryLimitMb = memoryLimitMb;
      if (cpuLimit.cores !== null) body.cpuLimitCores = cpuLimit.cores;

      const res = await fetch('/api/agents/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await res.json();

      if (!res.ok || !data.success) {
        if (res.status === 409 && data.resources) {
          memoryCheckAbort.current?.abort();
          setCheckingMemory(null);
          setMemoryCheck({ ok: false, code: data.code, error: data.error, breakdown: data.resources });
          setStep('config');
          setSubmitting(false);
          return;
        }
        setErrorMsg(data.error || 'Unknown error');
        setStep('error');
        setSubmitting(false);
        return;
      }

      setSubmitting(false);
      // Only steps this page knows how to explain; anything else (an older or newer server) is ignored.
      const warnings: CreateWarning[] = Array.isArray(data.warnings)
        ? data.warnings.filter((w: unknown): w is CreateWarning => !!w && typeof w === 'object'
          && typeof (w as CreateWarning).step === 'string' && Object.hasOwn(WARNING_ACTIONS, (w as CreateWarning).step)
          && typeof (w as CreateWarning).message === 'string')
        : [];
      setResult({ ...data, warnings });
      setStep('done');
      if (warnings.length) {
        showToast(`Agent "${agentName}" created with warnings`, 'info');
      } else {
        setToast({ message: `Agent "${agentName}" deployed successfully`, type: 'success' });
      }
    } catch (e: unknown) {
      // The request may still be running on the server (a proxy can drop a long create): say so, so a
      // retry is not made blindly and does not deploy a second agent.
      setErrorMsg(`${(e as Error).message || 'Network error'}. The connection was lost before Rev4a answered: the agent may still be created. Check the Agents page before trying again.`);
      setStep('error');
      setSubmitting(false);
    }
  };

  // Template description helper
  const templateDescription = (id: string): string => {
    const descs: Record<string, string> = {
      custom: 'Blank slate. No preset identity — the agent will introduce itself and you define everything together.',
    };
    return Object.hasOwn(descs, id) ? descs[id] : 'Custom agent template';
  };

  const prebuiltTemplates = templates.filter(t => t.id !== 'custom');

  return (
    <div className="create-agent-page">
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}

      <h1 style={{ fontSize: 20, fontWeight: 500, marginBottom: 24, color: 'var(--violet)' }}>
        Create Agent
      </h1>

      {/* ─── Step: Template ─── */}
      {step === 'template' && (
        <div>
          <div style={{ fontSize: 12, color: '#888', marginBottom: 16, letterSpacing: '0.05em' }}>
            STEP 1 OF 2 &middot; SELECT TEMPLATE
          </div>

          {/* ── Custom: blank slate ── */}
          <div style={{ marginBottom: 24 }}>
            <div style={{
              fontSize: 10, color: 'var(--violet)', textTransform: 'uppercase',
              letterSpacing: '0.08em', marginBottom: 8,
            }}>
              Start from scratch
            </div>
            <button
              type="button"
              onClick={() => handleSelectTemplate('custom')}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 12,
                width: '100%',
                padding: '16px',
                textAlign: 'left',
                fontSize: 14,
                fontFamily: 'var(--font-mono-stack)',
                color: 'var(--text)',
                cursor: 'pointer',
                outline: 'none',
                transition: 'background 0.1s, border-color 0.1s',
                background: selectedTemplate === 'custom' ? 'var(--violet-bg)' : 'transparent',
                border: `1px solid ${selectedTemplate === 'custom' ? 'var(--violet)' : 'var(--border)'}`,
              }}
            >
              <span style={{
                width: 32,
                height: 32,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: selectedTemplate === 'custom' ? 'var(--violet)' : 'var(--border)',
                color: selectedTemplate === 'custom' ? '#111' : '#666',
                fontSize: 14,
                fontWeight: 600,
                flexShrink: 0,
              }}>
                +
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 500, fontSize: 14 }}>Custom Agent</div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>
                  Blank slate. No preset identity &mdash; the agent will introduce itself and you define everything together.
                </div>
              </div>
            </button>
          </div>

          {/* ── Pre-built templates ── */}
          {prebuiltTemplates.length > 0 && (
            <>
              <div style={{
                fontSize: 10, color: '#888', textTransform: 'uppercase',
                letterSpacing: '0.08em', marginBottom: 8,
              }}>
                Pre-built templates
              </div>
              <div style={{ display: 'grid', gap: 8 }}>
                {prebuiltTemplates.map((t) => (
                  <TemplateOption
                    key={t.id}
                    id={t.id}
                    selected={selectedTemplate === t.id}
                    description={templateDescription(t.id)}
                    onClick={() => handleSelectTemplate(t.id)}
                    badge={undefined}
                  />
                ))}
              </div>
            </>
          )}

          <div style={{ marginTop: 24, display: 'flex', justifyContent: 'space-between' }}>
            <Button variant="ghost" size="md" onClick={() => router.push('/agents')}>
              Cancel
            </Button>
            <Button variant="primary" size="md" onClick={() => setStep('config')} disabled={!canProceed()}>
              Next
            </Button>
          </div>
        </div>
      )}

      {/* ─── Step: Config ─── */}
      {step === 'config' && (
        <div>
          <div style={{ fontSize: 12, color: '#888', marginBottom: 16, letterSpacing: '0.05em' }}>
            STEP 2 OF 2 &middot; CONFIGURE AGENT
          </div>

          {/* Name */}
          <div style={{ marginBottom: 16 }}>
            <Input
              label="Agent Name"
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              placeholder="My Agent 🤖"
              error={nameError}
            />
          </div>

          {/* Template info */}
          <div style={{ marginBottom: 16, border: '1px solid var(--border)', borderRadius: 0, padding: '10px 14px', background: 'var(--bg)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>TEMPLATE</div>
                <div style={{ fontSize: 14, fontWeight: 500 }}>{selectedTemplate}</div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setStep('template')}>
                Change
              </Button>
            </div>
            <div style={{ fontSize: 11, color: '#666', marginTop: 6 }}>{templateDescription(selectedTemplate)}</div>
          </div>

          {/* Port */}
          <div style={{ marginBottom: 16 }}>
            <Input
              label="Host Port"
              value={portRange}
              onChange={(e) => setPortRangeOverride(e.target.value.replace(/[^0-9-]/g, '').slice(0, 11))}
              placeholder="3700-3709"
              error={portError}
            />
            <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 4 }}>
              Port range (e.g. 3700-3709) or single port (e.g. 3700). Default: 10-port block; left as suggested, the next free block is used if this one is taken meanwhile. Port 3740 is reserved.
            </div>
          </div>

          {/* Memory limit */}
          <div style={{ marginBottom: 16 }}>
            <MemoryLimitPicker
              value={memoryLimitMb}
              dockerTotalMb={dockerTotalMb}
              openclawVersion={openclawVersion}
              enforceVersionFloor
              onChange={(mb, error) => { setMemoryLimitMb(mb); setMemoryError(error); }}
            />
          </div>

          <div style={{ marginBottom: 16 }}>
            <CpuLimitPicker value={cpuValue} onChange={setCpuOverride} hostCores={hostCores} />
            {cpuDefaults === undefined && <div className="ui-text-small ui-muted">Loading the CPU limit default…</div>}
            {cpuDefaults === null && <div className="ui-text-small ui-muted">Could not load the CPU limit default. Enter a limit or leave it blank.</div>}
          </div>

          <section aria-labelledby="create-memory-check" className="ui-text-small" style={{ marginBottom: 16, overflowWrap: 'anywhere' }}>
            <div id="create-memory-check" style={{ marginBottom: 6 }}>Memory check</div>
            <div aria-live="polite">
              {memoryError && <div className="ui-muted">Fix the memory limit to check memory.</div>}
              {!memoryError && checkingMemory && <div className="ui-muted">Checking memory…</div>}
              {!memoryError && checkingMemory !== 'automatic' && memoryCheck && (
                memoryCheck.ok ? (
                  <div className="ui-muted">
                    Memory: needs {gb(memoryCheck.breakdown.requiredMb, false)} of {gb(memoryCheck.breakdown.dockerTotalMb)} available in Docker.
                  </div>
                ) : memoryRefusal ? (
                  <Surface tone="danger" compact>
                    <div>{memoryCheck.error}</div>
                    <ul style={{ margin: '8px 0', paddingLeft: 20 }}>
                      <li>New agent · {gb(memoryRefusal.target.reserveMb)}</li>
                      {memoryRefusal.others.map((entry, index) => (
                        <li key={index}>
                          {entry.name || entry.agentId || 'Container'} · {gb(entry.reservedMb)}
                          {entry.basis === 'claim' && ' (in-flight reservation)'}
                        </li>
                      ))}
                      <li>Kept free · {gb(memoryRefusal.headroomMb)}</li>
                      <li>Total · {gb(memoryRefusal.requiredMb)} needed of {gb(memoryRefusal.dockerTotalMb)} available in Docker</li>
                    </ul>
                    {retryMemoryButton}
                  </Surface>
                ) : (
                  <div>
                    <div className="ui-muted">Memory check unavailable: {memoryCheck.error}</div>
                    {retryMemoryButton}
                  </div>
                )
              )}
            </div>
          </section>

          {/* Model */}
          <div style={{ marginBottom: 16 }}>
            {models.length === 0 ? (
              <>
                <label style={{ display: 'block', fontSize: 12, color: '#888', marginBottom: 6 }}>Model (optional)</label>
                <Surface compact>
                  No model available yet. After creating the agent, connect your ChatGPT or Claude subscription, or add an API key in the Gateway.
                </Surface>
              </>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                <Select
                  label="Model (optional)"
                  options={models.map((m) => ({ value: m.id, label: `${m.name} (${m.provider})` }))}
                  value={selectedModel}
                  onChange={(e) => setSelectedModel(e.target.value)}
                  disabled={noModel}
                />
                <Switch checked={noModel} onChange={setNoModel} label="No model — I will use a subscription" />
                {noModel && (
                  <div className="ui-muted ui-text-small">Connect a ChatGPT or Claude subscription after creating the agent.</div>
                )}
              </div>
            )}
          </div>

          {/* Buttons */}
          <div style={{ marginTop: 24, display: 'flex', gap: 12, justifyContent: 'space-between' }}>
            <Button variant="ghost" size="md" onClick={() => setStep('template')}>
              Back
            </Button>
            <Button variant="primary" size="md" onClick={handleSubmit} disabled={!canProceed() || submitting} loading={submitting}>
              Deploy Agent
            </Button>
          </div>
        </div>
      )}

      {/* ─── Step: Creating ─── */}
      {step === 'creating' && (
        <div style={{ textAlign: 'center', padding: 40 }}>
          <div style={{ fontSize: 14, color: '#888', marginBottom: 16 }}>Creating agent container...</div>
          {slowCreate && (
            <div style={{ fontSize: 12, color: '#888', marginBottom: 16 }}>
              Still starting: the first start can take a few minutes (up to 5 when the agent image runs emulated on this machine).
            </div>
          )}
          <div className="ui-spinner ui-spinner--lg" style={{ margin: '0 auto' }} />
        </div>
      )}

      {/* ─── Step: Done ─── */}
      {step === 'done' && result && (
        <div>
          {result.warnings.length > 0 ? (
            <div style={{ marginBottom: 20 }}>
              <Surface tone="warning" compact>
                <h2 style={{ color: 'var(--yellow)', fontSize: 16, fontWeight: 500, margin: '0 0 8px' }}>
                  Agent created with warnings
                </h2>
                <ul className="ui-text-small" style={{ margin: '8px 0', paddingLeft: 20 }}>
                  {result.warnings.map(({ step, message }, index) => <li key={`${step}-${index}`}>{message}</li>)}
                </ul>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {[...new Set(result.warnings.map(({ step }) => step))].map((step) => {
                    const { label, href } = WARNING_ACTIONS[step];
                    const agentPath = `/agents?agent=${encodeURIComponent(result.containerName)}`;
                    return (
                      <Button key={step} type="button" size="sm" onClick={() => router.push(href(agentPath))}>
                        {label}
                      </Button>
                    );
                  })}
                </div>
                <div className="ui-text-small" style={{ marginTop: 12 }}>
                  Container: <span style={{ fontFamily: 'var(--font-mono-stack)' }}>{result.containerId}</span>
                </div>
                <div className="ui-text-small">Name: {result.displayName || result.containerName}</div>
                <div style={{ marginTop: 8 }}>
                  {result.noModel ? (
                    !result.warnings.some(({ step }) => step === 'config') && (
                      <Button type="button" variant="primary" onClick={() => router.push(`/agents?agent=${encodeURIComponent(result.containerName)}&setup=1`)}>
                        Set up the model
                      </Button>
                    )
                  ) : (
                    <OpenControlUiButton agentId={result.containerName} publicUrl={publicUrl} label="Open Control UI ↗" />
                  )}
                </div>
              </Surface>
            </div>
          ) : (
            <div style={{
              border: '1px solid #22c55e', borderRadius: 0, padding: 20, background: 'rgba(34,197,94,0.06)', marginBottom: 20,
            }}>
              <div style={{ color: '#22c55e', fontSize: 16, fontWeight: 500, marginBottom: 8 }}>✓ Agent deployed</div>
              <div style={{ fontSize: 13, color: '#888', marginBottom: 4 }}>
                Container: <span style={{ color: 'var(--text)', fontFamily: 'var(--font-mono-stack)' }}>{result.containerId}</span>
              </div>
              <div style={{ fontSize: 13, color: '#888', marginBottom: 4 }}>
                Name: <span style={{ color: 'var(--text)' }}>{result.displayName || result.containerName}</span>
              </div>
              <div style={{ marginTop: 8 }}>
                {result.noModel ? (
                  <Button type="button" variant="primary" onClick={() => router.push(`/agents?agent=${encodeURIComponent(result.containerName)}&setup=1`)}>
                    Set up the model
                  </Button>
                ) : (
                  <OpenControlUiButton agentId={result.containerName} publicUrl={publicUrl} label="Open Control UI ↗" />
                )}
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 12 }}>
            <Button variant="ghost" size="md" onClick={() => { setToast(null); router.push('/agents'); }} style={{ flex: 1 }}>
              View All Agents
            </Button>
            <Button variant="primary" size="md" onClick={() => {
              memoryCheckAbort.current?.abort();
              portsAbort.current?.abort();
              setMemoryCheck(null);
              setCheckingMemory('automatic');
              setNewAgentNonce((nonce) => nonce + 1);
              setCpuOverride(null);
              setToast(null);
              setStep('template');
              setSelectedTemplate('');
              setAgentName('');
              setPortRangeOverride(null);
              setUsedPorts(null);
              setSelectedModel(models[0]?.id ?? '');
              setNoModel(false);
              setResult(null);
            }} style={{ flex: 1 }}>
              Create Another
            </Button>
          </div>
        </div>
      )}

      {/* ─── Step: Error ─── */}
      {step === 'error' && (
        <div>
          <div style={{
            border: '1px solid #ef4444', borderRadius: 0, padding: 20, background: 'rgba(239,68,68,0.06)', marginBottom: 20,
          }}>
            <div style={{ color: '#ef4444', fontSize: 16, fontWeight: 500, marginBottom: 8 }}>Failed to create agent</div>
            <div style={{ fontSize: 13, color: '#f87171', fontFamily: 'var(--font-mono-stack)', wordBreak: 'break-word' }}>
              {errorMsg}
            </div>
          </div>
          <Button variant="ghost" size="md" onClick={() => setStep('config')}>
            Back to Config
          </Button>
        </div>
      )}
    </div>
  );
}
