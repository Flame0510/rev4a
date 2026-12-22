import { createHash } from 'node:crypto';
import { gatewayCliArgv } from '../gateway-cli';
import { CONFIG_PATCH_ARGV, OPENCLAW_RELOAD_TIMEOUT_MS, type NativeExec } from './native';

export const CLOUDFLARE_SKILL = 'rev4a-cloudflare';
export const CLOUDFLARE_CHANGED_NOTICE = "The agent's cloudflare MCP server was changed outside Rev4a; Rev4a left it as it is.";
const PROXY_PATH = '/api/provider/mcp/cloudflare/';
export const PROXY_URL = /^http:\/\/host\.docker\.internal:\d+\/api\/provider\/mcp\/cloudflare\/([a-zA-Z0-9_-]+)$/;
const SERVER_PATH = 'mcp.servers.cloudflare';

export function cloudflareProxyUrl(profileId: string): string {
  return `http://host.docker.internal:${process.env.PORT || 3740}${PROXY_PATH}${encodeURIComponent(profileId)}`;
}

export function cloudflareProxyProfileId(url: string | null | undefined): string | null {
  return url?.match(PROXY_URL)?.[1] ?? null;
}

/**
 * The CLI reports the effective URL, including $include files. OpenClaw 2026.12.3
 * redacts MCP headers as __OPENCLAW_REDACTED__ there. Read the authored file for the bearer, and send
 * back only its digest and agent ID. A parse failure or an included header
 * leaves the digest unknown. Detection needs only the effective URL.
 */
const CONFIG_READER = [
  'const {spawnSync} = require("node:child_process");',
  'const [key, pattern, readBearer, command, ...args] = process.argv.slice(1);',
  'try {',
  'const result = spawnSync(command, args, {',
  'encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024,',
  'env: {...process.env, NO_COLOR: "1", FORCE_COLOR: "0"} });',
  'if (result.error || result.signal) throw Error();',
  'const value = JSON.parse(result.stdout.replace(/^\\s*\\[state\\/sqlite\\][^\\r\\n]*(?:\\r?\\n|$)/gm, ""));',
  'const unset = result.status === 1 && value?.ok === false && value.error?.type === "cli_error"',
  '&& typeof value.error.message === "string"',
  '&& value.error.message.startsWith("Config path is valid but unset: " + key + ". The runtime default applies until you set an authored value with ")',
  '&& value.error.message.endsWith(" config set " + key + " <value>.");',
  'if (result.status !== 0 && !unset) throw Error();',
  'const url = value?.url;',
  'const owned = typeof url === "string" && new RegExp(pattern).test(url);',
  'let bearer = null;',
  'if (owned && readBearer === "true") { try {',
  'const raw = JSON.parse(require("node:fs").readFileSync("/root/.openclaw/openclaw.json", "utf8"))?.mcp?.servers?.cloudflare;',
  // Use only an authored header for the effective URL, or one inherited by a
  // server with no authored URL. A conflicting URL gives no proof of ownership.
  'const header = raw && (raw.url === undefined || raw.url === url) ? raw.headers?.Authorization : null;',
  'bearer = typeof header === "string" ? header.match(/^Bearer r4cf\\.([A-Za-z0-9_.-]+)\\.([A-Za-z0-9_-]{43})$/) : null;',
  '} catch {} }',
  'const bearerHash = bearer ? require("node:crypto").createHash("sha256").update(bearer[2]).digest("hex") : null;',
  'process.stdout.write(JSON.stringify({ exists: !unset, url: owned ? url : null, bearerHash, bearerAgentId: bearer?.[1] ?? null,',
  'streamableHttp: owned && value?.transport === "streamable-http" }));',
  '} catch { process.exitCode = 1; }',
].join(' ');

export type CloudflareServer = {
  exists: boolean; url: string | null; bearerHash?: string | null; bearerAgentId?: string | null; streamableHttp?: boolean;
};

export async function readCloudflareServer(exec: NativeExec, signal?: AbortSignal, readBearer = true): Promise<CloudflareServer> {
  const argv = ['node', '-e', CONFIG_READER, SERVER_PATH, PROXY_URL.source, String(readBearer),
    ...gatewayCliArgv(['config', 'get', SERVER_PATH, '--json'])];
  try {
    const value = JSON.parse(await exec.run(argv, undefined, { timeoutMs: 20_000, maxBuffer: 4096, signal }));
    if (typeof value?.exists !== 'boolean' || (value.url !== null && typeof value.url !== 'string')) throw new Error();
    const bearerHash = typeof value.bearerHash === 'string' && /^[a-f0-9]{64}$/.test(value.bearerHash) ? value.bearerHash : null;
    const bearerAgentId = typeof value.bearerAgentId === 'string' && /^[A-Za-z0-9_.-]+$/.test(value.bearerAgentId)
      ? value.bearerAgentId : null;
    return { exists: value.exists, url: value.url, bearerHash, bearerAgentId, streamableHttp: value.streamableHttp === true };
  } catch {
    // Do not surface CLI output, even when a malformed config could not be parsed.
    throw new Error('Could not read the agent’s Cloudflare configuration.');
  }
}

export async function setCloudflareServer(exec: NativeExec, profileId: string, agentId: string, secret: string): Promise<string> {
  const url = cloudflareProxyUrl(profileId);
  try {
    await exec.runWithInput([...CONFIG_PATCH_ARGV], JSON.stringify({
      mcp: { servers: { cloudflare: { url, transport: 'streamable-http', headers: { Authorization: `Bearer r4cf.${agentId}.${secret}` } } } },
    }), { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
    const config = await readCloudflareServer(exec);
    const digest = createHash('sha256').update(secret).digest('hex');
    if (config.url === url && config.streamableHttp && config.bearerAgentId === agentId && config.bearerHash === digest) return digest;
  } catch { /* CLI diagnostics can include the header. */ }
  throw new Error('Could not configure the Cloudflare MCP server. Try switching it on again.');
}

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

export async function removeCloudflareServer(
  exec: NativeExec, profileId: string, config?: CloudflareServer,
): Promise<'missing' | 'foreign' | 'removed'> {
  config ??= await readCloudflareServer(exec, undefined, false);
  if (config.exists && cloudflareProxyProfileId(config.url) !== profileId) return 'foreign';
  if (config.exists) {
    try {
      await exec.runWithInput([...CONFIG_PATCH_ARGV], JSON.stringify({
        mcp: { servers: { cloudflare: null } },
        skills: { entries: { [CLOUDFLARE_SKILL]: null } },
      }), { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
      if ((await readCloudflareServer(exec, undefined, false)).exists) throw new Error();
      return 'removed';
    } catch {
      throw new Error('Could not remove the Cloudflare MCP server. Retry removal.');
    }
  }
  if (!await setCloudflareSkill(exec, false)) throw new Error('Could not disable the Cloudflare skill. Retry removal.');
  return 'missing';
}
