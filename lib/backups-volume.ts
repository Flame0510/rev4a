/**
 * Backups across the host directory and the legacy Docker volume `rev4a-backups`.
 *
 * Until lib/backups-migration.ts has moved everything, a backup can be in either place:
 * every listing, existence check, delete and prune here looks in both (the directory wins on
 * a name that is in both). The volume is only ever touched when it exists — a `docker run -v
 * rev4a-backups:…` would create it again. Once it is gone these functions are `fs` only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dockerFetch } from '@/lib/docker-socket';
import { runDocker } from '@/lib/agent-images';
import { BACKUPS_DIR } from '@/lib/rev4a-paths';
import { recordedMigrationState } from '@/lib/backups-migration';
import { retainedRestoreRecoveryFiles } from '@/lib/agent-restore-state';
import { latestUpdate, rollbackUsesBackup } from '@/lib/agent-update-state';
import {
  BACKUP_VOLUME,
  LEGACY_VOLUME_ENABLED,
  dirHasBackup,
  isArchiveName,
  isValidBackupFile,
  listDirBackups,
  mergeBackupListings,
  processOwner,
  removeAgentDirBackups,
  removeDirFile,
  staleByKind,
  type BackupEntry,
} from '@/lib/backups';

export { BACKUP_VOLUME };

export const KEEP_LIFECYCLE_BACKUPS = 2;

/** An Update or Recreate waits for its cleanup, so a Docker that never answers must not hold its claim. */
const VOLUME_LOOKUP_MS = 30_000;

/** Whether an error from dockerFetch is Docker's "no such volume" (the request helper rejects on status >= 400). */
export function isDockerNotFound(e: unknown): boolean {
  return /^Docker error 404\b/.test(String((e as Error)?.message ?? ''));
}

/**
 * Whether the legacy volume exists. False when it does not exist (Docker answers 404) or the legacy side is
 * disabled; null only when Docker really cannot answer. Callers must not read null as "absent".
 */
export async function legacyVolumeExists(): Promise<boolean | null> {
  if (!LEGACY_VOLUME_ENABLED) return false;
  try {
    const info = await dockerFetch<{ Name?: string }>('GET', `/volumes/${BACKUP_VOLUME}`, undefined, AbortSignal.timeout(VOLUME_LOOKUP_MS));
    return info?.Name === BACKUP_VOLUME;
  } catch (e) {
    return isDockerNotFound(e) ? false : null;
  }
}

/** Thrown by a delete while the migration is copying: a file removed now could be copied back from the volume. */
export class BackupsMigratingError extends Error {
  constructor() {
    super('Backups are being moved to the data folder; try again when it ends');
    this.name = 'BackupsMigratingError';
  }
}

/** Thrown by a delete of the archive a running rollback restores; nothing is deleted. */
export class BackupInUseError extends Error {
  constructor() {
    super('A rollback of this agent is restoring this backup; try again when it ends');
    this.name = 'BackupInUseError';
  }
}

// Archives being deleted now. A rollback start checks this and claims its row in the same tick, and a
// delete checks the rollback rows and adds its file in the same tick, so the two never overlap.
// On globalThis: Next can load this module once per route bundle.
// Counted: two deletes of one file can overlap, and the first to end must not clear the second.
const deleting: Map<string, number> = ((globalThis as { __rev4aBackupDeletes?: Map<string, number> }).__rev4aBackupDeletes ??= new Map());

/** Whether a delete of this archive is in progress in this process. */
export function backupDeletionRunning(file: string): boolean {
  return (deleting.get(file.toLowerCase()) ?? 0) > 0;
}

/** Whether the migration is copying files out of the volume right now. */
function migrationRunning(): boolean {
  return recordedMigrationState()?.status === 'running';
}

/**
 * The volume's existence, or a thrown error when Docker cannot answer (never "absent" by default).
 * Once the migration reported `done` with the volume removed, nothing can be in it and Docker is not asked:
 * plain-file backup operations keep working with Docker down.
 */
async function legacyVolumeExistsOrThrow(): Promise<boolean> {
  const recorded = recordedMigrationState();
  if (recorded?.status === 'done' && recorded.volumeRemoved === true) return false;
  const exists = await legacyVolumeExists();
  if (exists === null) throw new Error('Docker did not answer: the legacy backups volume could not be checked');
  return exists;
}

/** Archives of one agent in the legacy volume (empty when the volume is gone). Throws when the listing fails. */
export async function listVolumeBackups(agentId: string): Promise<BackupEntry[]> {
  if (!(await legacyVolumeExistsOrThrow())) return [];
  const prefix = `agent-${agentId}-`;
  const lines: string[] = [];
  await runDocker(
    // $PREFIX stays unquoted so the shell expands the glob; the id is validated, so the
    // pattern carries no shell metacharacters.
    ['run', '--rm', '-v', `${BACKUP_VOLUME}:/backup:ro`, 'alpine', 'sh', '-c',
      'stat -c "%s %Y %n" /backup/$PREFIX*.tar.gz 2>/dev/null || true'],
    { timeoutMs: 30_000, env: { PREFIX: prefix }, onLine: (line) => lines.push(line.trim()) },
  );
  const out: BackupEntry[] = [];
  for (const line of lines) {
    // busybox `stat -c "%s %Y %n"`: 12345 1711234567 /backup/agent-x-2026-07-11_2151.tar.gz
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const name = parts.slice(2).join(' ').replace(/^\/backup\//, '');
    if (!isValidBackupFile(agentId, name)) continue;
    out.push({ name, sizeBytes: parseInt(parts[0], 10) || 0, epoch: parseInt(parts[1], 10) || 0, location: 'volume' });
  }
  return out;
}

/** The agent's backups from both places, newest first. Throws when the volume exists but cannot be listed. */
export async function listAgentBackups(agentId: string, dir: string = BACKUPS_DIR): Promise<BackupEntry[]> {
  return mergeBackupListings(listDirBackups(agentId, dir), await listVolumeBackups(agentId));
}

/**
 * Where the archive is: the directory (fs) or the legacy volume (one helper container, only
 * while the volume exists), null when it is nowhere. Throws when the volume exists and Docker
 * cannot answer, so a Docker failure never reads as "deleted".
 */
export async function locateBackup(file: string, dir: string = BACKUPS_DIR): Promise<'dir' | 'volume' | null> {
  if (!isArchiveName(file)) return null;
  if (dirHasBackup(file, dir)) return 'dir';
  if (!(await legacyVolumeExistsOrThrow())) return null;
  let answer = '';
  await runDocker(
    ['run', '--rm', '-v', `${BACKUP_VOLUME}:/backup:ro`, 'alpine', 'sh', '-c',
      'if [ -f "/backup/$FILE" ]; then echo present; else echo absent; fi'],
    { timeoutMs: 60_000, env: { FILE: file }, onLine: (line) => { const t = line.trim(); if (t === 'present' || t === 'absent') answer = t; } },
  );
  if (!answer) throw new Error('The backup check gave no answer');
  return answer === 'present' ? 'volume' : null;
}

/** The `-v` source a helper mounts at /backup to read this archive: the directory or the legacy volume. */
export async function backupMountSource(file: string, dir: string = BACKUPS_DIR): Promise<string | null> {
  const where = await locateBackup(file, dir);
  return where === 'dir' ? dir : where === 'volume' ? BACKUP_VOLUME : null;
}

/** One helper container removes files from the directory that fs may not delete (root-owned, from an older helper). */
async function removeViaHelper(files: string[], dir: string): Promise<void> {
  for (const file of files) {
    await runDocker(
      ['run', '--rm', '-v', `${dir}:/backup`, 'alpine', 'sh', '-c', 'rm -f "/backup/$FILE"'],
      { timeoutMs: 60_000, env: { FILE: file } },
    );
  }
}

/** Removes a volume file; with SIZE set, only when it has that size (a same-name file of another size is a conflict copy and stays). */
const VOLUME_RM_SCRIPT = [
  '[ -f "/backup/$FILE" ] || exit 0',
  'if [ -n "${SIZE:-}" ] && [ "$(stat -c %s "/backup/$FILE")" != "$SIZE" ]; then echo "kept: another size"; exit 0; fi',
  'rm -f "/backup/$FILE"',
].join('\n');

/**
 * Remove an archive from the directory (fs, helper fallback) and from the legacy volume when it is there.
 * Throws, before deleting anything, when Docker cannot say whether the volume exists. A volume file with the
 * same name as a directory file but another size is a conflict copy of the migration and is left alone.
 * Throws BackupsMigratingError, deleting nothing, while the migration is copying (the copy would come back),
 * and BackupInUseError while a rollback restores this archive.
 */
export async function deleteBackupFile(file: string, dir: string = BACKUPS_DIR): Promise<void> {
  if (!isArchiveName(file)) throw new Error('Invalid backup file name');
  if (migrationRunning()) throw new BackupsMigratingError();
  if (rollbackUsesBackup(file)) throw new BackupInUseError();
  // Keyed without case: on a case-insensitive folder two spellings are one file.
  const key = file.toLowerCase();
  deleting.set(key, (deleting.get(key) ?? 0) + 1);
  try {
    await removeBackupFile(file, dir);
  } finally {
    const left = (deleting.get(key) ?? 1) - 1;
    if (left > 0) deleting.set(key, left); else deleting.delete(key);
  }
}

async function removeBackupFile(file: string, dir: string): Promise<void> {
  const volume = await legacyVolumeExistsOrThrow();
  let dirSize: number | null = null;
  try {
    const st = fs.lstatSync(path.join(dir, file));
    if (st.isFile()) dirSize = st.size;
  } catch { /* not in the directory */ }
  if (removeDirFile(file, dir) === 'denied') await removeViaHelper([file], dir);
  if (volume) {
    await runDocker(
      ['run', '--rm', '-v', `${BACKUP_VOLUME}:/backup`, 'alpine', 'sh', '-c', VOLUME_RM_SCRIPT],
      { timeoutMs: 60_000, env: { FILE: file, ...(dirSize !== null ? { SIZE: String(dirSize) } : {}) } },
    );
  }
}

/** Remove every archive of a deleted agent from both places. Best-effort: returns what could not be removed. */
export async function deleteAgentBackups(agentId: string, dir: string = BACKUPS_DIR): Promise<string[]> {
  const failed: string[] = [];
  const { denied } = removeAgentDirBackups(agentId, dir);
  if (denied.length) {
    await removeViaHelper(denied, dir).catch((e) => failed.push(...denied.map((n) => `${n}: ${(e as Error).message}`)));
  }
  try {
    if (await legacyVolumeExistsOrThrow()) {
      const names = (await listVolumeBackups(agentId)).map((b) => b.name);
      for (const name of names) {
        await runDocker(
          ['run', '--rm', '-v', `${BACKUP_VOLUME}:/backup`, 'alpine', 'sh', '-c', 'rm -f "/backup/$FILE"'],
          { timeoutMs: 60_000, env: { FILE: name } },
        );
      }
    }
  } catch (e) {
    failed.push((e as Error).message);
  }
  return failed;
}

/** Delete older archives of one kind, preserving any referenced archives and the caller's own. */
export async function pruneBackups(
  agentId: string, kindMarker: string, keep: number, dir: string = BACKUPS_DIR, keepFile?: string,
): Promise<string[]> {
  // While the migration copies, a pruned file could be copied back: skip, the next prune catches up.
  if (migrationRunning()) return [];
  // Every delete below asks Docker about the volume first. When it does not answer, stop after this one
  // deadline instead of waiting it out for each file: the job that called holds the agent meanwhile.
  try { await legacyVolumeExistsOrThrow(); } catch { return []; }
  let entries: BackupEntry[];
  try {
    entries = await listAgentBackups(agentId, dir);
  } catch {
    entries = listDirBackups(agentId, dir);
  }
  const protectedFiles = new Set<string>();
  try {
    for (const file of retainedRestoreRecoveryFiles(agentId)) protectedFiles.add(file);
    const rollbackFile = latestUpdate(agentId)?.backup_file;
    if (rollbackFile) protectedFiles.add(rollbackFile);
  } catch {
    // Unknown recovery or rollback references are not permission to delete archives.
    return [];
  }
  if (keepFile) protectedFiles.add(keepFile);
  const stale = staleByKind(entries, agentId, kindMarker, keep).filter((file) => !protectedFiles.has(file));
  const removed: string[] = [];
  for (const file of stale) {
    try {
      await deleteBackupFile(file, dir);
      removed.push(file);
    } catch {
      // Keep going. The next eligible job can retry this file.
    }
  }
  return removed;
}

/** Environment for the writing helper: the owner its archive is given, so Rev4a can list and delete it. */
export function helperOwnerEnv(): string[] {
  const owner = processOwner();
  return owner ? ['-e', `OWNER=${owner}`] : [];
}
