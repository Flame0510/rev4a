import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { CREDENTIALS_DB_PATH, openCredentialsDb } from './db';
import type { CloudflarePayload } from './cloudflare-profile';

const KEY_PATH = `${CREDENTIALS_DB_PATH}.cloudflare-key`;
export const CLOUDFLARE_KEY_ERROR = 'The Cloudflare key file is missing. Restore credentials.db.cloudflare-key next to credentials.db, or delete the Cloudflare profiles and connect again.';

export class CloudflareVaultKeyError extends Error {
  constructor() { super(CLOUDFLARE_KEY_ERROR); }
}

function readKey(): Buffer {
  const key = readFileSync(KEY_PATH);
  if (key.length !== 32) throw new CloudflareVaultKeyError();
  return key;
}

function vaultKey(create: boolean): Buffer {
  let invalid = false;
  try {
    return readKey();
  } catch (error) {
    invalid = error instanceof CloudflareVaultKeyError;
    if (!create || (!invalid && (error as NodeJS.ErrnoException).code !== 'ENOENT')) throw new CloudflareVaultKeyError();
  }

  const db = openCredentialsDb(true);
  try {
    const encrypted = db.prepare(`SELECT 1 FROM credential_secrets
      WHERE json_type(CASE WHEN json_valid(payload) THEN payload END, '$.cloudflareV1') IS NOT NULL LIMIT 1`).get();
    if (encrypted) throw new CloudflareVaultKeyError();
  } finally { db.close(); }
  // No row needs the damaged key any more: keep it aside (never delete it) and start a new one.
  if (invalid) renameSync(KEY_PATH, `${KEY_PATH}.invalid-${Date.now()}`);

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
  return readKey();
}

export function encryptCloudflarePayload(id: string, value: CloudflarePayload, create = false): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKey(create), iv).setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  // Keep the envelope valid JSON so a previous release can still read the row.
  return JSON.stringify({
    cloudflareV1: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url'),
  });
}

export function decryptCloudflarePayload(id: string, stored: string): CloudflarePayload {
  try {
    const envelope = JSON.parse(stored);
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error();
    // Older rows and intentionally wiped rows contain no encrypted grant.
    if (!Object.hasOwn(envelope, 'cloudflareV1')) return { state: 'not-connected', agents: {} };
    const raw = Buffer.from(envelope.cloudflareV1, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', vaultKey(false), raw.subarray(0, 12))
      .setAAD(Buffer.from(id)).setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as CloudflarePayload;
    if (!payload?.agents || typeof payload.agents !== 'object' || Array.isArray(payload.agents) ||
        !['connected', 'not-connected', 'needs-reconnect'].includes(payload.state)) throw new Error();
    if (Array.isArray(envelope.revokedAgents)) {
      for (const agentId of envelope.revokedAgents) delete payload.agents[agentId];
    }
    return payload;
  } catch {
    throw new CloudflareVaultKeyError();
  }
}
