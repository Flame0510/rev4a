import 'server-only';
import { execFile } from 'node:child_process';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import { domainIsConfigured, readAgentPublicRoutes } from './domain-urls';
import { readDomainPublicPorts } from './domain-public-ports.js';
import { REV4A_DATA } from './rev4a-paths';
import type { PortBindings } from './agent-ports';

const execFileAsync = promisify(execFile);
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

export interface AgentPortStatus {
  containerPort: number;
  hostPort: number;
  listening: boolean | null;
  url: string | null;
  auth: 'basic' | 'public' | null;
  requireSignIn: boolean | null;
  openWithoutPassword: boolean;
}

/** Read the local port from the Linux TCP tables. 0A is TCP_LISTEN. */
export function parseListeningPorts(text: string): Set<number> | null {
  const lines = text.trim().split(/\r?\n/);
  const header = /^\s*sl\s+local_address\s+rem(?:ote)?_address\s+st\b/;
  if (!header.test(lines[0])) return null;
  const ports = new Set<number>();
  for (const line of lines.slice(1)) {
    if (header.test(line)) continue;
    const row = /^\s*\d+:\s+(?:[\da-f]{8}|[\da-f]{32}):([\da-f]{4})\s+\S+\s+([\da-f]{2})(?:\s|$)/i.exec(line);
    if (!row) return null;
    if (row[2].toUpperCase() === '0A') ports.add(Number.parseInt(row[1], 16));
  }
  return ports;
}

async function readListeningPorts(container: string, signal?: AbortSignal): Promise<Set<number> | null> {
  try {
    signal?.throwIfAborted();
    const { stdout } = await execFileAsync('docker', [
      'exec', container, 'sh', '-c', 'cat /proc/net/tcp && if [ -e /proc/net/tcp6 ]; then cat /proc/net/tcp6; fi',
    ], { encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', signal });
    return parseListeningPorts(stdout);
  } catch {
    return null;
  }
}

function reachable(hostIp: string | undefined, hostname: string): boolean {
  const host = hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const bind = (hostIp ?? '').replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!bind || bind === host) return true;
  if (bind === '0.0.0.0') return isIP(host) !== 6;
  if (bind === '::') return isIP(host) !== 4;
  return /^localhost\.?$/.test(host) && (bind === '127.0.0.1' || bind === '::1');
}

function nonLoopbackBinding(hostIp?: string): boolean {
  const bind = (hostIp ?? '').replace(/^\[(.*)\]$/, '$1');
  const family = isIP(bind);
  return bind === '' || (family !== 0 && !loopback.check(bind, family === 6 ? 'ipv6' : 'ipv4'));
}

/** One row per published TCP container port, preferring the binding the link uses. */
export async function agentPortsStatus(
  agentId: string,
  container: string,
  running: boolean,
  bindings: PortBindings,
  hostname: string | null,
  signal?: AbortSignal,
  activeBindings: PortBindings = bindings,
): Promise<AgentPortStatus[]> {
  const domainConfigured = domainIsConfigured();
  const [publicRoutes, listening, publicPorts] = await Promise.all([
    domainConfigured ? readAgentPublicRoutes() : null,
    running ? readListeningPorts(container, signal) : null,
    domainConfigured ? readDomainPublicPorts(REV4A_DATA) : null,
  ]);
  const directLinks = !domainConfigured && running && hostname;
  const publicForAgent = publicPorts?.get(agentId);
  const agent = { containerName: container, running, activeBindings: activeBindings ?? undefined };
  const rows: AgentPortStatus[] = [];
  for (let containerPort = 3000; containerPort <= 3009; containerPort++) {
    const published = (bindings?.[`${containerPort}/tcp`] ?? []).flatMap((binding) => {
      const hostPort = Number(binding?.HostPort);
      return Number.isInteger(hostPort) && hostPort > 0 && hostPort <= 65535
        ? [{ hostPort, hostIp: binding.HostIp }] : [];
    });
    if (!published.length) continue;

    const route = publicRoutes?.(agent, containerPort);
    const directBinding = directLinks
      ? published.find(({ hostIp }) => reachable(hostIp, hostname)) : null;
    const hostPort = route?.hostPort ?? (directBinding || published[0]).hostPort;
    const dev = containerPort !== 3000;
    rows.push({
      containerPort,
      hostPort,
      listening: listening?.has(containerPort) ?? null,
      url: route?.url ?? (directBinding ? `http://${hostname}:${hostPort}` : null),
      auth: route?.auth ?? null,
      requireSignIn: domainConfigured && dev ? !publicForAgent?.has(containerPort) : null,
      // Also in Domain mode: an agent keeps its old bindings until Recreate, and Caddy's sign-in does not
      // protect a host port published on a reachable address.
      openWithoutPassword: dev && published.some(({ hostIp }) => nonLoopbackBinding(hostIp)),
    });
  }
  return rows;
}
