import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { DB_PATH } from './db';
import type { UsagePaceSample } from './subscription-pace';
import type { UsageAccount } from './subscriptions-parse';

const SAMPLE_INTERVAL_MS = 5 * 60_000;
const RETENTION_MS = 8 * 24 * 60 * 60_000;
const RETRY_MS = 60_000;
const SAMPLE_LABEL = /^(5h|5 hours|week|weekly|week · [A-Za-z0-9 .()+-]{1,40})$/i;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS subscription_usage_samples (
    provider TEXT NOT NULL,
    account TEXT NOT NULL,
    label TEXT NOT NULL,
    reset_at INTEGER,
    used_percent REAL NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_subscription_usage_samples_window
    ON subscription_usage_samples (provider, account, label, ts);
  CREATE INDEX IF NOT EXISTS idx_subscription_usage_samples_ts
    ON subscription_usage_samples (ts);
`;

let retryAt = 0;
let loggedFailure = false;

function accountHash(email: string): string {
  return createHash('sha256').update(email.toLowerCase()).digest('hex');
}

function withSamplesDb<T>(fallback: T, operation: (db: Database.Database) => T): T {
  const now = Date.now();
  if (now < retryAt) return fallback;
  try {
    // The sample history is optional. Do not wait on the events DB's writer.
    const db = new Database(DB_PATH, { timeout: 0 });
    try {
      db.exec(SCHEMA);
      return operation(db);
    } finally {
      db.close();
    }
  } catch (error) {
    retryAt = now + RETRY_MS;
    if (!loggedFailure) {
      loggedFailure = true;
      // SQLite's error code is enough to diagnose the failure without logging paths or inputs.
      const code = error instanceof Database.SqliteError ? error.code : 'database unavailable';
      console.warn(`[usage-samples] disabled: ${code}`);
    }
    return fallback;
  }
}

/**
 * Whether a window takes part in the history, for writing AND reading: a verified percentage and a
 * recognised label that was not clipped (two clipped labels could collide and share a history).
 */
export function sampleEligible(window: UsageAccount['windows'][number]): boolean {
  return !window.unverifiedPercent && Number.isFinite(window.usedPercent) && window.providerLabel === undefined
    && SAMPLE_LABEL.test(window.label);
}

export function recordSamples(provider: string, account: UsageAccount, ts = Date.now()): void {
  if (!account.email || !Number.isFinite(ts)) return;
  const windows = account.windows.filter(sampleEligible);
  if (!windows.length) return;
  const hash = accountHash(account.email);
  const now = Date.now();
  withSamplesDb(undefined, (db) => {
    const insert = db.prepare(`
      INSERT INTO subscription_usage_samples (provider, account, label, reset_at, used_percent, ts)
      SELECT @provider, @account, @label, @resetAt, @usedPercent, @ts
      WHERE NOT EXISTS (
        SELECT 1 FROM subscription_usage_samples
        WHERE provider = @provider AND account = @account AND label = @label AND ts > @cutoff
      )
    `);
    const prune = db.prepare('DELETE FROM subscription_usage_samples WHERE ts < ?');
    db.transaction(() => {
      for (const window of windows) {
        const reset = window.resetAt === null ? NaN : Date.parse(window.resetAt);
        insert.run({
          provider, account: hash, label: window.label, usedPercent: window.usedPercent,
          resetAt: Number.isFinite(reset) ? reset : null, ts, cutoff: ts - SAMPLE_INTERVAL_MS,
        });
      }
      prune.run(now - RETENTION_MS);
    }).immediate();
  });
}

export function recentSamples(provider: string, email: string, label: string, since: number): UsagePaceSample[] {
  if (!SAMPLE_LABEL.test(label)) return [];
  // WAL can serve readable history even while another connection has the write lock.
  return withSamplesDb<UsagePaceSample[]>([], (db) => db.prepare(`
    SELECT ts, reset_at AS resetAt, used_percent AS usedPercent
    FROM subscription_usage_samples
    WHERE provider = ? AND account = ? AND label = ? AND ts >= ?
    ORDER BY ts
  `).all(provider, accountHash(email), label, since) as UsagePaceSample[]);
}
