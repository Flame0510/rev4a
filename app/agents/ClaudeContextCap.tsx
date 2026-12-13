'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button, Select } from '@/app/components/ui';
import type { ClaudeContextStatus } from '@/lib/claude-context-cap';

const URL = '/api/subscriptions/anthropic/context';
const OPTIONS = [
  { value: '200000', label: '200k' },
  { value: '300000', label: '300k (default)' },
  { value: '400000', label: '400k' },
  { value: '500000', label: '500k' },
  { value: '1000000', label: '1M (no limit)' },
];

const unavailable: Record<NonNullable<ClaudeContextStatus['reason']>, string> = {
  'not-claude': 'This agent is not connected to Claude.',
  'unsupported-version': 'Needs OpenClaw 2026.10.10 or later.',
  'unknown-version': 'Not available for this OpenClaw version yet.',
  'replace-mode': 'The model list of this agent is managed by hand (models.mode replace).',
  'include': 'The configuration of this agent uses $include; set the limit by hand.',
  'invalid-shape': 'The agent’s Anthropic model configuration could not be read safely.',
  'custom-fields': 'This agent has hand-written model settings Rev4a cannot rewrite safely; set the limit by hand.',
  'catalogue-missing': 'The agent’s Anthropic model catalogue is unavailable.',
};

async function readResponse(response: Response): Promise<ClaudeContextStatus> {
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || 'Could not load the Claude context limit.');
  return data;
}

export default function ClaudeContextCap({ agentId, disabled, saving, onSavingChange }: {
  agentId: string;
  disabled: boolean;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
}) {
  const [status, setStatus] = useState<ClaudeContextStatus | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const readRef = useRef<AbortController | null>(null);
  const saveGeneration = useRef(0);
  const savingRef = useRef(false);
  /** This instance just finished a Save and already shows the PUT's status: skip the read that follows. */
  const justSavedRef = useRef(false);
  const helpId = useId();

  useEffect(() => {
    // A Save is running, here or in an instance this one replaced (the Model tab can remount the
    // control mid-Save; `saving` lives in the parent and survives that): read only once it is over,
    // so a read can never return the pre-Save value after the Save.
    if (saving || savingRef.current) return;
    if (justSavedRef.current) {
      justSavedRef.current = false;
      return;
    }
    readRef.current?.abort();
    const controller = new AbortController();
    const generation = saveGeneration.current;
    const isCurrent = () => !controller.signal.aborted && generation === saveGeneration.current;
    readRef.current = controller;
    setStatus(null);
    setSelection(null);
    setMessage(null);
    void fetch(`${URL}?agent=${encodeURIComponent(agentId)}`, { signal: controller.signal })
      .then(readResponse)
      .then((data) => {
        if (isCurrent()) setStatus(data);
      })
      .catch((error: Error) => {
        if (isCurrent() && error.name !== 'AbortError') {
          setMessage({ text: 'Could not read the Claude context limit.', error: true });
        }
      });
    return () => controller.abort();
  }, [agentId, saving]);

  if (!status || !status.supported) {
    return (
      <div role="status">
        Context limit · {status?.reason ? unavailable[status.reason] : message?.text ?? 'Checking…'}
      </div>
    );
  }

  const current = status.value === null ? '' : String(status.value);
  const options = OPTIONS.some((option) => option.value === current) ? OPTIONS : [
    {
      value: current,
      label: status.value === 'mixed' ? 'Mixed' : status.value === null ? 'Not set' : status.value.toLocaleString('en-US'),
      disabled: true,
    },
    ...OPTIONS,
  ];
  const dirty = selection !== null && selection !== current;

  const save = async () => {
    if (!dirty || disabled || savingRef.current) return;
    savingRef.current = true;
    saveGeneration.current++;
    readRef.current?.abort();
    onSavingChange(true);
    setMessage(null);
    try {
      const result = await readResponse(await fetch(URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: agentId, value: Number(selection) }),
      }));
      setStatus(result);
      setSelection(null);
      setMessage({ text: 'Context limit saved.', error: false });
    } catch (error) {
      setMessage({ text: (error as Error).message || 'Could not save the Claude context limit.', error: true });
    } finally {
      savingRef.current = false;
      justSavedRef.current = true;
      onSavingChange(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
        <Select
          label="Context limit"
          options={options}
          value={selection ?? current}
          disabled={disabled || saving}
          aria-describedby={helpId}
          onChange={(event) => {
            setSelection(event.target.value);
            setMessage(null);
          }}
        />
        <Button type="button" size="sm" loading={saving} disabled={disabled || saving || !dirty} onClick={save}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
      <div id={helpId}>
        Claude compacts the conversation when it reaches this size. Lower is cheaper per turn, with more frequent summaries. Running chats pick it up when they restart.
      </div>
      {message && <div role={message.error ? 'alert' : 'status'} style={{ color: message.error ? 'var(--red)' : 'var(--text-dim)' }}>{message.text}</div>}
    </div>
  );
}
