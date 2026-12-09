import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { withAgentConfigLock } from '../agent-config-lock';
import {
  CLOUDFLARE_BASE_SCOPES, CLOUDFLARE_ENDPOINTS, CLOUDFLARE_PENDING_MS, CLOUDFLARE_PROVIDER_ID, CLOUDFLARE_REVOKE_WARNING,
  cloudflareAttempt, type CloudflarePayload, type CloudflarePending, type CloudflareSignIn,
} from './cloudflare-profile';
import {
  changeCloudflarePayload, cloudflareAudit, cloudflareRevokePending, getCloudflarePayload, getProfile, listProfiles,
  setCloudflareRevokePending, unsavedCloudflareGrants, wipeCloudflarePayload,
} from './vault';
import { CloudflareVaultKeyError } from './cloudflare-encryption';
import { cutCloudflareAccess } from './cloudflare-proxy';

const CALLBACK_PATH = '/api/credentials/cloudflare/callback';
const TIMEOUT_MS = 15_000;
const REFRESH_FLIGHTS = Symbol.for('rev4a.cloudflareRefreshFlights');
const processState = globalThis as typeof globalThis & { [REFRESH_FLIGHTS]?: Map<string, Promise<string>> };
const refreshFlights: Map<string, Promise<string>> = (processState[REFRESH_FLIGHTS] ??= new Map());
const INVALID_SIGN_IN = 'This sign-in link expired or was already used. Start again from Rev4a.';
const PASTE_ERROR = 'Enter the full Cloudflare callback address for this sign-in.';
export const CLOUDFLARE_NOT_CONNECTED = 'This Cloudflare profile is not connected. Reconnect it on the Credentials page in Rev4a.';
export { CLOUDFLARE_REVOKE_WARNING } from './cloudflare-profile';

export class CloudflareError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

class TokenError extends Error {
  readonly reason: 'invalid_grant' | 'temporarily_unavailable' | 'unknown';

  constructor(reason: TokenError['reason']) {
    super('Cloudflare did not issue an access token.');
    this.reason = reason;
  }
}

export function cloudflareHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function matchesCloudflareHash(value: string, expected: string | undefined): boolean {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(cloudflareHash(value), 'hex'), Buffer.from(expected, 'hex'));
}

// This queue also serializes refresh, reconnect and revoke across Next route bundles.
export function withCloudflareProfileLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  return withAgentConfigLock(`credentials:cloudflare:${id}`, run);
}

export function cloudflareRedirect(origin: URL): { redirectUri: string; pasteBack: boolean } {
  const direct = origin.protocol === 'https:' ||
    (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname));
  return { redirectUri: `${direct ? origin.origin : 'http://127.0.0.1:3740'}${CALLBACK_PATH}`, pasteBack: !direct };
}

export function setCloudflareAssignmentHash(profileId: string, agentId: string, secret?: string): void {
  changeCloudflarePayload(profileId, (current) => {
    const agents = { ...current.agents };
    if (secret) return { ...current, agents: { ...agents, [agentId]: cloudflareHash(secret) } };
    delete agents[agentId];
    return { ...current, agents };
  });
}

function parseBrowserOrigin(input: string): URL | null {
  try {
    const url = new URL(input);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

export function cloudflareBrowserOrigin(request: Request): URL {
  // Browser POSTs include Origin, including behind a proxy that rewrites Host.
  const browser = parseBrowserOrigin(request.headers.get('origin') ?? '');
  if (browser) return browser;
  const target = new URL(request.url);
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0].trim();
  const scheme = forwarded === 'https' || forwarded === 'http' ? forwarded : target.protocol.slice(0, -1);
  return parseBrowserOrigin(`${scheme}://${request.headers.get('host') ?? target.host}`) ?? new URL(target.origin);
}

function requirePayload(id: string): CloudflarePayload {
  try {
    const payload = getCloudflarePayload(id);
    if (!payload) throw new CloudflareError('Cloudflare profile not found.', 404);
    return payload;
  } catch (error) {
    if (!(error instanceof CloudflareVaultKeyError)) throw error;
    cutCloudflareAccess(id);
    throw new CloudflareError(error.message, 409);
  }
}

function oauthPost(fetcher: typeof fetch, url: string, body: string | URLSearchParams) {
  return fetcher(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'content-type': typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded' },
    body,
  });
}

function cancelBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

export function beginCloudflareSignIn(id: string, origin: URL, fetcher = fetch): Promise<CloudflareSignIn> {
  return withCloudflareProfileLock(id, async () => {
    requirePayload(id);
    const { redirectUri, pasteBack } = cloudflareRedirect(origin);
    let clientId: string;
    try {
      const response = await oauthPost(fetcher, CLOUDFLARE_ENDPOINTS.register, JSON.stringify({
        client_name: 'Rev4a', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      }));
      if (!response.ok) {
        cancelBody(response);
        throw new Error();
      }
      const result = await response.json();
      if (typeof result?.client_id !== 'string' || !result.client_id) throw new Error();
      clientId = result.client_id;
    } catch {
      throw new CloudflareError('Could not start Cloudflare sign-in. Try connecting again.', 502);
    }
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const pending = {
      stateHash: cloudflareHash(state), verifier, clientId, redirectUri, pasteBack, expiresAt: Date.now() + CLOUDFLARE_PENDING_MS,
    };
    changeCloudflarePayload(id, (current) => ({ ...current, pending }));
    const authorize = new URL(CLOUDFLARE_ENDPOINTS.authorize);
    authorize.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: CLOUDFLARE_BASE_SCOPES.join(' '), state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      resource: CLOUDFLARE_ENDPOINTS.mcp,
    }).toString();
    return { authorizeUrl: authorize.href, pasteBack, attempt: cloudflareAttempt(pending) };
  });
}

type TokenPair = Required<Pick<CloudflarePayload, 'accessToken' | 'refreshToken' | 'expiresAt'>> &
  Pick<CloudflarePayload, 'grantedScope'>;

async function issueTokens(fetcher: typeof fetch, form: Record<string, string>, oldScope?: string): Promise<TokenPair> {
  try {
    const response = await oauthPost(fetcher, CLOUDFLARE_ENDPOINTS.token, new URLSearchParams(form));
    const data = await response.json();
    if (!response.ok) {
      if (data?.error === 'invalid_grant') throw new TokenError('invalid_grant');
      if (response.status === 429 && data?.error === 'temporarily_unavailable') throw new TokenError('temporarily_unavailable');
      throw new TokenError('unknown');
    }
    if (typeof data?.access_token !== 'string' || !data.access_token ||
        typeof data.refresh_token !== 'string' || !data.refresh_token ||
        typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
        typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer') {
      throw new TokenError('unknown');
    }
    const grantedScope = typeof data.scope === 'string' ? data.scope : oldScope;
    return {
      accessToken: data.access_token, refreshToken: data.refresh_token,
      expiresAt: Date.now() + Math.min(data.expires_in, 24 * 60 * 60) * 1_000, grantedScope,
    };
  } catch (error) {
    throw error instanceof TokenError ? error : new TokenError('unknown');
  }
}

async function revoke(fetcher: typeof fetch, token: string, clientId: string): Promise<boolean> {
  try {
    const response = await oauthPost(fetcher, CLOUDFLARE_ENDPOINTS.revoke, new URLSearchParams({
      token, token_type_hint: 'refresh_token', client_id: clientId,
    }));
    cancelBody(response);
    return response.ok;
  } catch {
    return false;
  }
}

function confirmRevocation(id: string, earlierUnconfirmed: boolean): void {
  // An OK for this grant cannot confirm the revocation of a different grant.
  if (earlierUnconfirmed) return;
  try { setCloudflareRevokePending(id, false); }
  catch { /* Leave the warning in place when confirmation cannot be saved. */ }
}

function warnUnsavedRevocation(id: string): void {
  console.warn(`[credentials] Cloudflare profile ${id}: Rev4a could not save that a grant still needs revoking and Cloudflare did not confirm the revocation. Revoke "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications in Cloudflare.`);
}

function stateFrom(params: URLSearchParams): string | null {
  const [state] = params.getAll('state');
  return params.getAll('state').length === 1 && /^[A-Za-z0-9_-]{43}$/.test(state ?? '') ? state : null;
}

function validateReply(params: URLSearchParams): { state: string; code: string | undefined } {
  const state = stateFrom(params);
  const [code] = params.getAll('code');
  const issuers = params.getAll('iss');
  if (!state || (code ? Buffer.byteLength(code) > 4096 || params.getAll('code').length !== 1 : !params.has('error')) ||
      issuers.length > 1 || (issuers.length === 1 && issuers[0] !== CLOUDFLARE_ENDPOINTS.issuer)) {
    throw new CloudflareError(INVALID_SIGN_IN, 400);
  }
  return { state, code };
}

async function completeSignIn(id: string, payload: CloudflarePayload, params: URLSearchParams, fetcher: typeof fetch) {
  const { state, code } = validateReply(params);
  const { pending } = payload;
  if (!pending || pending.expiresAt <= Date.now() || !matchesCloudflareHash(state, pending.stateHash)) {
    throw new CloudflareError(INVALID_SIGN_IN, 400);
  }
  if (!code) {
    changeCloudflarePayload(id, (current) => ({ ...current, pending: undefined }));
    throw new CloudflareError('Cloudflare sign-in was declined. Start again from Rev4a.', 400);
  }
  // The profile lock prevents reuse while the exchange is in flight. Keep status pending
  // until the grant is saved or the exchange fails.
  const { clientId, redirectUri, verifier } = pending;
  let pair: TokenPair;
  try {
    pair = await issueTokens(fetcher, {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId,
      code_verifier: verifier, resource: CLOUDFLARE_ENDPOINTS.mcp,
    }, CLOUDFLARE_BASE_SCOPES.join(' '));
  } catch {
    changeCloudflarePayload(id, (current) => ({ ...current, pending: undefined }));
    throw new CloudflareError('Cloudflare could not complete this sign-in. Start again from Rev4a.', 502);
  }
  const previous = payload.refreshToken && payload.refreshToken !== pair.refreshToken ? payload.refreshToken : undefined;
  let earlierUnconfirmed = true;
  try {
    earlierUnconfirmed = cloudflareRevokePending(id);
    changeCloudflarePayload(id, (current) => ({
      ...current, ...pair, clientId, redirectUri, pending: undefined, state: 'connected', connectedAt: Date.now(),
      completedAttempt: cloudflareAttempt(pending),
    }), !!previous);
    unsavedCloudflareGrants.delete(id);
  } catch (error) {
    let revokePendingSaved = false;
    try {
      revokePendingSaved = setCloudflareRevokePending(id, true);
    } catch { /* Still try to revoke the unsaved grant. */ }
    if (await revoke(fetcher, pair.refreshToken, clientId)) confirmRevocation(id, earlierUnconfirmed);
    else {
      try {
        revokePendingSaved = setCloudflareRevokePending(id, true);
      } catch { /* Use the log if neither attempt saved the warning. */ }
      if (!revokePendingSaved) warnUnsavedRevocation(id);
    }
    throw error;
  }
  let previousRevokeFailed = false;
  if (previous) {
    const revoked = !!payload.clientId && await revoke(fetcher, previous, payload.clientId);
    if (revoked) confirmRevocation(id, earlierUnconfirmed);
    previousRevokeFailed = !revoked;
    cloudflareAudit(id, 'cloudflare-revoke-previous', revoked ? 'ok' : 'failed');
  }
  cloudflareAudit(id, 'cloudflare-connect', 'ok');
  return { ...cloudflareProfileStatus(id), ...(previousRevokeFailed ? { previousRevokeFailed: true } : {}) };
}

export async function cloudflareCallback(params: URLSearchParams, fetcher = fetch) {
  const { state } = validateReply(params);
  // Only Cloudflare rows have pending sign-ins. Keep matching and consumption separate:
  // the profile queue re-checks the state after a simultaneous callback or Connect.
  const profile = listProfiles().find((entry) => entry.providerId === CLOUDFLARE_PROVIDER_ID &&
    entry.oauth?.pending && matchesCloudflareHash(state, getCloudflarePayload(entry.id)?.pending?.stateHash));
  if (!profile) throw new CloudflareError(INVALID_SIGN_IN, 400);
  return withCloudflareProfileLock(profile.id, () => {
    const payload = getCloudflarePayload(profile.id);
    if (!payload) throw new CloudflareError(INVALID_SIGN_IN, 400);
    return completeSignIn(profile.id, payload, params, fetcher);
  });
}

function parsePastedCallback(value: unknown, pending: CloudflarePending | undefined): URLSearchParams {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4096 || !pending) {
    throw new CloudflareError(PASTE_ERROR, 400);
  }
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || `${url.origin}${url.pathname}` !== pending.redirectUri ||
        !url.searchParams.get('code') || !stateFrom(url.searchParams)) throw new Error();
    return url.searchParams;
  } catch {
    throw new CloudflareError(PASTE_ERROR, 400);
  }
}

export function finishCloudflareSignIn(id: string, value: unknown, fetcher = fetch) {
  return withCloudflareProfileLock(id, () => {
    const payload = requirePayload(id);
    return completeSignIn(id, payload, parsePastedCallback(value, payload.pending), fetcher);
  });
}

/** Cancel an open sign-in: its link stops working; a saved grant is kept. */
export function cancelCloudflareSignIn(id: string, attempt: unknown) {
  if (typeof attempt !== 'string' || !/^[a-f0-9]{16}$/.test(attempt)) {
    throw new CloudflareError('A Cloudflare sign-in attempt is required.', 400);
  }
  return withCloudflareProfileLock(id, async () => {
    const { pending, completedAttempt } = requirePayload(id);
    if (pending && cloudflareAttempt(pending) === attempt) {
      changeCloudflarePayload(id, (current) => ({ ...current, pending: undefined }));
    }
    return { ...cloudflareProfileStatus(id), ...(completedAttempt === attempt ? { alreadyConnected: true } : {}) };
  });
}

export function cloudflareProfileStatus(id: string) {
  const profile = getProfile(id);
  if (!profile?.oauth) throw new CloudflareError('Cloudflare profile not found.', 404);
  return profile.oauth;
}

/** The caller holds the profile lock, including the delete path. */
export async function disconnectCloudflareLocked(id: string, fetcher = fetch): Promise<string | undefined> {
  let grant: CloudflarePayload | null = null;
  try {
    grant = getCloudflarePayload(id);
    if (!grant) throw new CloudflareError('Cloudflare profile not found.', 404);
  } catch (error) {
    if (!(error instanceof CloudflareVaultKeyError)) throw error;
  }
  const earlierUnconfirmed = cloudflareRevokePending(id);
  wipeCloudflarePayload(id, !grant || !!grant.refreshToken);
  unsavedCloudflareGrants.delete(id);
  cutCloudflareAccess(id);
  if (grant?.refreshToken && grant.clientId && await revoke(fetcher, grant.refreshToken, grant.clientId)) {
    confirmRevocation(id, earlierUnconfirmed);
  }
  const unconfirmed = cloudflareRevokePending(id);
  cloudflareAudit(id, 'cloudflare-disconnect', unconfirmed ? 'revocation-failed' : 'ok');
  return unconfirmed ? CLOUDFLARE_REVOKE_WARNING : undefined;
}

function withoutGrant({ agents, pending, grantedScope, connectedAt }: CloudflarePayload): CloudflarePayload {
  return {
    state: 'needs-reconnect', agents, pending, grantedScope, connectedAt,
  };
}

function needsReconnect(id: string, change = withoutGrant, revokePending = false): void {
  try { changeCloudflarePayload(id, change, revokePending); }
  finally { cutCloudflareAccess(id); }
  cloudflareAudit(id, 'cloudflare-needs-reconnect', 'ok');
}

export function markCloudflareAccessRejected(id: string, rejectedToken: string): Promise<void> {
  return withCloudflareProfileLock(id, async () => {
    const current = getCloudflarePayload(id);
    if (current?.state === 'connected' && current.accessToken === rejectedToken) {
      // The refresh grant may still be valid for revocation even though MCP rejected access.
      needsReconnect(id, (value) => ({ ...value, state: 'needs-reconnect', accessToken: undefined, expiresAt: undefined }));
    }
  });
}

function isFresh(value: CloudflarePayload): value is CloudflarePayload & { accessToken: string } {
  return !!value.accessToken && (value.expiresAt ?? 0) > Date.now() + 60_000;
}

export function getCloudflareAccessToken(
  id: string, options: { rejectedToken?: string; fetcher?: typeof fetch; wait?: () => Promise<void> } = {},
): Promise<string> {
  if (unsavedCloudflareGrants.has(id)) return Promise.reject(new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409));
  const { rejectedToken, fetcher = fetch, wait = () => sleep(1_000) } = options;
  const active = refreshFlights.get(id);
  if (active) {
    return active.then((token) => token === rejectedToken ? getCloudflareAccessToken(id, options) : token);
  }
  try {
    const current = requirePayload(id);
    if (current.state !== 'connected') throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
    if (isFresh(current) && current.accessToken !== rejectedToken) return Promise.resolve(current.accessToken);
  } catch (error) {
    return Promise.reject(error);
  }
  const flight = withCloudflareProfileLock(id, async () => {
    const current = requirePayload(id);
    if (current.state !== 'connected') throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
    if (isFresh(current) && current.accessToken !== rejectedToken) return current.accessToken;
    const refresh = async ({ clientId, refreshToken, grantedScope }: CloudflarePayload) => {
      if (!refreshToken || !clientId) throw new TokenError('invalid_grant');
      const pair = await issueTokens(fetcher, {
        grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId,
      }, grantedScope);
      return { pair, clientId };
    };
    try {
      let issued: Awaited<ReturnType<typeof refresh>>;
      try {
        issued = await refresh(current);
      } catch (error) {
        if (!(error instanceof TokenError) || error.reason !== 'temporarily_unavailable') throw error;
        await wait();
        const latest = requirePayload(id);
        if (latest.state !== 'connected') throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
        if (latest.refreshToken !== current.refreshToken && isFresh(latest) && latest.accessToken !== rejectedToken) {
          return latest.accessToken;
        }
        issued = await refresh(latest);
      }
      const { pair, clientId } = issued;
      const save = () => changeCloudflarePayload(id, (value) => ({ ...value, ...pair }));
      try { save(); }
      catch {
        try { save(); }
        catch {
          unsavedCloudflareGrants.set(id, false);
          let earlierUnconfirmed = true;
          try { earlierUnconfirmed = cloudflareRevokePending(id); } catch { /* Preserve any warning we could not read. */ }
          unsavedCloudflareGrants.set(id, true);
          let grantCleared = false;
          let revokePendingSaved = false;
          try {
            needsReconnect(id, withoutGrant, true);
            grantCleared = true;
            revokePendingSaved = true;
          } catch {
            try {
              revokePendingSaved = setCloudflareRevokePending(id, true);
            } catch { /* Still revoke the unsaved grant. */ }
          }
          const revoked = await revoke(fetcher, pair.refreshToken, clientId);
          if (revoked) {
            unsavedCloudflareGrants.set(id, false);
            confirmRevocation(id, earlierUnconfirmed);
          }
          if (!grantCleared) {
            try {
              needsReconnect(id, withoutGrant, !revoked);
              if (!revoked) revokePendingSaved = true;
            } finally {
              if (!revoked && !revokePendingSaved) warnUnsavedRevocation(id);
            }
          }
          throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
        }
      }
      return pair.accessToken;
    } catch (error) {
      if (error instanceof CloudflareError) throw error;
      if (error instanceof TokenError && error.reason === 'invalid_grant') {
        needsReconnect(id);
        throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
      }
      throw new CloudflareError('Could not refresh the Cloudflare connection. Try again shortly.', 502);
    }
  }).finally(() => refreshFlights.delete(id));
  refreshFlights.set(id, flight);
  return flight;
}
