import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { CREDENTIALS_DB_PATH } from './db';
import { CLOUDFLARE_PROVIDER_ID } from './cloudflare-profile';
import type { CloudflarePayload } from './cloudflare-profile';

const KEY_PATH = `${CREDENTIALS_DB_PATH}.cloudflare-key`;
export const CLOUDFLARE_KEY_ERROR = 'The Cloudflare key file is missing or does not match the vault. Restore credentials.db.cloudflare-key next to credentials.db, or delete the Cloudflare profiles and connect again.';
export const CLOUDFLARE_KEY_PERMISSIONS_ERROR = "Rev4a cannot read credentials.db.cloudflare-key (permissions). Fix the file's owner or mode; do not delete the Cloudflare profiles.";

export class CloudflareVaultKeyError extends Error {
  constructor(message = CLOUDFLARE_KEY_ERROR) { super(message); }
}

function readKey(): Buffer | null {
  try {
    const fd = openSync(KEY_PATH, 'r');
    try {
      const stat = fstatSync(fd);
      // A key is a small regular file: never chmod or read a directory, device or large file.
      if (!stat.isFile() || stat.size > 64) throw new CloudflareVaultKeyError();
      try {
        if (stat.mode & 0o077) fchmodSync(fd, 0o600);
      } catch { /* Tightening a readable key is best effort. */ }
      return readFileSync(fd);
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof CloudflareVaultKeyError) throw error;
    throw new CloudflareVaultKeyError(CLOUDFLARE_KEY_PERMISSIONS_ERROR);
  }
}

function vaultKeyForWrite(db: Database.Database): Buffer {
  const existing = readKey();
  const encrypted = db.prepare(`SELECT s.profile_id AS id, s.payload FROM credential_profiles p
    JOIN credential_secrets s ON p.id = s.profile_id WHERE p.provider_id = ?
    AND json_type(CASE WHEN json_valid(s.payload) THEN s.payload END, '$.cloudflareV1') IS NOT NULL`);
  let hasEncrypted = false;
  for (const { id, payload } of encrypted.iterate(CLOUDFLARE_PROVIDER_ID) as Iterable<{ id: string; payload: string }>) {
    if (existing?.length !== 32) throw new CloudflareVaultKeyError();
    hasEncrypted = true;
    try {
      decryptEnvelope(id, JSON.parse(payload).cloudflareV1, existing);
      return existing;
    } catch { /* Another row may still be readable with this key. */ }
  }
  if (hasEncrypted) throw new CloudflareVaultKeyError();
  if (existing?.length === 32) return existing;
  // No row needs the damaged key any more: keep it aside (never delete it) and start a new one.
  if (existing) renameSync(KEY_PATH, `${KEY_PATH}.invalid-${Date.now()}`);

  // Publish a complete key atomically so concurrent dashboard processes use the same key.
  const temporary = `${KEY_PATH}.${randomBytes(12).toString('hex')}`;
  const key = randomBytes(32);
  const options = { flag: 'wx', mode: 0o600, flush: true } as const;
  writeFileSync(temporary, key, options);
  try {
    linkSync(temporary, KEY_PATH);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (['EPERM', 'ENOTSUP', 'EXDEV'].includes(code ?? '')) {
      try { writeFileSync(KEY_PATH, key, options); }
      catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
      }
    } else if (code !== 'EEXIST') {
      throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
  const published = readKey();
  if (published?.length !== 32) throw new CloudflareVaultKeyError();
  return published;
}

export function encryptCloudflarePayload(db: Database.Database, id: string, value: CloudflarePayload, revokePending = false): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKeyForWrite(db), iv).setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  // Keep the envelope valid JSON so a previous release can still read the row.
  return JSON.stringify({
    cloudflareV1: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url'),
    ...(revokePending ? { revokePending: true } : {}),
  });
}

function decryptEnvelope(id: string, ciphertext: string, key: Buffer): CloudflarePayload {
  const raw = Buffer.from(ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    .setAAD(Buffer.from(id)).setAuthTag(raw.subarray(12, 28));
  const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as CloudflarePayload;
  if (!payload?.agents || typeof payload.agents !== 'object' || Array.isArray(payload.agents) ||
      !['connected', 'not-connected', 'needs-reconnect'].includes(payload.state)) throw new Error();
  return payload;
}

export function decryptCloudflarePayload(id: string, stored: string): CloudflarePayload {
  try {
    const envelope = JSON.parse(stored);
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error();
    // Older rows and intentionally wiped rows contain no encrypted grant.
    if (!Object.hasOwn(envelope, 'cloudflareV1')) return { state: 'not-connected', agents: {} };
    const key = readKey();
    if (key?.length !== 32) throw new CloudflareVaultKeyError();
    const payload = decryptEnvelope(id, envelope.cloudflareV1, key);
    if (Array.isArray(envelope.revokedAgents)) {
      for (const agentId of envelope.revokedAgents) delete payload.agents[agentId];
    }
    return payload;
  } catch (error) {
    throw error instanceof CloudflareVaultKeyError ? error : new CloudflareVaultKeyError();
  }
}
