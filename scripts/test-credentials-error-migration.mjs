// SEC-37: last_error rows written by earlier releases may quote agent CLI output (bare stderr
// on the stdin path, with no prefix to find it by). The first open of credentials.db replaces
// every one of them once, keeping only the markers the startup repair selects on.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register as registerLoader } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

registerLoader('data:text/javascript,' + encodeURIComponent(`
  import { existsSync } from 'node:fs';
  export async function resolve(specifier, context, next) {
    if (specifier === '@/lib/db') return { url: 'data:text/javascript,export const DB_PATH = "offline";', shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL?.includes('/lib/')) {
      const tsFile = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(tsFile)) return next(tsFile.href, context);
    }
    return next(specifier, context);
  }
`), pathToFileURL(import.meta.dirname + '/'));

const directory = mkdtempSync(join(tmpdir(), 'rev4a-credential-migration-'));
const file = join(directory, 'credentials.db');
process.env.REV4A_CREDENTIALS_DB = file;
const foreign = 'other-provider-fixture-value';
try {
  // A database as 1.34.0 left it: user_version 0, raw stderr in last_error.
  const legacy = new Database(file);
  legacy.exec(`CREATE TABLE credential_assignments (
    profile_id TEXT NOT NULL, agent_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'env', synced_at INTEGER, last_error TEXT,
    pending_removal INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (profile_id, agent_id))`);
  const insert = legacy.prepare(`INSERT INTO credential_assignments
    (profile_id, agent_id, enabled, synced_at, last_error, pending_removal) VALUES (?, 'agent-test', ?, ?, ?, ?)`);
  insert.run('bare', 1, null, `Error: invalid config {"openai":{"apiKey":"${foreign}"}}`, 0);
  insert.run('mismatch', 0, 123, `Removal failed: remove the skill entry: unauthorized: Gateway TOKEN mismatch ${foreign}`, 1);
  insert.run('timeout', 1, null, `docker exec agent-test: timed out or was killed (exit 137) — ${foreign}`, 0);
  insert.run('healthy', 1, 789, null, 0);
  legacy.close();

  const { listAllAssignments, recordAssignment } = await import('../lib/credentials/assignments.ts');
  const { TOKEN_MISMATCH } = await import('../lib/command-error.ts');
  const rows = listAllAssignments();
  const by = Object.fromEntries(rows.map((r) => [r.profileId, r]));
  for (const r of rows) assert.ok(!String(r.lastError).includes(foreign), `${r.profileId} still quotes the key`);
  assert.match(by.bare.lastError, /hidden by an update/);
  assert.match(by.mismatch.lastError, /gateway token mismatch/i);
  assert.match(by.timeout.lastError, /timed out or was killed|exit 137/i);
  assert.equal(by.healthy.lastError, null);
  // Flags and timestamps are untouched.
  assert.deepEqual([by.mismatch.enabled, by.mismatch.pendingRemoval, by.mismatch.syncedAt], [false, true, 123]);
  assert.deepEqual([by.healthy.enabled, by.healthy.syncedAt], [true, 789]);
  // The two selectors of selectCredentialStartupRepairs (lib/credentials/delivery.ts).
  assert.match(by.mismatch.lastError, TOKEN_MISMATCH);
  assert.match(by.timeout.lastError, /timed out or was killed|exit 137/i);
  console.log('ok   legacy last_error rows are replaced, markers and flags kept');

  // Version 1 is recorded: a new error written by this release is never rewritten again.
  const check = new Database(file, { readonly: true });
  assert.equal(check.pragma('user_version', { simple: true }), 1);
  check.close();
  recordAssignment('bare', 'agent-test', { enabled: true, ok: false, error: 'docker exec agent-test: exit 1 — command output hidden' });
  assert.equal(listAllAssignments().find((r) => r.profileId === 'bare').lastError,
    'docker exec agent-test: exit 1 — command output hidden');
  console.log('ok   the migration runs once (user_version 1)');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
