/**
 * Pure helpers for the Subscriptions feature: parsing what the OpenClaw CLI prints and
 * rewriting an agent's `agents.defaults.model`. CommonJS with a sibling `.d.ts` so the
 * server code, the test script and the packed npm tarball all load the same file.
 */

const SUBSCRIPTION_PREFIX = 'openai/';

/** Remove ANSI sequences and every line break: the CLI redraws a spinner and may print one character per line. */
function cleanTerminalText(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/[\r\n]/g, '');
}

/**
 * Read the device-code login output accumulated so far.
 * `done` is 'ok' once OpenAI confirmed, 'failed' on a failure or timeout, null while it runs.
 *
 * The code is 4 characters, a dash and 5 characters (`LBVC-84CXA`). It is accepted only when it
 * comes after the link and another character follows it in the buffer, so a code that is still
 * arriving (one character at a time, or split across chunks) is never taken half-read, and a
 * code-shaped token in an earlier warning (`UTF8-12345`) is ignored.
 */
function parseDeviceLogin(text) {
  const flat = cleanTerminalText(text);
  const urlMatch = flat.match(/https:\/\/auth\.openai\.com\/codex\/device/);
  const url = urlMatch ? urlMatch[0] : null;

  let code = null;
  if (urlMatch) {
    const after = flat.slice(flat.indexOf(urlMatch[0]) + urlMatch[0].length);
    const m = after.match(/(?<![A-Za-z0-9])([A-Z0-9]{4}-[A-Z0-9]{5})(?=[\s\S])/);
    if (m) code = m[1];
  }

  const exp = flat.match(/expires in (\d+) minutes?/i);
  const expiresInMin = exp ? Number(exp[1]) : null;

  let done = null;
  let error = null;
  if (/OpenAI device code complete/i.test(flat)) {
    done = 'ok';
  } else if (/OpenAI device code failed/i.test(flat)) {
    done = 'failed';
    error = 'OpenAI could not complete the login. Start it again for a new code.';
  } else if (/timed out/i.test(flat)) {
    done = 'failed';
    error = 'The login timed out before the code was entered. Start it again for a new code.';
  }
  return { url, code, expiresInMin, done, error };
}

/** JSON from CLI output that may carry warnings before or after it. */
function extractJson(input) {
  if (input && typeof input === 'object') return input;
  const s = String(input ?? '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

/**
 * Every top-level JSON object in CLI output, in order: braces are matched (strings and escapes
 * honoured). A malformed notice can leave a brace open, so resume at the next opening brace
 * when a candidate cannot be parsed. Resuming is bounded (MAX_JSON_RESUMES): pathological output with
 * thousands of open braces fails fast instead of scanning quadratically.
 */
const MAX_JSON_RESUMES = 64;
function jsonObjects(s) {
  const out = [];
  let resumes = 0;
  for (let i = s.indexOf('{'); i !== -1; ) {
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inString) {
        if (c === '\\') j++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { end = j; break; }
    }
    if (end === -1) {
      if (++resumes > MAX_JSON_RESUMES) break;
      i = s.indexOf('{', i + 1);
      continue;
    }
    try {
      const v = JSON.parse(s.slice(i, end + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
      i = s.indexOf('{', end + 1);
    } catch {
      i = s.indexOf('{', i + 1);
    }
  }
  return out;
}

/**
 * Confirm that the Gateway reports removing every requested profile. The answer is the last JSON
 * object holding `removedProfiles`; one carrying `ok: false` or an `error` is a failure. `removed`
 * lists the requested ids only, once each.
 */
function parseAuthLogout(input, profileIds) {
  const requested = [...new Set(profileIds)];
  const objects = input && typeof input === 'object' ? [input] : jsonObjects(String(input ?? ''));
  const answer = objects.filter((o) => Object.prototype.hasOwnProperty.call(o, 'removedProfiles')).pop();
  if (!answer || answer.ok === false || answer.error !== undefined) return { ok: false };
  const removed = answer.removedProfiles;
  if (!Array.isArray(removed) || removed.length === 0 || !removed.every((id) => typeof id === 'string')) return { ok: false };
  const got = new Set(removed);
  if (requested.length === 0 || !requested.every((id) => got.has(id))) return { ok: false };
  return { ok: true, removed: requested };
}


function toIso(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `openclaw models list --provider openai --json` → models. null when the output is not usable. */
function parseModelList(input) {
  const json = extractJson(input);
  if (!json || !Array.isArray(json.models)) return null;
  return json.models
    .filter((m) => m && typeof m === 'object' && typeof m.key === 'string')
    .map((m) => ({
      key: m.key,
      name: typeof m.name === 'string' ? m.name : m.key,
      contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
    }));
}

/** "plus" -> "Plus"; anything that is not a short word is dropped (unknown -> null). */
function formatPlan(plan) {
  if (typeof plan !== 'string') return null;
  const s = plan.trim();
  if (!/^[A-Za-z][A-Za-z0-9 _-]{0,23}$/.test(s)) return null;
  const words = s.split(/[\s_-]+/).filter(Boolean);
  return words.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ') || null;
}

/**
 * The one JSON line printed by the in-container status script (lib/subscriptions.ts).
 * Only the whitelisted fields survive: a token (`access`, `refresh`), an `accountId` or any
 * other key that ever arrives is dropped here, so nothing past this function can leak it.
 * null when the output is not usable; `unsupported: true` when the agent lacks SQLite support,
 * the state database or its `config_machine_state` table.
 */
function parseStatusJson(input) {
  const json = extractJson(input);
  if (!json || typeof json !== 'object') return null;
  if (json.unsupported === true) return { unsupported: true, profiles: [], model: null, error: null };
  const profiles = (Array.isArray(json.profiles) ? json.profiles : [])
    .filter((p) => p && typeof p === 'object' && typeof p.id === 'string')
    .map((p) => ({
      id: p.id,
      type: typeof p.type === 'string' ? p.type : null,
      provider: typeof p.provider === 'string' ? p.provider : null,
      email: typeof p.email === 'string' ? p.email : null,
      expiresAt: toIso(p.expiresAt),
      plan: formatPlan(p.plan),
    }));
  let model = null;
  if (json.model && typeof json.model === 'object') {
    model = {
      primary: typeof json.model.primary === 'string' ? json.model.primary : null,
      fallbacks: Array.isArray(json.model.fallbacks) ? json.model.fallbacks.filter((f) => typeof f === 'string') : [],
    };
  }
  const list = Array.isArray(json.list) ? { list: json.list } : {};
  return { unsupported: false, profiles, model, error: typeof json.error === 'string' ? json.error : null, ...list };
}

/** Read-only ChatGPT OAuth references for explicit automation adoption; never choose an account. */
function subscriptionProfileReferences(profiles) {
  if (!Array.isArray(profiles)) return [];
  return profiles
    .filter((profile) => profile && typeof profile === 'object' && !Array.isArray(profile)
      && typeof profile.id === 'string' && profile.id.startsWith('openai:') && profile.id.length > 'openai:'.length
      && !/[\u0000-\u001f\u007f]/.test(profile.id) && profile.type === 'oauth'
      && (profile.provider == null || profile.provider === 'openai'))
    .map((profile) => ({
      id: profile.id,
      email: typeof profile.email === 'string' ? profile.email : null,
      plan: formatPlan(profile.plan),
      expiresAt: toIso(profile.expiresAt),
    }));
}

/**
 * One entry of the agent's auth profile store as the status read reports it. SELF-CONTAINED on
 * purpose: lib/subscriptions.ts embeds its source (Function#toString) in the script that runs
 * inside the agent, so it may use nothing from this module. The tokens are never copied, a date
 * that is not a real instant gives null (toISOString would throw and turn the whole read into
 * a failed read), and a text field is emitted only when it is a string.
 */
/**
 * Kept as source text: the same text is evaluated here (for tests) and embedded in the
 * in-container STATUS_SCRIPT. Function.prototype.toString cannot be used for that: after the
 * Next.js build it returns the bundler's minified code, which does not run on its own.
 */
const MAP_STORE_PROFILE_SRC =
  "function(id, x) { x = x && typeof x === 'object' ? x : {}; var str = function (v) { return typeof v === 'string' ? v : null; }; var iso = null; if (typeof x.expires === 'number' && isFinite(x.expires) && Math.abs(x.expires) <= 8.64e15) { var d = new Date(x.expires); var y = d.getUTCFullYear(); if (y >= 1970 && y <= 9999) iso = d.toISOString(); } return { id: id, type: str(x.type), provider: str(x.provider), email: str(x.email), expiresAt: iso, plan: str(x.chatgptPlanType) }; }";
// eslint-disable-next-line no-new-func
const mapStoreProfile = new Function('return (' + MAP_STORE_PROFILE_SRC + ');')();

function normalizeModel(model) {
  if (typeof model === 'string') return { primary: model, fallbacks: [] };
  if (model && typeof model === 'object') {
    return {
      primary: typeof model.primary === 'string' ? model.primary : null,
      fallbacks: Array.isArray(model.fallbacks) ? model.fallbacks.filter((f) => typeof f === 'string') : [],
    };
  }
  return { primary: null, fallbacks: [] };
}

/**
 * Whether a model id is a bare subscription model of `prefix` (`openai/` by default, `anthropic/`
 * for Claude). A Rev4a proxy model (`rev4a/openai/…`) is never one: it carries the proxy prefix.
 */
const isSubscriptionModel = (id, prefix = SUBSCRIPTION_PREFIX) => typeof id === 'string' && id.startsWith(prefix);
const dedupe = (arr) => [...new Set(arr)];

/**
 * The reverse: the first non-subscription fallback becomes the primary. Unchanged when the
 * primary is not a subscription model, or when there is no fallback to go back to.
 */
function stopSubscriptionModel(model) {
  const cur = normalizeModel(model);
  if (!isSubscriptionModel(cur.primary)) return model;
  const next = cur.fallbacks.find((f) => !isSubscriptionModel(f));
  if (!next) return model;
  const i = cur.fallbacks.indexOf(next);
  const fallbacks = dedupe(cur.fallbacks.filter((_, j) => j !== i));
  return { primary: next, fallbacks };
}

/**
 * The in-container status read follows OpenClaw's `auth.sharedStore` marker: `state-db` uses
 * `authProfiles.store` in the state database, and `legacy-main` (also the default when the
 * marker is absent) uses the `primary` row of `auth_profile_store` in the main agent database.
 *
 * Both databases are opened read-only. The script prints one JSON line with mapped profiles
 * and the model, or {"unsupported":true} when node:sqlite, the state database or its
 * config_machine_state table is missing. Other failures print one fixed category to stderr.
 * Disconnect requests the full agent list too, so it can replace the main entry from the same
 * config snapshot. scripts/test-subscriptions.mjs substitutes the default paths with temporary fixtures.
 */
const STATUS_SCRIPT_SRC = [
  `const fs = require('node:fs');
const mapStoreProfile = (${MAP_STORE_PROFILE_SRC});
const out = { profiles: [], model: null };
let unsupported = false;
let stage = 'database';

function readLegacyStore(DatabaseSync) {
  const path = require('node:path');
  let agentDir = process.env.OPENCLAW_AGENT_DIR?.trim();
  if (agentDir === '~' || agentDir?.startsWith('~/')) {
    agentDir = path.join(require('node:os').homedir(), agentDir.slice(2));
  }
  // Absolute, so node:sqlite never reads a relative 'file:...' value as a URI.
  if (agentDir) agentDir = path.resolve(agentDir);
  const file = agentDir
    ? path.join(agentDir, 'openclaw-agent.sqlite')
    : '/root/.openclaw/agents/main/agent/openclaw-agent.sqlite';
  if (!fs.statSync(file, { throwIfNoEntry: false })) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT store_json FROM auth_profile_store WHERE store_key='primary'").get();
    return row?.store_json;
  } catch (e) {
    if (e.message !== 'no such table: auth_profile_store') throw e;
  } finally {
    db.close();
  }
}

try {
  const { DatabaseSync } = require('node:sqlite');
  const file = '/root/.openclaw/state/openclaw.sqlite';
  let storeJson;
  if (!fs.existsSync(file)) {
    unsupported = true;
  } else {
    const db = new DatabaseSync(file, { readOnly: true });
    // The raw marker row (null when absent); undefined means no config_machine_state table.
    const readMarker = () => {
      try {
        const row = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key='auth.sharedStore'").get();
        return row ? row.value_json : null;
      } catch (e) {
        if (e.message !== 'no such table: config_machine_state') throw e;
        return undefined;
      }
    };
    try {
      // OpenClaw's doctor can move the store and flip the marker while this runs. The marker
      // and the state-db store are read in one snapshot; the marker is read again afterwards,
      // and a change means the read is retried once, then reported as locked (retryable).
      for (let attempt = 0; ; attempt++) {
        let raw;
        db.exec('BEGIN');
        try {
          raw = readMarker();
          if (raw === undefined) {
            unsupported = true;
          } else {
            let location = 'legacy-main';
            if (raw !== null) {
              stage = 'ownership';
              const marker = JSON.parse(raw);
              if (!marker || typeof marker !== 'object' || Array.isArray(marker)
                || Object.keys(marker).length !== 1
                || (marker.location !== 'legacy-main' && marker.location !== 'state-db')) {
                throw new Error('Invalid shared auth store ownership');
              }
              location = marker.location;
              stage = 'database';
            }
            if (location === 'state-db') {
              const row = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key='authProfiles.store'").get();
              storeJson = row?.value_json || undefined;
            } else {
              storeJson = readLegacyStore(DatabaseSync);
            }
          }
        } finally {
          db.exec('COMMIT');
        }
        if (unsupported || readMarker() === raw) break;
        if (attempt >= 1) {
          const changed = new Error('shared auth store ownership changed during the read');
          changed.errcode = 5; // reported as SQLITE_BUSY: the caller retries
          throw changed;
        }
        storeJson = undefined;
      }
    } finally {
      db.close();
    }
  }
  if (storeJson !== undefined) {
    stage = 'profile';
    const store = JSON.parse(storeJson ?? '');
    const profiles = store?.profiles || {};
    for (const id of Object.keys(profiles)) {
      out.profiles.push(mapStoreProfile(id, profiles[id]));
    }
  }
} catch (e) {
  if (e?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || e?.code === 'MODULE_NOT_FOUND') {
    unsupported = true;
  } else {
    const sqliteCode = e?.errcode & 0xff;
    const locked = sqliteCode === 5 || sqliteCode === 6; // SQLITE_BUSY or SQLITE_LOCKED
    const category = stage === 'ownership' ? 'auth store location unreadable'
      : stage === 'profile' ? 'profile store unreadable'
      : locked ? 'state database locked' : 'state database unreadable';
    console.error(category);
    process.exit(1);
  }
}
if (unsupported) {
  console.log(JSON.stringify({ unsupported: true }));
  process.exit(0);
}`,
  'try{',
  "const c=JSON.parse(fs.readFileSync('/root/.openclaw/openclaw.json','utf8'));",
  'const m=c&&c.agents&&c.agents.defaults&&c.agents.defaults.model;',
  "if(process.argv[1]==='--disconnect'){if(!c||typeof c!=='object'||Array.isArray(c))throw new Error('invalid config');out.list=Array.isArray(c.agents?.list)?c.agents.list:[];}",
  "if(typeof m==='string'){out.model={primary:m,fallbacks:[]}}",
  "else if(m&&typeof m==='object'){out.model={primary:typeof m.primary==='string'?m.primary:null,fallbacks:Array.isArray(m.fallbacks)?m.fallbacks.filter(function(f){return typeof f==='string'}):[]}}",
  'else{out.model={primary:null,fallbacks:[]}}',
  "}catch(e){out.error='config'}",
  'console.log(JSON.stringify(out));',
].join('\n');

/**
 * `openclaw status --usage --json` → the ChatGPT (Codex) quota windows, per account.
 * Only the `openai` provider is read, and only email, plan, window label, percent and reset
 * time are copied. Tolerant of lines before the JSON, missing fields and bad numbers.
 */
function parseUsageStatus(text) {
  const json = extractJson(text);
  const usage = json && typeof json === 'object' ? json.usage : null;
  const providers = usage && Array.isArray(usage.providers) ? usage.providers : [];
  const updatedAt = toIso(usage && usage.updatedAt);
  const accounts = [];
  for (const p of providers) {
    if (!p || typeof p !== 'object' || p.provider !== 'openai') continue;
    const windows = (Array.isArray(p.windows) ? p.windows : [])
      .filter((w) => w && typeof w === 'object' && typeof w.label === 'string' && w.label.trim())
      .map((w) => {
        let n;
        try { n = Number(w.usedPercent); } catch { return null; } // a value that cannot become a number: drop this window only
        const providerLabel = w.label.trim();
        const window = {
          label: providerLabel.slice(0, 40),
          usedPercent: Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0,
          resetAt: toIso(w.resetAt),
        };
        if (!Number.isFinite(w.usedPercent)) Object.defineProperty(window, 'unverifiedPercent', { value: true });
        if (window.label !== providerLabel) Object.defineProperty(window, 'providerLabel', { value: providerLabel });
        return window;
      })
      .filter((w) => w !== null);
    const providerEmail = typeof p.accountEmail === 'string' ? p.accountEmail.trim() : '';
    const account = {
      email: providerEmail ? providerEmail.slice(0, 200) : null,
      plan: formatPlan(p.plan),
      windows,
      updatedAt,
    };
    // A clipped email cannot prove which account this is: such a reading is never treated as verified.
    if (providerEmail.length > 200) Object.defineProperty(account, 'emailClipped', { value: true });
    accounts.push(account);
  }
  return { accounts };
}

/** Seconds a login may run: the in-container `timeout`, the readiness wait before it and a tail. */
const LOGIN_TIMEOUT_S = 900;
const LOGIN_READY_S = 60;
const LOGIN_TAIL_S = 60;
const LOGIN_DEADLINE_S = LOGIN_TIMEOUT_S + LOGIN_READY_S + LOGIN_TAIL_S;

/** Epoch ms after which a login job that has not finished counts as expired (its agent stops being busy). */
function loginDeadlineAt(startedAt) {
  return startedAt + LOGIN_DEADLINE_S * 1000;
}

/** Only successful entries are given a stale window by the caller. */
function usageCacheAction(entry, now, refresh, ttlMs, maxAgeMs = ttlMs) {
  if (refresh || !entry || typeof entry.at !== 'number') return 'read';
  const age = now - entry.at;
  if (age < ttlMs) return 'use';
  return age < maxAgeMs ? 'stale' : 'read';
}

/** Order request arrivals and read starts even when they share the same millisecond. */
function subscriptionReadOrder() {
  return globalThis.__rev4aSubscriptionReadOrder = (globalThis.__rev4aSubscriptionReadOrder ?? 0) + 1;
}

/** Share one read per key and generation. A forced read queues behind an older read. */
function subscriptionReadOnce(inflight, key, read, after = 0, background = false) {
  const pending = inflight.get(key);
  if (pending) {
    if (pending.started === null || pending.started > after) return pending.promise;
    const retry = () => subscriptionReadOnce(inflight, key, read, after, background);
    return pending.promise.then(retry, retry);
  }
  const flight = {
    started: null,
    background,
    promise: Promise.resolve().then(() => {
      flight.started = subscriptionReadOrder();
      return read(flight.started);
    }).finally(() => inflight.delete(key)),
  };
  inflight.set(key, flight);
  return flight.promise;
}

/** Repeat source discovery if a connect or disconnect raced this request. */
async function withSubscriptionGeneration(generation, read) {
  for (;;) {
    const gen = generation();
    try {
      const result = await read(gen);
      if (generation() === gen) return result;
    } catch (error) {
      if (generation() === gen) throw error;
    }
  }
}

/**
 * The chip the agents list shows for a subscription primary: with no fallback it goes silent at
 * the usage limit, so the warning wins; with fallbacks the neutral subscription chip.
 * null when the primary is not a subscription model.
 */
function subscriptionChip(primary, fallbackCount) {
  if (!isSubscriptionModel(primary)) return null;
  // No chip for a subscription model as such (the model text says "· ChatGPT"): only the warning.
  return fallbackCount === 0 ? 'NO FALLBACK' : null;
}

/**
 * Plan the disconnect of one model entry: a subscription primary is replaced by the first own
 * fallback (or `homePrimary`), subscription fallbacks are dropped. When a subscription primary
 * has no replacement, `stuck` reports that there is no revert and `clear` asks disconnect to
 * remove the model entry. `prefix` selects the provider (`openai/` by default).
 */
function revertSubscriptionModel(model, homePrimary, prefix = SUBSCRIPTION_PREFIX) {
  const n = normalizeModel(model);
  let primary = n.primary;
  let rest = n.fallbacks;
  if (isSubscriptionModel(primary, prefix)) {
    // An empty or non-string entry is never a model to go back to: it must not hide a real fallback after it.
    const next = n.fallbacks.find((f) => typeof f === 'string' && f.trim() !== '' && !isSubscriptionModel(f, prefix)) || (homePrimary && !isSubscriptionModel(homePrimary, prefix) ? homePrimary : null);
    if (!next) return { stuck: true, changed: false, clear: true, primary, fallbacks: n.fallbacks };
    primary = next;
    rest = n.fallbacks.filter((f) => f !== next);
  }
  // Only an entry that holds a subscription model is rewritten: duplicates alone are left as they are.
  if (!isSubscriptionModel(n.primary, prefix) && !n.fallbacks.some((f) => isSubscriptionModel(f, prefix))) {
    return { stuck: false, changed: false, primary: n.primary, fallbacks: n.fallbacks };
  }
  const fallbacks = dedupe(rest.filter((f) => !isSubscriptionModel(f, prefix) && f !== primary));
  return { stuck: false, changed: true, primary, fallbacks };
}

/**
 * A fallback already stored on an agent, kept for a save that sent none: a bare `openai/<id>`
 * (a ChatGPT subscription model) and a `rev4a/` ref pass unchanged, anything else gets the prefix.
 */
function keepStoredRef(id) {
  if (typeof id !== 'string') return id;
  if (isSubscriptionModel(id) || id.startsWith('rev4a/')) return id;
  return 'rev4a/' + id;
}

/**
 * Stops the agent's Codex runtime: OpenClaw runs the ChatGPT models through the Codex app-server
 * (installed on first use under ~/.openclaw/npm/projects/openclaw-codex-*), and the gateway keeps it
 * running after a sign-out. The pattern ends in `"codex"*` (a quote splits the word) so the script text never matches itself. Verified on OpenClaw 2026.9.3 (2026-10-09): after the processes are
 * ended the gateway stays healthy and the next subscription turn starts a new app-server by itself.
 * Fixed text (run as `docker exec <c> sh -c STOP_CODEX_SCRIPT`); it skips its own shell.
 */
const STOP_CODEX_SCRIPT =
  'exec 2>/dev/null; for p in /proc/[0-9]*; do [ "${p#/proc/}" = "$$" ] && continue; ' +
  'c=$(tr "\\0" " " < "$p/cmdline"); case "$c" in ' +
  '*/openclaw-codex-*/node_modules/@openai/"codex"*) kill "${p#/proc/}";; esac; done; true';

/**
 * The reason shown for a failed status read, from the text of the exec failure. Only fixed
 * categories come out (never the raw stderr): those the status script prints, "timed out",
 * "the container is not running", or a generic line.
 */
function statusFailureReason(message) {
  const m = String(message ?? '');
  const cat = m.match(/state database locked|state database unreadable|auth store location unreadable|profile store unreadable/);
  if (cat) return cat[0];
  if (/timed out/i.test(m)) return 'timed out';
  if (/is not running|no such container/i.test(m)) return 'the container is not running';
  return 'the read failed';
}

/**
 * Retry policy for a status read: only a 'failed' answer is retried (never 'ok' or 'unsupported'),
 * after each pause in `delaysMs`; a timeout is retried once at most and a stopped container never,
 * so a hang does not become a long wait. `read` returns { status, reason? }.
 */
async function readWithRetry(read, delaysMs, sleep) {
  let r = await read();
  let timeouts = 0;
  for (const d of delaysMs) {
    if (r.status !== 'failed') return r;
    if (/not running/.test(r.reason)) return r;
    if (/timed out/.test(r.reason) && ++timeouts > 1) return r;
    await sleep(d);
    r = await read();
  }
  return r;
}

/** "2026.9.4" to "2026.9"; null when the text does not start with two numbers. */
function majorMinor(version) {
  const m = /^(\d+)\.(\d+)(?:\.|$|-)/.exec(String(version ?? '').trim().replace(/^v/i, ''));
  return m ? `${Number(m[1])}.${Number(m[2])}` : null;
}

/** True when `version` is on the same major.minor line as one of the `supported` versions (any 2026.9.x build is the 2026.9 line). */
function isSupportedLine(version, supported) {
  const line = majorMinor(version);
  return line !== null && Array.isArray(supported) && supported.some((v) => majorMinor(v) === line);
}

/**
 * Runs a config write and decides by reading the value back, not by the exit of the write: on a
 * Gateway reload the patch can outlast its deadline although it was applied. Returns 'ok' when the
 * read-back shows the intended value (whether or not the write reported a failure), 'exec-failed'
 * when the write failed and the value is not there, 'mismatch' when the write reported success
 * and the value is not there. A failed read-back counts as "not there".
 */
async function writeThenVerify(write, readBack) {
  let execFailed = false;
  try {
    await write();
  } catch {
    execFailed = true;
  }
  let applied = false;
  try {
    applied = (await readBack()) === true;
  } catch {
    applied = false;
  }
  if (applied) return 'ok';
  return execFailed ? 'exec-failed' : 'mismatch';
}

module.exports = {
  writeThenVerify,
  majorMinor,
  isSupportedLine,
  statusFailureReason,
  readWithRetry,
  STOP_CODEX_SCRIPT,
  LOGIN_DEADLINE_S,
  loginDeadlineAt,
  usageCacheAction,
  subscriptionReadOrder,
  subscriptionReadOnce,
  withSubscriptionGeneration,
  subscriptionChip,
  revertSubscriptionModel,
  keepStoredRef,
  parseUsageStatus,
  SUBSCRIPTION_PREFIX,
  cleanTerminalText,
  parseDeviceLogin,
  parseAuthLogout,
  parseModelList,
  parseStatusJson,
  subscriptionProfileReferences,
  mapStoreProfile,
  MAP_STORE_PROFILE_SRC,
  STATUS_SCRIPT_SRC,
  formatPlan,
  stopSubscriptionModel,
  isSubscriptionModel,
  normalizeModel,
};
