'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button, Select } from '@/app/components/ui';
import type { ClaudeContextStatus } from '@/lib/claude-context-cap';
import { CLAUDE_CONTEXT_UNAVAILABLE } from '@/lib/claude-context-messages';

const URL = '/api/subscriptions/anthropic/context';
const OPTIONS = [
  { value: '200000', label: '200k' },
  { value: '300000', label: '300k (default)' },
  { value: '400000', label: '400k' },
  { value: '500000', label: '500k' },
  { value: '1000000', label: '1M (no limit)' },
];

const unavailable = CLAUDE_CONTEXT_UNAVAILABLE;

async function readResponse(response: Response): Promise<ClaudeContextStatus> {
  // A proxy in front of Rev4a can answer a long Save with an HTML error page: never show a parser error.
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || `Could not reach the Claude context limit (HTTP ${response.status}).`);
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
  /** The agent whose Save just failed: the read that follows keeps the error and the unsaved choice. */
  const failedSaveRef = useRef<string | null>(null);
  const helpId = useId();
  const selectId = useId();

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
    if (failedSaveRef.current !== agentId) {
      setSelection(null);
      setMessage(null);
    }
    failedSaveRef.current = null;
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
      // Only a successful Save already shows the stored value; after a failure the next read must run.
      justSavedRef.current = true;
    } catch (error) {
      failedSaveRef.current = agentId;
      setMessage({ text: (error as Error).message || 'Could not save the Claude context limit.', error: true });
    } finally {
      savingRef.current = false;
      onSavingChange(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
      {/* The label sits outside the row, so Save gets exactly the height of the select. */}
      <label className="ui-field__label" htmlFor={selectId}>Context limit</label>
      <div className="context-limit__row">
        <Select
          id={selectId}
          options={options}
          value={selection ?? current}
          disabled={disabled || saving}
          aria-describedby={helpId}
          onChange={(event) => {
            setSelection(event.target.value);
            setMessage(null);
          }}
        />
        <Button type="button" variant="primary" size="sm" loading={saving} disabled={disabled || saving || !dirty} onClick={save}>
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
