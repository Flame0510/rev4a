import { openDb } from '@/lib/db';
import { agentBusyReason, currentBusyReason, holdAgentOperation } from '@/lib/agent-busy';

export class AgentOperationBusyError extends Error {}

/**
 * Admit a Docker mutation in a short IMMEDIATE transaction that sees persisted job claims.
 * Run the command with an in-process claim so async mutations retain admission without
 * blocking database writers. This writes no job/history row.
 */
export async function runAgentOperation<T>(agentId: string, mutate: () => T): Promise<T> {
  const busy = await agentBusyReason(agentId);
  if (busy) throw new AgentOperationBusyError(busy);
  const db = openDb(false);
  try {
    db.transaction(() => {
      // Revalidate owners after the async backup probe, inside the same reservation
      // that protects the command from a competing persisted lifecycle claim.
      const current = currentBusyReason(agentId, { includePreparing: true });
      if (current) throw new AgentOperationBusyError(current);
      for (const table of ['agent_upgrades', 'agent_recreates', 'agent_restores', 'agent_edits']) {
        const row = db.prepare(`SELECT status${table === 'agent_upgrades' ? ', cron_model_repair_claim' : ''}
          FROM ${table} WHERE agent_id = ? ORDER BY id DESC LIMIT 1`).get(agentId) as
          { status: string; cron_model_repair_claim?: number | null } | undefined;
        if (row && (!['done', 'failed', 'interrupted', 'rolled_back', 'rollback_failed'].includes(row.status)
          || row.cron_model_repair_claim != null)) {
          throw new AgentOperationBusyError('Another lifecycle operation of this agent started; refresh and retry');
        }
      }
    }).immediate();
  } finally {
    db.close();
  }
  // An earlier Docker 404 can predate a cold backup's claim. Check and claim in one turn.
  const current = currentBusyReason(agentId, { includePreparing: true });
  if (current) throw new AgentOperationBusyError(current);
  const release = holdAgentOperation(agentId);
  try { return await mutate(); }
  finally { release(); }
}
