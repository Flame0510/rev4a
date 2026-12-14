#!/usr/bin/env node
// neutralize-backup.mjs --in <agent backup .tar.gz> --out <new .tar.gz> [--force]
//
// For the rehearsal on real data: makes a COPY of a real agent backup that a throwaway test agent
// can restore without reaching anyone. The input is only read, never modified. The archive layout
// is Rev4a's (lib/cold-backup.ts: `tar -czf … -C <volume mounted at /root> .`, so entries are
// `./.openclaw/openclaw.json`, `./.agent-token`, …; restore wipes the volume and extracts it,
// lib/agent-restore.ts). Every other entry is copied byte for byte, headers included (owner,
// mode, mtime), so the restore sees the same tree.
//
// What it removes or changes, and prints:
//   openclaw.json   `channels` (Telegram and every other channel: no bot polls, nobody is
//                   messaged) and the `bindings` that route them; `cron.enabled: false` (no job
//                   runs, none sends); `gateway.auth.token|password` (the throwaway's own token
//                   from its environment takes over); the Rev4a provider's apiKey and its
//                   `x-rev4a-agent` header (calls are not metered as the real agent; an Update or
//                   a per-agent provider sync writes the throwaway's own); every other string
//                   under a secret-looking key (token, apiKey, password, secret…), set to
//                   "rev4a-neutralized"; `skills.entries.*.env` and `.apiKey`;
//   state DB        `.openclaw/state/openclaw.sqlite`: every row of `secret_store_entries`,
//                   `mcp_oauth_stores`, `device_pairing_paired`, `device_bootstrap_tokens`,
//                   `native_hook_relay_bridges`, `apns_registrations`, `web_push_subscriptions`
//                   (those present), and the `authProfiles.store` and `authProfiles.state` rows of
//                   `config_machine_state`;
//   agent DBs       `.openclaw/agents/*/agent/openclaw-agent.sqlite`: every `auth_profile_store`
//                   and `auth_profile_state` row (ChatGPT, Claude and other sign-ins). Both DB
//                   layouts are scrubbed regardless of the `auth.sharedStore` marker. For each
//                   DB, SQLite folds in the WAL, switches to DELETE journaling and VACUUMs away
//                   deleted values. The archive's `-wal` and `-shm` entries are dropped;
//   files dropped   `.agent-token`, `.openclaw/credentials/**`, `agents/*/agent/auth-profiles.json`,
//                   `agents/*/agent/models.json` (provider settings with their keys), `.openclaw/.env`,
//                   `.codex/**` (Codex CLI sign-in), and the CLI credential files Rev4a's detect
//                   probe knows (gh, vercel, supabase, trello, notion); OpenClaw's own copies of
//                   the config and databases (openclaw.json.bak*, .last-good, .openclaw.update-captures/**,
//                   *.pre-startup-migration-*.bak) and agents/*/agent/codex-home/**; Claude Code's
//                   sign-in and state (`.claude/**`, `.claude.json*`) and `.openclaw/tmp/**`;
//   client DB       `.openclaw/client/credentials.sqlite` (2026.12.x): every row of
//                   `device_identities`, `device_auth_tokens`, `gateway_origin_device_tokens` and
//                   `native_exec_socket_credentials`; the file and its migration marker are kept,
//                   because a 2026.12.3 Gateway refuses to start without them.
//   config strings  secret-looking keys also include header names (Authorization, Cookie, x-api-key…)
//                   and string arrays under such keys.
// Other database tables, transcripts, memory and workspace files are kept: they are the realistic
// data the rehearsal needs. They may still hold personal data; the copy is for the
// owner's own host, with the owner's ok, and is deleted at the end of the evaluation.
//
// Needs Node with node:sqlite (22.13 or later without a flag). Refuses to write inside a git tree,
// over the input, or over an existing file without --force. Writes an exclusively created unique temporary file and renames it
// only when complete. Exit: 0 written; 1 usage/env error; 2 the archive has a shape this script
// does not handle safely (nothing is written).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { UsageError, Untrustworthy, assertOutsideGit, main } from './lib.mjs';

const USAGE = `usage: neutralize-backup.mjs --in <agent backup .tar.gz> --out <new .tar.gz> [--force]

Exit: 0 written; 1 usage/env error; 2 archive not handled safely (nothing written).`;
const SPEC = { in: 'string', out: 'string', force: 'boolean' };

const CONFIG = '.openclaw/openclaw.json';
const STATE_DB = '.openclaw/state/openclaw.sqlite';
const AGENT_DB = /^\.openclaw\/agents\/[^/]+\/agent\/openclaw-agent\.sqlite$/;
// The OpenClaw CLI's client credential store (2026.12.x). Kept, with its secret tables emptied:
// the state DB records that client credentials were migrated into it, and a 2026.12.3 Gateway
// whose store is missing refuses to start ("Local credentials are missing", OC-12 rehearsal).
const CLIENT_DB = '.openclaw/client/credentials.sqlite';
// Its device key pair and Gateway tokens would act as the real agent's CLI device: emptied.
// `client_credential_migration` (the marker the state DB checks) is kept.
const CLIENT_SECRET_TABLES = ['device_identities', 'device_auth_tokens', 'gateway_origin_device_tokens',
  'native_exec_socket_credentials'];
const DROP = [
  /^\.agent-token$/, /^\.openclaw\/credentials(\/|$)/, /^\.openclaw\/agents\/[^/]+\/agent\/auth-profiles\.json(\.[^/]*)?$/, /^\.codex(\/|$)/,
  // Per-agent copies of the provider settings (apiKey and the Rev4a proxy key included), and the
  // agent's own environment file: OpenClaw writes models.json again from openclaw.json.
  /^\.openclaw\/agents\/[^/]+\/agent\/models\.json$/, /^\.openclaw\/\.env$/,
  /^\.config\/gh\/hosts\.yml$/, /^\.local\/share\/com\.vercel\.cli\/auth\.json$/, /^\.supabase\/access-token$/,
  /^\.config\/trello\/config\.json$/, /^\.config\/notion\/config\.json$/,
  // Copies OpenClaw keeps of the config and databases, which hold the same secrets as the originals
  // (seen in a real 2026.10.10 backup during OC-11): config backups, the doctor's update captures
  // (database and config payloads), pre-migration database copies, and the agent's Codex home
  // (sign-in, logs, plugin cache: Codex rebuilds it).
  /^\.openclaw\/openclaw\.json\.(bak(\.\d+)?|last-good)$/, /^\.openclaw\.update-captures(\/|$)/,
  /\.pre-startup-migration-[^/]*\.bak$/, /^\.openclaw\/agents\/[^/]+\/agent\/codex-home(\/|$)/,
  // Claude Code's own sign-in (.claude/.credentials.json) and state, and OpenClaw's temporary
  // captures (plugin owner databases): neither is rehearsal data, and the first would act as the
  // real agent. The CLI client credential store is scrubbed instead (CLIENT_DB).
  /^\.claude(\/|$)/, /^\.claude\.json(\..*)?$/, /^\.openclaw\/tmp(\/|$)/,
];
// State DB tables holding tokens or keys usable outside this agent (seen on 2026.12.3). Local
// integrity keys (config_revision_keys, audit_identity_keys) are kept: they authorize nothing
// elsewhere, and dropping them would break the restored agent's own config and audit checks.
const STATE_SECRET_TABLES = ['secret_store_entries', 'mcp_oauth_stores', 'device_pairing_paired', 'device_bootstrap_tokens',
  'native_hook_relay_bridges', 'apns_registrations', 'web_push_subscriptions'];
const SECRET_KEY = /^(token|botToken|controlToken|accessToken|refreshToken|idToken|authToken|bearerToken|apiKey|apiKeys|api_key|x-api-key|authorization|cookie|password|secret|clientSecret|webhookToken|privateKey|[A-Z][A-Z0-9_]*(_KEY|_TOKEN|_SECRET|PASSWORD|_PAT))$/;

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token)$/i;
const isSecretKey = (k) => SECRET_KEY.test(k) || SECRET_HEADER.test(k);

const norm = (n) => n.replace(/^\.\//, '').replace(/\/$/, '');

function databaseEntry(name) {
  const db = name.replace(/-(wal|shm|journal)$/, '');
  return db === STATE_DB || db === CLIENT_DB || AGENT_DB.test(db) ? db : null;
}

// ── A minimal tar reader/writer (ustar and GNU; long names through `L`/`K` entries) ──

/** Pull exactly n bytes at a time from an async iterator of Buffers. */
class Reader {
  constructor(iter) { this.it = iter[Symbol.asyncIterator](); this.buf = Buffer.alloc(0); this.done = false; }
  async read(n) {
    while (this.buf.length < n && !this.done) {
      const { value, done } = await this.it.next();
      if (done) this.done = true; else this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    if (out.length !== n) throw new Untrustworthy(`archive truncated: expected ${n} bytes, got ${out.length}`);
    return out;
  }
}
const cstr = (b) => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };
function sizeOf(h) {
  const f = h.subarray(124, 136);
  if (f[0] & 0x80) { let v = 0; for (let i = 1; i < 12; i++) v = v * 256 + f[i]; return v; }
  return parseInt(cstr(f).trim() || '0', 8);
}
const isZero = (b) => b.every((x) => x === 0);
const padded = (n) => Math.ceil(n / 512) * 512;
/** A copy of a header with a new size and a recomputed checksum. */
function withSize(h, size) {
  const n = Buffer.from(h);
  const octal = size.toString(8);
  if (octal.length > 11) throw new Untrustworthy('replacement exceeds the supported tar entry size');
  n.write(octal.padStart(11, '0') + '\0', 124, 12, 'ascii');
  n.fill(0x20, 148, 156);
  let sum = 0; for (const x of n) sum += x;
  n.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return n;
}

/**
 * Walk the archive: `visit(entry)` gets { name, type, size, meta: [Buffer…], header } and returns
 * 'skip' | 'body' (a Buffer of the content is passed to `onBody`) | 'stream' (content copied
 * to `onChunk(chunk, entry, offset)` in pieces, including tar padding).
 * `meta` holds the GNU L/K blocks that belong to the entry.
 */
async function walkTar(file, visit, { onBody, onChunk, onEnd } = {}) {
  const r = new Reader(fs.createReadStream(file).pipe(zlib.createGunzip()));
  let meta = []; let longName = null;
  for (;;) {
    const h = await r.read(512);
    if (isZero(h)) {
      if (!isZero(await r.read(512))) throw new Untrustworthy('archive lacks its second end marker');
      break;
    }
    if (cstr(h.subarray(257, 263)) && !/^ustar/.test(cstr(h.subarray(257, 263)))) throw new Untrustworthy('not a ustar/GNU tar archive');
    const type = String.fromCharCode(h[156] || 48);
    const size = sizeOf(h);
    if (!Number.isSafeInteger(size) || size < 0) throw new Untrustworthy('invalid tar entry size');
    if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
      if (type === 'x' || type === 'g') throw new Untrustworthy('the archive has a pax header: not handled safely');
      const body = await r.read(padded(size));
      meta.push(Buffer.concat([h, body]));
      if (type === 'L') longName = cstr(body.subarray(0, size));
      continue;
    }
    const prefix = cstr(h.subarray(345, 500));
    const name = norm(longName ?? (prefix ? `${prefix}/${cstr(h.subarray(0, 100))}` : cstr(h.subarray(0, 100))));
    const entry = { name, type, size, meta, header: h };
    meta = []; longName = null;
    const what = await visit(entry);
    if (what === 'body') {
      const body = await r.read(padded(size));
      await onBody?.(entry, body.subarray(0, size));
    } else {
      const end = padded(size);
      for (let offset = 0; offset < end;) {
        const c = await r.read(Math.min(end - offset, 1 << 20));
        if (what === 'stream') await onChunk?.(c, entry, offset);
        offset += c.length;
      }
    }
  }
  await onEnd?.();
}

// ── The changes ─────────────────────────────────────────────────────────────

function neutralizeConfig(cfg, log) {
  if (cfg.channels && Object.keys(cfg.channels).length) { log(`config: removed channels ${Object.keys(cfg.channels).join(', ')}`); delete cfg.channels; }
  if (Array.isArray(cfg.bindings)) {
    const before = cfg.bindings.length;
    cfg.bindings = cfg.bindings.filter((b) => !b?.match?.channel);
    if (before !== cfg.bindings.length) log(`config: removed ${before - cfg.bindings.length} channel binding(s)`);
  }
  cfg.cron = { ...(cfg.cron ?? {}), enabled: false };
  log('config: cron.enabled = false');
  for (const k of ['token', 'password']) if (cfg.gateway?.auth?.[k] !== undefined) { delete cfg.gateway.auth[k]; log(`config: removed gateway.auth.${k}`); }
  const rev4a = cfg.models?.providers?.rev4a;
  if (rev4a) {
    if (rev4a.apiKey !== undefined) { delete rev4a.apiKey; log('config: removed models.providers.rev4a.apiKey (an Update or a provider sync writes the test agent\'s own)'); }
    if (rev4a.headers && 'x-rev4a-agent' in rev4a.headers) { delete rev4a.headers['x-rev4a-agent']; log('config: removed the x-rev4a-agent header'); }
  }
  for (const [name, e] of Object.entries(cfg.skills?.entries ?? {})) {
    for (const k of ['env', 'apiKey']) if (e && typeof e === 'object' && e[k] !== undefined) { delete e[k]; log(`config: removed skills.entries.${name}.${k}`); }
  }
  // Anything else that looks like a secret: replaced, not removed, so a required field stays valid.
  const walk = (v, p) => {
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && x && isSecretKey(k) && x !== 'rev4a-neutralized') { v[k] = 'rev4a-neutralized'; log(`config: replaced ${p}${k}`); }
      else if (Array.isArray(x) && isSecretKey(k) && x.some((y) => typeof y === 'string' && y && y !== 'rev4a-neutralized')) {
        v[k] = x.map((y) => (typeof y === 'string' && y ? 'rev4a-neutralized' : y)); log(`config: replaced ${p}${k}[]`);
      } else walk(x, `${p}${k}.`);
    }
  };
  walk(cfg, '');
  return cfg;
}

async function neutralizeDatabases(databases, log) {
  if (!databases.has(STATE_DB)) log('state DB: not in the archive');
  if (!databases.size) return;

  let DatabaseSync;
  // Node 22 prints an ExperimentalWarning for node:sqlite: noise in the list of what was removed.
  process.removeAllListeners('warning');
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch {
    throw new UsageError(`node:sqlite is not available in Node ${process.versions.node}: use Node 22.13 or later`);
  }
  for (const [name, file] of databases) {
    const state = name === STATE_DB;
    const client = name === CLIENT_DB;
    const label = state ? 'state DB' : client ? 'client credential DB' : `agent DB ${name}`;
    let db;
    try {
      db = new DatabaseSync(file);
      const tables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE");
      const triggers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE");
      const total = db.prepare('SELECT total_changes() AS n');
      const deleteRows = (table, statement, ...params) => {
        if (triggers.get(table)) throw new Untrustworthy(`${label}: unsupported trigger on ${table}`);
        const before = total.get().n;
        const { changes } = statement.run(...params);
        if (total.get().n - before !== changes) {
          throw new Untrustworthy(`${label}: deleting from ${table} also changed other rows`);
        }
        return changes;
      };
      const clear = (table) => {
        if (!tables.get(table)) { log(`${label}: no ${table} table`); return; }
        const changes = deleteRows(table, db.prepare(`DELETE FROM ${table}`));
        log(`${label}: deleted ${changes} ${table} row(s)`);
      };
      if (state) {
        for (const table of STATE_SECRET_TABLES) clear(table);
        if (tables.get('config_machine_state')) {
          const remove = db.prepare('DELETE FROM config_machine_state WHERE state_key = ?');
          for (const key of ['authProfiles.store', 'authProfiles.state']) {
            const changes = deleteRows('config_machine_state', remove, key);
            log(`${label}: deleted ${changes} ${key} row(s)`);
          }
        } else log(`${label}: no config_machine_state table`);
      } else if (client) {
        for (const table of CLIENT_SECRET_TABLES) clear(table);
      } else {
        clear('auth_profile_store');
        clear('auth_profile_state');
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      if (db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Untrustworthy(`${label}: could not switch to DELETE journal mode`);
      }
      db.exec('VACUUM;');
      log(`${label}: consolidated the database and vacuumed deleted data`);
    } catch (error) {
      if (error.code !== 'ERR_SQLITE_ERROR') throw error;
      throw new Untrustworthy(`${label}: could not neutralize SQLite database (SQLite code ${error.errcode})`);
    } finally { db?.close(); }
  }
}

await main(USAGE, SPEC, async (args) => {
  if (!args.in || !args.out) throw new UsageError(`--in and --out are required\n\n${USAGE}`);
  const input = path.resolve(args.in); const output = path.resolve(args.out);
  if (!fs.existsSync(input)) throw new UsageError(`${input} does not exist`);
  const inputStat = fs.statSync(input);
  const inputReal = fs.realpathSync(input);
  const rejectInputAlias = (candidate) => {
    if (candidate === input) throw new UsageError('Output must differ from input');
    try {
      const stat = fs.statSync(candidate);
      if (fs.realpathSync(candidate) === inputReal || (stat.ino === inputStat.ino && stat.dev === inputStat.dev)) {
        throw new UsageError('Output must not alias the input (including symbolic and hard links)');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  rejectInputAlias(output);
  if (!/\.tar\.gz$/.test(output)) throw new UsageError('--out must end in .tar.gz (Rev4a lists backups by that name)');
  assertOutsideGit(output);
  if (fs.existsSync(output) && !args.force) throw new UsageError(`${output} exists: pass --force to replace it`);

  let partial = null; let partialStat = null;
  const removed = [];
  const log = (s) => { removed.push(s); console.log(s); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-neutralize-'));
  fs.chmodSync(tmp, 0o700);
  // `finally` does not run on a signal: remove the unscrubbed copies and the partial output first.
  const onSignal = (signal) => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    try { if (partial) fs.unlinkSync(partial); } catch { /* best effort */ }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  try {
    // Pass 1: extract the config, databases and WALs. SQLite rebuilds the host-specific SHM index.
    let cfgText = null;
    const databases = new Map();
    const extracted = new Map();
    await walkTar(input, (e) => {
      if (e.name === CONFIG && e.type === '0') return 'body';
      const name = databaseEntry(e.name);
      if (!name || e.name === `${name}-shm`) return 'skip';
      if (e.name === `${name}-journal`) {
        throw new Untrustworthy(`rollback journal needs recovery before neutralization: ${e.name}`);
      }
      if (e.type !== '0' || extracted.has(e.name)) {
        throw new Untrustworthy(`unsupported database archive entry: ${e.name}`);
      }
      if (!databases.has(name)) {
        // The archive name is never used as a temporary directory path.
        const dir = path.join(tmp, String(databases.size));
        fs.mkdirSync(dir, { mode: 0o700 });
        databases.set(name, path.join(dir, path.basename(name)));
      }
      const file = databases.get(name) + e.name.slice(name.length);
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      extracted.set(e.name, file);
      return 'stream';
    }, {
      onBody: (_e, body) => { cfgText = body.toString('utf8'); },
      onChunk: (chunk, e, offset) => {
        fs.appendFileSync(extracted.get(e.name), chunk.subarray(0, e.size - offset));
      },
    });
    if (cfgText === null) throw new Untrustworthy(`no ${CONFIG} in the archive: not an agent backup (lib/cold-backup.ts requires it)`);
    let cfg;
    try { cfg = JSON.parse(cfgText); } catch (e) { throw new Untrustworthy(`${CONFIG} is not JSON: ${e.message}`); }
    const newCfg = Buffer.from(JSON.stringify(neutralizeConfig(cfg, log), null, 2) + '\n');
    for (const name of databases.keys()) {
      if (!extracted.has(name)) throw new Untrustworthy(`WAL without its database: ${name}`);
    }
    await neutralizeDatabases(databases, log);

    // Pass 2: write the sanitized files and copy the remaining entries, except for the drop list.
    partial = output + '.tmp-' + randomUUID();
    rejectInputAlias(partial);
    const fd = fs.openSync(partial, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    partialStat = fs.fstatSync(fd);
    if (partialStat.ino === inputStat.ino && partialStat.dev === inputStat.dev) {
      fs.closeSync(fd);
      partialStat = null;
      throw new UsageError('Temporary output aliases the input');
    }
    const gz = zlib.createGzip();
    const sink = new PassThrough();
    const done = pipeline(sink, gz, fs.createWriteStream(partial, { fd, autoClose: true }));
    const write = (b) => (sink.write(b) ? null : new Promise((res) => sink.once('drain', res)));
    void done.catch(() => {});
    let dropped = 0;
    try { await walkTar(input, async (e) => {
      const db = databaseEntry(e.name);
      if ((db && db !== e.name) || DROP.some((re) => re.test(e.name))) {
        if (db || e.type === '0') { dropped++; log(`dropped ${e.name}`); }
        return 'skip';
      }
      const replaceConfig = e.type === '0' && e.name === CONFIG;
      if (db || replaceConfig) {
        const file = db ? databases.get(db) : null;
        if (db && (!file || e.type !== '0')) throw new Untrustworthy(`unexpected database archive entry: ${e.name}`);
        const size = file ? fs.statSync(file).size : newCfg.length;
        for (const m of e.meta) await write(m);
        await write(withSize(e.header, size));
        if (file) {
          for await (const chunk of fs.createReadStream(file)) await write(chunk);
        } else await write(newCfg);
        await write(Buffer.alloc(padded(size) - size));
        return 'skip';
      }
      for (const m of e.meta) await write(m);
      await write(e.header);
      return 'stream';
    }, { onChunk: write, onEnd: async () => { await write(Buffer.alloc(1024)); sink.end(); } });
    await done;
    } catch (error) { sink.destroy(error); await done.catch(() => {}); throw error; }
    rejectInputAlias(output);
    if (!args.force && fs.existsSync(output)) throw new UsageError('Output appeared during neutralization; refusing to replace it');
    fs.renameSync(partial, output);
    partial = null;
    console.log(`-> ${output} (${dropped} file(s) dropped, ${removed.length} change(s)); the input is unchanged`);
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (partial && partialStat) {
      const current = fs.lstatSync(partial, { throwIfNoEntry: false });
      if (current?.ino === partialStat.ino && current?.dev === partialStat.dev) fs.unlinkSync(partial);
    }
  }
});
