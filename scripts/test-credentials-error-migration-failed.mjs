// SEC-37: when the one-time cleanup of stored errors fails (here: another connection holds the
// database lock), the rows it could not rewrite are still shown in their hidden form for the
// rest of the process, and the next start tries the cleanup again. A trigger makes the cleanup's
// UPDATE fail, so only the cleanup fails and the rest of the startup runs.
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

const directory = mkdtempSync(join(tmpdir(), 'rev4a-credential-migration-failed-'));
const file = join(directory, 'credentials.db');
process.env.REV4A_CREDENTIALS_DB = file;
const foreign = 'other-provider-fixture-value';
const warn = console.warn;
const warnings = [];
try {
  const legacy = new Database(file);
  legacy.exec(`CREATE TABLE credential_assignments (
    profile_id TEXT NOT NULL, agent_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'env', synced_at INTEGER, last_error TEXT,
    pending_removal INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (profile_id, agent_id))`);
  legacy.prepare(`INSERT INTO credential_assignments (profile_id, agent_id, enabled, last_error)
    VALUES ('bare', 'agent-test', 1, ?), ('mismatch', 'agent-test', 1, ?)`)
    .run(`Error: invalid config {"openai":{"apiKey":"${foreign}"}}`, `unauthorized: gateway token mismatch ${foreign}`);
  legacy.exec(`CREATE TRIGGER refuse_cleanup BEFORE UPDATE OF last_error ON credential_assignments
    BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  legacy.close();

  console.warn = (...a) => warnings.push(a.join(' '));
  const { listAllAssignments } = await import('../lib/credentials/assignments.ts');
  const rows = listAllAssignments();
  console.warn = warn;
  assert.ok(warnings.some((w) => w.includes('stored errors could not be cleaned')), 'the failure is logged');
  const check = new Database(file, { readonly: true });
  assert.equal(check.pragma('user_version', { simple: true }), 0, 'nothing recorded: the next start retries');
  assert.ok(check.prepare("SELECT last_error FROM credential_assignments WHERE profile_id = 'bare'").get().last_error.includes(foreign),
    'precondition: the raw row is still on disk');
  check.close();
  for (const r of rows) assert.ok(!String(r.lastError).includes(foreign), `${r.profileId} still quotes the key`);
  const by = Object.fromEntries(rows.map((r) => [r.profileId, r]));
  assert.match(by.bare.lastError, /hidden by an update/);
  assert.match(by.mismatch.lastError, /gateway token mismatch/i);
  console.log('ok   a failed cleanup still shows stored errors hidden, and is retried at the next start');
} finally {
  console.warn = warn;
  rmSync(directory, { recursive: true, force: true });
}
