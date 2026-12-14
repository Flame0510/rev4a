/**
 * Server-side host-port lookup for lib/agent-ports.ts. Split out because it uses the
 * Docker socket, which client components cannot reach.
 *
 * This is the only place that answers "which host ports are taken": agent creation,
 * the create form, the edit (rename/ports) flow and every container rebuild (update,
 * recreate, rollback) all read their numbers from here.
 *
 * The numbers come from each container's `HostConfig.PortBindings`, the only source
 * that also covers containers that are not running. Neither
 * `docker ps -a --format '{{.Ports}}'` nor the API's container list reports ports for
 * a stopped container (verified on Docker 29: both return nothing), while the
 * allocation is still held — starting that container again fails with "port is
 * already allocated". Reading the bindings is what stops a new agent from being given
 * the block of a stopped one.
 */
import * as fs from 'fs';
import * as os from 'os';
import { dockerFetch } from '@/lib/docker-socket';
import { ENV_FILE } from '@/lib/rev4a-paths';
import { readEnvValue } from '@/lib/env-file';
import { hostPortsFromArgs } from './agent-ports';
import { agentHostPort, domainConfig, readAssignments, readRouteReservations } from './domain.js';
import { withFileDirectoryLock } from './file-lock';
import { agentPortsListen, hostAddressList, hostHasAddress, hostIpsFromPortArgs, type AgentPortsListen } from './listen-addresses';

export interface HostPortHolder {
  /** Container name or the managed Caddy routes that still reserve the port. */
  name: string;
  /** The container's `AGENT_NAME`, the name the panel shows; null for non-agent containers. */
  displayName: string | null;
}

interface ContainerInspect {
  Id?: string;
  Name?: string;
  Config?: { Env?: string[]; Labels?: Record<string, string> };
  HostConfig?: { PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | null> };
}

interface HostPortLookupOptions {
  /**
   * Throw when Docker cannot be read, or does not answer within 10 seconds. `'list'` (Create): the same, but a
   * single container that cannot be inspected is skipped, so one broken container never blocks every create.
   */
  strict?: boolean | 'list';
  excludeContainerId?: string;
  portArgs?: readonly string[];
}

export class PortAllocationPausedError extends Error {}

function reservationConfig() {
  const live = domainConfig(process.env);
  if (live) return live;
  // First setup can publish routes before the running service has loaded Domain mode.
  let content;
  try { content = fs.readFileSync(ENV_FILE, 'utf8'); }
  catch { return null; }
  const domain = readEnvValue(content, 'REV4A_DOMAIN');
  if (!domain?.trim()) return null;
  return domainConfig({
    ...process.env,
    REV4A_DOMAIN: domain,
    REV4A_CADDY_MAIN: readEnvValue(content, 'REV4A_CADDY_MAIN') || process.env.REV4A_CADDY_MAIN,
    REV4A_CADDY_FILE: readEnvValue(content, 'REV4A_CADDY_FILE') || process.env.REV4A_CADDY_FILE,
  });
}

async function readCaddyReservations(file: string): Promise<string | null> {
  try {
    return await withFileDirectoryLock(file, async () => {
      if (!(await fs.promises.lstat(file)).isFile()) throw new Error('Expected a regular file.');
      return fs.promises.readFile(file, 'utf8');
    }, { timeoutSeconds: 10 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PortAllocationPausedError(`Cannot read the managed Caddy file at ${file}. Host port allocation is paused. ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Host ports held by containers, running or stopped, and by managed Caddy routes.
 * A rebuild excludes its own container and can reuse routed ports with the same TCP mapping.
 *
 * Docker is read on a best-effort basis, unless `strict`: then a failed read throws instead of
 * counting as a free port. Caddy reservations must be readable in Domain mode.
 */
export async function getHostPortHolders(opts: HostPortLookupOptions = {}): Promise<Map<number, HostPortHolder>> {
  const holders = new Map<number, HostPortHolder>();
  const signal = opts.strict ? AbortSignal.timeout(10_000) : undefined;
  const list = await dockerFetch<{ Id?: string }[]>('GET', '/containers/json?all=true', undefined, signal).catch((e) => { if (opts.strict) throw e; return []; });
  if (opts.strict && !Array.isArray(list)) throw new Error('Docker returned an unreadable container list');
  const config = reservationConfig();
  const ids = (Array.isArray(list) ? list : [])
    .map((c) => c.Id)
    .filter((id): id is string => typeof id === 'string' && (config !== null || id !== opts.excludeContainerId));
  const infos = await Promise.all(
    ids.map((id) => dockerFetch<ContainerInspect>('GET', `/containers/${id}/json`, undefined, signal).then((info) => {
      if (opts.strict === true && !info?.HostConfig) throw new Error('Docker returned an unreadable container');
      return info;
    }).catch((e) => {
      // A container removed since the list holds nothing.
      if (signal?.aborted || (opts.strict === true && !/^Docker error 404\b/.test((e as Error)?.message ?? ''))) throw e;
      return null;
    })),
  );
  let excluded: ContainerInspect | null = null;
  for (const [index, info] of infos.entries()) {
    if (!info) continue;
    if (ids[index] === opts.excludeContainerId) {
      excluded = info;
      continue;
    }
    const name = (info.Name ?? '').replace(/^\//, '') || (info.Id ?? '').slice(0, 12);
    const agentName = (info.Config?.Env ?? []).find((entry) => entry.startsWith('AGENT_NAME='));
    const holder: HostPortHolder = { name, displayName: agentName ? agentName.slice('AGENT_NAME='.length) : null };
    for (const bindings of Object.values(info.HostConfig?.PortBindings ?? {})) {
      for (const binding of bindings ?? []) {
        const port = Number(binding?.HostPort);
        if (Number.isInteger(port)) holders.set(port, holder);
      }
    }
  }
  if (config) {
    const content = await readCaddyReservations(config.file);
    if (content !== null) {
      const { routes, dashboardPort } = readRouteReservations(content);
      // An agent can keep its TCP mapping, including when Recreate changes the bind address to loopback.
      if (excluded && opts.portArgs) {
        const containerName = excluded.Name?.replace(/^\//, '') ?? '';
        const agentId = excluded.Config?.Labels?.AGENT_ID;
        const assignments = readAssignments(content, config.domain);
        const byName = assignments.get(containerName);
        const assignment = byName && (!byName.id || byName.id === agentId) ? byName
          : agentId ? [...assignments.values()].find(entry => entry.id === agentId) : undefined;
        if (assignment) {
          for (let port = 3000; port <= 3009; port++) {
            const routeLabel = port === 3000 ? assignment.name : `${assignment.name}-${port}`;
            const mapped = agentHostPort({ containerName, running: true, activeBindings: excluded.HostConfig?.PortBindings }, port);
            if (mapped === routes.get(routeLabel) && hostPortsFromArgs(opts.portArgs, port).includes(mapped)) routes.delete(routeLabel);
          }
        }
      }
      const holder = { name: 'managed Caddy routes', displayName: null };
      for (const port of [...routes.values(), dashboardPort]) {
        if (port && !holders.has(port)) holders.set(port, holder);
      }
    }
  }
  return holders;
}

/** The port set the validators in lib/agent-ports.ts take. */
export async function getUsedHostPorts(opts: HostPortLookupOptions = {}): Promise<Set<number>> {
  return new Set((await getHostPortHolders(opts)).keys());
}

/** How a holder reads in an error: `Night Shift (agent_a0000004)` (the display name first), or the container name alone. */
export function describeHolder(holder: HostPortHolder): string {
  return holder.displayName ? `${holder.displayName} (${holder.name})` : holder.name;
}

interface AgentPortsListenSnapshot {
  env: Readonly<Record<string, string | undefined>>;
  saved: string | undefined;
}

/**
 * Prefer the saved .env entry, including when given the snapshot from a settings read.
 * Otherwise use the service's environment, excluding stale values loaded from .env at boot.
 */
export function readAgentPortsListenSetting(snapshot?: AgentPortsListenSnapshot): string | undefined {
  let fromFile = snapshot?.saved;
  if (!snapshot) {
    try { fromFile = readEnvValue(fs.readFileSync(ENV_FILE, 'utf8'), 'REV4A_AGENT_PORTS_LISTEN'); }
    catch { /* No readable .env: fall back to the environment. */ }
  }
  if (fromFile !== undefined && fromFile.trim() !== '') return fromFile;
  // The launcher copied .env into the environment at start-up and named the keys it copied
  // (REV4A_DOTENV_KEYS). Such a value is stale once the entry is cleared in .env, so only a value that
  // came from the service itself counts here.
  const env = snapshot?.env ?? process.env;
  const loadedFromDotenv = (env.REV4A_DOTENV_KEYS || '').split(',').includes('REV4A_AGENT_PORTS_LISTEN');
  return loadedFromDotenv ? undefined : env.REV4A_AGENT_PORTS_LISTEN;
}

/** The setting as it applies now: an address this host lacks degrades to `local` (the IP is checked against the host's interfaces). */
export function currentAgentPortsListen(hostAddresses = hostAddressList(os.networkInterfaces()), snapshot?: AgentPortsListenSnapshot): AgentPortsListen {
  return agentPortsListen(readAgentPortsListenSetting(snapshot), hostAddresses);
}

/**
 * Refuse, before anything is removed, a `-p` list that publishes on an address this host does not
 * have: `docker run` would fail after the old container is gone. Loopback always passes.
 */
export function assertPortArgsHostIps(portArgs: readonly string[]): void {
  const addresses = hostAddressList(os.networkInterfaces());
  const missing = hostIpsFromPortArgs(portArgs).filter((ip) => !hostHasAddress(ip, addresses));
  if (missing.length) {
    throw new Error(
      `This agent's ports are set to listen on ${[...new Set(missing)].join(', ')}, which this host does not have. `
      + 'Nothing was changed. Fix REV4A_AGENT_PORTS_LISTEN on the Config page (or bring the address back), then retry.',
    );
  }
}

/**
 * The host IP new and recreated agents publish their ports on: null for `all` (every
 * interface, no IP in `-p`), 127.0.0.1 for `local`, else the one address. A value that
 * cannot be honoured is treated as `local`, with a warning in the log.
 */
export function agentPortsHostIp(): string | null {
  const { hostIp, warnings } = currentAgentPortsListen();
  for (const warning of warnings) console.warn(`[rev4a] ${warning}`);
  return hostIp;
}
