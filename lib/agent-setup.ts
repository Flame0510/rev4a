/**
 * Rev4a Agent Setup — Centralized volumes & config guarantees.
 *
 * Every Rev4a-managed agent gets a fixed set of bind mounts + a
 * guaranteed set of OpenClaw config keys.  This module is the single
 * source of truth; both the "create" and "recreate" API routes import
 * from here so that a future volume or mandatory config key is a
 * one-file change.
 */

import * as fs from 'fs';
import { SHARED_SKILLS_DIR, REV4A_RULES_DIR, ensureBackupsDir } from '@/lib/rev4a-paths';
import { dockerExec, dockerExecWithInput } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import { reapplyWhenReady } from '@/lib/credentials/delivery';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { configErrorSummary } from '@/lib/redact-secret';
import { mergeConfigValues } from '@/lib/config-values';
import {
  ensureRulesDeliveryWhenReady, isRev4aRulesPlugin, pathsWithRules, rulesConfigIncluded, RULES_DIRECTORY, RULES_HOOK, RULES_PLUGIN,
  SYSTEM_RULES_GLOB,
} from '@/lib/rules-delivery';

const SHARED_SKILLS_TARGET = '/data/.openclaw/shared-skills';

// ── Volumes ──────────────────────────────────────────────────────────────────

export interface Rev4aVolume {
  /** Absolute host path (e.g. /docker/shared-skills). */
  source: string;
  /** Absolute path inside the container. */
  target: string;
  /** Mount mode — "ro" for read-only, "rw" for read-write. */
  mode: 'ro' | 'rw';
}

/**
 * Fixed volumes mounted into every Rev4a agent container.
 * Append entries here to add a new shared volume across all agents.
 */
export const REV4A_VOLUMES: Rev4aVolume[] = [
  {
    source: SHARED_SKILLS_DIR,
    target: SHARED_SKILLS_TARGET,
    mode: 'ro',
  },
  {
    source: REV4A_RULES_DIR,
    target: RULES_DIRECTORY,
    mode: 'ro',
  },
];

// ── Mount flags ──────────────────────────────────────────────────────────────

/**
 * Return an array of `-v source:target:mode` flags ready for `docker run`.
 */
export function getMountFlags(): string[] {
  const flags: string[] = [];
  for (const vol of REV4A_VOLUMES) {
    flags.push('-v', `${vol.source}:${vol.target}:${vol.mode}`);
  }
  return flags;
}

// ── Host directory bootstrap ─────────────────────────────────────────────────

/**
 * Create every host-side source directory if it doesn't exist.
 * Called once during `rev4a serve` preflight; safe to call
 * multiple times.
 */
export function ensureHostDirs(): void {
  // Plain mkdir: these now live under the user's own data directory, so no
  // elevation is needed. The previous `sudo mkdir` with a plain fallback was
  // only required because the paths sat at the filesystem root, and it could
  // hang on a password prompt when run non-interactively.
  for (const vol of REV4A_VOLUMES) {
    fs.mkdirSync(vol.source, { recursive: true });
  }
  ensureBackupsDir();
}

// ── Runtime config guarantees ────────────────────────────────────────────────

/**
 * JSON patch payloads that MUST be present in every agent's openclaw.json.
 * Each entry is a deep-merge patch. Create merges them into its one write of the file
 * (withGuaranteedConfig); elsewhere a missing one is applied via `openclaw config patch --stdin`.
 * Arrays are replaced either way.
 */
const GUARANTEED_CONFIG_PATCHES = {
  // Create seeds the compatibility hook before background rules delivery runs.
  'system-rules': {
    hooks: {
      internal: {
        entries: {
          [RULES_HOOK]: {
            enabled: true,
            paths: [SYSTEM_RULES_GLOB],
          },
        },
      },
    },
  },
  // Extra skill directories (shared across all agents)
  'shared-skills': {
    skills: {
      load: {
        extraDirs: [SHARED_SKILLS_TARGET],
      },
    },
  },
};

const CONFIG_PATH = '/root/.openclaw/openclaw.json';
const CONFIG_PATCH_TIMEOUT_MS = 15_000;
const RUNTIME_STEPS = ['system-rules', 'shared-skills', 'control-ui'] as const;
type RuntimeStep = (typeof RUNTIME_STEPS)[number];

const TIMEOUT_SUMMARY = 'Error (timed out)';
const RUNTIME_RETRY_DELAYS_MS = [0, 30_000, 60_000];
const RUNTIME_BUSY_POLL_MS = 15_000;
const RUNTIME_BUSY_LIMIT_MS = 10 * 60_000;
const RETRY_BUSY = Symbol('runtime config retry is busy');

// Every Next.js route bundle in this process shares the same retry guard.
const retryState = globalThis as typeof globalThis & {
  __rev4aRuntimeConfigRetries?: { active: Set<string>; queued: Map<string, Set<RuntimeStep>> };
};
const runtimeConfigRetries = (retryState.__rev4aRuntimeConfigRetries ??= { active: new Set(), queued: new Map() });

let sleepBeforeRetry = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let retryNow = () => performance.now();

export function __setRuntimeRetryTimingForTests(sleep: typeof sleepBeforeRetry, now?: () => number): void {
  let elapsed = 0;
  sleepBeforeRetry = async (ms) => {
    await sleep(ms);
    elapsed += ms;
  };
  retryNow = now ?? (() => elapsed);
}

/** Exactly `["*"]`: the allow-all list earlier Rev4a versions wrote. */
function isWildcardOnly(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === '*';
}

function runtimeConfig(config: unknown) {
  return config as {
    hooks?: { internal?: { entries?: { [RULES_HOOK]?: { enabled?: unknown; paths?: unknown } } } };
    plugins?: { enabled?: unknown; deny?: unknown; entries?: { [RULES_PLUGIN]?: { enabled?: unknown; config?: { directory?: unknown } } } };
    skills?: { load?: { extraDirs?: unknown } };
    gateway?: { controlUi?: Record<string, unknown> };
  } | null | undefined;
}

/** Returns the missing settings in patch order. Create still requires the hook. */
export function missingRuntimeSteps(config: unknown, acceptRulesPlugin = true): RuntimeStep[] {
  const current = runtimeConfig(config);
  const hook = current?.hooks?.internal?.entries?.[RULES_HOOK];
  const plugin = current?.plugins?.entries?.[RULES_PLUGIN];
  const extraDirs = current?.skills?.load?.extraDirs;
  const controlUi = current?.gateway?.controlUi;
  const missing: RuntimeStep[] = [];
  const hasHook = hook?.enabled === true && Array.isArray(hook.paths) && hook.paths.includes(SYSTEM_RULES_GLOB);
  const deny = current?.plugins?.deny;
  const hasPlugin = acceptRulesPlugin && plugin?.enabled === true && isRev4aRulesPlugin(plugin)
    && current?.plugins?.enabled !== false && !(Array.isArray(deny) && deny.includes(RULES_PLUGIN));
  // Included settings are not visible here: a patch could replace the operator's list in that file, or add
  // the hook next to a working plugin.
  if (!hasHook && !hasPlugin && !(acceptRulesPlugin && rulesConfigIncluded(config))) missing.push('system-rules');
  if (!Array.isArray(extraDirs) || !extraDirs.includes(SHARED_SKILLS_TARGET)) missing.push('shared-skills');
  if (controlUi?.dangerouslyAllowHostHeaderOriginFallback !== true || isWildcardOnly(controlUi.allowedOrigins)
    || Object.hasOwn(controlUi, 'dangerouslyDisableDeviceAuth')) missing.push('control-ui');
  return missing;
}

async function readMissingRuntimeStepsLocked(containerName: string): Promise<RuntimeStep[]> {
  const raw = await dockerExec(containerName, ['cat', CONFIG_PATH], { timeoutMs: CONFIG_PATCH_TIMEOUT_MS });
  return missingRuntimeSteps(JSON.parse(raw));
}

function readMissingRuntimeSteps(containerName: string): Promise<RuntimeStep[] | undefined> {
  return withAgentConfigLock(containerName, () => readMissingRuntimeStepsLocked(containerName).catch(() => undefined));
}

/**
 * `gateway.controlUi` with Rev4a's browser-origin policy applied.
 *
 * The Host-header fallback accepts a Control UI page served from the host the
 * browser connected to — whatever address the agent is reached on — and refuses
 * pages from any other origin. Without it, a public IP is refused; loopback and
 * private hosts are accepted either way. An `allowedOrigins: ["*"]` list, which
 * accepts every origin, is dropped; any other list an operator set is kept. The
 * retired `dangerouslyDisableDeviceAuth` is dropped too.
 */
export function withControlUiPolicy(current: unknown): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...(current && typeof current === 'object' ? (current as Record<string, unknown>) : {}),
  };
  next.dangerouslyAllowHostHeaderOriginFallback = true;
  delete next.dangerouslyDisableDeviceAuth;
  if (isWildcardOnly(next.allowedOrigins)) delete next.allowedOrigins;
  return next;
}

/**
 * `config` with every runtime setting Rev4a guarantees. Create puts them in its single write of
 * openclaw.json, so applyRuntimeConfig finds nothing missing and starts no `config patch`: each is
 * a full OpenClaw CLI start, which takes many seconds on a busy host. Settings already there are kept.
 */
export function withGuaranteedConfig(config: Record<string, unknown>): Record<string, unknown> {
  let next = { ...config };
  for (const step of missingRuntimeSteps(config, false)) {
    if (step !== 'control-ui') next = mergeConfigValues(next, GUARANTEED_CONFIG_PATCHES[step]);
  }
  const gateway = next.gateway as Record<string, unknown> | undefined;
  return { ...next, gateway: { ...gateway, controlUi: withControlUiPolicy(gateway?.controlUi) } };
}

/** One `config patch`. Callers hold the agent's config lock (see lib/agent-config-lock.ts). */
async function patchConfig(containerName: string, patch: object): Promise<void> {
  await dockerExecWithInput(containerName, gatewayCliArgv(['config', 'patch', '--stdin']), JSON.stringify(patch), {
    timeoutMs: CONFIG_PATCH_TIMEOUT_MS,
  });
}

interface RuntimePatchGuard {
  checkBusy(): Promise<void>;
  checkOwner(): void;
}

/** Read and apply the origin-dependent patch within one hold. Return whether to remove the retired auth key. */
async function applyControlUiPolicyLocked(containerName: string, guard?: RuntimePatchGuard): Promise<boolean> {
  const raw = await dockerExec(containerName, ['cat', CONFIG_PATH], { timeoutMs: CONFIG_PATCH_TIMEOUT_MS });
  if (guard) await guard.checkBusy();
  const current = (JSON.parse(raw) as { gateway?: { controlUi?: Record<string, unknown> } })?.gateway?.controlUi ?? {};

  const policy: Record<string, unknown> = { dangerouslyAllowHostHeaderOriginFallback: true };
  if (isWildcardOnly(current.allowedOrigins)) policy.allowedOrigins = null;
  guard?.checkOwner();
  await patchConfig(containerName, { gateway: { controlUi: policy } });
  return 'dangerouslyDisableDeviceAuth' in current;
}

async function patchRuntimeStep(containerName: string, step: RuntimeStep, guard?: RuntimePatchGuard): Promise<void> {
  const patchLocked = (patch: object) => withAgentConfigLock(containerName, () => {
    guard?.checkOwner();
    return patchConfig(containerName, patch);
  });
  if (step === 'system-rules') {
    await withAgentConfigLock(containerName, async () => {
      // The background handoff may have installed the plugin since the first read. An unreadable file
      // fails the step: writing the list blind would drop the operator's own paths.
      const current = await dockerExec(containerName, ['cat', CONFIG_PATH], { timeoutMs: CONFIG_PATCH_TIMEOUT_MS })
        .then((text) => runtimeConfig(JSON.parse(text)));
      if (!missingRuntimeSteps(current).includes(step)) return;
      guard?.checkOwner();
      const nextPaths = pathsWithRules(current?.hooks?.internal?.entries?.[RULES_HOOK]);
      await patchConfig(containerName, { hooks: { internal: { entries: {
        [RULES_HOOK]: { enabled: true, paths: nextPaths },
      } } } });
    });
    return;
  }
  if (step !== 'control-ui') {
    await patchLocked(GUARANTEED_CONFIG_PATCHES[step]);
    return;
  }
  const removeDeviceAuth = await withAgentConfigLock(containerName, () => applyControlUiPolicyLocked(containerName, guard));
  // Keep the origin policy in place even if the Gateway refuses the separate auth cleanup.
  if (removeDeviceAuth) await patchLocked({ gateway: { controlUi: { dangerouslyDisableDeviceAuth: null } } });
}

async function runtimeAgentIsRunning(containerName: string): Promise<boolean> {
  try {
    await dockerExec(containerName, ['true'], { timeoutMs: CONFIG_PATCH_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

async function retryRuntimeConfig(
  containerName: string,
  timedOut: RuntimeStep[],
  lastMissing: RuntimeStep[] | undefined,
): Promise<void> {
  if (timedOut.length === 0) return;
  const { active, queued } = runtimeConfigRetries;
  if (active.has(containerName)) {
    const additional = queued.get(containerName) ?? new Set<RuntimeStep>();
    for (const step of timedOut) additional.add(step);
    queued.set(containerName, additional);
    return;
  }
  active.add(containerName);
  const pending = new Set(timedOut);
  // A later call's step becomes this loop's responsibility once it is checked or patched.
  const unprocessed = new Set<RuntimeStep>();
  const remaining = () => lastMissing ?? RUNTIME_STEPS.filter((step) =>
    pending.has(step) || queued.get(containerName)?.has(step));
  let attempts = 0;
  const reportOutcome = async () => {
    if (!(await runtimeAgentIsRunning(containerName))) return;
    if (lastMissing?.length === 0) {
      console.log(`[agent-setup] ${containerName}: runtime config applied after retry`);
    } else {
      console.warn(`[agent-setup] ${containerName}: runtime config still missing ${remaining().join(', ')} after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`);
    }
  };
  try {
    // Load these on the retry path so first-pass callers and their offline loaders need no new dependencies.
    const { waitForGatewayReady } = await import('@/lib/agent-readiness');
    if (!(await waitForGatewayReady(containerName, 120_000))) {
      if (await runtimeAgentIsRunning(containerName)) {
        console.warn(`[agent-setup] runtime config retry skipped on ${containerName}: Gateway not ready`);
      }
      return;
    }
    const { agentBusyReason, currentBusyReason } = await import('@/lib/agent-busy');
    const guard: RuntimePatchGuard = {
      async checkBusy() {
        if (await agentBusyReason(containerName) !== null) throw RETRY_BUSY;
      },
      checkOwner() {
        // The next writer may have waited for the config lock while a lifecycle job claimed the agent.
        if (currentBusyReason(containerName) !== null) throw RETRY_BUSY;
      },
    };

    let busySince: number | undefined;
    let busyWaitMs = 0;
    // A lifecycle claim between two writes can pause an attempt that has already started.
    const attempted = new Set<RuntimeStep>();
    while (attempts < RUNTIME_RETRY_DELAYS_MS.length) {
      if (!(await runtimeAgentIsRunning(containerName))) return;
      try {
        await guard.checkBusy();
        const missing = await withAgentConfigLock(containerName, async () => {
          const saved = await readMissingRuntimeStepsLocked(containerName).catch(() => undefined);
          lastMissing = saved ?? lastMissing;
          await guard.checkBusy();
          return saved;
        });
        if (busySince !== undefined) {
          busyWaitMs += retryNow() - busySince;
          busySince = undefined;
        }

        // A timed-out patch may have landed. Leave the file alone until it can be read.
        if (missing) {
          const additional = queued.get(containerName);
          if (additional) {
            for (const step of additional) {
              if (attempted.has(step)) continue;
              additional.delete(step);
              pending.add(step);
              unprocessed.add(step);
            }
            if (additional.size === 0) queued.delete(containerName);
          }
          for (const step of pending) {
            if (missing.includes(step)) continue;
            pending.delete(step);
            unprocessed.delete(step);
          }
          for (const step of missing) {
            if (!pending.has(step) || attempted.has(step)) continue;
            try {
              await patchRuntimeStep(containerName, step, guard);
              pending.delete(step);
            } catch (e) {
              if (e === RETRY_BUSY) throw e;
              if (configErrorSummary(e) !== TIMEOUT_SUMMARY) pending.delete(step);
            }
            attempted.add(step);
            unprocessed.delete(step);
          }
        }
      } catch (e) {
        if (e !== RETRY_BUSY) throw e;
        const now = retryNow();
        busySince ??= now;
        const budget = RUNTIME_BUSY_LIMIT_MS - busyWaitMs - (now - busySince);
        if (budget <= 0) {
          if (await runtimeAgentIsRunning(containerName)) {
            const missing = remaining();
            const details = missing.length ? ` (${missing.join(', ')})` : '';
            console.warn(`[agent-setup] runtime config retry gave up on ${containerName}: busy${details}`);
          }
          return;
        }
        await sleepBeforeRetry(Math.min(RUNTIME_BUSY_POLL_MS, budget));
        continue;
      }

      attempts++;
      if (pending.size === 0 || attempts === RUNTIME_RETRY_DELAYS_MS.length) {
        if (attempted.size > 0) lastMissing = await readMissingRuntimeSteps(containerName) ?? lastMissing;
        break;
      }
      attempted.clear();
      await sleepBeforeRetry(RUNTIME_RETRY_DELAYS_MS[attempts]);
    }

    await reportOutcome();
  } catch {
    // Report the last snapshot without including errors that might contain config text.
    await reportOutcome();
  } finally {
    active.delete(containerName);
    const next = new Set([...unprocessed, ...(queued.get(containerName) ?? [])]);
    queued.delete(containerName);
    if (next.size > 0) void retryRuntimeConfig(containerName, [...next], undefined);
  }
}

/**
 * Apply only missing settings and return the first-pass failures. A patch that timed out may have
 * landed: the file is read again, and only a setting still missing (or an unreadable file) is a
 * failure. Retries and credential delivery run in the background.
 */
export async function applyRuntimeConfig(containerName: string): Promise<{ failed: string[] }> {
  // Missing or unreadable config falls back to the original first-pass patch sequence.
  const missing = await readMissingRuntimeSteps(containerName);
  const errors = new Map<RuntimeStep, string>();
  for (const step of missing ?? RUNTIME_STEPS) {
    try {
      await patchRuntimeStep(containerName, step);
    } catch (e) {
      errors.set(step, configErrorSummary(e));
    }
  }
  const isTimeout = (step: RuntimeStep) => errors.get(step) === TIMEOUT_SUMMARY;
  if ([...errors.keys()].some(isTimeout)) {
    const stillMissing = await readMissingRuntimeSteps(containerName);
    for (const step of [...errors.keys()].filter(isTimeout)) {
      if (stillMissing && !stillMissing.includes(step)) errors.delete(step);
    }
  }
  for (const [step, summary] of errors) {
    const warning = step === 'control-ui' ? 'Control UI origin policy not applied' : 'config patch failed';
    console.warn(`[agent-setup] ${warning} on ${containerName}:`, summary);
  }
  const failed = [...errors.keys()];
  const timedOut = failed.filter(isTimeout);
  // What is still missing as far as this pass knows: the steps it could not patch.
  void retryRuntimeConfig(containerName, timedOut, [...failed]);
  // Credentials switched on for this agent (secret store + skill config). Not awaited: the
  // calls take seconds and create, recreate, update and edit must not wait for them. The
  // assignments are the source of truth; each outcome is kept on its own assignment.
  void reapplyWhenReady(containerName).catch((e) => {
    console.warn(`[agent-setup] credentials not re-applied on ${containerName}:`, configErrorSummary(e));
  });
  void ensureRulesDeliveryWhenReady(containerName);
  // FEAT-37: agents stopped during the dashboard's startup pass get the browser default here. Loaded on
  // call so this module keeps its dependency list; it only adds the key where it is absent.
  void import('@/lib/browser-no-sandbox')
    .then(({ ensureBrowserNoSandboxWhenReady }) => ensureBrowserNoSandboxWhenReady(containerName))
    .catch(() => console.warn(`[browser] could not check browser.noSandbox on ${containerName}`));
  return { failed };
}
