import { NextResponse, type NextRequest } from 'next/server';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { patchRev4aProvider, rev4aProviderBlock } from '../../gateway/sync';
import { loadProviderKeys } from '../../gateway/provider/keys';
import { mergeConfigValues } from '@/lib/config-values';
import { resolveCreateModel } from '@/lib/agent-model-setup';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { writeContainerFileAtomicAsync } from '@/lib/container-file-write';
import { dockerExec, dockerExecWithInput } from '@/lib/docker-exec';
import { extractProviderAndModel } from '@/app/api/provider/upstream';
import { DB_FILE, AGENTS_TOKEN_FILE, PROVIDER_KEYS_FILE, templatesDir } from '@/lib/rev4a-paths';
import { getMountFlags, applyRuntimeConfig, withGuaranteedConfig } from '@/lib/agent-setup';
import { inspectOpenClawDefaultsVersion, readOpenClawDefaultsMarker, recordOpenClawDefaults, seedOpenClawDefaults } from '@/lib/openclaw-defaults';
import { listLocalAgentImages, runDocker, newestLocalSupportedVersion } from '@/lib/agent-images';
import { localImageRef } from '@/lib/agent-versions';
import { isModelOffered } from '@/lib/model-catalogue';
import { findAvailablePortBlock, portMappingArgs, validatePortInput, DEFAULT_BLOCK_SIZE, type PortInputResult } from '@/lib/agent-ports';
import { agentPortsHostIp, getUsedHostPorts, PortAllocationPausedError } from '@/lib/agent-ports-server';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { waitForCreatedGateway } from '@/lib/agent-readiness';
import { configErrorSummary, redactSecret, redactedMessage } from '@/lib/redact-secret';
import { acquireTokenLock } from '@/lib/agent-token-lock';
import { holdAgentCreate } from '@/lib/agent-busy';
import { restartArgv, writeTokenToContainer } from '@/lib/agent-token';
import { buildCreateRunArgs } from '@/lib/agent-create-args';
import { parseLimitMb, mbToBytes } from '@/lib/agent-memory-limit';
import { agentVolumeName, isEmulated, NATIVE_READY_TIMEOUT_MS } from '@/lib/agent-volumes';
import { volumeExists, removeVolume, invalidateVolumesCache } from '@/lib/agent-volumes-server';
import { acquireAgentResourcePreflight, AgentResourceRefusedError } from '@/lib/agent-resource-preflight';
import { CREATE_WARNING_MESSAGES, type CreateWarning } from '@/lib/agent-create-warnings';



// Port block discovery and validation are shared with the edit (rename/ports) flow, so
// both offer the same ranges and the same error messages (lib/agent-ports.ts).

/**
 * Writes stdin to "$1" only when nothing is there yet. `ln` fails on an existing name, so a file saved
 * from the Workspace page while Create runs is never replaced; "$2" is the byte count, so a stream cut
 * short is never installed.
 */
const SEED_FILE_SCRIPT = `[ -e "$1" ] && exit 0
t="$1.rev4a-seed-$$"
trap 'rm -f "$t"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$t" && [ "$(wc -c < "$t")" -eq "$2" ] || exit 1
ln "$t" "$1" 2>/dev/null || [ -e "$1" ]`;

export const dynamic = 'force-dynamic';
// docker run (60 s) + startup (300 s) + seeding and runtime patches (up to ~170 s) or diagnostics (10 s) and rollback.
// Only enforced on platforms that apply it; a self-hosted `rev4a serve` does not cut requests.
export const maxDuration = 600;

const TEMPLATES_DIR = templatesDir(process.cwd());
const AGENTS_TOKEN_PATH = AGENTS_TOKEN_FILE;
const DEFAULT_NETWORK = 'rev4a-network';

/**
 * Used when the request names no model. The full id: the agent cards compare the
 * primary against catalogue ids, and the two-segment alias matches none of them.
 */
const DEFAULT_MODEL = 'rev4a/deepseek/deepseek-flash';

function isDockerCompatibleName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

function generateContainerName(): string {
  const hex = crypto.randomBytes(4).toString('hex');
  return `agent_${hex}`;
}

interface CreateBody {
  name: string;
  template: string;
  portRange?: string;
  model?: unknown;
  noModel?: unknown;
  fallbacks?: string[];
  /** Optional memory limit in MB (256 to 1048576); absent, null or 0 means no limit. */
  memoryLimitMb?: number | string | null;
  cpuLimitCores?: number | string | null;
}

function readAgentsToken(): string {
  try {
    const tokenRaw = fs.readFileSync(AGENTS_TOKEN_PATH, 'utf-8');
    const tokenData = JSON.parse(tokenRaw);
    return typeof tokenData.token === 'string' ? tokenData.token.trim() : '';
  } catch {
    return '';
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  // Read once so the outer catch can redact it from any error text.
  const createToken = readAgentsToken();
  // Held from reading the token to the end of `docker run`, so a token save cannot miss the new
  // container (lib/agent-token-lock.ts). Released on every exit.
  let releaseTokenLock: () => void = () => {};
  let releaseResources: () => void = () => {};
  // Held from just before `docker run` to the end, rollback included: the container is visible to every
  // page meanwhile, and a delete or a recreate would pull it from under this request (lib/agent-busy.ts).
  let releaseAgent: () => void = () => {};
  // The token read under the lock (can differ from createToken if it was saved meanwhile).
  let laterToken = '';
  // Set once `docker run` is attempted. From then on any failure removes the container and, when this
  // request created it, the agent's data volume.
  let rollbackTarget: { container: string; volume: string; volumeExisted: boolean } | null = null;
  let finished = false;
  try {
    let body: CreateBody;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const { name: displayName, template, portRange: portInput, fallbacks } = body;

    // Validate display name
    if (!displayName || displayName.trim().length < 1) {
      return NextResponse.json(
        { success: false, error: 'Agent name is required' },
        { status: 400 },
      );
    }

    // Validate optional limits before anything is created. Flags use the parsed values.
    let memoryLimitMb: number | null;
    let cpuLimitCores: number | null = null;
    let limitErrorStatus = 400;
    try {
      memoryLimitMb = parseLimitMb(body.memoryLimitMb);
      if (body.cpuLimitCores !== undefined) {
        const { parseCpuLimitCores } = await import('@/lib/agent-cpu-limit');
        cpuLimitCores = parseCpuLimitCores(body.cpuLimitCores);
        if (cpuLimitCores !== null) {
          const { checkCpuLimitCores, cpuLimitErrorStatus } = await import('@/lib/agent-cpu-limit-server');
          await checkCpuLimitCores(cpuLimitCores).catch((e) => { limitErrorStatus = cpuLimitErrorStatus(e); throw e; });
        }
      }
    } catch (e) {
      return NextResponse.json({ success: false, error: (e as Error).message }, { status: limitErrorStatus });
    }

    // Generate a unique container name (stable, never changes)
    const containerName = generateContainerName();

    // Validate template — must be a valid identifier (no path traversal).
    if (!isDockerCompatibleName(template)) {
      return NextResponse.json(
        { success: false, error: 'Invalid template name' },
        { status: 400 },
      );
    }

    // Validate template directory exists
    const templateDir = path.join(TEMPLATES_DIR, template);
    if (!fs.existsSync(templateDir) || !fs.statSync(templateDir).isDirectory()) {
      return NextResponse.json(
        {
          success: false,
          error: `Template '${template}' not found. Available: ${getAvailableTemplates().join(', ')}`,
        },
        { status: 400 },
      );
    }

    const modelSetup = resolveCreateModel(body, isValidModel, DEFAULT_MODEL);
    if (modelSetup.kind === 'error') {
      return NextResponse.json(
        { success: false, error: modelSetup.error },
        { status: modelSetup.status },
      );
    }
    const noModel = modelSetup.kind === 'none';
    if (noModel && 'fallbacks' in body) {
      return NextResponse.json(
        { success: false, error: 'Do not send fallbacks with noModel' },
        { status: 400 },
      );
    }

    // Check if name is already in use by a container, running or not: a stopped agent
    // keeps its name and its port block, so both would clash on start.
    const existing = (await dockerLines(
      ['ps', '-a', '--filter', `label=AGENT_ID=${containerName}`, '--format', '{{.Names}}'],
      5000,
    )).join('\n');
    if (existing) {
      return NextResponse.json(
        { success: false, error: `Agent '${displayName}' already exists (container: ${existing})` },
        { status: 409 },
      );
    }

    // Refuse a bad or taken range before anything else runs. The ports are settled later, under the lock.
    if (portInput) {
      const early = resolvePorts(portInput, await readUsedPorts());
      if (!early.valid) {
        return NextResponse.json({ success: false, error: early.error }, { status: 400 });
      }
    }

    // Ensure shared volumes exist (created by rev4a serve preflight, defensive guard here)
    const mountFlags = getMountFlags();

    // Build docker run command
    // The newest supported OpenClaw version downloaded here (lib/agent-images.ts).
    let newestLocal: string | null = null;
    try {
      newestLocal = newestLocalSupportedVersion(await listLocalAgentImages());
    } catch {
      // Docker listed nothing usable: handled below as no image.
    }
    if (!newestLocal) {
      return NextResponse.json(
        { success: false, error: 'No supported agent image is downloaded. Download it from the Agents page first.' },
        { status: 409 },
      );
    }
    const image = localImageRef(newestLocal);
    releaseResources = await acquireAgentResourcePreflight({
      version: newestLocal, operation: 'create', targetAgentId: containerName, limitMb: memoryLimitMb,
    });
    const network = await getNetwork();

    // Read agents token for new containers
    releaseTokenLock = await acquireTokenLock();
    const agentsToken = readAgentsToken();
    laterToken = agentsToken;
    if (!agentsToken) {
      return NextResponse.json(
        { success: false, error: 'Agents gateway token is missing. Set it from /agents before creating agents.' },
        { status: 400 },
      );
    }

    // `rev4a serve` creates this network at start-up, but skips it when Docker was
    // not ready yet; without it `docker run --network` fails. Idempotent.
    await ensureNetworkExists(network);

    // Chosen while the token lock is held: it is released only after `docker run`, so a create that
    // waited for it sees the ports of the one before it.
    const ports = resolvePorts(portInput, await readUsedPorts());
    if (!ports.valid) {
      return NextResponse.json({ success: false, error: ports.error }, { status: 400 });
    }
    const { isBlock, start: portStart, end: portEnd } = ports;

    // Every agent gets a host port range for direct access. The Control UI link
    // is built per click by /api/agents/[id]/open-control-ui, from the host the
    // dashboard is reached on.
    //
    // There used to be an AGENT_HOSTNAME env var here, holding `<detected-ip>:<port>`.
    // Nothing ever read it: verified across this repo and across the whole
    // filesystem of a running agent container, binaries included, with a control
    // search proving the method finds AGENT_ID and OPENCLAW_GATEWAY_TOKEN in the
    // same sweep. Worse, a container's env is immutable and recreate copies every
    // AGENT_* var forward, so a wrong address was frozen in and propagated for the
    // life of the agent, with no code path anywhere that could refresh it.
    const labels: string[] = [`AGENT_ID=${containerName}`];
    const envVars: string[] = [
      `AGENT_ID=${containerName}`,
      `AGENT_NAME=${displayName.trim()}`,
      `AGENT_TEMPLATE=${template}`,
      `TZ=Europe/Rome`,
    ];


    // Template files that will be copied into the container workspace.
    // Files that don't exist in the template dir are silently skipped —
    // this is intentional (e.g. BOOTSTRAP.md only exists in custom/).
    const templateFiles = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'MEMORY.md', 'TOOLS.md', 'HEARTBEAT.md', 'BOOTSTRAP.md'];

    // --init: Docker's tini runs as PID 1 and collects orphaned processes. Without it
    // openclaw-gateway is PID 1 and never does, so every process a tool leaves behind
    // (Chrome, builds, scripts) stays a zombie and counts against the container's pids
    // limit until the container can no longer start anything. Same flag in
    // lib/agent-recreate.ts.
    // The gateway token reaches docker through its environment (runDocker adds `-e KEY`):
    // it never appears in argv, in a shell string or in an error message.
    const runArgs = buildCreateRunArgs({
      containerName,
      network,
      mountFlags,
      memoryBytes: memoryLimitMb === null ? null : mbToBytes(memoryLimitMb),
      cpuLimitCores,
      labels,
      envVars,
      portArgs: portMappingArgs(portStart, portEnd, agentPortsHostIp()),
      image,
    });
    const volumeName = agentVolumeName(containerName);
    releaseAgent = holdAgentCreate(containerName);
    const volumeExisted = await volumeExists(volumeName);
    rollbackTarget = { container: containerName, volume: volumeName, volumeExisted };
    let runOutput = '';
    await runDocker(runArgs, {
      env: { OPENCLAW_GATEWAY_TOKEN: agentsToken },
      timeoutMs: 60000,
      // onLine mixes stdout and stderr: keep only what looks like the container id `docker run -d` prints,
      // so a warning printed after it cannot take its place.
      onLine: (line) => { const t = line.trim(); if (/^[0-9a-f]{64}$/.test(t)) runOutput = t; },
    });
    const containerId = runOutput;
    releaseTokenLock();

    // Log event to events.db if it exists
    try {
      const Database = require('better-sqlite3');
      const dbPath = DB_FILE;
      if (fs.existsSync(dbPath)) {
        const db = new Database(dbPath, { readonly: false });
        db.pragma('journal_mode = WAL');
        db.prepare(
          `INSERT INTO events (ts, session_id, type, data) VALUES (?, ?, ?, ?)`,
        ).run(Date.now(), `system:agents`, 'agent_created', JSON.stringify({
          name: displayName,
          template,
          port: portStart,
          portEnd,
          isBlock,
          model: modelSetup.kind === 'model' ? modelSetup.model : null,
          ...(noModel ? { noModel: true } : {}),
          fallbacks,
          containerId,
          containerName,
        }));
        db.close();
      }
    } catch {
      // DB logging is optional, ignore failures
    }

    // Allow a slow first boot up to 300 s on either architecture. A container that
    // exits or restarts fails early, with its logs captured before cleanup.
    const readyMs = NATIVE_READY_TIMEOUT_MS;
    const emulation = readArchitectures(image).then(({ imageArch, hostArch }) => {
      const emulated = isEmulated(imageArch, hostArch);
      if (emulated) {
        console.log(`[agent:create] ${containerName}: image is ${imageArch}, Docker host is ${hostArch} (emulated); gateway startup budget is ${readyMs / 1000}s`);
      }
      return emulated;
    });
    const { outcome, restartCount } = await waitForCreatedGateway(containerName, readyMs);
    if (outcome !== 'ready') {
      const { createGatewayFailureMessage, logCreateGatewayFailure, measureCreateCpu } = await import('@/lib/agent-create-wait');
      const tokens = [createToken, laterToken, readAgentsToken()];
      const [logFile, cpu, emulated] = await Promise.all([
        logCreateGatewayFailure(containerName, tokens, readAgentsToken),
        outcome === 'timeout' ? measureCreateCpu(containerName, containerId) : null,
        emulation,
      ]);
      const removed = await rollbackCreate(rollbackTarget);
      rollbackTarget = null;
      return NextResponse.json(
        {
          success: false,
          error: createGatewayFailureMessage(outcome, readyMs, emulated, removed, cpu, logFile),
        },
        { status: 500 },
      );
    }
    if (restartCount > 0) {
      console.warn(`[agent:create] ${containerName}: gateway ready after ${restartCount} container restart(s)`);
    }

    // ── Container is up, now seed the workspace and config ──
    const warnings: CreateWarning[] = [];
    let providerWritten = false;
    try {
      // Create workspace dir
      await dockerExec(containerName, ['mkdir', '-p', '/root/.openclaw/workspace'], {
        timeoutMs: 10000, rejectOnHostTimeout: true,
      });

      // Copy template files into the container workspace.
      // Skip files that already exist (user may have edited them on a prior
      // deployment — the volume persists across recreates).
      for (const tf of templateFiles) {
        const src = path.join(templateDir, tf);
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
        try {
          const content = fs.readFileSync(src); // raw bytes: a template need not be UTF-8
          await dockerExecWithInput(
            containerName,
            ['sh', '-c', SEED_FILE_SCRIPT, 'sh', `/root/.openclaw/workspace/${tf}`, String(content.length)],
            content,
            { timeoutMs: 10000 },
          );
        } catch (cpErr) {
          console.warn(`[create] Failed to copy ${tf} to ${containerName}:`, redactedMessage(cpErr, agentsToken));
        }
      }

      // Read, change and write openclaw.json under the agent's config lock, so no patch
      // (credentials, subscriptions) can land between the read and the write and be lost.
      await withAgentConfigLock(containerName, async () => {
        // Built inside the lock, so it cannot replace a newer block from a fleet sync, and before the
        // read: its Docker lookups must not widen the time in which OpenClaw's own write could be
        // lost. Null without a Gateway key. A block that cannot be built is left to the provider step
        // below, which tries once more and reports it: the rest of the config is written anyway.
        const provider = await rev4aProviderBlock(containerName).catch(() => null);

        const version = await inspectOpenClawDefaultsVersion(containerName);
        // Read the config OpenClaw generated on first boot. If the volume already existed,
        // honor its marker too: a row could have been applied and then deliberately removed.
        // Before the config read, so the config snapshot stays right before the write. An unreadable marker on a
        // reused volume skips the defaults here (a recorded opt-out must not be lost); the runtime check retries them.
        let markerText: string | null = null;
        let markerReadable = true;
        if (volumeExisted) {
          try { markerText = await readOpenClawDefaultsMarker(containerName); } catch {
            markerReadable = false;
            console.warn(`[openclaw-defaults] ${containerName}: could not read the defaults marker; defaults left to the next check`);
          }
        }
        const raw = (await dockerExec(containerName, ['cat', '/root/.openclaw/openclaw.json'], {
          timeoutMs: 8000, rejectOnHostTimeout: true,
        })).trim();
        let config = JSON.parse(raw);
        if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('openclaw.json is not an object');

        // Merge all required sections in one pass (one write; the Gateway reloads the file by itself)

        // System rules, shared skills and the browser-origin policy (the Control UI opens on
        // whatever host the agent is reached on). Keeps what the image and OpenClaw wrote.
        // Recreate applies the same settings through applyRuntimeConfig.
        config = withGuaranteedConfig(config);
        // OpenClaw tool defaults (lib/openclaw-defaults.ts), recorded in the agent's marker right after this write.
        const seeded = markerReadable ? seedOpenClawDefaults(config, version, markerText) : { config, record: [] };
        config = seeded.config;
        if (provider) config = mergeConfigValues(config, { models: { providers: { rev4a: provider.rev4a } } });

        const agents = (config.agents || {}) as Record<string, unknown>;
        const defaults = (agents.defaults || {}) as Record<string, unknown>;
        if (modelSetup.kind === 'model') {
          // Always the canonical `rev4a/<provider>/<model>`: the Agents chips and the
          // Model panel look the primary up by catalogue id, so the alias form
          // (`rev4a/deepseek-flash`) or a bare name would show as not in the catalogue.
          const modelRef = toRev4aRef(modelSetup.model);
          const fallbackRefs = (fallbacks || []).map((fb: string) => toRev4aRef(fb));
          defaults.model = {
            primary: modelRef,
            fallbacks: fallbackRefs.filter((fb: string) => fb !== modelRef),
          };
        } else {
          delete defaults.model;
        }
        agents.defaults = defaults;
        config.agents = agents;

        // Disable update check (agents are managed through Rev4a)
        config.update = {
          checkOnStart: false,
          auto: { enabled: false },
        };

        // Single write
        await writeContainerFileAtomicAsync(containerName, '/root/.openclaw/openclaw.json', JSON.stringify(config, null, 2), { timeoutMs: 15000 });
        providerWritten = provider !== null;
        globalThis.__rev4aInvalidateAgentRead?.('model-config', containerName);
        // Best-effort: if this fails, the post-create runtime hook records the rows it still finds in the config.
        await recordOpenClawDefaults(containerName, markerText, seeded.record)
          .catch(() => console.warn(`[openclaw-defaults] ${containerName}: could not record the defaults written at create`));
      });

      // No restart: the Gateway watches openclaw.json and reloads it by itself
      // (it logs "[reload] ..."), and gateway.controlUi is hot-applied. The
      // "openclaw gateway restart" command does nothing inside a container (no systemd).
    } catch (e: unknown) {
      warnings.push({ step: 'config', message: CREATE_WARNING_MESSAGES.config });
      // post-creation config is non-fatal; can be synced manually. Parse and type errors quote the
      // openclaw.json they read, which holds credentials: log the error kind and exit code only.
      console.error(`[agent:create] post-creation config failed: ${configErrorSummary(e)}; openclaw.json may not have been updated.`);
    }

    // The write above already carries these settings: this reads the file once, patches only what is
    // missing (the write failed), and starts the credential delivery.
    let runtimeFailed: boolean;
    try {
      runtimeFailed = (await applyRuntimeConfig(containerName)).failed.length > 0;
    } catch (e: unknown) {
      runtimeFailed = true;
      console.error('[agent:create] runtime config patch failed:', configErrorSummary(e));
    }
    if (runtimeFailed) {
      warnings.push({ step: 'runtime', message: CREATE_WARNING_MESSAGES.runtime });
    }

    // Only when the write above did not carry the provider block.
    if (!providerWritten) try {
      // An unreadable provider-keys.json is not "no Gateway key yet": the agent would keep its
      // rev4a/ primary with no provider block, so it is reported like a failed patch.
      const providerKeys = loadProviderKeys();
      if (providerKeys.state === 'unreadable') {
        warnings.push({ step: 'provider', message: CREATE_WARNING_MESSAGES.provider });
        console.error('[agent:create] provider-keys.json could not be read; the Rev4a provider was not written.');
      } else if (providerKeys.keys.rev4a) {
        await patchRev4aProvider(containerName);
      } else {
        console.log('[agent:create] The Rev4a provider block will be written when the first Gateway key is saved.');
      }
    } catch (e: unknown) {
      warnings.push({ step: 'provider', message: CREATE_WARNING_MESSAGES.provider });
      console.error('[agent:create] Rev4a provider patch failed:', configErrorSummary(e));
    }

    // A token saved during this create skipped the agent, which was busy: give it the new one. The claim
    // ends before the lock does, so a save that is waiting for the lock finds the agent free.
    const releaseSave = await acquireTokenLock();
    try {
      const savedToken = readAgentsToken();
      // It was there when this create started: empty now means unreadable, and the agent may hold an old one.
      if (!savedToken) throw new Error('agents-token.json could not be read');
      if (savedToken !== agentsToken) {
        laterToken = savedToken;
        await writeTokenToContainer(containerName, savedToken);
        await runDocker(restartArgv(containerName), { timeoutMs: 60000 });
        console.log(`[agent:create] ${containerName}: restarted with the gateway token saved during the create`);
      }
    } catch (e: unknown) {
      warnings.push({ step: 'token', message: CREATE_WARNING_MESSAGES.token });
      console.error('[agent:create] gateway token update failed:', configErrorSummary(e));
    } finally {
      releaseAgent();
      releaseSave();
    }

    finished = true;
    if (process.env.REV4A_DOMAIN?.trim()) {
      void import('@/lib/domain-sync').then(({ syncDomainRoutes }) => syncDomainRoutes())
        .catch(() => console.warn('[domain] Could not load Caddy sync.'));
    }
    return NextResponse.json({
      success: true,
      containerId,
      containerName,
      displayName: displayName.trim(),
      image,
      network,
      port: portStart,
      portEnd,
      isBlock,
      portDisplay: isBlock ? `${portStart}-${portEnd}` : String(portStart),
      noModel,
      warnings,
    });
  } catch (e: unknown) {
    let removed = '';
    if (rollbackTarget && !finished) {
      removed = ' ' + await rollbackCreate(rollbackTarget);
      rollbackTarget = null;
    }
    const error = redactSecret(redactSecret((e as Error).message || 'Unknown error', createToken), laterToken) + removed;
    if (e instanceof AgentResourceRefusedError) {
      return NextResponse.json({ success: false, error, code: e.code, resources: e.breakdown }, { status: 409 });
    }
    return NextResponse.json({ success: false, error }, { status: 500 });
  } finally {
    releaseAgent();
    releaseTokenLock();
    releaseResources();
  }
}

/**
 * Undo a create that failed after `docker run` was attempted: remove the container and, when this
 * request created it (it did not exist before the run), its data volume. Returns the sentence for the
 * error message. Best effort and logged; a volume that existed before is never touched.
 */
async function rollbackCreate(t: { container: string; volume: string; volumeExisted: boolean }): Promise<string> {
  let containerGone = false;
  let missing = false;
  try {
    // Every line is checked: the rejection of runDocker carries only the first and the last one.
    await runDocker(['rm', '-f', t.container], {
      timeoutMs: 30000,
      onLine: (line) => { if (/no such container/i.test(line)) missing = true; },
    });
    containerGone = true;
  } catch {
    // The container is already gone (it exited and was removed, or never stayed): nothing left to remove,
    // so the volume this request created is still cleaned up below.
    containerGone = missing;
  }
  // Whatever happens next, the cached volume list (5 minutes) is out of date: the System page must see a kept volume at its next poll.
  invalidateVolumesCache();
  if (!containerGone) {
    console.warn(`[agent:create] rollback: could not remove container ${t.container}; its volume ${t.volume} was left in place`);
    return 'The new container could not be removed; remove it and its data from the Containers page.';
  }
  if (t.volumeExisted) {
    console.log(`[agent:create] rollback: removed container ${t.container}; volume ${t.volume} existed before this request and was kept`);
    return 'The container was removed.';
  }
  const volumeRemoved = await removeVolume(t.volume);
  // Again: a System page read during the removal may have cached the list with this volume still in it.
  invalidateVolumesCache();
  if (volumeRemoved) {
    console.log(`[agent:create] rollback: removed container ${t.container} and volume ${t.volume}`);
    return 'The agent and its data were removed.';
  }
  console.warn(`[agent:create] rollback: removed container ${t.container}; could not remove volume ${t.volume}`);
  return 'The container was removed, but its data volume could not be; delete it from the System page (Orphan agent volumes).';
}

/** Architecture of the image and of the Docker host, from the Docker API; null when unknown. */
async function readArchitectures(image: string): Promise<{ imageArch: string | null; hostArch: string | null }> {
  const { dockerRequestJson } = await import('@/lib/docker-socket-path');
  // The emulation hint is best effort and should not hold up rollback.
  const signal = AbortSignal.timeout(2_000);
  const [img, info] = await Promise.all([
    dockerRequestJson<{ Architecture?: string }>('GET', `/images/${encodeURIComponent(image)}/json`, 0, signal).catch(() => null),
    dockerRequestJson<{ Architecture?: string }>('GET', '/info', 0, signal).catch(() => null),
  ]);
  return { imageArch: img?.Architecture ?? null, hostArch: info?.Architecture ?? null };
}

/** `rev4a/<provider>/<model>`, whatever form the request used. */
function toRev4aRef(modelId: string): string {
  const { provider, model } = extractProviderAndModel({ model: modelId });
  return `rev4a/${provider}/${model}`;
}

function getAvailableTemplates(): string[] {
  try {
    return fs.readdirSync(TEMPLATES_DIR).filter((f) => {
      const p = path.join(TEMPLATES_DIR, f);
      return f !== 'base-image' && f !== 'README.md' && fs.statSync(p).isDirectory();
    });
  } catch {
    return [];
  }
}

/**
 * The model must be one this deployment offers, in any form the proxy accepts.
 * Checking the raw catalogue let the API create an agent on a disabled model, or
 * one whose provider has no key, which the proxy then refuses on its first turn.
 */
function isValidModel(modelId: string): boolean {
  const { provider, model } = extractProviderAndModel({ model: modelId });
  return isModelOffered(provider, model);
}

/** The range the request asked for, or the first free block. */
function resolvePorts(portInput: string | undefined, usedPorts: ReadonlySet<number>): PortInputResult {
  if (portInput) return validatePortInput(portInput, usedPorts);
  const start = findAvailablePortBlock(usedPorts);
  return { valid: true, isBlock: true, start, end: start + DEFAULT_BLOCK_SIZE - 1 };
}

/** Bounded, because the token lock can be held; and an unread Docker never counts as free ports. */
async function readUsedPorts(): Promise<Set<number>> {
  try {
    return await getUsedHostPorts({ strict: 'list' });
  } catch (e) {
    if (e instanceof PortAllocationPausedError) throw e;
    throw new Error('Docker did not say which ports are in use. Nothing was created; try again.');
  }
}

/** Run `docker <args>` and return its non-empty stdout lines, trimmed. Rejects when docker fails. */
async function dockerLines(args: string[], timeoutMs: number): Promise<string[]> {
  const lines: string[] = [];
  await runDocker(args, { timeoutMs, onStdout: (line) => lines.push(line.trim()) });
  return lines;
}

async function ensureNetworkExists(name: string): Promise<void> {
  try {
    await runDocker(['network', 'inspect', name], { timeoutMs: 5000 });
  } catch {
    try {
      await runDocker(['network', 'create', name], { timeoutMs: 10000 });
    } catch { /* let docker run report it */ }
  }
}

/** The first Docker network whose name starts with `openclaw` (older installs), else the default one. */
async function getNetwork(): Promise<string> {
  try {
    const networks = await dockerLines(['network', 'ls', '--format', '{{.Name}}'], 3000);
    return networks.find((name) => /^openclaw/.test(name)) ?? DEFAULT_NETWORK;
  } catch {
    return DEFAULT_NETWORK;
  }
}
