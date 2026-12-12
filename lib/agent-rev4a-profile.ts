/**
 * Remove the copy of the Gateway key that OpenClaw keeps in an auth profile.
 *
 * OpenClaw's Doctor (every supported release) copies a plain `models.providers.rev4a.apiKey` into
 * an auth profile (`rev4a:default`, then `rev4a:models-json` when it runs again with another key)
 * whenever it runs: the entrypoint runs it when the image's OpenClaw version differs from the last
 * one recorded (after an update, a restore of an archive from an older version, a missing or failed
 * marker write), and a user can run it by hand. A stored profile is tried before the config key, so
 * the agent would keep sending that copy after the Gateway key is rotated or a backup is restored
 * onto another agent. The `rev4a` block Rev4a writes carries `auth: 'api-key'`, which makes the
 * config key win; this module removes the stale copy, a second place the secret need not live.
 *
 * Rev4a owns the `rev4a` provider and never makes an auth profile for it, so every `rev4a` profile
 * is removed with OpenClaw's own `models.authLogout`, by profile id. Never with
 * `credentialType: "api_key"`: that also strips the key from openclaw.json. The call rewrites
 * openclaw.json (it drops the profile's `auth.profiles` entry), so it runs under the agent's config
 * lock. 2026.9.3 refuses to remove an `api_key` profile by id (only `oauth` and `token`), so the
 * removal starts at 2026.9.9; on 2026.9.3 `auth: 'api-key'` alone applies.
 *
 * Best effort: it logs, and never throws. A read of the profile store comes first, so an agent
 * without a copy costs one short `node` process; the OpenClaw CLI starts only when a copy is there
 * and the Gateway answers ready. A Gateway that is still starting is left for the next sync.
 */
import { dockerExec } from '@/lib/docker-exec';
import { gatewayCliArgv } from '@/lib/gateway-cli';
import { compareVersions } from '@/lib/agent-versions';
import { probeGateway } from '@/lib/agent-readiness';
import { withAgentConfigLock } from '@/lib/agent-config-lock';
import { parseAuthLogout, parseStatusJson, STATUS_SCRIPT_SRC } from '@/lib/subscriptions-parse';

const PROVIDER = 'rev4a';
/** The first release whose `models.authLogout` removes an `api_key` profile by id. */
export const REMOVES_API_KEY_PROFILES_FROM = '2026.9.9';
const READ_TIMEOUT_MS = 12_000;
const LOGOUT_TIMEOUT_S = 60;
/** Profile ids come from the agent's own data: only plain ids, and a bounded number of them. */
const PROFILE_ID = /^rev4a:[\x21-\x7e]{1,100}$/;
const MAX_PROFILES = 20;

/**
 * `not-applicable`: an unknown version, 2026.9.3, or a release without the state database.
 * `absent`: no copy. `deferred`: a copy, but the Gateway is not ready; the next sync tries again.
 * `removed`: the copy was there and is gone. `failed`: it could not be read or removed (logged).
 */
export type CopiedProfileOutcome = 'not-applicable' | 'absent' | 'deferred' | 'removed' | 'failed';

/** Whether this release's `models.authLogout` can remove the copy; an unknown version is not tried. */
export function canRemoveCopiedProfile(version: string | null | undefined): boolean {
  return !!version && compareVersions(version, REMOVES_API_KEY_PROFILES_FROM) >= 0;
}

/**
 * The ids of `rev4a` auth profiles in the status script's output; null when it is not usable or
 * when an id is not a plain one (control characters, spaces, too long) or there are too many.
 */
export function rev4aProfileIds(statusOutput: unknown): string[] | null {
  const status = parseStatusJson(statusOutput);
  if (!status) return null;
  if (status.unsupported) return [];
  const ids = status.profiles.filter((p) => p.provider === PROVIDER).map((p) => p.id);
  if (ids.length > MAX_PROFILES || !ids.every((id) => PROFILE_ID.test(id))) return null;
  return ids;
}

/**
 * The caller holds {@link withAgentConfigLock} for `container`, which runs. `models.authLogout` is
 * a Gateway call: it runs only once the Gateway answers ready.
 */
export async function removeCopiedRev4aProfilesLocked(container: string, version: string | null): Promise<CopiedProfileOutcome> {
  if (!canRemoveCopiedProfile(version)) return 'not-applicable';
  let ids: string[] | null;
  try {
    const out = await dockerExec(container, ['node', '-e', STATUS_SCRIPT_SRC], { timeoutMs: READ_TIMEOUT_MS });
    if (parseStatusJson(out)?.unsupported) return 'not-applicable';
    ids = rev4aProfileIds(out);
  } catch {
    ids = null;
  }
  if (ids === null) {
    console.warn(`[rev4a] ${container}: could not read its auth profiles to check for a copied Gateway key`);
    return 'failed';
  }
  if (ids.length === 0) return 'absent';
  if ((await probeGateway(container).catch(() => 'error')) !== 'ready') return 'deferred';
  const args = gatewayCliArgv([
    'gateway', 'call', 'models.authLogout', '--params', JSON.stringify({ provider: PROVIDER, profileIds: ids }), '--json',
    // The CLI's own default is shorter than the in-container limit below.
    '--timeout', String((LOGOUT_TIMEOUT_S - 5) * 1000),
  ]);
  // `timeout` inside the container: a host-side deadline leaves the process running there.
  const output = await dockerExec(container, ['timeout', String(LOGOUT_TIMEOUT_S), ...args], {
    timeoutMs: (LOGOUT_TIMEOUT_S + 10) * 1000,
  }).catch(() => '');
  globalThis.__rev4aInvalidateAgentRead?.('model-config', container);
  if (!parseAuthLogout(output, ids).ok) {
    console.warn(`[rev4a] ${container}: OpenClaw keeps a copy of the Gateway key in auth profile ${ids.join(', ')} and it could not be removed; the key in openclaw.json still applies, and Rev4a tries again at its next provider sync`);
    return 'failed';
  }
  console.log(`[rev4a] ${container}: removed the copy of the Gateway key OpenClaw kept in auth profile ${ids.join(', ')}`);
  return 'removed';
}

/** {@link removeCopiedRev4aProfilesLocked} under the agent's config lock. */
export function removeCopiedRev4aProfiles(container: string, version: string | null): Promise<CopiedProfileOutcome> {
  return withAgentConfigLock(container, () => removeCopiedRev4aProfilesLocked(container, version));
}
