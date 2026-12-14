/**
 * One short-lived copy of Docker's container list and image list for the pages that only display them.
 *
 * Docker serialises these lists and they can take seconds on a busy host, while one refresh of the Agents page
 * used to ask for the same containers five or six times. Display routes read them here; everything that
 * decides or changes something (create, start, recreate, update, delete, image pruning, backups, ports)
 * keeps asking Docker directly.
 *
 * - Containers are reused for 3 s, images for 30 s, counted from the answer. Concurrent readers share a request.
 * - A failure is never stored and never turned into an empty list. A request has a 30 s deadline, so one
 *   that Docker never answers cannot hold every later reader.
 * - `runDocker` forgets a list when a command that changes it ends, so a change made through Rev4a shows at
 *   the next read. A change made outside Rev4a shows when the copy expires.
 * - Per-container inspects are not kept here: start time, ports and addresses are read live.
 *
 * The rows are shared between readers: never modify them.
 */
import { cachedRead, invalidate } from '@/lib/agent-read-cache';
import { dockerFetch } from '@/lib/docker-socket';
import { LOCAL_IMAGE_REPOSITORY } from '@/lib/agent-versions';
import { primaryName } from '@/lib/docker-stats';

const CONTAINERS_KEY = 'docker:containers';
const IMAGES_KEY = 'docker:images';
const CONTAINERS_TTL_MS = 3_000;
const IMAGES_TTL_MS = 30_000;
const LIST_DEADLINE_MS = 30_000;

export interface SnapshotContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  ImageID?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string> | null;
  Ports?: { PrivatePort?: number; PublicPort?: number; Type?: string }[];
}

export interface SnapshotImage {
  Id: string;
  RepoTags?: unknown;
  Labels?: Record<string, string> | null;
  Size?: number;
}

async function readList<T>(apiPath: string, what: string): Promise<readonly T[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Docker did not list its ${what} in time`)), LIST_DEADLINE_MS);
  try {
    const list = await dockerFetch<T[]>('GET', apiPath, undefined, controller.signal);
    if (!Array.isArray(list)) throw new Error(`Docker returned an unreadable list of ${what}`);
    return list;
  } finally {
    clearTimeout(timer);
  }
}

const FRESH_OR_FAIL = { errorTtlMs: 0, staleWhileRevalidate: false } as const;

/** Every container, running or not, up to 3 s old. Rejects when Docker cannot answer. */
export function snapshotContainers(): Promise<readonly SnapshotContainer[]> {
  return cachedRead(CONTAINERS_KEY, CONTAINERS_TTL_MS, () => readList<SnapshotContainer>('/containers/json?all=true', 'containers'), FRESH_OR_FAIL);
}

/** The containers that carry an AGENT_ID label, as Docker's own label filter selects them. */
export async function snapshotAgentContainers(): Promise<SnapshotContainer[]> {
  return (await snapshotContainers()).filter((c) => !!c.Labels && Object.hasOwn(c.Labels, 'AGENT_ID'));
}

/** The local agent base images, up to 30 s old. Rejects when Docker cannot answer. */
export function snapshotImages(): Promise<readonly SnapshotImage[]> {
  const filter = encodeURIComponent(JSON.stringify({ reference: [LOCAL_IMAGE_REPOSITORY] }));
  return cachedRead(IMAGES_KEY, IMAGES_TTL_MS, () => readList<SnapshotImage>(`/images/json?filters=${filter}`, 'images'), FRESH_OR_FAIL);
}

export interface SnapshotAgent {
  name: string;
  agentId: string;
  containerId: string;
  running: boolean;
  /** Running, paused or restarting: what `docker ps` lists without `-a`. */
  active: boolean;
}

/** Who the agents are and whether they run, for the fleet summaries. */
export async function snapshotAgents(): Promise<SnapshotAgent[]> {
  return (await snapshotAgentContainers()).flatMap((c) => {
    const name = primaryName(c.Names);
    if (!name) return [];
    const running = c.State === 'running';
    return [{
      name, agentId: c.Labels!.AGENT_ID.trim(), containerId: c.Id, running,
      active: running || c.State === 'paused' || c.State === 'restarting',
    }];
  });
}

declare global {
  // A hook, not an import: lib/agent-images.ts runs the commands, and only a process that has read a snapshot has one to forget.
  var __rev4aForgetDockerSnapshot: ((what: 'containers' | 'images') => void) | undefined;
}

globalThis.__rev4aForgetDockerSnapshot = (what) => invalidate(what === 'images' ? IMAGES_KEY : CONTAINERS_KEY);
