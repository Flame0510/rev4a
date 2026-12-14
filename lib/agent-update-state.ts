/**
 * Persisted state of agent updates: the `agent_upgrades` table (lib/db-bootstrap.mjs).
 *
 * Kept apart from lib/agent-update.ts so the provider sync can ask which agents are
 * being updated without importing the update action, which imports the sync. The
 * machinery is lib/agent-job-state.ts; this file holds the table's types and names.
 */
import { createJobState } from '@/lib/agent-job-state';
import { openDb } from '@/lib/db';
import { supersedeCronModelUpdates } from '@/lib/cron-account-adoption-state';
import { clearStaleSlowStartNote, INTERRUPTED_ROLLBACK, markResolvedSql } from '@/lib/agent-update-resolution';
import { recordCronRepairAuditSql, type CronRepairAudit } from '@/lib/agent-update-cron';

export type UpdateStatus =
  | 'pending'
  | 'backing_up'
  | 'migrating'
  | 'verifying'
  | 'done'
  | 'failed'
  | 'interrupted'
  | 'rolling_back'
  | 'rolled_back'
  | 'rollback_failed';

/** Statuses during which the agent must not be touched by anything else. */
export const ACTIVE_STATUSES: readonly UpdateStatus[] = ['pending', 'backing_up', 'migrating', 'verifying', 'rolling_back'];

export interface AgentUpdateRow {
  id: number;
  agent_id: string;
  status: UpdateStatus;
  from_version: string | null;
  to_version: string;
  backup_file: string | null;
  baseline_json: string | null;
  verify_json: string | null;
  error: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  /** Set after update verification succeeds later, or a Restore supersedes an unfinished rollback. */
  resolved_at?: number | null;
  resolution?: string | null;
  /** Separate retirement audit; the original verification and failure remain unchanged. */
  cron_repair_json?: string | null;
  cron_account_json?: string | null;
  rollback_phase: 'pending' | 'extracting' | 'extracted' | null;
  rollback_helper: string | null;
}

const FINAL: readonly UpdateStatus[] = ['done', 'failed', 'interrupted', 'rolled_back', 'rollback_failed'];

const spec = {
  table: 'agent_upgrades',
  initialStatus: 'pending',
  activeStatuses: ACTIVE_STATUSES,
  finalStatuses: FINAL,
  insertColumns: ['from_version', 'to_version'],
  writableColumns: ['backup_file', 'baseline_json', 'verify_json', 'resolved_at', 'resolution', 'cron_account_json', 'rollback_phase', 'rollback_helper'],
};
const state = createJobState(spec);

type Writable = Partial<Pick<AgentUpdateRow, 'status' | 'backup_file' | 'baseline_json' | 'verify_json' | 'error' | 'resolved_at' | 'resolution' | 'cron_account_json' | 'rollback_phase' | 'rollback_helper'>>;

export function insertUpdate(agentId: string, fromVersion: string | null, toVersion: string, container: string): number {
  return createJobState({ ...spec,
    afterInsert: (db, agentId, id) => supersedeCronModelUpdates(container, id, agentId, db),
  }).insert(agentId, fromVersion, toVersion);
}

export function updateRow(id: number, fields: Writable): void {
  state.update(id, fields);
}

/** Reclaim this exact completed update after asynchronous rollback checks. */
export function claimRollbackUpdate(row: AgentUpdateRow, helper: string): AgentUpdateRow['rollback_phase'] {
  const unfinishedRollback = row.status === 'rollback_failed' || (row.status === 'interrupted' && row.error === INTERRUPTED_ROLLBACK);
  // Until a retry actually extracts, the previous volume still has the same safety evidence.
  const phase = unfinishedRollback || row.rollback_phase === 'extracting' ? row.rollback_phase : 'pending';
  state.reactivate(row.id, row.status, {
    status: 'rolling_back', error: null, resolved_at: null, resolution: null,
    rollback_phase: phase, rollback_helper: helper,
  });
  return phase;
}

/**
 * Whether a running rollback restores this archive: deleting it then could leave the agent's volume empty.
 * Compared without case, like a case-insensitive backups folder would. An extraction helper that outlived
 * its rollback (attach timeout, restart) is not in this table: the delete route asks Docker for it.
 */
export function rollbackUsesBackup(file: string): boolean {
  const db = openDb(true);
  try {
    return !!db.prepare(
      "SELECT 1 FROM agent_upgrades WHERE status = 'rolling_back' AND backup_file = ? COLLATE NOCASE LIMIT 1",
    ).get(file);
  } finally {
    db.close();
  }
}

export function latestUpdate(agentId: string): AgentUpdateRow | null {
  return state.latest<AgentUpdateRow>(agentId);
}

/** Publish Gateway-verified Restore completion and its rollback resolution atomically. */
export function completeRestoreAndResolveRollback(restoreId: number, agentId: string): void {
  const db = openDb(false);
  try {
    db.transaction(() => {
      const now = Date.now();
      const completed = db.prepare(`UPDATE agent_restores SET status = 'done', phase = 'complete', updated_at = ?, finished_at = ?
        WHERE id = ? AND agent_id = ? AND status = 'restoring'`).run(now, now, restoreId, agentId);
      if (!completed.changes) throw new Error('The active Restore could not be completed');
      db.prepare(`UPDATE agent_upgrades SET resolved_at = ?, resolution = ?
        WHERE id = (SELECT id FROM agent_upgrades WHERE agent_id = ? ORDER BY id DESC LIMIT 1)
          AND resolved_at IS NULL
          AND (status = 'rollback_failed' OR (status = 'interrupted' AND error = ?))`)
        .run(now, 'The agent was restored from a backup after an unfinished rollback', agentId, INTERRUPTED_ROLLBACK);
    }).immediate();
  } finally { db.close(); }
}

export function isUpdateActive(agentId: string): boolean {
  const row = state.latest<AgentUpdateRow & { cron_model_repair_claim?: number | null }>(agentId);
  return !!row && (ACTIVE_STATUSES.includes(row.status) || row.cron_model_repair_claim != null);
}

/** AGENT_IDs with an update in an active status. */
export function activeUpdateAgentIds(): Set<string> {
  return state.activeAgentIds();
}

type ActiveUpdateRow = { id: number; agentId: string; status: UpdateStatus };

/** Recovery can boot a stopped rollback container only on the version in the archive. */
export async function rollbackVersionMatches(fromVersion: string | null, lookup: Promise<string | null>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const version = await Promise.race([
    lookup,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 10_000); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  return !!version && version === fromVersion;
}

/** The newest active row for each affected agent, before startup marks it interrupted. */
export function activeUpdateRows(): ActiveUpdateRow[] {
  const db = openDb(true);
  try {
    return db.prepare(
      `SELECT id, agent_id AS agentId, status
         FROM agent_upgrades
        WHERE id IN (SELECT MAX(id) FROM agent_upgrades
                      WHERE status IN (${ACTIVE_STATUSES.map(() => '?').join(', ')}) GROUP BY agent_id)`,
    ).all(...ACTIVE_STATUSES) as ActiveUpdateRow[];
  } finally {
    db.close();
  }
}

/**
 * At startup, no update job can be running: any row still active was cut off by the
 * restart. It becomes `interrupted`, keeping the step it was in, so the operator decides
 * between Rollback and a new Update.
 */
export function markInterruptedUpdates(): number {
  // Like active lifecycle jobs, repair work cannot survive a server restart.
  const db = openDb(false);
  try { db.prepare('UPDATE agent_upgrades SET cron_model_repair_claim = NULL WHERE cron_model_repair_claim IS NOT NULL').run(); }
  finally { db.close(); }
  const changed = state.markInterrupted();
  if (changed > 0) {
    // Only a note fix: it must never stop recoverInterruptedUpdates from restarting stopped containers.
    try {
      const db = openDb(false);
      try {
        clearStaleSlowStartNote(db);
      } finally {
        db.close();
      }
    } catch (e) {
      console.warn('[agent:update] could not clean up the slow-start note of interrupted updates:', (e as Error).message);
    }
  }
  return changed;
}

/** Keep the newest `keepPerAgent` updates of each agent; the rest is history. */
export function pruneUpdates(keepPerAgent: number): number {
  return state.prune(keepPerAgent);
}

/**
 * Store that a failed or interrupted update was proved fine. Only the resolution columns and the
 * verification are written: `status`, `error` and `finished_at` stay as they were, so an older
 * Rev4a reads the row as before. Returns false when the row was already resolved.
 */
export function markUpdateResolved(id: number, resolution: string, verifyJson: string): boolean {
  const db = openDb(false);
  try {
    return markResolvedSql(db, id, resolution, verifyJson, Date.now());
  } finally {
    db.close();
  }
}

/** Store a narrowly scoped cron-retirement audit without replacing original failure evidence. */
export function recordCronRepairAudit(row: AgentUpdateRow, audit: CronRepairAudit): boolean {
  const db = openDb(false);
  try {
    return recordCronRepairAuditSql(db, row, audit);
  } finally {
    db.close();
  }
}

/** The newest updates of an agent, newest first (the panel's read-only history). */
export function updateHistory(agentId: string, limit = 20): AgentUpdateRow[] {
  const db = openDb(true);
  try {
    return db.prepare('SELECT * FROM agent_upgrades WHERE agent_id = ? ORDER BY id DESC LIMIT ?').all(agentId, limit) as AgentUpdateRow[];
  } finally {
    db.close();
  }
}

/** The latest update of each agent that is failed or interrupted and not resolved yet. */
export function unresolvedFailedUpdates(): AgentUpdateRow[] {
  const db = openDb(true);
  try {
    return db.prepare(
      `SELECT u.* FROM agent_upgrades u
        WHERE u.id = (SELECT MAX(id) FROM agent_upgrades WHERE agent_id = u.agent_id)
          AND u.status IN ('failed', 'interrupted') AND u.resolved_at IS NULL`,
    ).all() as AgentUpdateRow[];
  } finally {
    db.close();
  }
}
