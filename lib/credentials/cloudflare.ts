import { detectProviderGatewayUrl } from '../docker-utils';
import { gatewayCliArgv } from '../gateway-cli';
import { CONFIG_PATCH_ARGV, OPENCLAW_RELOAD_TIMEOUT_MS, type NativeExec } from './native';

export const CLOUDFLARE_SKILL = 'rev4a-cloudflare';
export const CLOUDFLARE_CHANGED_NOTICE = "The agent's cloudflare MCP server was changed outside Rev4a; Rev4a left it as it is.";
export const CLOUDFLARE_PROXY_PREFIX = detectProviderGatewayUrl().replace(/\/v1$/, '/mcp/cloudflare/');
const SERVER_PATH = 'mcp.servers.cloudflare';

export function cloudflareProxyUrl(profileId: string): string {
  return CLOUDFLARE_PROXY_PREFIX + encodeURIComponent(profileId);
}

/**
 * Read the effective OpenClaw snapshot, including $include files. Only the URL
 * matters. Keep all other config fields and CLI diagnostics inside the agent.
 */
const CONFIG_READER = [
  'const {spawnSync} = require("node:child_process");',
  'const [key, prefix, command, ...args] = process.argv.slice(1);',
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
  'const owned = typeof url === "string" && url.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(url.slice(prefix.length));',
  // Only a hash of the bearer secret leaves the agent, to tell a current bearer from a restored one.
  'const bearer = owned && typeof value?.headers?.Authorization === "string" ? value.headers.Authorization.match(/^Bearer r4cf\\.(.+)\\.([A-Za-z0-9_-]{43})$/) : null;',
  'const bearerHash = bearer ? require("node:crypto").createHash("sha256").update(bearer[2]).digest("hex") : null;',
  'process.stdout.write(JSON.stringify({ exists: !unset, url: owned ? url : null, bearerHash }));',
  '} catch { process.exitCode = 1; }',
].join(' ');

export type CloudflareServer = { exists: boolean; url: string | null; bearerHash?: string | null };

export async function readCloudflareServer(exec: NativeExec, signal?: AbortSignal): Promise<CloudflareServer> {
  const argv = ['node', '-e', CONFIG_READER, SERVER_PATH, CLOUDFLARE_PROXY_PREFIX,
    ...gatewayCliArgv(['config', 'get', SERVER_PATH, '--json'])];
  try {
    const value = JSON.parse(await exec.run(argv, undefined, { timeoutMs: 5_000, maxBuffer: 4096, signal }));
    if (typeof value?.exists !== 'boolean' || (value.url !== null && typeof value.url !== 'string')) throw new Error();
    const bearerHash = typeof value.bearerHash === 'string' && /^[a-f0-9]{64}$/.test(value.bearerHash) ? value.bearerHash : null;
    return { exists: value.exists, url: value.url, bearerHash };
  } catch {
    // Do not surface CLI output, even when a malformed config could not be parsed.
    throw new Error('Could not read the agent’s Cloudflare configuration.');
  }
}

export async function setCloudflareServer(exec: NativeExec, profileId: string, agentId: string, secret: string): Promise<void> {
  const url = cloudflareProxyUrl(profileId);
  try {
    await exec.runWithInput([...CONFIG_PATCH_ARGV], JSON.stringify({
      mcp: { servers: { cloudflare: { url, transport: 'streamable-http', headers: { Authorization: `Bearer r4cf.${agentId}.${secret}` } } } },
    }), { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
    if ((await readCloudflareServer(exec)).url === url) return;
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

export async function removeCloudflareServer(exec: NativeExec, profileId: string): Promise<'missing' | 'foreign' | 'removed'> {
  const config = await readCloudflareServer(exec);
  if (config.exists && config.url !== cloudflareProxyUrl(profileId)) return 'foreign';
  if (config.exists) {
    try {
      await exec.runWithInput([...CONFIG_PATCH_ARGV], JSON.stringify({ mcp: { servers: { cloudflare: null } } }),
        { timeoutMs: OPENCLAW_RELOAD_TIMEOUT_MS });
      if ((await readCloudflareServer(exec)).exists) throw new Error();
    } catch {
      throw new Error('Could not remove the Cloudflare MCP server. Retry removal.');
    }
  }
  if (!await setCloudflareSkill(exec, false)) throw new Error('Could not disable the Cloudflare skill. Retry removal.');
  return config.exists ? 'removed' : 'missing';
}
