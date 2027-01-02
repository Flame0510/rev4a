/**
 * Provider-specific delivery for the two credentials an environment entry cannot
 * carry. Everything else goes through the OpenClaw secret store (see native.ts);
 * these two cannot, for reasons that live in OpenClaw and the Vercel CLI.
 *
 * - GitHub. `GH_TOKEN` and `GITHUB_TOKEN` are in OpenClaw's `host-env-security`
 *   override-blocked list (`blockedOverrideOnlyKeys`), so a secret-store `env`
 *   entry with either name is dropped before any command runs (`rejectedOverride
 *   BlockedKeys`) and `gh` stays logged out. GitHub identity must go through the
 *   managed profile: a one-use `github-setup-<32hex>` handoff written to the
 *   secret store, then `tools.github.configure` with `mode: "managed"`. OpenClaw
 *   validates the PAT against GitHub, writes a private `gh` profile under its own
 *   credentials directory and keeps only `tools.github.profileId` in config.
 * - Vercel. The CLI resolves its scope from the account's default team and, for a
 *   `northstar` account, forces it even when `config.json` names another team, so
 *   a `VERCEL_TOKEN`-only environment inherits a default team the token may not
 *   reach and every command fails ("... under scope <team>"). The CLI's own files
 *   (`auth.json` + `config.json` with `currentTeam`) are the delivery that works.
 *
 * GitHub RPC bodies travel on stdin to the public Gateway SDK: the PAT never enters
 * argv, the environment or script text. Older OpenClaw without that SDK uses a logged
 * compatibility fallback to `gateway call --params`, exposing the PAT in container
 * argv during that call only (visible to host users). It still arrives on stdin, never
 * in an environment variable. Vercel's file bodies travel through `docker exec -e NAME`.
 * Every JSON body is built here with `JSON.stringify`; logs redact secret values.
 * Redaction and the secret-store `rm` argv are the ones native.ts uses.
 */

import { randomBytes } from 'crypto';
import { gatewayCliArgv, gatewayShellScript } from '../gateway-cli';
import { hashToken } from './hash';
import { readOpenClawConfig, redact, storeRemoveArgv, type NativeExec } from './native';

/** The single OpenClaw agent inside a Rev4a container. */
export const OPENCLAW_AGENT_ID = 'main';

const HANDOFF_RE = /^github-setup-[a-f0-9]{32}$/;

function handoffRmArgv(name: string): string[] {
  if (!HANDOFF_RE.test(name)) throw new Error('Invalid handoff name');
  return gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]);
}

/** The agent's Gateway listens on 3000, not OpenClaw's default. */
const GATEWAY_URL = 'ws://127.0.0.1:3000';

const VERCEL_DIR = '/root/.local/share/com.vercel.cli';

function b64(s: string): string {
  return Buffer.from(s, 'utf-8').toString('base64');
}

// ── GitHub: managed identity via the Gateway RPCs ──────────────────────────

/** A busy Gateway can take tens of seconds to apply a GitHub identity. */
const GITHUB_RPC_TIMEOUT_MS = 60_000;
/** Leave time for the container command to start and the RPC client to exit. */
const GITHUB_EXEC_TIMEOUT_MS = 90_000;
const GITHUB_PROFILE_CHECK_WINDOW_MS = 12_000;
const GITHUB_PROFILE_CHECK_OFFSETS_MS = [0, 5_000, 10_000];
const GITHUB_PROFILE_CHECK_DEADLINE_MS = 15_000;
const GITHUB_PROFILE_READ_TIMEOUT_MS = 5_000;

/** One `github-setup-<32 lowercase hex>` handoff name, as OpenClaw's schema requires. */
export function githubHandoffName(): string {
  return `github-setup-${randomBytes(16).toString('hex')}`;
}

export function githubStoreParams(name: string, token: string): string {
  return JSON.stringify({ name, value: token, kind: 'secret', allowedHosts: [] });
}

export function githubConfigureParams(name: string): string {
  return JSON.stringify({ scope: 'agent', agentId: OPENCLAW_AGENT_ID, mode: 'managed', secretName: name });
}

export function githubInheritParams(): string {
  return JSON.stringify({ scope: 'agent', agentId: OPENCLAW_AGENT_ID, mode: 'inherit' });
}

/**
 * Only our import probe emits the marker, and it is a fresh random nonce per call sent on stdin:
 * no output of OpenClaw can contain it by chance, so neither SDK chatter nor an RPC answer can
 * select or hide the fallback.
 */
const GITHUB_RPC_SCRIPT = `
const chunks = []; for await (const c of process.stdin) chunks.push(c);
const { method, params, marker } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
let callGatewayFromCli;
try {
  ({ callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime'));
} catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND' && e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e;
}
if (typeof callGatewayFromCli !== 'function') {
  process.stdout.write(marker);
} else {
  try {
    await callGatewayFromCli(method, { url: process.env.OPENCLAW_GATEWAY_URL,
      token: process.env.OPENCLAW_GATEWAY_TOKEN, timeout: '${GITHUB_RPC_TIMEOUT_MS}', json: true }, params);
  } catch (e) {
    // The message only, like the Gateway CLI: never a stack trace. Any secret value of
    // the params is masked here, before the text leaves the container (the host redacts again).
    let msg = String(e && e.message ? e.message : e);
    if (params && typeof params.value === 'string' && params.value) msg = msg.split(params.value).join('***');
    process.stderr.write('Gateway call failed: ' + msg);
    // exitCode, not exit(): the process ends after stderr is flushed, so the text is never cut.
    process.exitCode = 1;
  }
}
`;

/** The wrapper passes the CLI executable as a positional argument. The legacy CLI has no stdin params option. */
const GITHUB_LEGACY_RPC_SCRIPT = `
import { spawnSync } from 'node:child_process';
const chunks = []; for await (const c of process.stdin) chunks.push(c);
const { method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const result = spawnSync(process.argv[1], ['gateway', 'call', method, '--params', JSON.stringify(params), '--timeout', '${GITHUB_RPC_TIMEOUT_MS}'],
  { stdio: ['ignore', 'ignore', 'inherit'] });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`;

function githubRpcArgv(script: string): string[] {
  return ['sh', '-c', gatewayShellScript([
    `export OPENCLAW_GATEWAY_URL=${GATEWAY_URL}`,
    'cd "$(dirname "$(readlink -f "$(command -v openclaw)")")" && exec node --input-type=module -e "$1" openclaw',
  ].join('; ')), 'sh', script];
}

/** Share one transport for both enable RPCs, logging the legacy fallback once per enable. */
function githubRpc(exec: NativeExec): (method: string, params: string) => Promise<void> {
  let legacy = false;
  return async (method, params) => {
    const marker = `REV4A_GITHUB_SDK_UNAVAILABLE_${randomBytes(16).toString('hex')}`;
    const input = JSON.stringify({ method, params: JSON.parse(params), marker });
    const opts = { timeoutMs: GITHUB_EXEC_TIMEOUT_MS };
    if (!legacy) {
      const output = await exec.runWithInput(githubRpcArgv(GITHUB_RPC_SCRIPT), input, opts);
      if (!output.includes(marker)) return;
      legacy = true;
      console.warn('[credentials] GitHub Gateway SDK unavailable; using legacy argv fallback (PAT visible in container process argv during delivery).');
    }
    await exec.runWithInput(githubRpcArgv(GITHUB_LEGACY_RPC_SCRIPT), input, opts);
  };
}

/** `null` = the config could not be read; `undefined` = read, no GitHub identity in it. */
async function readGithubProfileId(exec: NativeExec, timeoutMs?: number, signal?: AbortSignal): Promise<string | undefined | null> {
  try {
    const config = JSON.parse(await readOpenClawConfig(exec, timeoutMs, signal));
    const id: unknown = config?.agents?.entries?.[OPENCLAW_AGENT_ID]?.tools?.github?.profileId;
    // Same shape the credential detector accepts: anything else is not a profile OpenClaw wrote.
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : undefined;
  } catch {
    return null;
  }
}

/** Emit one truncated digest only after every matching profile directory agrees. */
const GITHUB_PROFILE_HASH_SCRIPT = String.raw`
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const base = '/root/.openclaw/credentials/github/agents';
const profileId = process.argv[1];
// OpenClaw's own profile id shape (MANAGED_GITHUB_PROFILE_ID_PATTERN): anything else it refuses.
if (!/^ghp_[a-f0-9]{32}$/.test(profileId || '')) process.exit(1);
const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
// The checks OpenClaw's exec launcher makes before it uses a profile (agents/github-exec-launcher.js):
// a real, private directory and hosts.yml owned by this user, no links, at most 64 KiB.
const privateEntry = (stat, kind) => stat && (kind === 'dir' ? stat.isDirectory() : stat.isFile())
  && !stat.isSymbolicLink() && (stat.mode & 0o77) === 0 && stat.uid === uid
  && (kind === 'dir' || (stat.nlink === 1 && stat.size <= 65536));
// Quoted values may carry spaces (trimmed, as the launcher does); no escapes, no quotes inside.
const STRING = /^(?:[A-Za-z0-9][A-Za-z0-9_.@-]*|"[A-Za-z0-9_.@ -]+"|'[A-Za-z0-9_.@ -]+')$/;
const KEY = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*|"[A-Za-z0-9_.@-]+"|'[A-Za-z0-9_.@-]+')$/;
const unquote = (s) => /^(["'])(.*)\1$/.exec(s)?.[2] ?? s;
// Keys a plain JavaScript object treats specially: never accepted, whatever their quoting.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
// A plain scalar YAML would not read as a string (null, booleans, numbers).
const plainNonString = (s) => !/^["']/.test(s) && (/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(s) || /^[0-9]/.test(s));
/**
 * The token of the top-level github.com entry, or null. Strict on purpose: it accepts only the
 * nested "key: value" mappings OpenClaw writes (any consistent space indent, CRLF tolerated),
 * where every accepted file is valid YAML with this one meaning. Tabs, comments, anchors,
 * flow or block scalars, blank lines, duplicate keys or anything else are doubt: null.
 */
function githubToken(text) {
  if (/\r(?!\n)/.test(text)) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  // Null-prototype maps and own-property lookups: nothing can be inherited.
  const root = Object.create(null);
  const maps = [root]; // maps[level]: the mapping that keys at that level belong to
  let unit = 0;
  let opened = -1; // level of a "key:" line whose child mapping needs its first entry
  for (const line of lines) {
    const m = /^( *)([^ :][^:]*):(?: (.+))?$/.exec(line);
    if (!m || !KEY.test(m[2]) || plainNonString(m[2])) return null;
    const spaces = m[1].length;
    if (spaces && !unit) unit = spaces;
    if (unit && spaces % unit) return null;
    const level = unit ? spaces / unit : 0;
    if (opened >= 0) {
      if (level !== opened + 1) return null;
      opened = -1;
    } else if (level > maps.length - 1) return null;
    maps.length = level + 1;
    const parent = maps[level];
    const key = unquote(m[2]);
    if (RESERVED.has(key) || Object.hasOwn(parent, key)) return null;
    const value = m[3];
    if (value === undefined) {
      parent[key] = Object.create(null);
      maps.push(parent[key]);
      opened = level;
    } else if (value === '{}') {
      parent[key] = Object.create(null);
    } else {
      if (!STRING.test(value)) return null;
      parent[key] = plainNonString(value) ? null : unquote(value);
    }
  }
  if (opened >= 0) return null;
  const host = Object.hasOwn(root, 'github.com') ? root['github.com'] : null;
  const raw = host && typeof host === 'object' && Object.hasOwn(host, 'oauth_token') ? host.oauth_token : null;
  const token = typeof raw === 'string' ? raw.trim() : '';
  return token || null;
}
let token;
try {
  for (const agent of fs.readdirSync(base, { withFileTypes: true })) {
    if (!agent.isDirectory() && !agent.isSymbolicLink()) continue;
    const dir = base + '/' + agent.name + '/' + profileId;
    let dirStat;
    try { dirStat = fs.lstatSync(dir); } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    if (!privateEntry(dirStat, 'dir')) process.exit(1);
    const file = dir + '/hosts.yml';
    const named = fs.lstatSync(file);
    if (!privateEntry(named, 'file')) process.exit(1);
    // Check and read the same open file, then confirm the names still point at what was checked.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let text;
    try {
      const opened = fs.fstatSync(fd);
      if (!privateEntry(opened, 'file') || opened.dev !== named.dev || opened.ino !== named.ino) process.exit(1);
      const buffer = Buffer.alloc(opened.size + 1);
      let size = 0;
      for (let got; size < buffer.length && (got = fs.readSync(fd, buffer, size, buffer.length - size, size)) > 0;) size += got;
      if (size !== opened.size) process.exit(1);
      // Every predicate again on both the descriptor and the name, plus unchanged content and
      // inode metadata (size, mtime, ctime: a chmod, chown or link changes ctime).
      const dirAfter = fs.lstatSync(dir);
      const fileAfter = fs.lstatSync(file);
      const after = fs.fstatSync(fd);
      const same = (s) => s.dev === opened.dev && s.ino === opened.ino && s.size === opened.size
        && s.mtimeMs === opened.mtimeMs && s.ctimeMs === opened.ctimeMs;
      if (!privateEntry(after, 'file') || !same(after) || !privateEntry(fileAfter, 'file') || !same(fileAfter)
        || !privateEntry(dirAfter, 'dir') || dirAfter.dev !== dirStat.dev || dirAfter.ino !== dirStat.ino) process.exit(1);
      text = buffer.subarray(0, size).toString('utf8');
      buffer.fill(0);
    } finally { fs.closeSync(fd); }
    const current = githubToken(text);
    if (!current || (token && token !== current)) process.exit(1);
    token = current;
  }
  if (token) process.stdout.write(createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12));
} catch { process.exitCode = 1; }
`;

/**
 * Run one container read with a hard deadline: `null` when it fails, times out or the exec
 * transport ignores its own timeout (the signal aborts it then).
 */
async function boundedRead<T>(
  timeoutMs: number,
  run: (timeoutMs: number, signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([expired, run(timeoutMs, controller.signal)]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The truncated token digest of one profile, read inside the container; `null` when unknown. */
function readGithubProfileHash(exec: NativeExec, profileId: string, timeoutMs: number): Promise<string | null> {
  return boundedRead(timeoutMs, (ms, signal) => exec.run(
    ['node', '-e', GITHUB_PROFILE_HASH_SCRIPT, '--', profileId], undefined, { timeoutMs: ms, maxBuffer: 1024, signal },
  ));
}

/**
 * True only when the agent's active managed profile provably holds this token: digest against
 * digest on the host: the comparison never sends the token into the container (a delivery
 * that follows still uses the usual handoff). Any doubt delivers as before.
 */
async function githubProfileHoldsToken(
  exec: NativeExec,
  previous: string | undefined | null,
  expectedHash: string,
): Promise<boolean> {
  if (typeof previous !== 'string' || !expectedHash) return false;
  const hash = await readGithubProfileHash(exec, previous, GITHUB_PROFILE_READ_TIMEOUT_MS);
  return typeof hash === 'string' && hash.trim() === expectedHash;
}

/** OpenClaw can write a fresh profile even when the configure client loses the answer. */
async function githubProfileChanged(
  exec: NativeExec,
  previous: string | undefined | null,
  expectedHash: string,
): Promise<boolean> {
  // Without a readable baseline an existing identity would look new: never claim success then.
  if (previous === null) return false;
  const started = performance.now();
  const deadline = started + GITHUB_PROFILE_CHECK_DEADLINE_MS;
  const read = async <T>(run: (timeoutMs: number, signal: AbortSignal) => Promise<T>): Promise<T | null> => {
    const timeoutMs = Math.min(GITHUB_PROFILE_READ_TIMEOUT_MS, Math.floor(deadline - performance.now()));
    if (timeoutMs <= 0) return null;
    return boundedRead(timeoutMs, run);
  };
  for (const offset of GITHUB_PROFILE_CHECK_OFFSETS_MS) {
    const wait = started + offset - performance.now();
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    if (performance.now() >= started + GITHUB_PROFILE_CHECK_WINDOW_MS) break;
    const current = await read((timeoutMs, signal) => readGithubProfileId(exec, timeoutMs, signal));
    if (!current || current === previous) continue;
    const hash = await read((timeoutMs, signal) => exec.run(
      ['node', '-e', GITHUB_PROFILE_HASH_SCRIPT, '--', current], undefined, { timeoutMs, maxBuffer: 1024, signal },
    ));
    if (hash === expectedHash && performance.now() < deadline) return true;
  }
  return false;
}

/** `unchanged` = the active managed identity already holds this token, so nothing was written. */
export type GithubEnableResult = { result: 'applied' | 'unchanged'; previousTokenRemains: boolean };

/**
 * Place the handoff and bind the managed identity. Throws a message free of the token.
 * Each managed-mode `tools.github.configure` call makes OpenClaw write a new profile directory (the previous one stays
 * on the volume until the next Gateway restart), so a token the active profile already
 * holds is not delivered again, unless `force` (a delivery the user asked for).
 */
export async function githubEnable(
  exec: NativeExec,
  token: string,
  agent: string,
  opts: { force?: boolean } = {},
): Promise<GithubEnableResult> {
  const previous = await readGithubProfileId(exec);
  // `force`: the user asked for this delivery (Switch, Redeliver). A profile OpenClaw finds
  // corrupt or insecure can still hold the same token, and only a fresh profile repairs it.
  // Computed inside the guard: a failure here must never stop a delivery.
  const holdsToken = typeof previous === 'string'
    ? await Promise.resolve().then(() => githubProfileHoldsToken(exec, previous, hashToken(token))).catch(() => false)
    : false;
  if (!opts.force && holdsToken) {
    console.log(`[credentials] GitHub identity on ${agent} already holds this token; nothing delivered`);
    return { result: 'unchanged', previousTokenRemains: false };
  }
  const name = githubHandoffName();
  const call = githubRpc(exec);
  try {
    await call('secrets.store.set', githubStoreParams(name, token));
    try {
      await call('tools.github.configure', githubConfigureParams(name));
    } catch (e) {
      if (!(await githubProfileChanged(exec, previous, hashToken(token)))) throw e;
      console.log(`[credentials] GitHub identity applied on ${agent} after a slow Gateway answer`);
    }
  } catch (e) {
    // OpenClaw consumes the handoff on success. A failed enable cleans it up itself.
    try { await exec.run(handoffRmArgv(name)); } catch { /* the enable error below is the one to report */ }
    throw new Error(redact(e instanceof Error ? e.message : String(e), [token]));
  }
  return { result: 'applied', previousTokenRemains: previous !== undefined && !holdsToken };
}

/**
 * Remove any `github-setup-<hex>` handoff left in the secret store (a failed enable, or one
 * that was interrupted). Best effort: it lists the store, keeps only names of exactly that
 * shape, and never fails the caller.
 */
async function sweepGithubHandoffs(exec: NativeExec): Promise<void> {
  const script = [
    'export OPENCLAW_GATEWAY_PORT=3000;',
    "openclaw secrets store list 2>/dev/null | grep -o 'github-setup-[a-f0-9]\\{32\\}' | sort -u |",
    'while read -r n; do openclaw secrets store rm --yes "$n" >/dev/null 2>&1; done; exit 0',
  ].join(' ');
  try { await exec.run(['sh', '-c', gatewayShellScript(script)]); } catch { /* best effort */ }
}

/** Drop the managed override (the agent falls back to native/absent GitHub identity). */
export async function githubDisable(exec: NativeExec): Promise<{ previousTokenRemains: boolean }> {
  const previous = await boundedRead(GITHUB_PROFILE_READ_TIMEOUT_MS, (ms, signal) => readGithubProfileId(exec, ms, signal));
  const script = 'openclaw gateway call tools.github.configure --params "$REV4A_CONF_PARAMS" >/dev/null';
  try {
    await exec.run(['sh', '-c', gatewayShellScript(script)], {
      OPENCLAW_GATEWAY_URL: GATEWAY_URL,
      REV4A_CONF_PARAMS: githubInheritParams(),
    });
  } finally {
    await sweepGithubHandoffs(exec);
  }
  return { previousTokenRemains: previous !== undefined };
}

// ── Vercel: the CLI's own auth.json + config.json{currentTeam} ─────────────

/**
 * The team to pin as `currentTeam`: the account's default when the token can reach
 * it, otherwise the first accessible team (a personal account usually has none).
 * Named exactly as the previous release did — it is what kept the scope error
 * away when the account default was a team the token could not use.
 */
export async function discoverVercelTeam(token: string): Promise<string | null> {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const userRes = await fetch('https://api.vercel.com/v2/user', { headers, signal: AbortSignal.timeout(10000) });
  if (!userRes.ok) throw new Error(`Vercel API returned ${userRes.status} for /v2/user`);
  const body = (await userRes.json()) as { user?: { id?: string; defaultTeamId?: string } };
  const user = body.user;
  if (!user?.id) throw new Error('Invalid token response from Vercel API');

  try {
    const teamsRes = await fetch('https://api.vercel.com/v2/teams', { headers, signal: AbortSignal.timeout(10000) });
    if (!teamsRes.ok) return null;
    const teams = ((await teamsRes.json()) as { teams?: { id: string }[] }).teams ?? [];
    if (!teams.length) return null;
    const preferred = user.defaultTeamId ? teams.find((t) => t.id === user.defaultTeamId) : undefined;
    return (preferred ?? teams[0]).id;
  } catch {
    return null;
  }
}

/**
 * The CLI's `config.json`: `currentTeam` only when a team was found. It is always written, so
 * a `currentTeam` left by an earlier delivery (a team the token can no longer reach) never
 * survives into a delivery that found none.
 */
export function vercelConfig(team: string | null): Record<string, string> {
  return team ? { currentTeam: team } : {};
}

export async function vercelEnable(exec: NativeExec, token: string, team: string | null): Promise<void> {
  const script = [
    `umask 077 && mkdir -p ${VERCEL_DIR}`,
    `printf '%s' "$REV4A_VERCEL_AUTH" | base64 -d > ${VERCEL_DIR}/auth.json`,
    `printf '%s' "$REV4A_VERCEL_CONF" | base64 -d > ${VERCEL_DIR}/config.json`,
    `chmod 600 ${VERCEL_DIR}/auth.json ${VERCEL_DIR}/config.json`,
  ].join(' && ');
  const env: Record<string, string> = {
    REV4A_VERCEL_AUTH: b64(JSON.stringify({ token })),
    REV4A_VERCEL_CONF: b64(JSON.stringify(vercelConfig(team))),
  };
  try {
    await exec.run(['sh', '-c', script], env);
  } catch (e) {
    throw new Error(redact((e as Error).message, [token]));
  }
}

export async function vercelDisable(exec: NativeExec): Promise<void> {
  await exec.run(['sh', '-c', `rm -rf ${VERCEL_DIR}; exit 0`]);
}

// ── Store entries left behind by an earlier native delivery ────────────────

/**
 * Remove secret-store `env` entries that an earlier release wrote for a provider
 * whose environment names OpenClaw drops or the CLI ignores (GH_TOKEN,
 * GITHUB_TOKEN, VERCEL_TOKEN). `rm` exits 0 on a missing name, so a failure is real.
 */
export async function removeStoreEntries(exec: NativeExec, names: readonly string[]): Promise<void> {
  for (const name of names) await exec.run(storeRemoveArgv(name));
}
