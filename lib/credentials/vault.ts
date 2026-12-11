import Database from 'better-sqlite3';
import { openCredentialsDb as openDb } from './db';
import { getProvider } from './providers';
import {
  CLOUDFLARE_PROVIDER_ID, CLOUDFLARE_REVOKE_WARNING, cloudflareAttempt, cloudflareStatus,
  type CloudflarePayload, type CloudflareProfile,
} from './cloudflare-profile';
import { CLOUDFLARE_KEY_ERROR, CloudflareVaultKeyError, decryptCloudflarePayload, encryptCloudflarePayload } from './cloudflare-encryption';
import { cutCloudflareAccess } from './cloudflare-proxy';

export interface CredentialProfile {
  id: string;
  providerId: string;
  label: string;
  status: 'active' | 'error';
  secretMasked: string | null;
  createdAt: number;
  updatedAt: number;
  lastSyncedAt: number | null;
  oauth?: CloudflareProfile;
}

export type CredentialSecret = Record<string, string>;
export class StoredCredentialReadError extends Error {
  constructor() {
    super('The stored credential could not be read');
  }
}

function mask(value: string): string {
  if (!value) return '••••••••';
  if (value.length <= 8) return '•'.repeat(value.length);
  return value.slice(0, 4) + '••••' + value.slice(-4);
}

/**
 * Find the first password field in a provider to use for masked display.
 * Falls back to the first field if no password field exists.
 */
function firstPasswordField(provider: { fields: { key: string; type: string }[] }): string | undefined {
  const pwField = provider.fields.find((f) => f.type === 'password');
  return pwField?.key ?? provider.fields[0]?.key;
}

export function appendAudit(db: Database.Database, action: string, profileId: string, result: string): void {
  try {
    db.prepare(
      'INSERT INTO credential_audit_log (ts, actor, action, profile_id, result) VALUES (?, ?, ?, ?, ?)',
    ).run(Date.now(), 'system', action, profileId, result);
  } catch {
    // Audit failures are non-fatal
  }
}

const PROFILE_COLUMNS = `id, provider_id AS providerId, label, status,
  secret_masked AS secretMasked, created_at AS createdAt, updated_at AS updatedAt, last_synced_at AS lastSyncedAt`;

// A stale grant must stay blocked even if the vault could not save the new state.
// The map holds only whether revocation also needs a warning.
const UNSAVED = Symbol.for('rev4a.cloudflareUnsavedGrants');
const unsavedState = globalThis as typeof globalThis & { [UNSAVED]?: Map<string, boolean> };
export const unsavedCloudflareGrants = (unsavedState[UNSAVED] ??= new Map());

function readPayload(db: Database.Database, profileId: string): string | undefined {
  const row = db.prepare('SELECT payload FROM credential_secrets WHERE profile_id = ?')
    .get(profileId) as { payload: string } | undefined;
  return row?.payload;
}

function envelopeOf(stored: string | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(stored ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function revokePending(db: Database.Database, id: string): boolean {
  return unsavedCloudflareGrants.get(id) === true || envelopeOf(readPayload(db, id)).revokePending === true;
}

function shapeProfile(db: Database.Database, profile: CredentialProfile): CredentialProfile {
  if (profile.providerId !== CLOUDFLARE_PROVIDER_ID) return profile;
  const warning: Pick<CloudflareProfile, 'revokeWarning'> = {};
  try {
    const stored = readPayload(db, profile.id);
    if (unsavedCloudflareGrants.get(profile.id) === true || envelopeOf(stored).revokePending === true) {
      warning.revokeWarning = CLOUDFLARE_REVOKE_WARNING;
    }
    if (stored === undefined) throw new CloudflareVaultKeyError();
    const value = decryptCloudflarePayload(profile.id, stored);
    const status = cloudflareStatus(value);
    if (unsavedCloudflareGrants.has(profile.id)) status.state = 'needs-reconnect';
    const pending = status.pending ? value.pending : undefined;
    return { ...profile, oauth: {
      ...status, ...warning, connectedAt: value.connectedAt,
      ...(pending ? { attempt: cloudflareAttempt(pending), pendingUntil: pending.expiresAt, pasteBack: pending.pasteBack } : {}),
    } };
  } catch (error) {
    cutCloudflareAccess(profile.id);
    return { ...profile, secretMasked: 'Reconnect needed', oauth: {
      state: 'needs-reconnect', summary: 'Reconnect needed', scopes: [], pending: false, ...warning,
      message: error instanceof CloudflareVaultKeyError ? error.message : CLOUDFLARE_KEY_ERROR,
    } };
  }
}

export function listProfiles(): CredentialProfile[] {
  const db = openDb(true);
  try {
    return (db.prepare(`SELECT ${PROFILE_COLUMNS} FROM credential_profiles ORDER BY created_at DESC`)
      .all() as CredentialProfile[]).map((profile) => shapeProfile(db, profile));
  } finally {
    db.close();
  }
}

export function getProfile(id: string): CredentialProfile | null {
  const db = openDb(true);
  try {
    const row = db.prepare(`SELECT ${PROFILE_COLUMNS} FROM credential_profiles WHERE id = ?`).get(id) as CredentialProfile | undefined;
    return row ? shapeProfile(db, row) : null;
  } finally {
    db.close();
  }
}

export function getSecret(profileId: string): CredentialSecret {
  const db = openDb(true);
  let payload: string | undefined;
  try {
    payload = readPayload(db, profileId);
  } finally {
    db.close();
  }
  if (payload === undefined) return {};

  let secret: unknown;
  try {
    secret = JSON.parse(payload);
  } catch {
    // JSON parse errors can quote the payload.
    throw new StoredCredentialReadError();
  }
  // A plain object only. Values are not all strings: a Cloudflare row carries `revokePending: true`.
  if (secret === null || typeof secret !== 'object' || Object.getPrototypeOf(secret) !== Object.prototype) {
    throw new StoredCredentialReadError();
  }
  return secret as CredentialSecret;
}

function readCloudflarePayload(db: Database.Database, id: string): CloudflarePayload | null {
  const row = db.prepare(`SELECT s.payload FROM credential_profiles p LEFT JOIN credential_secrets s ON p.id = s.profile_id
    WHERE p.id = ? AND p.provider_id = ?`).get(id, CLOUDFLARE_PROVIDER_ID) as { payload: string | null } | undefined;
  if (!row) return null;
  if (row.payload === null) throw new CloudflareVaultKeyError();
  return decryptCloudflarePayload(id, row.payload);
}

export function getCloudflarePayload(id: string): CloudflarePayload | null {
  const db = openDb(true);
  try { return readCloudflarePayload(db, id); }
  finally { db.close(); }
}

function writeCloudflarePayload(db: Database.Database, id: string, value: CloudflarePayload, markRevokePending = false): void {
  db.prepare('UPDATE credential_secrets SET payload = ? WHERE profile_id = ?')
    .run(encryptCloudflarePayload(db, id, value, markRevokePending || revokePending(db, id)), id);
  db.prepare('UPDATE credential_profiles SET secret_masked = ?, updated_at = ? WHERE id = ?')
    .run(cloudflareStatus(value).summary, Date.now(), id);
}

/** Update only the intended keys, including when a switch-off ran during an OAuth request. */
export function changeCloudflarePayload(
  id: string, change: (value: CloudflarePayload) => CloudflarePayload, markRevokePending = false,
): void {
  const db = openDb(false);
  try {
    db.transaction(() => {
      const current = readCloudflarePayload(db, id);
      if (!current) throw new Error('Cloudflare profile not found.');
      writeCloudflarePayload(db, id, change(current), markRevokePending);
    }).immediate();
  } finally {
    db.close();
  }
}

/** Compare intent and digest in the same write transaction as a delivery outcome. */
export function commitCloudflareDelivery(
  id: string, agentId: string, expected: string | undefined, outcome: { digest: string } | { error: string | null },
): boolean {
  const db = openDb(false);
  try {
    return db.transaction(() => {
      const live = db.prepare(`SELECT 1 FROM credential_assignments WHERE profile_id = ? AND agent_id = ?
        AND enabled = 1 AND pending_removal = 0`).get(id, agentId);
      if (!live || unsavedCloudflareGrants.has(id)) return false;
      const current = readCloudflarePayload(db, id);
      if (current?.state !== 'connected' || current.agents[agentId] !== expected) return false;
      if ('digest' in outcome) {
        writeCloudflarePayload(db, id, { ...current, agents: { ...current.agents, [agentId]: outcome.digest } });
      } else {
        db.prepare(`UPDATE credential_assignments SET synced_at = ?, last_error = ?
          WHERE profile_id = ? AND agent_id = ?`).run(outcome.error ? null : Date.now(), outcome.error, id, agentId);
      }
      return true;
    }).immediate();
  } finally { db.close(); }
}

/** Exclude a revoked digest even if a temporarily unavailable key is restored later. */
export function excludeUnreadableCloudflareHash(id: string, agentId: string): void {
  const db = openDb(false);
  try {
    db.transaction(() => {
      const stored = readPayload(db, id);
      if (!stored) return;
      let envelope;
      try { envelope = JSON.parse(stored); } catch { return; }
      if (!envelope || !Object.hasOwn(envelope, 'cloudflareV1')) return;
      const excluded = Array.isArray(envelope.revokedAgents) ? envelope.revokedAgents : [];
      envelope.revokedAgents = [...new Set([...excluded, agentId])];
      db.prepare('UPDATE credential_secrets SET payload = ? WHERE profile_id = ?').run(JSON.stringify(envelope), id);
    }).immediate();
  } finally { db.close(); }
}

/** Update the plain revocation flag without reading or rewriting the ciphertext. Returns false when no row exists. */
export function setCloudflareRevokePending(id: string, pending: boolean): boolean {
  const db = openDb(false);
  try {
    return db.transaction(() => {
      const stored = readPayload(db, id);
      if (stored === undefined) return false;
      const envelope = envelopeOf(stored);
      if (pending) envelope.revokePending = true;
      else delete envelope.revokePending;
      db.prepare('UPDATE credential_secrets SET payload = ? WHERE profile_id = ?').run(JSON.stringify(envelope), id);
      return true;
    }).immediate();
  } finally { db.close(); }
}

export function cloudflareRevokePending(id: string): boolean {
  const db = openDb(true);
  try { return revokePending(db, id); }
  finally { db.close(); }
}

/** Clear the grant and hashes, including when the key is unavailable. */
export function wipeCloudflarePayload(id: string, markRevokePending: boolean): void {
  const db = openDb(false);
  try {
    db.transaction(() => {
      const envelope = markRevokePending || revokePending(db, id) ? { revokePending: true } : {};
      db.prepare(`INSERT INTO credential_secrets (profile_id, payload) VALUES (?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET payload = excluded.payload`).run(id, JSON.stringify(envelope));
      db.prepare("UPDATE credential_profiles SET secret_masked = 'Not connected', updated_at = ? WHERE id = ?").run(Date.now(), id);
      db.prepare(`UPDATE credential_assignments SET enabled = 0, pending_removal = 1, synced_at = NULL, last_error = NULL
        WHERE profile_id = ? AND enabled = 1`).run(id);
    }).immediate();
  } finally { db.close(); }
}

export function cloudflareAudit(id: string, action: string, result: string): void {
  try {
    const db = openDb(false);
    try { appendAudit(db, action, id, result); }
    finally { db.close(); }
  } catch { /* Audit failures do not change the result of an OAuth operation. */ }
}

export function createProfile(
  providerId: string,
  label: string,
  secret: CredentialSecret,
): string {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);

  const id = `cred_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const maskKey = firstPasswordField(provider);
  const cloudflare = providerId === CLOUDFLARE_PROVIDER_ID;
  const secretMasked = cloudflare ? 'Not connected' : mask(maskKey ? (secret[maskKey] ?? '') : '');

  const db = openDb(false);
  try {
    db.transaction(() => {
      db.prepare(
        `INSERT INTO credential_profiles
           (id, provider_id, label, status, secret_masked, created_at, updated_at, last_synced_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?, NULL)`,
      ).run(id, providerId, label, secretMasked, now, now);

      const payload = cloudflare
        ? encryptCloudflarePayload(db, id, { state: 'not-connected', agents: {} })
        : JSON.stringify(secret);
      db.prepare('INSERT INTO credential_secrets (profile_id, payload) VALUES (?, ?)').run(id, payload);
    }).immediate();

    appendAudit(db, 'create', id, 'ok');
    return id;
  } finally {
    db.close();
  }
}

export function updateProfile(
  id: string,
  label: string,
  secret: CredentialSecret,
): void {
  const profile = getProfile(id);
  if (!profile) throw new Error(`Profile not found: ${id}`);

  const now = Date.now();
  const db = openDb(false);
  try {
    // Only the fields the form actually filled in. The edit modal opens with
    // every secret input blank — it never prefills a stored secret — so a blank
    // field means "leave this one alone", not "clear it".
    const provided = Object.entries(secret)
      .filter(([, v]) => v && v.trim().length > 0)
      .reduce<CredentialSecret>((acc, [k, v]) => { acc[k] = v; return acc; }, {});

    if (profile.providerId !== CLOUDFLARE_PROVIDER_ID && Object.keys(provided).length > 0) {
      const provider = getProvider(profile.providerId);
      if (!provider) throw new Error(`Unknown provider: ${profile.providerId}`);

      const previousPayload = readPayload(db, id);

      let existing: CredentialSecret = {};
      try {
        existing = previousPayload ? (JSON.parse(previousPayload) as CredentialSecret) : {};
      } catch {
        existing = {};
      }

      // Merged onto what is stored, not substituted for it. Rotating only the
      // Trello `token` used to write a payload holding that one field, dropping
      // `apiKey` — and every later sync then failed with "Missing Trello API key
      // or token". Trello is the only two-field provider, and the move to the
      // REST endpoint made both fields load-bearing.
      const merged = { ...existing, ...provided };
      const payload = JSON.stringify(merged);
      const secretChanged = payload !== (previousPayload ?? '');

      const maskKey = firstPasswordField(provider);
      const secretMasked = mask(maskKey ? (merged[maskKey] ?? '') : '');

      db.transaction(() => {
        db.prepare(
          secretChanged
            // A stored secret the agents no longer hold has not been delivered, so
            // the row must stop reading "synced 2d ago" the moment it changes.
            // detect flags those same agents ◆ on its next pass.
            ? 'UPDATE credential_profiles SET label = ?, secret_masked = ?, updated_at = ?, last_synced_at = NULL WHERE id = ?'
            : 'UPDATE credential_profiles SET label = ?, secret_masked = ?, updated_at = ? WHERE id = ?',
        ).run(label, secretMasked, now, id);

        db.prepare('UPDATE credential_secrets SET payload = ? WHERE profile_id = ?').run(payload, id);
      })();
    } else {
      // Only update label, keep existing secret and secret_masked
      db.prepare(
        'UPDATE credential_profiles SET label = ?, updated_at = ? WHERE id = ?',
      ).run(label, now, id);
    }

    appendAudit(db, 'update', id, 'ok');
  } finally {
    db.close();
  }
}

export function deleteProfile(id: string): void {
  const db = openDb(false);
  try {
    db.prepare('DELETE FROM credential_secrets WHERE profile_id = ?').run(id);
    db.prepare('DELETE FROM credential_profiles WHERE id = ?').run(id);
    unsavedCloudflareGrants.delete(id);
    appendAudit(db, 'delete', id, 'ok');
  } finally {
    db.close();
  }
}

/**
 * Record that a credential was removed from one container.
 *
 * `last_synced_at` is deliberately left alone: it means "when this credential
 * was last delivered", and a removal is not a delivery. The de-sync path used
 * to call markSynced(), which stamped the removal as a fresh sync — so the row
 * went on showing a green dot and "synced just now" at the exact moment the
 * credential stopped being there.
 *
 * `status` stays 'active' because de-sync targets a single container: with
 * several agents the credential is still delivered to the others.
 */
export function markDesynced(id: string): void {
  const db = openDb(false);
  try {
    db.prepare(
      "UPDATE credential_profiles SET status = 'active', updated_at = ? WHERE id = ?",
    ).run(Date.now(), id);
    appendAudit(db, 'desync', id, 'ok');
  } finally {
    db.close();
  }
}

export function markSynced(id: string, status: 'active' | 'error'): void {
  const db = openDb(false);
  try {
    const now = Date.now();
    if (status === 'active') {
      db.prepare(
        'UPDATE credential_profiles SET last_synced_at = ?, status = ?, updated_at = ? WHERE id = ?',
      ).run(now, status, now, id);
    } else {
      db.prepare(
        'UPDATE credential_profiles SET status = ?, updated_at = ? WHERE id = ?',
      ).run(status, now, id);
    }
    appendAudit(db, 'sync', id, status);
  } finally {
    db.close();
  }
}

/**
 * Reveal a secret payload and log the access in the audit trail.
 * Use sparingly — every call is logged.
 */
export function revealSecret(profileId: string): CredentialSecret {
  if (getProfile(profileId)?.providerId === CLOUDFLARE_PROVIDER_ID) return {};
  const secret = getSecret(profileId);

  // The audit handle must be writable: this used to open the database readonly
  // and then INSERT through it, so SQLite rejected every write, appendAudit
  // swallowed the error by design, and not one reveal was ever recorded.
  //
  // Wrapped because a writable open does more than the readonly one it replaced
  // — it also runs migrateV1(), whose DDL has a `finally` but no `catch`, so a
  // failure there propagates. An audit trail must never be able to break the
  // operation it records: losing one log line beats refusing to return a secret
  // the caller is entitled to.
  try {
    const db = openDb(false);
    try {
      appendAudit(db, 'reveal', profileId, 'ok');
    } finally {
      db.close();
    }
  } catch { /* audit unavailable; the reveal itself still stands */ }

  return secret;
}
