import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { gatewayCliArgv } from '../gateway-cli';
import {
  CONFIG_PATCH_ARGV, NATIVE_TIMEOUT_MS, OPENCLAW_RELOAD_TIMEOUT_MS,
  supportsNative, UnsupportedNativeVersionError, type NativeExec,
} from './native';
import { CLOUDFLARE_PROVIDER_ID, type CloudflareOAuthState, type CloudflareSignIn } from './cloudflare-profile';

export { CLOUDFLARE_SCOPE_PRESETS } from './cloudflare-profile';
export const CLOUDFLARE_MIN_VERSION = '2026.12.3';
export const CLOUDFLARE_SKILL = 'rev4a-cloudflare';
export const CLOUDFLARE_MCP_URL = 'https://mcp.cloudflare.com/mcp';
const AUTHORIZE_PREFIX = 'https://mcp.cloudflare.com/authorize?';
const CALLBACK_PATH = '/oauth/mcp/callback';
const LOOPBACK_ORIGIN = 'http://127.0.0.1:3000';
const FOREIGN_SERVER = 'This agent already has an MCP server named cloudflare that Rev4a did not create.';
export const CLOUDFLARE_REVOKE_NOTICE = "To revoke the grant on Cloudflare's side too, remove the authorization in your Cloudflare account.";
export const CLOUDFLARE_CHANGED_NOTICE = "The agent's cloudflare MCP server was changed outside Rev4a; Rev4a left it as it is.";

function parseUrl(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

export function cloudflareSetArgv(scope: string): string[] {
  return gatewayCliArgv(['mcp', 'set', CLOUDFLARE_PROVIDER_ID, JSON.stringify({
    url: CLOUDFLARE_MCP_URL, transport: 'streamable-http', auth: 'oauth', oauth: { scope },
  })]);
}

export const cloudflareLoginArgv = () => gatewayCliArgv(['mcp', 'login', CLOUDFLARE_PROVIDER_ID]);
export const cloudflareStatusArgv = () => gatewayCliArgv(['mcp', 'status', '--verbose']);
export const cloudflareLogoutArgv = () => gatewayCliArgv(['mcp', 'logout', CLOUDFLARE_PROVIDER_ID]);
export const cloudflareUnsetArgv = () => gatewayCliArgv(['mcp', 'unset', CLOUDFLARE_PROVIDER_ID]);
export const cloudflareOriginPatch = (origin: string) => ({
  argv: [...CONFIG_PATCH_ARGV], input: JSON.stringify({ gateway: { publicOrigin: origin } }),
});

// The CLI has no stdin option for --callback-url. This one-use, PKCE-bound code goes
// over stdin to the container shell, and only becomes argv inside the agent.
export const cloudflareCallbackArgv = () => [
  'sh', '-c', 'IFS= read -r callback || exit 1; exec "$@" "$callback"', 'sh',
  ...gatewayCliArgv(['mcp', 'login', CLOUDFLARE_PROVIDER_ID, '--callback-url']),
];

export function parseCloudflareAuthorizeUrl(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate.startsWith(AUTHORIZE_PREFIX) || /[\s\x00-\x1f#\\]/.test(candidate)) continue;
    const url = parseUrl(candidate);
    if (!url || [...url.searchParams.keys()].some((key) => /^(?:code|.*token|client_secret)$/i.test(key))) continue;
    return candidate;
  }
  return null;
}

export function parseCloudflareStatus(output: string, name = CLOUDFLARE_PROVIDER_ID): CloudflareOAuthState | null {
  let selected = false;
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*\[state\/sqlite\]/.test(line)) continue;
    const server = /^- ([^:]+):\s/.exec(line);
    if (server) selected = server[1] === name;
    if (!selected) continue;
    const state = /^\s+oauth: (authorized|pending-authorization|unauthenticated|requires-authorization|per-requester, connected principals: \d+)\s*$/.exec(line)?.[1];
    if (state === 'authorized' || state === 'pending-authorization') return state;
    if (state) return 'unauthenticated';
  }
  return null;
}

function bareOrigin(value: string | null): string | null {
  if (!value) return null;
  const url = parseUrl(value);
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return url.origin;
  return null;
}

/** A null current origin is absent, while an empty string represents an unreadable configured value. */
export function chooseCloudflareOrigin(readyPublicUrl: string | null, currentOrigin: string | null) {
  const ready = bareOrigin(readyPublicUrl);
  const domainOrigin = ready?.startsWith('https://') ? ready : null;
  const configuredOrigin = bareOrigin(currentOrigin);
  const patch = domainOrigin && currentOrigin === null ? domainOrigin : null;
  const redirectOrigin = patch ?? configuredOrigin ?? LOOPBACK_ORIGIN;
  return { patch, redirectOrigin, pasteBack: !domainOrigin || redirectOrigin !== domainOrigin };
}

export function validateCloudflareCallback(value: unknown, publicOrigin: string | null): string | null {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\x00-\x1f\x7f#\\]/.test(value)) return null;
  if (Buffer.byteLength(value) > 4096) return null;
  const callback = parseUrl(value);
  if (!callback) return null;
  const origin = callback.origin;
  if (origin !== LOOPBACK_ORIGIN && origin !== bareOrigin(publicOrigin)) return null;
  if (value.slice(0, origin.length).toLowerCase() !== origin
    || !value.slice(origin.length).startsWith(`${CALLBACK_PATH}?`) || callback.pathname !== CALLBACK_PATH) return null;
  if ([...callback.searchParams.keys()].some((key) => key !== 'code' && key !== 'state' && key !== 'iss')
    || callback.searchParams.getAll('iss').length > 1) return null;
  for (const key of ['code', 'state']) {
    const entries = callback.searchParams.getAll(key);
    if (entries.length !== 1 || !entries[0].trim()) return null;
  }
  return value;
}

const SERVER_PATH = 'mcp.servers.cloudflare';
const ORIGIN_PATH = 'gateway.publicOrigin';

/**
 * Read the effective, redacted OpenClaw snapshot, including $include files.
 * The Docker exec adapter discards stdout on a nonzero exit. Capture the CLI's exit
 * status and JSON inside the agent, and emit only the fields Rev4a needs.
 */
const CONFIG_READER = [
  'const {createHash} = require("node:crypto");',
  'const {spawnSync} = require("node:child_process");',
  'const [key, statusArgv, ...argv] = process.argv.slice(1);',
  'const run = ([command, ...args]) => spawnSync(command, args, {',
  'encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024,',
  'env: {...process.env, NO_COLOR: "1", FORCE_COLOR: "0"} });',
  'try {',
  'const result = run(argv);',
  'if (result.error || result.signal) throw Error();',
  'const value = JSON.parse(result.stdout.replace(/^\\s*\\[state\\/sqlite\\][^\\r\\n]*(?:\\r?\\n|$)/gm, ""));',
  'const unset = result.status === 1 && value?.ok === false && value.error?.type === "cli_error"',
  '&& typeof value.error.message === "string"',
  '&& value.error.message.startsWith("Config path is valid but unset: " + key + ". The runtime default applies until you set an authored value with ")',
  '&& value.error.message.endsWith(" config set " + key + " <value>.");',
  'if (result.status !== 0 && !unset) throw Error();',
  `if (key === ${JSON.stringify(SERVER_PATH)}) {`,
  `const official = value?.url === ${JSON.stringify(CLOUDFLARE_MCP_URL)} && value.auth === "oauth";`,
  'const server = unset ? "missing" : official ? "official" : "foreign";',
  'const hash = official && typeof value.oauth?.scope === "string" ? createHash("sha256").update(value.oauth.scope).digest("hex") : "";',
  'const operatorLogout = official && value.enabled !== false && value.oauth?.identity !== "per-requester" && !value.oauth?.authProfileId;',
  'let status = null;',
  'if (official && statusArgv) {',
  'const read = run(JSON.parse(statusArgv));',
  'if (!read.error && read.status === 0) status = read.stdout;',
  '}',
  'process.stdout.write(JSON.stringify({ server, hash, operatorLogout, status }));',
  '} else {',
  'let origin = "";',
  'try {',
  'const url = typeof value === "string" ? new URL(value) : null;',
  'if (url && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash',
  '&& (url.protocol === "https:" || (url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname)))) origin = url.origin;',
  '} catch {}',
  'process.stdout.write(JSON.stringify(unset ? null : origin));',
  '}',
  '} catch { process.exitCode = 1; }',
].join(' ');

export type CloudflareServer = { server: 'missing' | 'official' | 'foreign'; hash: string };

export const cloudflareConfigArgv = (path: typeof SERVER_PATH | typeof ORIGIN_PATH, withStatus = false) => [
  'node', '-e', CONFIG_READER, path, withStatus ? JSON.stringify(cloudflareStatusArgv()) : '',
  ...gatewayCliArgv(['config', 'get', path, '--json']),
];

async function readEffectiveConfig(exec: NativeExec, argv: string[], timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  try {
    return JSON.parse(await exec.run(argv, undefined, { timeoutMs, maxBuffer: 256 * 1024, signal }));
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new Error('Could not read the agent’s Cloudflare configuration.');
  }
}

export async function readCloudflareServer(exec: NativeExec, options?: { signal?: AbortSignal; withStatus?: boolean }) {
  const config = await readEffectiveConfig(
    exec, cloudflareConfigArgv(SERVER_PATH, options?.withStatus), options?.withStatus ? NATIVE_TIMEOUT_MS : 5_000, options?.signal,
  ) as (CloudflareServer & { operatorLogout: boolean; status: string | null }) | null;
  if (!config || !['missing', 'official', 'foreign'].includes(config.server)) {
    throw new Error('Could not read the agent’s Cloudflare configuration.');
  }
  const { server, hash, operatorLogout, status } = config;
  return { server, hash, operatorLogout, state: status ? parseCloudflareStatus(status) : null };
}

export async function readCloudflarePublicOrigin(exec: NativeExec): Promise<string | null> {
  const value = await readEffectiveConfig(exec, cloudflareConfigArgv(ORIGIN_PATH), 5_000);
  if (value === null || typeof value === 'string') return value;
  throw new Error('Could not read the agent’s Gateway public origin.');
}

export function assertCloudflareServerOwnership(config: CloudflareServer, assigned: boolean): void {
  if (config.server === 'missing') return;
  if (!assigned || config.server !== 'official') throw new Error(FOREIGN_SERVER);
}

export async function assertCloudflareVersion(exec: NativeExec): Promise<void> {
  const output = await exec.run(gatewayCliArgv(['--version'])).catch(() => '');
  // Only the CLI's own version line counts (`OpenClaw 2026.12.3 (c690870)`): a date-shaped
  // number elsewhere in the output (e.g. "unknown (runtime compatibility 2027.1.1)") is not it.
  const versionLine = output.split(/\r?\n/).map((line) => line.trim()).find((line) => /^OpenClaw \d{4}\.\d+\.\d+/.test(line)) ?? '';
  if (!supportsNative(versionLine, CLOUDFLARE_MIN_VERSION)) {
    throw new UnsupportedNativeVersionError(`Cloudflare needs OpenClaw ${CLOUDFLARE_MIN_VERSION} or later: update this agent first.`);
  }
}

export async function readCloudflareStatus(exec: NativeExec, signal?: AbortSignal): Promise<CloudflareOAuthState> {
  try {
    const state = parseCloudflareStatus(await exec.run(cloudflareStatusArgv(), undefined, { signal }));
    if (state) return state;
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
  }
  throw new Error('Could not read Cloudflare sign-in status.');
}

export async function setCloudflareServer(exec: NativeExec, scope: string): Promise<void> {
  try {
    await exec.run(cloudflareSetArgv(scope), undefined, { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
  } catch { /* Verify below, including when a reload applied before the CLI timed out. */ }
  const config = await readCloudflareServer(exec);
  if (config.server !== 'official' || config.hash !== createHash('sha256').update(scope).digest('hex')) {
    throw new Error('Could not register the Cloudflare MCP server. Try connecting again.');
  }
}

export async function setCloudflarePublicOrigin(exec: NativeExec, origin: string): Promise<void> {
  const { argv, input } = cloudflareOriginPatch(origin);
  try {
    await exec.runWithInput(argv, input, { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
  } catch { /* Verify as for mcp set. */ }
  if (await readCloudflarePublicOrigin(exec) !== origin) {
    throw new Error('Could not set the agent’s HTTPS address. Try connecting again.');
  }
}

/**
 * OpenClaw records a newly discovered shared skill as `enabled: false` (seen live on 2026.12.3:
 * `skills.entries.rev4a-cloudflare = { enabled: false }`, `disabled: true`), so Connect switches the
 * guidance skill on, like native.ts `enablePatch` does for the other providers, and switch-off
 * deletes the entry. Best effort: the MCP server works without it, so a failure is not fatal.
 */
export const cloudflareSkillPatch = (enabled: boolean) => ({
  argv: [...CONFIG_PATCH_ARGV],
  input: JSON.stringify({ skills: { entries: { [CLOUDFLARE_SKILL]: enabled ? { enabled: true } : null } } }),
});

export async function setCloudflareSkill(exec: NativeExec, enabled: boolean): Promise<boolean> {
  const { argv, input } = cloudflareSkillPatch(enabled);
  try {
    await exec.runWithInput(argv, input, { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

const LOGIN_FILE = '/root/.openclaw/.rev4a-cloudflare-login';
const LOGIN_FILE_PATTERN = /^\/root\/\.openclaw\/\.rev4a-cloudflare-login\.[a-zA-Z0-9]{10}$/;
const START_LOGIN = [
  'find "${1%/*}" -maxdepth 1 -type f -name "${1##*/}.??????????" -mmin +10 -delete 2>/dev/null;',
  'umask 077; file=$(mktemp "$1.XXXXXXXXXX") || exit 1; shift;',
  'export NO_COLOR=1 FORCE_COLOR=0;',
  '(trap "" HUP; timeout -k 2 35 "$@" 2>/dev/null |',
  `awk 'index($0,"${AUTHORIZE_PREFIX}")==1 {print; fflush()}' > "$file") </dev/null >/dev/null 2>&1 &`,
  'printf "%s\\n" "$file"',
].join(' ');

export async function startCloudflareLogin(
  exec: NativeExec, origin: ReturnType<typeof chooseCloudflareOrigin>,
): Promise<CloudflareSignIn> {
  let file = '';
  let mismatch = false;
  try {
    file = (await exec.run(['sh', '-c', START_LOGIN, 'sh', LOGIN_FILE, ...cloudflareLoginArgv()], undefined, { timeoutMs: 5_000 })).trim();
    if (!LOGIN_FILE_PATTERN.test(file)) throw new Error();
    const deadline = Date.now() + NATIVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const output = await exec.run(['cat', file], undefined, { timeoutMs: Math.min(5_000, Math.max(1, deadline - Date.now())), maxBuffer: 32_768 });
      // A file read while the writer is still printing must not expose a partial URL.
      const authorizeUrl = output.endsWith('\n') && parseCloudflareAuthorizeUrl(output);
      if (authorizeUrl) {
        const redirects = new URL(authorizeUrl).searchParams.getAll('redirect_uri');
        const redirect = redirects[0];
        if (redirects.length !== 1 || redirect.slice(0, -CALLBACK_PATH.length).toLowerCase() !== origin.redirectOrigin
          || !redirect.endsWith(CALLBACK_PATH)) {
          mismatch = true;
          break;
        }
        return { authorizeUrl, pasteBack: origin.pasteBack };
      }
      await delay(500);
    }
  } catch { /* CLI and file errors can contain the consent URL. */ }
  finally {
    if (LOGIN_FILE_PATTERN.test(file)) {
      await exec.run(['rm', '-f', file], undefined, { timeoutMs: 5_000 }).catch(() => undefined);
    }
  }
  if (mismatch) {
    throw new Error(`Cloudflare sign-in uses gateway.publicOrigin ${origin.redirectOrigin}, which does not match this agent's address.`);
  }
  throw new Error('Could not start Cloudflare sign-in. Try connecting again.');
}

export async function finishCloudflareLogin(exec: NativeExec, callback: string): Promise<void> {
  try {
    await exec.runWithInput(cloudflareCallbackArgv(), `${callback}\n`);
  } catch { /* A callback may complete before the CLI replies. Never pass its output or error on. */ }
  if (await readCloudflareStatus(exec).catch(() => null) !== 'authorized') {
    throw new Error('Cloudflare sign-in could not be completed. Check the address or connect again.');
  }
}

export async function removeCloudflareServer(exec: NativeExec): Promise<'missing' | 'foreign' | 'removed'> {
  const { server, operatorLogout } = await readCloudflareServer(exec);
  if (server !== 'official') return server;
  // The Gateway refuses operator logout when the server is disabled or uses
  // requester identities or an auth profile. Unset clears the server's own credentials.
  if (operatorLogout) {
    try {
      const output = await exec.run(cloudflareLogoutArgv());
      if (!output.split(/\r?\n/).some((line) => line.trim() === 'MCP OAuth credentials cleared for "cloudflare".')) {
        throw new Error();
      }
    } catch {
      throw new Error('Could not clear the agent’s Cloudflare authorization. Retry removal.');
    }
  }
  try {
    await exec.run(cloudflareUnsetArgv(), undefined, { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
  } catch { /* The configuration read confirms removal. */ }
  if ((await readCloudflareServer(exec)).server !== 'missing') {
    throw new Error('Could not remove the Cloudflare MCP server. Retry removal.');
  }
  await setCloudflareSkill(exec, false);
  return 'removed';
}
