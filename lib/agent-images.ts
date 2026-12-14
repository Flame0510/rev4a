/**
 * Agent base images: the OpenClaw versions downloaded here, the agents using each,
 * the supported versions the registry publishes, and pulling one.
 *
 * Images are addressed by version tag, `openclaw-agent-base:<version>`, never by
 * `:latest`. An agent's OpenClaw version decides its data schema, and a moving shared
 * tag would move every new or recreated agent with it. Create uses the newest
 * supported version downloaded; recreate keeps the agent's own version (its newest local
 * build); edit keeps the exact build the container runs.
 */
import { spawn } from 'child_process';
import { dockerFetch } from '@/lib/docker-socket';
import { dockerExecNoFail } from '@/lib/docker-exec';
import {
  LOCAL_IMAGE_REPOSITORY,
  compareVersions,
  isKnownVersion,
  isSupportedVersion,
  identityRevision,
  identityTagForImage,
  isRevisionTag,
  localImageRef,
  localRevisionRef,
  parseOpenClawVersion,
  pinnedImageRevision,
  registryImageTag,
  registryRepository,
} from '@/lib/agent-versions';

const VERSION_LABEL = 'org.opencontainers.image.version';
const REMOTE_TTL_MS = 10 * 60 * 1000;
const REGISTRY_TIMEOUT_MS = 10_000;
const PULL_TIMEOUT_MS = 30 * 60 * 1000;

export interface LocalAgentImage {
  id: string;
  tags: string[];
  /** From the version label, else from a version tag; null for an unlabelled, untagged image. */
  version: string | null;
  sizeBytes: number;
  /** AGENT_ID of every container, running or stopped, created from this image. */
  usedBy: string[];
}

interface DockerImage {
  Id: string;
  RepoTags?: unknown;
  Labels?: Record<string, string> | null;
  Size?: number;
}

interface DockerContainer {
  ImageID?: string;
  Labels?: Record<string, string> | null;
}

const tagPrefix = `${LOCAL_IMAGE_REPOSITORY}:`;

/** Docker uses null for an untagged image; any non-string array element is unreadable metadata. */
function imageTags(value: unknown): string[] | null {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every((tag): tag is string => typeof tag === 'string')) return null;
  return value.filter((tag) => tag !== '<none>:<none>');
}

function versionFromTags(tags: string[]): string | null {
  for (const tag of tags) {
    if (!tag.startsWith(tagPrefix)) continue;
    const version = parseOpenClawVersion(tag.slice(tagPrefix.length));
    if (version) return version;
  }
  return null;
}

/** Local `openclaw-agent-base` images, read live through the Docker API: what every image decision uses. */
export async function listLocalAgentImages({ timeoutMs }: { timeoutMs?: number } = {}): Promise<LocalAgentImage[]> {
  const imageFilter = encodeURIComponent(JSON.stringify({ reference: [LOCAL_IMAGE_REPOSITORY] }));
  const agentFilter = encodeURIComponent(JSON.stringify({ label: ['AGENT_ID'] }));
  const controller = timeoutMs ? new AbortController() : undefined;
  // The socket timeout measures inactivity. Bound the whole lookup and cancel its sibling on failure.
  const timer = controller && setTimeout(() => controller.abort(new Error('Docker image listing timed out')), timeoutMs);
  let images: DockerImage[];
  let containers: DockerContainer[];
  try {
    [images, containers] = await Promise.all([
      dockerFetch<DockerImage[]>('GET', `/images/json?filters=${imageFilter}`, timeoutMs, controller?.signal),
      dockerFetch<DockerContainer[]>('GET', `/containers/json?all=true&filters=${agentFilter}`, timeoutMs, controller?.signal),
    ]);
    if (controller && (!Array.isArray(images) || !Array.isArray(containers))) {
      throw new Error('Docker image listing was incomplete');
    }
  } finally {
    clearTimeout(timer);
    controller?.abort();
  }

  return describeAgentImages(Array.isArray(images) ? images : [], Array.isArray(containers) ? containers : []);
}

/** Docker's image and container rows as `LocalAgentImage`s. Which agents use an image is always derived here, never stored. */
export function describeAgentImages(images: readonly DockerImage[], containers: readonly DockerContainer[]): LocalAgentImage[] {
  const usedBy = new Map<string, string[]>();
  for (const c of containers) {
    const agentId = c.Labels?.AGENT_ID;
    if (!c.ImageID || !agentId) continue;
    usedBy.set(c.ImageID, [...(usedBy.get(c.ImageID) ?? []), agentId]);
  }

  return images.map((img) => {
    const tags = imageTags(img.RepoTags);
    return {
      id: img.Id,
      tags: tags ?? [],
      version: tags === null ? null : parseOpenClawVersion(img.Labels?.[VERSION_LABEL]) ?? versionFromTags(tags),
      sizeBytes: img.Size ?? 0,
      usedBy: usedBy.get(img.Id) ?? [],
    };
  });
}

/** Supported versions present locally under their version tag, newest first. */
export function localSupportedVersions(images: LocalAgentImage[]): string[] {
  const versions = new Set<string>();
  for (const img of images) {
    for (const tag of img.tags) {
      if (tag.startsWith(tagPrefix) && isSupportedVersion(tag.slice(tagPrefix.length))) {
        versions.add(tag.slice(tagPrefix.length));
      }
    }
  }
  return [...versions].sort((a, b) => compareVersions(b, a));
}

export const newestLocalSupportedVersion = (images: LocalAgentImage[]): string | null =>
  localSupportedVersions(images)[0] ?? null;

/**
 * Image existence is unknown on transport/daemon failures. Only Docker's explicit
 * not-found response confirms a missing image; a failed read must not select a moving tag.
 */
async function imagePresence(reference: string): Promise<'exists' | 'missing' | 'unknown'> {
  try {
    const info = await dockerFetch<{ Id?: unknown; RepoTags?: unknown; message?: unknown }>('GET', `/images/${encodeURIComponent(reference)}/json`);
    if (typeof info?.Id === 'string' && info.Id && imageTags(info.RepoTags) !== null) return 'exists';
    // Also accept the not-found body from transports that resolve error responses.
    return typeof info?.message === 'string' && /^No such image\b/i.test(info.message) ? 'missing' : 'unknown';
  } catch (error) {
    const message = (error as Error | null)?.message;
    return typeof message === 'string' && /^Docker error 404:/.test(message) ? 'missing' : 'unknown';
  }
}

/**
 * The image id a tag or id resolves to, read with the docker CLI: the same engine and context
 * the following `docker run` uses (the API socket can point at another engine). Null when
 * Docker says the image does not exist; any other failure, or an answer that is not a full
 * `sha256:<64 hex>` id, rejects.
 */
export async function inspectImageId(reference: string): Promise<string | null> {
  const lines: string[] = [];
  try {
    await runDocker(['image', 'inspect', '--format', '{{.Id}}', '--', reference], {
      timeoutMs: 15_000,
      // stdout only: a warning Docker prints on stderr must not hide (or pose as) the id.
      onStdout: (line) => { lines.push(line.trim()); },
    });
  } catch (error) {
    const message = (error as Error | null)?.message ?? '';
    // Only Docker's own not-found diagnostic, at the start of a line (not a socket path that contains the words).
    if (/(^|\n| \()(Error: |Error response from daemon: )?No such image\b/.test(message)) return null;
    throw error;
  }
  if (lines.length === 1 && /^sha256:[0-9a-f]{64}$/.test(lines[0])) return lines[0];
  throw new Error(`Docker did not return an image id for ${reference}`);
}

/** An image inspected by id: its tags and labelled version. Null when missing or unreadable. */
async function inspectImageById(id: string): Promise<{ id: string; tags: string[]; version: string | null } | null> {
  try {
    const info = await dockerFetch<{ Id?: unknown; RepoTags?: unknown; Config?: { Labels?: Record<string, string> | null } | null }>(
      'GET',
      `/images/${encodeURIComponent(id)}/json`,
    );
    if (typeof info?.Id !== 'string' || !info.Id) return null;
    const tags = imageTags(info.RepoTags);
    if (tags === null) return null;
    return {
      id: info.Id,
      tags,
      version: parseOpenClawVersion(info.Config?.Labels?.[VERSION_LABEL]),
    };
  } catch {
    return null;
  }
}

/** A missing tag permits recovery; an unknown lookup must never authorize image changes. */
export const localVersionPresence = (version: string): Promise<'exists' | 'missing' | 'unknown'> =>
  imagePresence(localImageRef(version));

/** Boolean compatibility for existing callers: false means confirmed missing; unknown refuses. */
export async function localVersionExists(version: string): Promise<boolean> {
  const presence = await localVersionPresence(version);
  if (presence === 'unknown') throw new Error(`Could not check the local image for ${version}; try again.`);
  return presence === 'exists';
}

/**
 * Image metadata can be shared by image id. Versions read inside a container belong
 * only to that container instance and image id: its writable layer can change the answer.
 * Without an instance id, use name + image id. Successful exec reads expire after ten
 * minutes, failed reads after five, to avoid one exec per agent list poll.
 */
const versionByImageId = new Map<string, string>();
const versionByContainer = new Map<string, { version: string | null; at: number }>();
const UNKNOWN_VERSION_TTL_MS = 5 * 60 * 1000;
const EXEC_VERSION_TTL_MS = 10 * 60 * 1000;

/** Image metadata only: a container's exec output must never select a replacement image. */
export async function imageOpenClawVersion(imageId: string, images: LocalAgentImage[]): Promise<string | null> {
  const known = images.find((img) => img.id === imageId)?.version ?? versionByImageId.get(imageId);
  if (known) return known;
  // An image that lost every tag is absent from the list; inspect by id also works stopped.
  const image = imageId ? await inspectImageById(imageId) : null;
  const version = image?.version ?? versionFromTags(image?.tags ?? []);
  if (version) versionByImageId.set(imageId, version);
  return version;
}

/**
 * The OpenClaw version a container runs: its image's label or version tag, else
 * `openclaw --version` inside the running container, for images built before the
 * label existed (a release published as `:latest` only). A stopped container without
 * image metadata returns its own unexpired cached exec answer, or null without one.
 */
export async function containerOpenClawVersion(
  container: { id?: string; name: string; imageId: string; running: boolean },
  images: LocalAgentImage[],
): Promise<string | null> {
  const fromImage = images.find((img) => img.id === container.imageId)?.version ?? versionByImageId.get(container.imageId);
  if (fromImage) return fromImage;
  const cacheKey = JSON.stringify(container.id
    ? ['id', container.id, container.imageId]
    : ['name', container.name, container.imageId]);
  const cached = versionByContainer.get(cacheKey);
  if (cached && Date.now() - cached.at < (cached.version ? EXEC_VERSION_TTL_MS : UNKNOWN_VERSION_TTL_MS)) return cached.version;
  const fromMetadata = await imageOpenClawVersion(container.imageId, images);
  if (fromMetadata) return fromMetadata;
  if (!container.running) return null;
  const version = parseOpenClawVersion(
    await dockerExecNoFail(container.id || container.name, ['openclaw', '--version'], { timeoutMs: 30_000 }),
  );
  versionByContainer.set(cacheKey, { version, at: Date.now() });
  return version;
}

// ── Registry ─────────────────────────────────────────────────────────────────

function splitRepository(repository: string): { host: string; path: string } {
  const [first, ...rest] = repository.split('/');
  if (rest.length && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    return { host: first, path: rest.join('/') };
  }
  return { host: 'registry-1.docker.io', path: repository.includes('/') ? repository : `library/${repository}` };
}

const isLocalRegistryHost = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/**
 * Tags of a repository through the registry HTTP API. A public registry such as ghcr
 * answers 401 with a Bearer challenge; an anonymous token for `pull` is then fetched
 * from the realm it names. A registry on localhost is plain HTTP.
 */
async function fetchRegistryTags(repository: string): Promise<string[]> {
  const { host, path } = splitRepository(repository);
  const url = `${isLocalRegistryHost(host) ? 'http' : 'https'}://${host}/v2/${path}/tags/list?n=1000`;
  const get = (target: string | URL, headers?: Record<string, string>) =>
    fetch(target, { headers, cache: 'no-store', signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });

  let res = await get(url);
  if (res.status === 401) {
    const challenge = res.headers.get('www-authenticate') ?? '';
    const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!params.realm) throw new Error('the registry asked for credentials');
    const tokenUrl = new URL(params.realm);
    if (params.service) tokenUrl.searchParams.set('service', params.service);
    tokenUrl.searchParams.set('scope', params.scope ?? `repository:${path}:pull`);
    const tokenRes = await get(tokenUrl);
    if (!tokenRes.ok) throw new Error(`registry token request failed (HTTP ${tokenRes.status})`);
    const body = (await tokenRes.json()) as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    if (!token) throw new Error('the registry returned no token');
    res = await get(url, { Authorization: `Bearer ${token}` });
  }
  if (!res.ok) throw new Error(`registry tag list failed (HTTP ${res.status})`);
  return ((await res.json()) as { tags?: string[] | null }).tags ?? [];
}

let remoteCache: { repository: string; versions: string[] | null; at: number } | null = null;
let remoteInFlight: Promise<string[] | null> | null = null;

/**
 * Supported versions the registry publishes, newest first; null when it cannot be
 * reached. Cached for ten minutes, and concurrent callers share one lookup, so a
 * banner polling every two seconds costs one request per TTL.
 */
export async function remoteSupportedVersions(): Promise<string[] | null> {
  const repository = registryRepository();
  if (remoteCache && remoteCache.repository === repository && Date.now() - remoteCache.at < REMOTE_TTL_MS) {
    return remoteCache.versions;
  }
  if (remoteInFlight) return remoteInFlight;

  remoteInFlight = (async () => {
    try {
      const tags = await fetchRegistryTags(repository);
      return tags.filter(isSupportedVersion).sort((a, b) => compareVersions(b, a));
    } catch {
      return null;
    }
  })();
  try {
    const versions = await remoteInFlight;
    remoteCache = { repository, versions, at: Date.now() };
    return versions;
  } finally {
    remoteInFlight = null;
  }
}

// ── Pull ─────────────────────────────────────────────────────────────────────

const CONTAINER_COMMANDS = new Set(['run', 'create', 'start', 'stop', 'restart', 'kill', 'rm', 'rename', 'pause', 'unpause']);
const IMAGE_COMMANDS = new Set(['pull', 'tag', 'rmi', 'load', 'build', 'import']);

/** The display copies of Docker's lists (lib/docker-snapshot.ts) are out of date once a command that changes them ends. */
function forgetSnapshot(command: string): void {
  if (CONTAINER_COMMANDS.has(command)) globalThis.__rev4aForgetDockerSnapshot?.('containers');
  if (IMAGE_COMMANDS.has(command)) globalThis.__rev4aForgetDockerSnapshot?.('images');
}

/**
 * Runs `docker <args>`, streaming output lines; rejects with the last error line.
 *
 * A signal that is already aborted rejects before anything is spawned: an `abort`
 * listener added to an aborted signal never fires, so the process would otherwise run
 * to completion even though its caller has been cancelled.
 *
 * Lines are reassembled across output chunks — a chunk can end mid-line — and `\r` is
 * treated as a line break too, since docker redraws progress with it.
 *
 * `env` is for container environment on `docker run`: each name is inserted as `-e KEY`
 * right after the subcommand, and the value reaches docker through its own
 * environment, so secrets stay out of the process table.
 */
export function runDocker(
  args: string[],
  opts: { onLine?: (line: string) => void; onStdout?: (line: string) => void; signal?: AbortSignal; timeoutMs: number; env?: Record<string, string> },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error(`docker ${args[0]} aborted`));
      return;
    }
    const envNames = Object.keys(opts.env ?? {});
    const argv = envNames.length ? [args[0], ...envNames.flatMap((k) => ['-e', k]), ...args.slice(1)] : args;
    const child = spawn('docker', argv, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(envNames.length ? { env: { ...process.env, ...opts.env } } : {}),
    });
    let lastError = '';
    let firstError = '';
    const emit = (line: string, isErr: boolean) => {
      if (!line.trim()) return;
      if (isErr) {
        // Docker prints the cause first and "Run 'docker run --help' …" last; keep
        // both ends so the rejection can carry the cause, not the usage pointer.
        firstError ||= line.trim();
        lastError = line.trim();
      }
      opts.onLine?.(line);
      if (!isErr) opts.onStdout?.(line);
    };
    // The unfinished tail of the last chunk, per stream, completed by the next one.
    const pending = { out: '', err: '' };
    const onData = (isErr: boolean) => (chunk: Buffer) => {
      const key = isErr ? 'err' : 'out';
      const parts = (pending[key] + chunk.toString()).split(/\r\n|\n|\r/);
      pending[key] = parts.pop() ?? '';
      for (const line of parts) emit(line, isErr);
    };
    const flush = () => {
      emit(pending.out, false);
      emit(pending.err, true);
      pending.out = pending.err = '';
    };
    child.stdout.on('data', onData(false));
    child.stderr.on('data', onData(true));

    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => {
      kill();
      // Marked so callers tell this SIGKILL apart from a CLI that exited with the same words on stderr.
      reject(Object.assign(new Error(`docker ${args[0]} timed out`), { dockerCliTimeout: true }));
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });

    child.on('error', (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      reject(err);
    });
    child.on('close', (code) => {
      flush();
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      // Also after a failure or a timeout: the command may have done its work.
      forgetSnapshot(args[0]);
      if (code === 0) resolve();
      else reject(new Error(firstError && firstError !== lastError ? `${firstError} (${lastError})` : lastError || `docker ${args[0]} exited with code ${code}`));
    });
  });
}

/**
 * Docker's answer to a kill of a container that is already stopped:
 * "cannot kill container: <name>: container <id> is not running" (older engines capitalise it).
 * Anchored on the kill wording, so a daemon or connection error is never taken for a stop.
 */
export function isKillOfStoppedContainer(message: string): boolean {
  return /cannot kill container:? [^\s:]+: container [0-9a-f]+ is not running/i.test(message);
}

export function inspectPowerState(name: string, timeoutMs = 10_000): Promise<{ State?: { Running?: boolean; Restarting?: boolean } }> {
  const ms = Math.max(1, Math.floor(timeoutMs));
  return dockerFetch('GET', `/containers/${encodeURIComponent(name)}/json`, ms, AbortSignal.timeout(ms));
}

/**
 * Stop a running container: `docker stop -t 30`, then `docker kill` when the stop does not
 * answer within 45 s. A stop can outlive its CLI timeout and still finish (a slow agent on a
 * busy host, BUG-80): the kill then finds the container already stopped and Docker answers
 * "is not running". On other kill errors, inspect can also confirm the container stopped.
 * Without confirmation, propagate the original kill error. `killed` is true only when
 * the kill command succeeded.
 */
export async function stopContainer(
  name: string,
  run: typeof runDocker = runDocker,
  inspect: typeof inspectPowerState = inspectPowerState,
): Promise<{ killed: boolean }> {
  try {
    await run(['stop', '-t', '30', name], { timeoutMs: 45_000 });
    return { killed: false };
  } catch {
    try {
      await run(['kill', name], { timeoutMs: 15_000 });
      return { killed: true };
    } catch (error) {
      if (!isKillOfStoppedContainer((error as Error)?.message ?? '')) {
        let state: Awaited<ReturnType<typeof inspectPowerState>>;
        try {
          state = await inspect(name, 10_000);
        } catch {
          throw error;
        }
        if (state?.State?.Running !== false || state.State.Restarting === true) throw error;
      }
      console.warn(`[docker] stop of ${name} outlived its timeout; the container is already stopped`);
      return { killed: false };
    }
  }
}

/**
 * Before `<version>` moves to the image of `incomingRef`: when the current `<version>`
 * image is a different one and has no `-rev.` tag, tag it `<version>-rev.<12 hex of its id>`.
 * Best effort: a failure here must not block the download.
 */
async function keepPreviousImage(version: string, incomingRef: string): Promise<void> {
  try {
    const inspect = (ref: string) =>
      dockerFetch<{ Id?: unknown; RepoTags?: unknown }>('GET', `/images/${encodeURIComponent(ref)}/json`);
    const [current, incoming] = await Promise.all([inspect(localImageRef(version)), inspect(incomingRef)]);
    if (typeof current?.Id !== 'string' || typeof incoming?.Id !== 'string' || current.Id === incoming.Id) return;
    const tags = imageTags(current.RepoTags);
    if (tags === null) return;
    const hasRevTag = tags.some(
      (t) => t.startsWith(`${LOCAL_IMAGE_REPOSITORY}:${version}-rev.`) && isRevisionTag(t.slice(tagPrefix.length)),
    );
    if (hasRevTag) return;
    await runDocker(['tag', current.Id, localRevisionRef(version, identityRevision(current.Id))], { timeoutMs: 30_000 });
  } catch {
    // No current image, or docker refused: nothing to preserve.
  }
}

/**
 * Pull `<registry>:<version>` and tag it `openclaw-agent-base:<version>`. When the release
 * pins an image revision for the version, the pull is the immutable
 * `<registry>:<version>-<sha>` and the image also gets `openclaw-agent-base:<version>-rev.<sha>`,
 * which is how a later status check knows which build the local image is. The revision tag
 * goes first, so a failure between the two tags never moves `<version>` to a half-marked
 * image. The previous image under `<version>` keeps running agents; it only loses the tag.
 * The registry reference is removed afterwards, so local images list under the version tag only: after
 * a successful tag that is an untag (the layers stay); when the tag failed or was
 * cancelled it is the image's only name, and the pulled image is deleted with it.
 */
export async function pullAgentImage(
  version: string,
  opts: { onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<void> {
  // Also a retired version: a rollback or a recreate may need its image again. Downloads are checked by their callers.
  if (!isKnownVersion(version)) throw new Error(`OpenClaw ${version} is not supported by this Rev4a`);
  const remote = `${registryRepository()}:${registryImageTag(version)}`;
  const pin = pinnedImageRevision(version);
  await runDocker(['pull', remote], { ...opts, timeoutMs: PULL_TIMEOUT_MS });
  try {
    // The build about to take `<version>` may be a different image than the current one.
    // Give the current one an identity tag first, so it stays listable and prunable
    // instead of becoming an untagged image nothing lists.
    if (pin) await keepPreviousImage(version, remote);
    if (pin) await runDocker(['tag', remote, localRevisionRef(version, pin)], { ...opts, timeoutMs: 30_000 });
    await runDocker(['tag', remote, localImageRef(version)], { ...opts, timeoutMs: 30_000 });
  } finally {
    // Also when the tag failed or was cancelled: left behind, the registry reference
    // is a full image under a name neither the listing nor retention looks at.
    await runDocker(['rmi', remote], { timeoutMs: 30_000 }).catch(() => {});
  }
}

/**
 * Startup repair: an agent container can run an image that lost every tag (a rebuild took
 * its `<version>` tag and nothing recorded the old one). Such an image is invisible to the
 * image list, so its version was unknown once the agent stopped. Give each one the identity
 * tag `openclaw-agent-base:<version>-rev.<12 hex of its id>` — the tag `keepPreviousImage`
 * uses — so it is listed, its version is known, and retention can remove it once unused.
 * Idempotent: an image with any `openclaw-agent-base:` tag, or without a version label, is
 * left alone. Nothing is removed. Returns the tags added.
 */
export async function repairUntaggedAgentImages(): Promise<string[]> {
  const agentFilter = encodeURIComponent(JSON.stringify({ label: ['AGENT_ID'] }));
  const containers = await dockerFetch<DockerContainer[]>('GET', `/containers/json?all=true&filters=${agentFilter}`);
  const ids = new Set<string>();
  for (const c of Array.isArray(containers) ? containers : []) {
    if (c.ImageID && c.Labels?.AGENT_ID) ids.add(c.ImageID);
  }
  const added: string[] = [];
  for (const id of ids) {
    try {
      const image = await inspectImageById(id);
      const tag = image ? identityTagForImage(image) : null;
      if (!tag) continue;
      await runDocker(['tag', image!.id, tag], { timeoutMs: 30_000 });
      added.push(tag);
    } catch (e) {
      // Best effort: the next start tries again. Said once per image, so a lasting failure is visible.
      console.warn(`[rev4a] Could not tag agent image ${id.slice(7, 19)}: ${(e as Error).message}`);
    }
  }
  return added;
}

/**
 * Retention: remove agent images nothing needs.
 *
 * Kept: every image a container uses, running or stopped, and the newest and the
 * previous OpenClaw version present — the previous one is what a rollback runs. Other
 * images lose all their tags. A kept image loses its extra tags (`latest`,
 * `2026.9.3-local`) when it has a version tag; its `<version>-rev.<sha>` tag stays. An earlier build of a version
 * that only has a `-rev.<sha>` tag left is removed unless a container uses it. Nothing is forced: Docker refuses to
 * remove an image a container uses, the last safety net. A removed version can be
 * pulled again while the registry publishes it. Returns the references removed.
 */
export async function pruneAgentImages(): Promise<string[]> {
  const images = await listLocalAgentImages();
  const versions = [...new Set(images.map((img) => img.version).filter((v): v is string => !!v))]
    .sort((a, b) => compareVersions(b, a));
  const keepVersions = new Set(versions.slice(0, 2));

  const removed: string[] = [];
  for (const img of images) {
    // An earlier build of a version that kept only its `-rev.<sha>` tag, because a newer
    // build took the version tag, is not "the newest version" any more: only containers keep it.
    const superseded = img.tags.length > 0 && img.tags.every((t) => t.startsWith(tagPrefix) && isRevisionTag(t.slice(tagPrefix.length)));
    const keep = img.usedBy.length > 0 || (!superseded && img.version !== null && keepVersions.has(img.version));
    const versionTags = img.tags.filter((t) => {
      if (!t.startsWith(tagPrefix)) return false;
      const tag = t.slice(tagPrefix.length);
      // A revision tag (`<version>-rev.<sha>`) is the image's identity, like the version tag.
      return parseOpenClawVersion(tag) === tag || isRevisionTag(tag);
    });
    const targets = keep ? (versionTags.length ? img.tags.filter((t) => !versionTags.includes(t)) : []) : img.tags;
    for (const tag of targets) {
      try {
        await runDocker(['rmi', tag], { timeoutMs: 120_000 });
        removed.push(tag);
      } catch {
        // In use, or already gone.
      }
    }
  }
  return removed;
}

/**
 * The image a recreate uses: the agent's own OpenClaw version under its version tag.
 * A recreate never changes version.
 *
 * When the tag is missing but the container's image is still here (an agent created
 * from `:latest` before version tags), that image gets the version tag. When the image
 * is gone too, a supported version is pulled. Only image metadata establishes the
 * version here; an image without a version label or tag keeps its exact image id.
 * An inconclusive image or version-tag check also keeps that id, without retagging.
 * Only a confirmed missing image permits the original configured reference as a
 * legacy fallback.
 */
export async function resolveRecreateImage(container: {
  Name?: string;
  Image?: string;
  Config?: { Image?: string };
  State?: { Running?: boolean };
}): Promise<string> {
  const imageId = container.Image ?? '';
  const images = await listLocalAgentImages();
  const version = await imageOpenClawVersion(imageId, images);

  if (version) {
    const ref = localImageRef(version);
    const tagPresence = await localVersionPresence(version);
    if (tagPresence === 'exists') return ref;
    if (tagPresence === 'unknown') {
      if (imageId) return imageId;
      throw new Error('Cannot safely determine this agent\'s image: version-tag inspection was inconclusive and no current image id is available');
    }
    const presence = imageId ? await imagePresence(imageId) : 'unknown';
    if (presence === 'unknown' && imageId) return imageId;
    if (presence === 'exists') {
      await runDocker(['tag', imageId, ref], { timeoutMs: 30_000 });
      return ref;
    }
    if (isKnownVersion(version)) {
      await pullAgentImage(version);
      return ref;
    }
    throw new Error(`The image for OpenClaw ${version} is not available locally`);
  }

  const presence = imageId ? await imagePresence(imageId) : 'unknown';
  if (imageId && presence !== 'missing') return imageId;
  if (presence === 'missing' && container.Config?.Image) return container.Config.Image;
  throw new Error('Cannot safely determine this agent\'s image: no current image id or confirmed missing-image fallback');
}

/**
 * The image an Edit (rename, ports, memory limit) rebuilds on: the exact build the container
 * runs now, never a newer build of the same version downloaded meanwhile. A new build reaches
 * an agent only through Recreate or Update, which take a cold backup first (an image's first
 * boot may run OpenClaw's doctor). The reference never moves: never the plain version tag,
 * which a download running meanwhile can point at a newer build. It is a revision tag of this
 * build (it keeps the version readable in the container's Config.Image); a build of known
 * version without one gets its identity revision tag, as repairUntaggedAgentImages does, but
 * only while Docker answers normally (the listing succeeded); otherwise the image id, with no
 * write. An image the listing does not show is looked up by id: an existing image is kept;
 * only a confirmed missing image falls back to resolveRecreateImage (the build is gone, so it
 * cannot be kept); when Docker cannot tell, the Edit is refused before anything is removed,
 * never moved to another build.
 */
export async function resolveEditImage(container: Parameters<typeof resolveRecreateImage>[0]): Promise<string> {
  const imageId = container.Image ?? '';
  let images: LocalAgentImage[] | null = null;
  try {
    images = await listLocalAgentImages();
  } catch {
    images = null;
  }
  const canTag = images !== null;
  // The exact build's own, immovable reference (see above).
  const buildRef = async (img: { id: string; tags: string[]; version: string | null }): Promise<string> => {
    const version = img.version ?? versionFromTags(img.tags);
    if (!version) return img.id;
    const versionRef = localImageRef(version);
    const revisionRef = img.tags.find(
      (tag) => tag.startsWith(`${versionRef}-rev.`) && isRevisionTag(tag.slice(tagPrefix.length)),
    );
    if (revisionRef) return revisionRef;
    if (!canTag) return img.id;
    const identityRef = localRevisionRef(version, identityRevision(img.id));
    await runDocker(['tag', img.id, identityRef], { timeoutMs: 30_000 });
    return identityRef;
  };
  const image = images && imageId ? images.find((img) => img.id === imageId) : undefined;
  if (image) return buildRef(image);
  if (!imageId) return resolveRecreateImage(container);
  const presence = await imagePresence(imageId);
  if (presence === 'exists') {
    const inspected = await inspectImageById(imageId);
    return inspected && inspected.id === imageId ? buildRef(inspected) : imageId;
  }
  if (presence === 'missing') return resolveRecreateImage(container);
  // 'unknown' also covers an image Docker returns with unreadable tags: it still exists, keep it.
  try {
    const info = await dockerFetch<{ Id?: unknown }>('GET', `/images/${encodeURIComponent(imageId)}/json`);
    if (info?.Id === imageId) return imageId;
  } catch { /* Docker did not answer: refuse below */ }
  throw new Error('Docker did not confirm this agent\'s current image, so the edit was not applied. Try again in a moment.');
}

// ── Docker's core count ──────────────────────────────────────────────────────

const CORE_COUNT_TTL_MS = 30_000;
let coreCount: { cores: number; at: number } | null = null;
let coreCountRead: Promise<number> | null = null;
let coreCountSeq = 0;

/**
 * The cores a container can use. Docker Desktop runs a VM that may have fewer than this computer.
 * Asked through the CLI, the same engine `docker run` goes to (the API socket can point at another
 * one). Kept for 30 seconds, since the VM can be resized; `fresh` always asks. Throws when Docker
 * does not say: no caller may fall back to this computer's count.
 */
export function dockerCoreCount({ fresh = false }: { fresh?: boolean } = {}): Promise<number> {
  const age = coreCount ? Date.now() - coreCount.at : -1;
  if (!fresh && coreCount && age >= 0 && age < CORE_COUNT_TTL_MS) return Promise.resolve(coreCount.cores);
  if (!fresh && coreCountRead) return coreCountRead;
  const seq = ++coreCountSeq;
  const read = (async () => {
    coreCount = null;
    const out: string[] = [];
    await runDocker(['info', '--format', '{{.NCPU}}'], { timeoutMs: 10_000, onStdout: (line) => { out.push(line.trim()); } });
    // The CLI prints 0 when it cannot reach the engine.
    const cores = out.length === 1 && /^[1-9]\d*$/.test(out[0]) ? Number(out[0]) : NaN;
    if (!Number.isSafeInteger(cores)) throw new Error('Docker did not report its core count');
    // A slow earlier read must not replace what a later one found, or clear its failure.
    if (seq === coreCountSeq) coreCount = { cores, at: Date.now() };
    return cores;
  })().finally(() => { if (coreCountRead === read) coreCountRead = null; });
  coreCountRead = read;
  return read;
}
