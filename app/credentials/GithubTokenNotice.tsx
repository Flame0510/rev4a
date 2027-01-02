import { useEffect, useRef, useState } from 'react';
import { Button, Modal, showToast } from '@/app/components/ui';

export interface GithubTokenEntry {
  container: string;
  profileId: string;
}

interface AgentRow {
  container: string;
  displayName: string | null;
  running: boolean;
}

interface LifecycleRow extends AgentRow {
  agentId: string;
}

export function mergeGithubTokenEntries(current: GithubTokenEntry[], containers: string[], profileId: string) {
  const merged = new Map(current.map((entry) => [entry.container, entry]));
  for (const container of containers) merged.set(container, { container, profileId });
  return [...merged.values()];
}

export function githubTokenRows(entries: GithubTokenEntry[], agents: Record<string, AgentRow>) {
  return entries.map((entry) => {
    const agent = Object.hasOwn(agents, entry.container) ? agents[entry.container] : undefined;
    return { entry, label: agent?.displayName || entry.container, stopped: agent?.running === false };
  });
}

export function githubTokenRestartTarget(container: string, agents: LifecycleRow[]) {
  // Assignment keys are Docker names, but lifecycle routes expect the AGENT_ID label.
  const agent = agents.find((row) => row.container === container);
  return agent?.agentId || null;
}

export function GithubTokenNotice({ entries, agents, onClear, onComplete }: {
  entries: GithubTokenEntry[];
  agents: Record<string, AgentRow>;
  onClear: () => void;
  onComplete: (completed: GithubTokenEntry[]) => void;
}) {
  const [restarting, setRestarting] = useState(false);
  const [errors, setErrors] = useState(new Map<GithubTokenEntry, string>());
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const rows = githubTokenRows(entries, agents);

  const close = () => {
    if (request.current) return;
    setErrors(new Map());
    onClear();
  };
  const restart = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRestarting(true);
    setErrors(new Map());
    const completed: GithubTokenEntry[] = [];
    const failed = new Map<GithubTokenEntry, string>();
    let inventory: LifecycleRow[] | undefined;
    let count = 0;
    try {
      for (const { entry } of rows) {
        try {
          if (!inventory) {
            const response = await fetch('/api/credentials/assignments', {
              signal: controller.signal, cache: 'no-store',
            });
            if (!response.ok) throw new Error('Could not check the agent’s status.');
            inventory = ((await response.json()) as { agents: LifecycleRow[] }).agents;
          }
          const target = githubTokenRestartTarget(entry.container, inventory);
          if (!target) throw new Error('Could not find the agent.');
          const response = await fetch(`/api/agents/${encodeURIComponent(target)}/lifecycle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'restart', onlyIfRunning: true }),
            signal: controller.signal,
          });
          const answer = await response.json().catch(() => null);
          if (!response.ok) throw new Error(answer?.error || 'Could not restart the agent.');
          if (answer?.skipped === 'not_running') { completed.push(entry); continue; }
          if (answer?.status !== 'running') throw new Error('Restart not confirmed.');
          count++;
          completed.push(entry);
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : 'Could not restart the agent.';
          failed.set(entry, message);
          setErrors(new Map(failed));
        }
      }
      if (!controller.signal.aborted) {
        onComplete(completed);
        if (count > 0) showToast(`Restarted ${count} ${count === 1 ? 'agent' : 'agents'}`);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRestarting(false);
    }
  };

  return (
    <Modal open={rows.length > 0} onClose={close} title="The previous GitHub token is still on these agents" maxWidth={520}>
      <p>OpenClaw removes it when the agent restarts. Restarting stops what the agent is doing. To cut the token off now, <a className="ui-link" href="https://github.com/settings/tokens" target="_blank" rel="noopener noreferrer">revoke it on GitHub</a>.</p>
      <ul style={{ margin: '0 0 16px', paddingLeft: 20, overflowWrap: 'anywhere' }}>
        {rows.map(({ entry, label, stopped }) => (
          <li key={entry.container}>
            {label}{stopped ? ' — removed when it next starts' : ''}
            {errors.has(entry) && <div role="alert">{errors.get(entry)}</div>}
          </li>
        ))}
      </ul>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button type="button" variant="secondary" disabled={restarting} onClick={close}>Later</Button>
        <Button type="button" loading={restarting} disabled={restarting} onClick={restart}>
          {restarting ? 'Restarting…' : 'Restart now'}
        </Button>
      </div>
    </Modal>
  );
}
