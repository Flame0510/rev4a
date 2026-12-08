import type { Dispatcher } from 'undici-types';
import { getAssignment } from './assignments';
import { CLOUDFLARE_ENDPOINTS } from './cloudflare-profile';
import {
  CLOUDFLARE_NOT_CONNECTED, CloudflareError, getCloudflareAccessToken, markCloudflareAccessRejected, matchesCloudflareHash,
} from './cloudflare-oauth';
import { getCloudflarePayload } from './vault';
import { CloudflareVaultKeyError } from './cloudflare-encryption';
import { CLIENT_IP_HEADER, isPrivateOrLoopback, SOCKET_PEER_HEADER, throttleKey } from '../client-address';

const REQUEST_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const RESPONSE_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'cache-control'];
const BODY_LIMIT = 4 * 1024 * 1024;
const CONNECTION_TIMEOUT_MS = 15_000;
const PROXY_REQUESTS = Symbol.for('rev4a.cloudflareProxyRequests');
type ProxyRequests = Map<string, Map<string, Set<AbortController>>>;
const processState = globalThis as typeof globalThis & { [PROXY_REQUESTS]?: ProxyRequests };
const proxyRequests = (processState[PROXY_REQUESTS] ??= new Map());

/**
 * Agents call http://host.docker.internal:3740 directly. server.js overwrites
 * x-rev4a-socket-peer and x-rev4a-client-ip on every request, so a caller cannot forge them.
 * An agent request comes from a loopback or private socket, was not relayed by a trusted proxy
 * (the client key is the peer's own key), and names host.docker.internal as its host. A request
 * through the public reverse proxy carries the public host name instead. Without server.js
 * (next dev) the peer header is absent and the bearer alone decides.
 */
export function fromAgentNetwork(headers: Headers): boolean {
  const peer = headers.get(SOCKET_PEER_HEADER);
  if (peer === null) return true;
  const host = (headers.get('host') ?? '').replace(/:\d+$/, '').toLowerCase();
  return isPrivateOrLoopback(peer) && headers.get(CLIENT_IP_HEADER) === throttleKey(peer) &&
    host === 'host.docker.internal';
}

const CLOSING = Symbol.for('rev4a.cloudflareClosingProfiles');
const closingState = globalThis as typeof globalThis & { [CLOSING]?: Map<string, number> };
const closing = (closingState[CLOSING] ??= new Map());

/**
 * Disconnect and Delete wait for the profile lock, which an in-flight refresh can hold.
 * Close the profile to the proxy before waiting, so access ends when the user clicks.
 */
export async function withCloudflareProfileClosed<T>(profileId: string, run: () => Promise<T>): Promise<T> {
  closing.set(profileId, (closing.get(profileId) ?? 0) + 1);
  cutCloudflareAccess(profileId);
  try {
    return await run();
  } finally {
    const left = (closing.get(profileId) ?? 1) - 1;
    if (left > 0) closing.set(profileId, left); else closing.delete(profileId);
  }
}

export function cutCloudflareAccess(profileId: string, agentId?: string): void {
  const agents = proxyRequests.get(profileId);
  if (!agents) return;
  for (const [id, requests] of agents) {
    if (agentId === undefined || agentId === id) {
      for (const request of requests) request.abort();
    }
  }
}

function trackRequest(profileId: string, agentId: string, client: AbortSignal) {
  let agents = proxyRequests.get(profileId);
  if (!agents) proxyRequests.set(profileId, agents = new Map());
  let requests = agents.get(agentId);
  if (!requests) agents.set(agentId, requests = new Set());
  const controller = new AbortController();
  requests.add(controller);
  const abort = () => controller.abort();
  if (client.aborted) abort();
  else client.addEventListener('abort', abort, { once: true });

  const release = () => {
    client.removeEventListener('abort', abort);
    if (!requests.delete(controller)) return;
    if (!requests.size) agents.delete(agentId);
    if (!agents.size) proxyRequests.delete(profileId);
  };
  return { controller, release };
}
const NODE_FETCH_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
const nodeRuntime = globalThis as typeof globalThis & { [NODE_FETCH_DISPATCHER]?: Dispatcher };

// Node 22 shares the fetch dispatcher through this symbol. Override the native
// five-minute body idle timeout only on this request, without changing global fetch.
const streamDispatcher: Pick<Dispatcher, 'dispatch'> = {
  dispatch(options, handler) {
    const dispatcher = nodeRuntime[NODE_FETCH_DISPATCHER];
    if (!dispatcher) throw new Error('The Node fetch dispatcher is unavailable.');
    return dispatcher.dispatch({ ...options, headersTimeout: CONNECTION_TIMEOUT_MS, bodyTimeout: 0 }, handler);
  },
};

function invalidToken(): never {
  throw new CloudflareError('Invalid Cloudflare assignment token.', 401);
}

function requireAssignment(profileId: string, credential: string | null): string {
  // Container names may contain dots. The final component is always a 32-byte secret.
  const match = credential?.match(/^Bearer r4cf\.([a-zA-Z0-9_.-]+)\.([A-Za-z0-9_-]{43})$/i);
  if (!match) return invalidToken();
  const [, agentId, secret] = match;
  let payload;
  try {
    payload = getCloudflarePayload(profileId);
  } catch (error) {
    if (!(error instanceof CloudflareVaultKeyError)) throw error;
    cutCloudflareAccess(profileId);
    return invalidToken();
  }
  if (!payload || !Object.hasOwn(payload.agents, agentId) ||
      !matchesCloudflareHash(secret, payload.agents[agentId])) return invalidToken();
  const assignment = getAssignment(profileId, agentId);
  if (!assignment) return invalidToken();
  if (!assignment.enabled || assignment.pendingRemoval) {
    throw new CloudflareError('Cloudflare is switched off for this agent in Rev4a.', 403);
  }
  if (payload.state !== 'connected' || closing.has(profileId)) throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
  return agentId;
}

function allowedHeaders(headers: Headers, names: string[]): Headers {
  const result = new Headers();
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) result.set(name, value);
  }
  return result;
}

async function readBody(request: Request, signal: AbortSignal): Promise<ArrayBuffer | undefined> {
  const tooLarge = () => new CloudflareError('The Cloudflare MCP request exceeds 4 MB.', 413);
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) throw tooLarge();
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

async function forward(request: Request, body: ArrayBuffer | undefined, accessToken: string, signal: AbortSignal, fetcher: typeof fetch) {
  const headers = allowedHeaders(request.headers, REQUEST_HEADERS);
  headers.set('authorization', `Bearer ${accessToken}`);
  const connect = new AbortController();
  const timer = setTimeout(() => connect.abort(), CONNECTION_TIMEOUT_MS);
  try {
    // Limit the wait for response headers. The request controller also covers the stream.
    const init: RequestInit & { dispatcher: typeof streamDispatcher } = {
      method: request.method, headers, body, redirect: 'error',
      signal: AbortSignal.any([connect.signal, signal]), dispatcher: streamDispatcher,
    };
    return await fetcher(CLOUDFLARE_ENDPOINTS.mcp, init);
  } finally {
    clearTimeout(timer);
  }
}

function streamResponse(body: ReadableStream<Uint8Array>, tracked: ReturnType<typeof trackRequest>) {
  const reader = body.getReader();
  const { controller, release } = tracked;
  const { signal } = controller;
  let finished = false;
  let onAbort: () => void;
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
    release();
  };
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
    finish();
  };
  return new ReadableStream<Uint8Array>({
    start(output) {
      onAbort = () => {
        output.close();
        cancel();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(output) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          output.close();
          finish();
        } else {
          output.enqueue(value);
        }
      } catch {
        if (finished) return;
        output.error(new Error('Could not read the Cloudflare MCP response.'));
        finish();
      }
    },
    cancel() {
      // Abort the upstream even if the client canceled only the response body.
      signal.removeEventListener('abort', onAbort);
      controller.abort();
      cancel();
    },
  }, { highWaterMark: 0 });
}

export async function proxyCloudflare(request: Request, profileId: string, fetcher = fetch): Promise<Response> {
  let tracked: ReturnType<typeof trackRequest> | undefined;
  try {
    if (!fromAgentNetwork(request.headers)) {
      throw new CloudflareError('This endpoint is only for Rev4a agents.', 403);
    }
    const credential = request.headers.get('authorization');
    const agentId = requireAssignment(profileId, credential);
    tracked = trackRequest(profileId, agentId, request.signal);
    const { signal } = tracked.controller;
    const body = await readBody(request, signal);
    signal.throwIfAborted();
    let access = await getCloudflareAccessToken(profileId, { fetcher });
    // The assignment may have been switched off during the upload or token refresh.
    requireAssignment(profileId, credential);
    signal.throwIfAborted();
    let upstream = await forward(request, body, access, signal, fetcher);
    if (upstream.status === 401) {
      void upstream.body?.cancel().catch(() => undefined);
      requireAssignment(profileId, credential);
      access = await getCloudflareAccessToken(profileId, { rejectedToken: access, fetcher });
      requireAssignment(profileId, credential);
      signal.throwIfAborted();
      upstream = await forward(request, body, access, signal, fetcher);
      if (upstream.status === 401) {
        void upstream.body?.cancel().catch(() => undefined);
        await markCloudflareAccessRejected(profileId, access);
        throw new CloudflareError(CLOUDFLARE_NOT_CONNECTED, 409);
      }
    }
    const response = new Response(upstream.body ? streamResponse(upstream.body, tracked) : null, {
      status: upstream.status,
      headers: allowedHeaders(upstream.headers, RESPONSE_HEADERS),
    });
    if (upstream.body) tracked = undefined; // The response now owns the registry entry.
    return response;
  } catch (error) {
    const status = error instanceof CloudflareError ? error.status : 502;
    const message = error instanceof CloudflareError ? error.message : 'Could not reach the Cloudflare MCP server.';
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }, {
      status, headers: { 'cache-control': 'no-store' },
    });
  } finally {
    tracked?.release();
  }
}
