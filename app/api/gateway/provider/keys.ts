import * as fs from 'fs';
import { randomBytes } from 'node:crypto';
import { discardFile, writePrivateFile } from '@/lib/gateway-key-seed.js';
import { PROVIDER_KEYS_FILE } from '@/lib/rev4a-paths';
import * as path from 'path';

const KEYS_PATH = PROVIDER_KEYS_FILE;
// Keep a BOM visible to JSON.parse, as in the startup key seeder.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface ProviderKeys {
  [provider: string]: string;
}

type ProviderKeysSnapshot =
  | { keys: ProviderKeys; state: 'ok'; raw: Buffer }
  | { keys: ProviderKeys; state: 'missing' };

type LoadedProviderKeys = ProviderKeysSnapshot | { keys: ProviderKeys; state: 'unreadable' };

export class ProviderKeysChangedError extends Error {
  constructor() {
    super('provider-keys.json changed while saving. Try again.');
    this.name = 'ProviderKeysChangedError';
  }
}

export class ProviderKeysUnreadableError extends Error {
  constructor() {
    super('provider-keys.json could not be read. Fix its JSON, then try again; it also holds the Gateway key, so do not delete it.');
    this.name = 'ProviderKeysUnreadableError';
  }
}

let lastWarning: string | undefined;

function ensureDir(): void {
  const dir = path.dirname(KEYS_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Best-effort: files written before 0600 was enforced are world-readable. */
function tightenMode(): void {
  try {
    const st = fs.statSync(KEYS_PATH);
    if (st.isFile() && (st.mode & 0o077) !== 0) fs.chmodSync(KEYS_PATH, 0o600);
  } catch { /* absent, or not ours to change */ }
}

function unreadableKeys(reason: string): LoadedProviderKeys {
  let stat: fs.Stats | undefined;
  try {
    stat = reason === 'dangling link' ? fs.lstatSync(KEYS_PATH) : fs.statSync(KEYS_PATH);
  } catch { /* metadata may also be inaccessible */ }

  const warningState = `${stat?.mtimeMs}:${stat?.size}:${reason}`;
  if (warningState !== lastWarning) {
    lastWarning = warningState;
    console.warn(`[provider-keys] provider-keys.json could not be read (${reason}); keys ignored until it is fixed. Its content was not changed.`);
  }
  return { keys: {}, state: 'unreadable' };
}

export function loadProviderKeys({ migrateMissing = true } = {}): LoadedProviderKeys {
  // The file holds every key: tighten it even when it cannot be parsed.
  tightenMode();
  let raw: Buffer;
  try {
    raw = fs.readFileSync(KEYS_PATH);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return unreadableKeys(code ?? 'EIO');
    try {
      if (fs.lstatSync(KEYS_PATH, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return unreadableKeys('dangling link');
      }
    } catch (statError) {
      return unreadableKeys((statError as NodeJS.ErrnoException).code ?? 'EIO');
    }

    const keys: ProviderKeys = {};
    if (process.env.PROVIDER_DEEPSEEK_API_KEY) keys['deepseek'] = process.env.PROVIDER_DEEPSEEK_API_KEY;
    if (process.env.PROVIDER_OPENROUTER_API_KEY) keys['openrouter'] = process.env.PROVIDER_OPENROUTER_API_KEY;
    if (migrateMissing && Object.keys(keys).length > 0 && !createProviderKeys(keys)) {
      return loadProviderKeys({ migrateMissing: false });
    }
    lastWarning = undefined;
    return { keys, state: 'missing' };
  }

  let decoded: string;
  try {
    decoded = decoder.decode(raw);
  } catch {
    return unreadableKeys('not valid UTF-8');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return unreadableKeys('not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return unreadableKeys('not a JSON object');
  }

  lastWarning = undefined;
  return { keys: parsed as ProviderKeys, state: 'ok', raw };
}

export function readProviderKeys(): ProviderKeys {
  return loadProviderKeys().keys;
}

function createProviderKeys(keys: ProviderKeys): boolean {
  ensureDir();
  // Written aside, then linked into place: link() fails with EEXIST when the file appeared meanwhile,
  // and a crash mid-write leaves only a stray temp file, never a partial key file.
  const temp = `${KEYS_PATH}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  writePrivateFile(temp, JSON.stringify(keys, null, 2));
  try {
    fs.linkSync(temp, KEYS_PATH);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EXDEV') throw error;
    // A filesystem without hard links: the exclusive create of before (it unlinks a partial file on a failed write).
    discardFile(temp);
    try {
      writePrivateFile(KEYS_PATH, JSON.stringify(keys, null, 2));
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw fallbackError;
    }
  } finally {
    discardFile(temp);
  }
  return true;
}

function replaceProviderKeys(target: string, keys: ProviderKeys, original?: Buffer): void {
  // Renaming over a file only requires write access to its directory.
  fs.accessSync(target, fs.constants.W_OK);
  const temp = `${target}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  writePrivateFile(temp, JSON.stringify(keys, null, 2));
  try {
    if (original) {
      // Compare-and-write: the link must still point at the same file, and that file must still hold
      // what was loaded. An unreadable file at this point is a change too, never a raw error.
      let current: Buffer;
      try {
        if (fs.realpathSync(KEYS_PATH) !== target) throw new ProviderKeysChangedError();
        current = fs.readFileSync(target);
      } catch (error) {
        if (error instanceof ProviderKeysChangedError) throw error;
        throw new ProviderKeysChangedError();
      }
      if (!current.equals(original)) throw new ProviderKeysChangedError();
    }
    fs.renameSync(temp, target);
  } catch (error) {
    discardFile(temp);
    throw error;
  }
}

export function saveProviderKeys(snapshot: ProviderKeysSnapshot): void {
  if (snapshot.state === 'missing') {
    if (!createProviderKeys(snapshot.keys)) throw new ProviderKeysChangedError();
    return;
  }

  let target: string;
  try {
    target = fs.realpathSync(KEYS_PATH);
  } catch {
    throw new ProviderKeysChangedError();
  }
  replaceProviderKeys(target, snapshot.keys, snapshot.raw);
}

export function writeProviderKeys(keys: ProviderKeys): void {
  let target: string;
  try {
    target = fs.realpathSync(KEYS_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (createProviderKeys(keys)) return;
    target = fs.realpathSync(KEYS_PATH);
  }
  replaceProviderKeys(target, keys);
}
