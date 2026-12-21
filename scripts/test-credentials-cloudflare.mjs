#!/usr/bin/env node
/** Cloudflare profile OAuth, vault, proxy and agent switch behavior. No network or Docker. */
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, register, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, after, beforeEach } from 'node:test';

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-cloudflare-'));
process.env.REV4A_DATA_DIR = box;
process.env.REV4A_CREDENTIALS_DB = path.join(box, 'credentials.db');
after(() => fs.rmSync(box, { recursive: true, force: true }));

const auth = 'export async function requireAuthJWT() { return globalThis.cloudflareTest?.denied ? new Response(null, { status: 401 }) : null; }';
const mock = {
  'next/server': 'export const NextResponse = { json: (...args) => Response.json(...args) };',
  '@/lib/rev4a-auth': auth,
  '../rev4a-auth': auth,
  '@/lib/docker-exec': `
    export function dockerExec(container, argv, opts) { return globalThis.cloudflareTest.exec(container, argv, opts); }
    export function dockerExecWithInput(container, argv, input, opts) { return globalThis.cloudflareTest.input(container, argv, input, opts); }
    export async function dockerExecNoFail() { return ''; }
    export async function dockerExecShellNoFail() { return 'probe:complete\\0ok\\0'; }
    export function mapWithConcurrency(rows, _limit, work) { return Promise.all(rows.map(work)); }
  `,
  'child_process': `export function execFile(command, args, _opts, callback) {
    if (command !== 'docker' || args[0] !== 'ps') throw new Error('Unexpected container probe');
    callback(null, { stdout: 'agent_cloudflare\\tcloudflare_agent\\n' });
  }`,
  '../docker-socket-path': 'export async function dockerRequestJson() { return []; }',
  '@/lib/subscriptions': `export async function listAgentContainers() {
    if (globalThis.cloudflareTest.unreachable) throw new Error('Agent discovery unavailable');
    return [{ container: "agent_cloudflare", agentId: "cloudflare_agent", running: globalThis.cloudflareTest.running }];
  }`,
  '@/lib/agent-busy': `export async function agentBusyReason() { return currentBusyReason(); }
    export function currentBusyReason() { return globalThis.cloudflareTest.busy ?? null; }`,
  '@/lib/agent-readiness': 'export async function waitForGatewayReady() { return globalThis.cloudflareTest.ready ?? false; }',
  '@/lib/rev4a-skills': 'export async function ensureRev4aSkill() { globalThis.cloudflareTest.skill++; }',
};
const root = pathToFileURL(path.resolve(import.meta.dirname, '..') + '/').href;
register('data:text/javascript,' + encodeURIComponent(`
  import { existsSync } from 'node:fs';
  import { fileURLToPath, pathToFileURL } from 'node:url';
  const mocks = ${JSON.stringify(mock)};
  export async function resolve(specifier, context, next) {
    if (mocks[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true };
    if (specifier === '@/lib/docker-socket') throw new Error('Tests must not access Docker');
    const base = specifier.startsWith('@/') ? new URL(specifier.slice(2), ${JSON.stringify(root)})
      : specifier.startsWith('.') && context.parentURL?.startsWith('file:') ? new URL(specifier, context.parentURL) : null;
    if (base && !/\\.\\w+$/.test(base.pathname)) {
      for (const ext of ['.ts', '.js']) {
        const filename = fileURLToPath(base) + ext;
        if (existsSync(filename)) return next(pathToFileURL(filename).href, context);
      }
    }
    return next(specifier, context);
  }
  export async function load(url, context, next) {
    if (url.endsWith('.json')) {
      const { readFileSync } = await import('node:fs');
      return { format: 'json', source: readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    }
    return next(url, context);
  }
`), import.meta.url);

const Database = (await import('better-sqlite3')).default;
const c = await import('../lib/credentials/cloudflare.ts');
const oauth = await import('../lib/credentials/cloudflare-oauth.ts');
const { CLOUDFLARE_ENDPOINTS: endpoints, CLOUDFLARE_BASE_SCOPES: baseScopes, cloudflareGrantSummary } =
  await import('../lib/credentials/cloudflare-profile.ts');
const { getProvider } = await import('../lib/credentials/providers.ts');
const { CONFIG_PATCH_ARGV } = await import('../lib/credentials/native.ts');
const vault = await import('../lib/credentials/vault.ts');
const { getAssignment, recordAssignment } = await import('../lib/credentials/assignments.ts');
const { detectCloudflareCredential } = await import('../lib/credentials/detect.ts');
const delivery = await import('../lib/credentials/delivery.ts');
const profiles = await import('../app/api/credentials/route.ts');
const profileRoute = await import('../app/api/credentials/[id]/route.ts');
const { POST: connect } = await import('../app/api/credentials/[id]/cloudflare/connect/route.ts');
const { POST: finish } = await import('../app/api/credentials/[id]/cloudflare/finish/route.ts');
const { POST: disconnect } = await import('../app/api/credentials/[id]/cloudflare/disconnect/route.ts');
const { GET: status } = await import('../app/api/credentials/[id]/cloudflare/status/route.ts');
const { PUT: setAssignments } = await import('../app/api/credentials/[id]/assignments/route.ts');
const { GET: detect } = await import('../app/api/credentials/detect/route.ts');
const { GET: callback } = await import('../app/api/credentials/cloudflare/callback/route.ts');
const { POST: reveal } = await import('../app/api/credentials/[id]/reveal/route.ts');
const proxyRoute = await import('../app/api/provider/mcp/cloudflare/[profileId]/route.ts');
const { proxyCloudflare } = await import('../lib/credentials/cloudflare-proxy.ts');
const { withAgentConfigLock } = await import('../lib/agent-config-lock.ts');
const { CLOUDFLARE_KEY_ERROR, CLOUDFLARE_KEY_PERMISSIONS_ERROR } = await import('../lib/credentials/cloudflare-encryption.ts');

const agent = 'agent_cloudflare';
const loopback = 'http://127.0.0.1:3740';
const issuer = endpoints.issuer;
const code = 'fixture-authorization-code';
const access = 'fixture-access-token';
const refresh = 'fixture-refresh-token';
const rotated = 'fixture-rotated-token';
const readScope = [...baseScopes, 'dns.read', 'workers.metadata_read', 'teams.report', 'teams-connector-cloudflared.monitoring'].join(' ');
const keyPath = process.env.REV4A_CREDENTIALS_DB + '.cloudflare-key';
const pair = (accessToken = access, refreshToken = refresh, expiresIn = 3600) => Response.json({
  access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, token_type: 'bearer', scope: readScope,
});
const req = (method, body, origin = 'http://rev4a.example.test') => new Request(origin + '/api/credentials', {
  method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
});
const params = (id) => ({ params: Promise.resolve({ id }) });
const profile = (label = 'CF test') => vault.createProfile('cloudflare', label, {});
const payload = (id) => vault.getCloudflarePayload(id);
const cb = (authorizeUrl, iss = issuer) => {
  const authorize = new URL(authorizeUrl);
  const url = new URL(authorize.searchParams.get('redirect_uri'));
  url.search = new URLSearchParams({ code, state: authorize.searchParams.get('state'), iss }).toString();
  return url;
};
const mockFetch = (work) => async (url, opts) => {
  assert.ok(Object.values(endpoints).includes(url), 'only fixed Cloudflare endpoints');
  assert.equal(opts.redirect, 'error');
  assert.ok(opts.signal instanceof AbortSignal);
  return work(url, opts);
};
const form = (opts) => Object.fromEntries(opts.body);
const registerClient = (url, opts, clientId = 'client-test') => {
  assert.equal(url, endpoints.register);
  const body = JSON.parse(opts.body);
  assert.deepEqual(body, {
    client_name: 'Rev4a', redirect_uris: body.redirect_uris, grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], token_endpoint_auth_method: 'none',
  });
  assert.equal(body.redirect_uris.length, 1);
  return Response.json({ client_id: clientId });
};

let config;
let rawConfig;
let rawReads;
let calls;
let inputHook;
let readHook;
let upstream;
beforeEach(() => {
  if (fs.existsSync(process.env.REV4A_CREDENTIALS_DB)) {
    const db = new Database(process.env.REV4A_CREDENTIALS_DB);
    try {
      db.exec('DELETE FROM credential_assignments; DELETE FROM credential_secrets; DELETE FROM credential_profiles; DELETE FROM credential_audit_log');
    } finally { db.close(); }
  }
  config = null;
  rawConfig = () => JSON.stringify({ mcp: { servers: { cloudflare: config } } });
  rawReads = 0;
  calls = [];
  inputHook = undefined;
  readHook = undefined;
  upstream = () => { throw new Error('Unexpected upstream request'); };
  globalThis.fetch = mockFetch((...args) => upstream(...args));
  globalThis.cloudflareTest = {
    skill: 0,
    running: true,
    async exec(_container, argv) {
      calls.push({ argv });
      await readHook?.();
      const [runner, flag, script, key] = argv;
      assert.deepEqual([runner, flag, key], ['node', '-e', 'mcp.servers.cloudflare']);
      let output;
      const proc = { argv: ['node', ...argv.slice(3)], stdout: { write: (value) => { output = value; } } };
      const require = (name) => name === 'node:crypto' ? crypto : name === 'node:fs' ? {
        readFileSync(file, encoding) {
          assert.equal(file, '/root/.openclaw/openclaw.json');
          assert.equal(encoding, 'utf8');
          rawReads++;
          return rawConfig();
        },
      } : ({
        spawnSync(_cmd, args) {
          assert.deepEqual(Array.from(args).slice(-4), ['config', 'get', key, '--json']);
          return config ? { status: 0, stdout: JSON.stringify({
            ...config, headers: { Authorization: '__OPENCLAW_REDACTED__' },
          }) } : {
            status: 1, stdout: JSON.stringify({ ok: false, error: {
              type: 'cli_error',
              message: `Config path is valid but unset: ${key}. The runtime default applies until you set an authored value with openclaw config set ${key} <value>.`,
            } }),
          };
        },
      });
      runInNewContext(script, { require, process: proc });
      if (proc.exitCode) throw new Error('Unusable config output');
      assert.ok(!output.includes('Bearer'));
      return Promise.resolve(output);
    },
    async input(_container, argv, input) {
      calls.push({ argv, input });
      assert.deepEqual(argv, CONFIG_PATCH_ARGV);
      assert.ok(argv.every((arg) => !arg.includes('r4cf.')));
      const patch = JSON.parse(input);
      const apply = await inputHook?.(patch);
      if (patch.mcp && apply !== false) config = patch.mcp.servers.cloudflare;
      return '';
    },
  };
});

function seedConnected(id, extras = {}) {
  vault.changeCloudflarePayload(id, (value) => ({
    ...value, state: 'connected', clientId: 'old-client', redirectUri: loopback + '/api/credentials/cloudflare/callback',
    accessToken: access, refreshToken: refresh, expiresAt: Date.now() + 3600000, grantedScope: readScope,
    connectedAt: Date.now(), ...extras,
  }));
}

test('label-only profile, redirects and grant summaries', async () => {
  const provider = getProvider('cloudflare');
  assert.equal(provider.authType, 'oauth-mcp');
  assert.deepEqual(provider.fields, []);
  assert.equal(provider.deliveryMethod, 'Rev4a connects once (OAuth); agents use Cloudflare through Rev4a');
  const cases = [
    ['https://rev4a.example.test', 'https://rev4a.example.test', false],
    ['http://localhost:3740', 'http://localhost:3740', false],
    [loopback, loopback, false],
    ['http://[::1]:3740', 'http://[::1]:3740', false],
    ['http://203.0.113.10:3740', loopback, true],
    ['http://rev4a.example.test', loopback, true],
  ];
  for (const [origin, result, pasteBack] of cases) {
    assert.deepEqual(oauth.cloudflareRedirect(new URL(origin)), { redirectUri: result + '/api/credentials/cloudflare/callback', pasteBack });
  }
  assert.equal(oauth.cloudflareBrowserOrigin(new Request('http://internal/', {
    headers: { host: 'rev4a.example.test', 'x-forwarded-proto': 'https' },
  })).origin, 'https://rev4a.example.test');
  assert.equal(oauth.cloudflareBrowserOrigin(new Request('http://internal/', {
    headers: { origin: 'https://browser.example.test', host: 'internal' },
  })).origin, 'https://browser.example.test');
  assert.equal(cloudflareGrantSummary(baseScopes), 'Minimal (identity only)');
  assert.equal(cloudflareGrantSummary(readScope.split(' ')), 'Read only');
  for (const scope of ['dns.write', 'apps.run', 'cache.purge', 'token.revoke', 'search.index', 'other']) {
    assert.equal(cloudflareGrantSummary([...baseScopes, scope]), 'Can make changes (1 permission)');
  }
  assert.equal(cloudflareGrantSummary([...baseScopes, 'dns.write', 'apps.run']), 'Can make changes (2 permissions)');
  assert.equal((await profiles.POST(req('POST', { providerId: 'cloudflare', label: 'Optional', oauth: {} }))).status, 400);
  const added = await profiles.POST(req('POST', { providerId: 'cloudflare', label: 'Production' }));
  assert.equal(added.status, 201);
  const { id } = await added.json();
  assert.equal(vault.getProfile(id).secretMasked, 'Not connected');
  assert.equal((await profileRoute.PATCH(req('PATCH', { label: 'Production renamed' }), params(id))).status, 200);
});

test('authorization code, issuer, single-use state, encrypted vault and cookie-free HTML callback', async () => {
  const id = profile();
  let registeredRedirect;
  let exchanges = 0;
  upstream = (url, opts) => {
    if (url === endpoints.register) {
      [registeredRedirect] = JSON.parse(opts.body).redirect_uris;
      return registerClient(url, opts);
    }
    exchanges++;
    assert.equal(url, endpoints.token);
    assert.deepEqual(form(opts), {
      grant_type: 'authorization_code', code, redirect_uri: registeredRedirect,
      client_id: 'client-test', code_verifier: verifier, resource: endpoints.mcp,
    });
    return pair();
  };
  const signIn = await connect(req('POST', undefined, 'https://rev4a.example.test'), params(id));
  assert.equal(signIn.status, 200);
  const { authorizeUrl, pasteBack } = await signIn.json();
  assert.equal(pasteBack, false);
  const authorization = new URL(authorizeUrl);
  const { verifier, stateHash } = payload(id).pending;
  const state = authorization.searchParams.get('state');
  assert.equal(Buffer.from(state, 'base64url').length, 32);
  assert.deepEqual(Object.fromEntries(authorization.searchParams), {
    response_type: 'code', client_id: 'client-test', redirect_uri: registeredRedirect, scope: baseScopes.join(' '),
    state, code_challenge: Buffer.from(oauth.cloudflareHash(verifier), 'hex').toString('base64url'),
    code_challenge_method: 'S256', resource: endpoints.mcp,
  });
  assert.equal(authorization.origin + authorization.pathname, endpoints.authorize);
  assert.equal(stateHash, oauth.cloudflareHash(state));
  assert.equal((await status(req('GET'), params(id))).status, 200);
  const wrong = cb(authorizeUrl);
  wrong.searchParams.set('state', 'x'.repeat(43));
  assert.equal((await callback(new Request(wrong))).status, 400);
  assert.equal((await callback(new Request(cb(authorizeUrl, 'https://bad.example.test')))).status, 400);
  globalThis.cloudflareTest.denied = true;
  assert.equal((await status(req('GET'), params(id))).status, 401);
  const [good, reused] = await Promise.all([callback(new Request(cb(authorizeUrl))), callback(new Request(cb(authorizeUrl)))]);
  assert.equal(good.status, 200);
  assert.equal(reused.status, 400);
  assert.equal(exchanges, 1);
  assert.equal(good.headers.get('cache-control'), 'no-store');
  assert.equal(good.headers.get('referrer-policy'), 'no-referrer');
  const successHtml = await good.text();
  assert.match(successHtml, /Cloudflare is connected to Rev4a/);
  const body = successHtml + await reused.text();
  for (const secret of [state, code, verifier, access, refresh]) assert.ok(!body.includes(secret));
  assert.equal(vault.getProfile(id).secretMasked, 'Read only');
  assert.equal(payload(id).pending, undefined);
  assert.equal(payload(id).accessToken, access);
  const stored = vault.getSecret(id);
  assert.equal(typeof stored.cloudflareV1, 'string', 'legacy JSON readers can still parse the envelope');
  assert.ok(!JSON.stringify(stored).includes(refresh));
  assert.equal(fs.statSync(process.env.REV4A_CREDENTIALS_DB + '.cloudflare-key').mode & 0o777, 0o600);
  globalThis.cloudflareTest.denied = false;
  const shown = await profileRoute.GET(req('GET'), params(id));
  const withheld = await reveal(req('POST'), params(id));
  assert.equal(withheld.status, 404);
  const db = new Database(process.env.REV4A_CREDENTIALS_DB, { readonly: true });
  const audit = JSON.stringify(db.prepare('SELECT * FROM credential_audit_log').all());
  db.close();
  const outward = (await shown.text()) + (await withheld.text()) + audit;
  for (const secret of [state, code, verifier, access, refresh]) assert.ok(!outward.includes(secret));
});

test('replacement and expired sign-ins fail, and Reconnect saves before revoking', async () => {
  const id = profile();
  seedConnected(id);
  let registrations = 0;
  const events = [];
  upstream = (url, opts) => {
    if (url === endpoints.register) return registerClient(url, opts, `client-${++registrations}`);
    const args = form(opts);
    if (args.grant_type) {
      events.push('exchange');
      return pair(rotated, 'new-refresh');
    }
    assert.deepEqual(args, { token: refresh, token_type_hint: 'refresh_token', client_id: 'old-client' });
    assert.equal(payload(id).accessToken, rotated);
    assert.equal(payload(id).refreshToken, 'new-refresh');
    events.push('revoke');
    return new Response(null, { status: 200 });
  };
  const begin = () => oauth.beginCloudflareSignIn(id, new URL(loopback));
  const expired = await begin();
  vault.changeCloudflarePayload(id, (value) => ({ ...value, pending: { ...value.pending, expiresAt: Date.now() - 1 } }));
  assert.equal((await callback(new Request(cb(expired.authorizeUrl)))).status, 400);
  const replaced = await begin();
  const current = await begin();
  assert.equal((await callback(new Request(cb(replaced.authorizeUrl)))).status, 400);
  assert.equal((await callback(new Request(cb(current.authorizeUrl)))).status, 200);
  assert.deepEqual(events, ['exchange', 'revoke']);
});

test('paste-back rejects unrelated URLs, oversize, missing parameters and wrong profiles', async () => {
  const id = profile();
  upstream = (url, opts) => url === endpoints.register ? registerClient(url, opts) : pair();
  const { authorizeUrl, pasteBack } = await (await connect(req('POST'), params(id))).json();
  assert.equal(pasteBack, true);
  const url = cb(authorizeUrl).href;
  const noState = new URL(url);
  noState.searchParams.delete('state');
  const noCode = new URL(url);
  noCode.searchParams.delete('code');
  const wrong = [url.replace('127.0.0.1', 'localhost'), url.replace('/callback', '/different'),
    url + 'a'.repeat(4096), noState.href, noCode.href, 'javascript:alert(1)', 'file:///callback', url + '&state=second'];
  for (const candidate of wrong) {
    const response = await finish(req('POST', { url: candidate }), params(id));
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes(candidate));
  }
  assert.equal((await finish(req('POST', { url }), params(profile()))).status, 400);
  assert.equal((await finish(req('POST', { url }), params(id))).status, 200);
  assert.equal((await finish(req('POST', { url }), params(id))).status, 400);
});

test('fresh access is reused and concurrent refresh saves the rotated pair before returning', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal(await oauth.getCloudflareAccessToken(id), access);
  vault.changeCloudflarePayload(id, (value) => ({ ...value, expiresAt: Date.now() + 59_000 }));
  let requests = 0;
  const fetcher = mockFetch((url, opts) => {
    requests++;
    assert.equal(url, endpoints.token);
    assert.deepEqual(form(opts), { grant_type: 'refresh_token', refresh_token: refresh, client_id: 'old-client' });
    return pair(rotated, 'new-refresh');
  });
  const result = await Promise.all(Array.from({ length: 2 }, async () => {
    const token = await oauth.getCloudflareAccessToken(id, { fetcher });
    assert.equal(payload(id).refreshToken, 'new-refresh');
    return token;
  }));
  assert.deepEqual(result, [rotated, rotated]);
  assert.equal(requests, 1);
});

test('429 re-reads rotated tokens, retries once when needed, and invalid_grant wipes them', async () => {
  const id = profile();
  seedConnected(id, { expiresAt: Date.now() });
  let calls = 0;
  const retryResponse = () => Response.json({ error: 'temporarily_unavailable' }, { status: 429 });
  const result = await oauth.getCloudflareAccessToken(id, {
    fetcher: mockFetch(() => { calls++; return retryResponse(); }),
    wait: async () => seedConnected(id, { accessToken: rotated, refreshToken: 'rotated-refresh' }),
  });
  assert.equal(result, rotated);
  assert.equal(calls, 1);
  vault.changeCloudflarePayload(id, (value) => ({ ...value, expiresAt: 0 }));
  calls = 0;
  await assert.rejects(oauth.getCloudflareAccessToken(id, {
    fetcher: mockFetch(() => ++calls === 1 ? retryResponse() :
      Response.json({ error: 'invalid_grant', error_description: access }, { status: 400 })),
    wait: async () => {},
  }), { message: oauth.CLOUDFLARE_NOT_CONNECTED });
  assert.equal(calls, 2);
  assert.equal(payload(id).state, 'needs-reconnect');
  assert.equal(payload(id).accessToken, undefined);
  assert.equal(payload(id).refreshToken, undefined);
});

const agentSecret = Buffer.alloc(32, 7).toString('base64url');
const bearer = (agentId = agent, secret = agentSecret) => `Bearer r4cf.${agentId}.${secret}`;
const proxyRequest = (id, method = 'POST', auth = bearer(), extra = {}) => new Request(c.cloudflareProxyUrl(id), {
  method, headers: { ...(auth ? { authorization: auth } : {}), ...extra.headers },
  ...(extra.body ? { body: extra.body, duplex: 'half' } : {}),
  ...(extra.signal ? { signal: extra.signal } : {}),
});
function seedProxy(id) {
  seedConnected(id, { agents: { [agent]: oauth.cloudflareHash(agentSecret) } });
  recordAssignment(id, agent, { enabled: true, ok: true });
}

test('proxy rejects missing, invalid, other-agent, pending, disabled and disconnected credentials', async () => {
  const id = profile();
  seedProxy(id);
  recordAssignment(id, 'another-agent', { enabled: true, ok: true });
  for (const auth of ['', 'Bearer arbitrary', bearer(agent, 'a'.repeat(43)), bearer('another-agent'), bearer('unknown')]) {
    const response = await proxyRoute.POST(proxyRequest(id, 'POST', auth), { params: Promise.resolve({ profileId: id }) });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).jsonrpc, '2.0');
    assert.equal(response.headers.get('www-authenticate'), null);
  }
  recordAssignment(id, agent, { enabled: true, pendingRemoval: true, ok: false });
  assert.equal((await proxyCloudflare(proxyRequest(id), id)).status, 403);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', bearer(agent, 'a'.repeat(43))), id)).status, 401);
  recordAssignment(id, agent, { enabled: false, ok: true });
  assert.equal((await proxyCloudflare(proxyRequest(id), id)).status, 403);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', bearer(agent, 'a'.repeat(43))), id)).status, 401);
  recordAssignment(id, agent, { enabled: true, ok: true });
  vault.changeCloudflarePayload(id, (value) => ({ ...value, state: 'not-connected' }));
  assert.equal((await proxyCloudflare(proxyRequest(id), id)).status, 409);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', bearer(agent, 'a'.repeat(43))), id)).status, 401);
});

test('proxy forwards allowed headers and body on one 401 retry, passes through 403', async () => {
  const id = profile();
  seedProxy(id);
  const allowed = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': 'session',
    'mcp-protocol-version': 'fixture-version', 'last-event-id': 'event',
  };
  const req = proxyRequest(id, 'POST', bearer(), {
    headers: { ...allowed, cookie: 'private', host: 'localhost', 'x-test': 'private' },
    body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
  });
  const attempts = [];
  const response = await proxyCloudflare(req, id, mockFetch((url, opts) => {
    if (url === endpoints.token) {
      assert.deepEqual(form(opts), { grant_type: 'refresh_token', refresh_token: refresh, client_id: 'old-client' });
      return pair(rotated, 'next-refresh');
    }
    assert.equal(url, endpoints.mcp);
    const token = attempts.length === 0 ? access : rotated;
    assert.deepEqual(Object.fromEntries(opts.headers), { ...allowed, authorization: `Bearer ${token}` });
    attempts.push(Buffer.from(opts.body).toString());
    return new Response(attempts.length === 1 ? null : 'scope refused', {
      status: attempts.length === 1 ? 401 : 403,
      headers: { 'content-type': 'text/plain', 'mcp-session-id': 'upstream-session', 'mcp-protocol-version': 'upstream-version',
        'cache-control': 'no-cache', 'www-authenticate': 'upstream', 'set-cookie': 'private', 'x-extra': 'private' },
    });
  }));
  assert.deepEqual(attempts, Array(2).fill('{"jsonrpc":"2.0","id":1,"method":"initialize"}'));
  assert.equal(response.status, 403);
  assert.equal(await response.text(), 'scope refused');
  assert.equal(proxyRequests().has(id), false);
  assert.deepEqual(Object.fromEntries(response.headers), {
    'content-type': 'text/plain', 'mcp-session-id': 'upstream-session', 'mcp-protocol-version': 'upstream-version', 'cache-control': 'no-cache',
  });
});

test('second upstream 401 becomes a 409 and retains the grant for revocation', async () => {
  const id = profile();
  seedProxy(id);
  let requests = 0;
  const response = await proxyCloudflare(proxyRequest(id), id, mockFetch((url) => {
    requests++;
    return url === endpoints.token ? pair(rotated, 'next-refresh') :
      new Response(access, { status: 401, headers: { 'www-authenticate': access } });
  }));
  assert.equal(requests, 3);
  assert.equal(response.status, 409);
  assert.equal(response.headers.get('www-authenticate'), null);
  assert.ok(!(await response.text()).includes(access));
  assert.equal(payload(id).state, 'needs-reconnect');
  assert.equal(payload(id).accessToken, undefined);
  assert.equal(payload(id).refreshToken, 'next-refresh');
});

test('proxy caps streamed uploads, streams SSE promptly and propagates aborts', async () => {
  const id = profile();
  seedProxy(id);
  const streamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  assert.equal((await proxyCloudflare(proxyRequest(id, 'POST', bearer(), { body: streamBody }), id)).status, 413);
  const client = new AbortController();
  const dispatcherKey = Symbol.for('undici.globalDispatcher.1');
  const nativeDispatcher = globalThis[dispatcherKey];
  let downstream;
  let upstreamSignal;
  const reply = await proxyCloudflare(proxyRequest(id, 'GET', bearer(), { signal: client.signal }), id, mockFetch((_, opts) => {
    upstreamSignal = opts.signal;
    assert.equal(opts.method, 'GET');
    try {
      globalThis[dispatcherKey] = {
        dispatch(options) {
          assert.equal(options.bodyTimeout, 0, 'SSE must not inherit the Node fetch body idle timeout');
          assert.equal(options.headersTimeout, 15000);
          return true;
        },
      };
      assert.equal(opts.dispatcher.dispatch({}, {}), true);
    } finally { globalThis[dispatcherKey] = nativeDispatcher; }
    return new Response(new ReadableStream({
      start(controller) {
        downstream = controller;
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }));
  const reader = reply.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  downstream.enqueue(new TextEncoder().encode('data: second\n\n'));
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: second\n\n');
  client.abort();
  assert.equal(upstreamSignal.aborted, true);
  await reader.cancel();
  upstream = (url, opts) => {
    assert.equal(url, endpoints.mcp);
    assert.equal(opts.method, 'DELETE');
    return new Response(null, { status: 204 });
  };
  assert.equal((await proxyRoute.DELETE(proxyRequest(id, 'DELETE'), { params: Promise.resolve({ profileId: id }) })).status, 204);
});

test('plain agent switch requires a grant, respects ownership and cuts proxy access before cleanup', async () => {
  const id = profile();
  assert.equal((await delivery.enableAssignment(id, agent)).error, 'Connect this Cloudflare profile first.');
  assert.equal(calls.length, 0);
  seedConnected(id);
  config = { url: endpoints.mcp, headers: { Authorization: 'Bearer foreign-header' } };
  assert.equal((await delivery.enableAssignment(id, agent)).error, c.CLOUDFLARE_CHANGED_NOTICE);
  assert.equal(calls.filter((call) => call.input).length, 0);
  config = null;
  const sibling = profile();
  seedConnected(sibling);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  assert.equal((await delivery.enableAssignment(sibling, agent)).error, 'Switch off the other Cloudflare profile on this agent first.');
  assert.equal(config.url, c.cloudflareProxyUrl(id));
  assert.equal(config.transport, 'streamable-http');
  const raw = config.headers.Authorization.split('.').at(-1);
  assert.equal(Buffer.from(raw, 'base64url').length, 32);
  assert.equal(payload(id).agents[agent], oauth.cloudflareHash(raw));
  assert.ok(!JSON.stringify(payload(id)).includes(raw));
  assert.ok(calls.every(({ argv }) => !JSON.stringify(argv).includes(raw)));
  assert.equal((await delivery.detectCloudflareForAgent(agent)).url, c.cloudflareProxyUrl(id));
  assert.equal(detectCloudflareCredential(await delivery.detectCloudflareForAgent(agent), [sibling, id]).profileId, id);
  const previous = config.headers.Authorization;
  inputHook = (patch) => {
    if (patch.mcp) {
      assert.equal(payload(id).agents[agent], undefined);
      assert.equal(getAssignment(id, agent).enabled, false);
    }
  };
  assert.equal((await delivery.disableAssignment(id, agent)).status, 'ok');
  assert.equal(config, null);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', previous), id)).status, 401);
  assert.equal((await delivery.enableAssignment(id, agent, 'env', { onlyIfEnabled: true })).skipped, true);
});

test('disconnect and delete revoke, wipe on failure and finish with sanitized output and audit', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const storedHeader = config.headers.Authorization;
  upstream = (url, opts) => {
    assert.equal(url, endpoints.revoke);
    assert.deepEqual(form(opts), { token: refresh, token_type_hint: 'refresh_token', client_id: 'old-client' });
    return new Response(null, { status: 200 });
  };
  assert.deepEqual(await (await disconnect(req('POST'), params(id))).json(), { ok: true });
  assert.equal(getAssignment(id, agent).enabled, false);
  assert.equal(getAssignment(id, agent).pendingRemoval, false);
  assert.deepEqual(payload(id).agents, {});
  assert.equal(payload(id).accessToken, undefined);
  assert.equal(payload(id).refreshToken, undefined);
  assert.equal(config, null);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', storedHeader), id)).status, 401);
  seedConnected(id);
  let revokeAttempts = 0;
  upstream = () => {
    revokeAttempts++;
    throw new Error(`${code} ${refresh} ${access} ${storedHeader}`);
  };
  const failed = await (await disconnect(req('POST'), params(id))).json();
  assert.equal(failed.warning, oauth.CLOUDFLARE_REVOKE_WARNING);
  assert.equal(failed.warning, 'Rev4a could not reach Cloudflare to revoke its access. Revoke "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications in Cloudflare.');
  assert.equal(payload(id).refreshToken, undefined);
  seedConnected(id);
  const deleted = await profileRoute.DELETE(req('DELETE'), params(id));
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, warning: oauth.CLOUDFLARE_REVOKE_WARNING });
  assert.equal(revokeAttempts, 2);
  assert.equal(vault.getProfile(id), null);
  assert.equal(payload(id), null);
  assert.equal(getAssignment(id, agent), null);
  assert.equal(config, null);

  const db = new Database(process.env.REV4A_CREDENTIALS_DB, { readonly: true });
  try {
    const audit = JSON.stringify(db.prepare('SELECT * FROM credential_audit_log').all());
    for (const secret of [code, refresh, access, storedHeader, agentSecret, rotated]) assert.ok(!audit.includes(secret));
  } finally { db.close(); }
});

test('CLI diagnostic failures are fixed text and intent-only cleanup preserves a replacement', async () => {
  const id = profile();
  seedConnected(id);
  inputHook = (patch) => {
    if (patch.mcp) throw new Error(patch.mcp.servers.cloudflare.headers.Authorization);
  };
  const failed = await delivery.enableAssignment(id, agent);
  assert.equal(failed.status, 'error');
  assert.doesNotMatch(failed.error, /Bearer|r4cf\./);
  assert.doesNotMatch(getAssignment(id, agent).lastError, /Bearer|r4cf\./);
  assert.equal(payload(id).agents[agent], undefined);
  config = { url: 'https://foreign.example.test', headers: { Authorization: 'Bearer foreign' } };
  inputHook = undefined;
  const removal = await delivery.disableAssignment(id, agent, { intentOnly: true });
  assert.equal(removal.keptOther, true);
  assert.equal(config.url, 'https://foreign.example.test');
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail('Timed out waiting for the local fixture');
}
const proxyRequests = () => globalThis[Symbol.for('rev4a.cloudflareProxyRequests')];
const getProxy = (id, auth) => proxyCloudflare(proxyRequest(id, 'GET', auth), id);

async function openStream(id, auth = bearer()) {
  let signal;
  let cancelled = false;
  const response = await proxyCloudflare(proxyRequest(id, 'GET', auth), id, mockFetch((url, opts) => {
    assert.equal(url, endpoints.mcp);
    signal = opts.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: fixture\n\n')); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }));
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: fixture\n\n');
  return {
    reader, signal,
    async assertCut() {
      assert.equal(signal.aborted, true);
      assert.equal(cancelled, true);
      assert.equal((await reader.read()).done, true);
    },
  };
}

test('switch-off cuts just that agent before waiting for an unrelated config writer', async () => {
  const id = profile();
  seedProxy(id);
  const sibling = 'another-agent';
  recordAssignment(id, sibling, { enabled: true, ok: true });
  oauth.setCloudflareAssignmentHash(id, sibling, agentSecret);
  config = { url: c.cloudflareProxyUrl(id) };
  const streams = await Promise.all([openStream(id), openStream(id), openStream(id, bearer(sibling))]);
  let release;
  const writer = withAgentConfigLock(agent, () => new Promise((resolve) => { release = resolve; }));
  await flush();
  const off = delivery.disableAssignment(id, agent);
  try {
    await waitFor(() => getAssignment(id, agent).pendingRemoval);
    assert.equal(payload(id).agents[agent], undefined);
    assert.deepEqual([getAssignment(id, agent).enabled, getAssignment(id, agent).pendingRemoval], [false, true]);
    assert.equal((await getProxy(id)).status, 401);
    assert.equal(calls.length, 0);
    await streams[0].assertCut();
    await streams[1].assertCut();
    assert.equal(streams[2].signal.aborted, false);
    await streams[2].reader.cancel();
    assert.equal(streams[2].signal.aborted, true);
    assert.equal(proxyRequests().has(id), false);
  } finally { release(); await writer; await off; }
  assert.equal(config, null);
});

test('both reconnect failure paths cut open streams for every agent of the profile', async () => {
  for (const reason of ['invalid_grant', 'mcp-401']) {
    const id = profile(reason);
    seedProxy(id);
    const stream = await openStream(id);
    if (reason === 'invalid_grant') {
      vault.changeCloudflarePayload(id, (value) => ({ ...value, expiresAt: 0 }));
      await assert.rejects(oauth.getCloudflareAccessToken(id, {
        fetcher: mockFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 })),
      }), { status: 409 });
    } else {
      upstream = (url) => url === endpoints.token ? pair(rotated, 'next-refresh') : new Response(null, { status: 401 });
      assert.equal((await getProxy(id)).status, 409);
    }
    await stream.assertCut();
    assert.equal(proxyRequests().has(id), false);
    assert.equal(payload(id).state, 'needs-reconnect');
  }
});

test('proxy checks the private peer, client key and Host when server.js supplies a peer', async () => {
  const id = profile();
  seedProxy(id);
  let forwards = 0;
  upstream = () => { forwards++; return new Response(null, { status: 204 }); };
  const agentHost = 'host.docker.internal:3740';
  const refused = [
    { 'x-rev4a-socket-peer': '203.0.113.7', 'x-rev4a-client-ip': '203.0.113.7', host: agentHost },
    { 'x-rev4a-socket-peer': '127.0.0.1', 'x-rev4a-client-ip': '203.0.113.7', host: agentHost },
    { 'x-rev4a-socket-peer': '127.0.0.1', 'x-rev4a-client-ip': '127.0.0.1', host: 'rev4a.example.com' },
    { 'x-rev4a-socket-peer': 'unknown', 'x-rev4a-client-ip': 'unknown', host: agentHost },
  ];
  for (const headers of refused) {
    const response = await proxyCloudflare(proxyRequest(id, 'GET', bearer(), { headers }), id);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.message, 'This endpoint is only for Rev4a agents.');
  }
  assert.equal(forwards, 0);
  const accepted = [
    { 'x-rev4a-socket-peer': '172.18.0.2', 'x-rev4a-client-ip': '172.18.0.2', host: agentHost },
    { 'x-rev4a-socket-peer': '192.168.1.25', 'x-rev4a-client-ip': '192.168.1.25', host: agentHost },
    { 'x-rev4a-socket-peer': '::1', 'x-rev4a-client-ip': '::/64', host: 'HOST.docker.internal' },
    {},
  ];
  for (const headers of accepted) {
    const direct = await proxyCloudflare(proxyRequest(id, 'GET', bearer(), { headers }), id);
    assert.equal(direct.status, 204);
  }
  assert.equal(forwards, 4);
  assert.equal((await proxyCloudflare(proxyRequest(id, 'GET', null, { headers: accepted[1] }), id)).status, 401);
  assert.equal(proxyRequests().has(id), false);
});

test('Delete and Disconnect cut every stream before revocation completes and defer unavailable agents', { timeout: 5000 }, async () => {
  for (const [action, unavailable] of [[profileRoute.DELETE, 'stopped'], [profileRoute.DELETE, 'queue'], [disconnect, 'busy'], [disconnect, 'unreachable']]) {
    const id = profile();
    seedProxy(id);
    const sibling = 'another-agent';
    recordAssignment(id, sibling, { enabled: true, ok: true });
    oauth.setCloudflareAssignmentHash(id, sibling, agentSecret);
    config = { url: c.cloudflareProxyUrl(id) };
    const streams = await Promise.all([openStream(id), openStream(id, bearer(sibling))]);
    globalThis.cloudflareTest.running = unavailable !== 'stopped';
    globalThis.cloudflareTest.unreachable = unavailable === 'unreachable';
    globalThis.cloudflareTest.busy = unavailable === 'busy' ? 'An update of this agent is running' : null;
    let unlock;
    const owner = unavailable === 'queue' ? withAgentConfigLock(agent, () => new Promise((resolve) => { unlock = resolve; })) : null;
    let finishRevoke;
    upstream = () => new Promise((resolve) => { finishRevoke = resolve; });
    const mutation = action(req(action === disconnect ? 'POST' : 'DELETE'), params(id));
    try {
      await waitFor(() => typeof finishRevoke === 'function');
      assert.equal(payload(id).accessToken, undefined);
      assert.deepEqual(payload(id).agents, {});
      assert.equal(getAssignment(id, agent).pendingRemoval, true);
      assert.equal((await getProxy(id)).status, 401);
      for (const stream of streams) await stream.assertCut();
      assert.equal(proxyRequests().has(id), false);
      finishRevoke(new Response(null));
      const response = await mutation;
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        ok: true, warning: 'Rev4a has cut agent access to Cloudflare. It removes the config from agent_cloudflare, another-agent when they are running.',
      });
      assert.equal(vault.getProfile(id).oauth.state, 'not-connected');
      assert.equal(getAssignment(id, agent).enabled, false);
      assert.equal(getAssignment(id, agent).pendingRemoval, true);
      assert.ok(config);
    } finally { unlock?.(); await owner; }
    globalThis.cloudflareTest.ready = true;
    await delivery.reapplyWhenReady(agent);
    assert.equal(config, null);
    assert.equal(getAssignment(id, agent).pendingRemoval, false);
    await delivery.reapplyWhenReady(sibling);
    assert.equal(getAssignment(id, sibling).pendingRemoval, false);
    assert.deepEqual(await (await profileRoute.DELETE(req('DELETE'), params(id))).json(), { ok: true });
    assert.equal(vault.getProfile(id), null);
  }
});

test('an unreachable agent can be switched off through the assignment route', async () => {
  const id = profile();
  seedProxy(id);
  globalThis.cloudflareTest.unreachable = true;
  inputHook = () => { throw new Error('Agent unreachable'); };
  config = { url: c.cloudflareProxyUrl(id) };
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    const response = await setAssignments(req('PUT', { agent, enabled: false }), params(id));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).refreshFailed, true);
  } finally { console.warn = warn; }
  assert.equal(warnings.length, 1);
  assert.equal(getAssignment(id, agent).enabled, false);
  assert.equal(getAssignment(id, agent).pendingRemoval, true);
  assert.equal((await getProxy(id)).status, 401);
});

test('assignment PUT validates rows and can skip the fleet read after a write', async () => {
  const id = profile();
  seedProxy(id);
  config = { url: c.cloudflareProxyUrl(id) };
  for (const rows of ['false', null, 0, {}]) {
    const invalid = await setAssignments(req('PUT', { agent, enabled: false, rows }), params(id));
    assert.equal(invalid.status, 400);
    assert.equal(getAssignment(id, agent).enabled, true);
  }
  globalThis.cloudflareTest.unreachable = true;
  const lean = await setAssignments(req('PUT', { assignments: [{ agent, enabled: false }], rows: false }), params(id));
  assert.equal(lean.status, 200);
  assert.equal(lean.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(Object.keys(await lean.json()), ['results']);
  assert.equal(getAssignment(id, agent).enabled, false);
  globalThis.cloudflareTest.unreachable = false;
  for (const flags of [{}, { rows: true }]) {
    const full = await setAssignments(req('PUT', { agent, enabled: false, ...flags }), params(id));
    assert.equal(full.status, 200);
    assert.deepEqual(Object.keys(await full.json()), ['results', 'agents']);
  }
});

test('missing or corrupt vault key gives safe reads and still allows switch-off and Delete', async () => {
  const id = profile();
  const second = profile();
  seedProxy(id);
  seedProxy(second);
  const original = fs.readFileSync(keyPath);
  config = { url: c.cloudflareProxyUrl(id) };
  const stream = await openStream(id);
  fs.unlinkSync(keyPath);
  const rejected = await profiles.POST(req('POST', { providerId: 'cloudflare', label: 'No replacement key' }));
  assert.equal(rejected.status, 500);
  assert.deepEqual(await rejected.json(), { error: CLOUDFLARE_KEY_ERROR });
  assert.equal(fs.existsSync(keyPath), false);
  const result = await status(req('GET'), params(id));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    state: 'needs-reconnect', summary: 'Reconnect needed', scopes: [], pending: false, message: CLOUDFLARE_KEY_ERROR,
  });
  await stream.assertCut();
  const list = await profiles.GET(req('GET'));
  assert.equal(list.status, 200);
  assert.ok((await list.json()).profiles.every((p) => p.oauth.message === CLOUDFLARE_KEY_ERROR));
  const detected = await detect(req('GET'));
  assert.equal(detected.status, 200);
  const [reported] = (await detected.json()).agents;
  assert.ok(reported.credentials.find((entry) => entry.providerId === 'cloudflare').profileIds.includes(id));
  assert.deepEqual(reported.matchedProfiles, [{ profileId: id, providerId: 'cloudflare', label: 'CF test' }]);
  assert.equal((await getProxy(id)).status, 401);
  const off = await delivery.disableAssignment(id, agent);
  assert.equal(off.status, 'ok');
  assert.equal(off.warning, oauth.CLOUDFLARE_REVOKE_WARNING);
  assert.equal(config, null);
  fs.writeFileSync(keyPath, original, { flag: 'wx', mode: 0o600 });
  assert.equal(payload(id).agents[agent], undefined);
  assert.equal((await getProxy(id)).status, 401);
  fs.writeFileSync(keyPath, Buffer.alloc(32, 99));
  assert.equal((await (await status(req('GET'), params(second))).json()).message, CLOUDFLARE_KEY_ERROR);
  config = { url: c.cloudflareProxyUrl(second) };
  const deleted = await profileRoute.DELETE(req('DELETE'), params(second));
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, warning: oauth.CLOUDFLARE_REVOKE_WARNING });
  assert.equal(config, null);
  assert.equal(vault.getProfile(second), null);
  assert.equal(getAssignment(second, agent), null);
  fs.writeFileSync(keyPath, original);
});

test('key creation falls back to exclusive creation when links are unsupported', () => {
  const original = fs.readFileSync(keyPath);
  const nativeLink = fs.linkSync;
  const nativeWrite = fs.writeFileSync;
  try {
    for (const code of ['EPERM', 'ENOTSUP', 'EXDEV']) {
      const flags = [];
      fs.unlinkSync(keyPath);
      fs.linkSync = () => { throw Object.assign(new Error('Hard links unavailable'), { code }); };
      fs.writeFileSync = (filename, ...args) => {
        if (filename === keyPath) flags.push(args[1]?.flag);
        return nativeWrite(filename, ...args);
      };
      syncBuiltinESMExports();
      const id = profile();
      assert.deepEqual(flags, ['wx']);
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
      assert.equal(payload(id).state, 'not-connected');
      vault.deleteProfile(id);
    }
  } finally {
    fs.linkSync = nativeLink;
    fs.writeFileSync = nativeWrite;
    syncBuiltinESMExports();
    fs.writeFileSync(keyPath, original, { mode: 0o600 });
  }
});

test('re-apply replaces a restored stale bearer using stdin and never enables a switched-off assignment', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const restored = config;
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const current = config.headers.Authorization;
  config = restored;
  assert.equal((await getProxy(id, config.headers.Authorization)).status, 401);
  globalThis.cloudflareTest.ready = true;
  await delivery.reapplyWhenReady(agent);
  const replacement = config.headers.Authorization;
  assert.notEqual(replacement, current);
  assert.notEqual(replacement, restored.headers.Authorization);
  assert.equal(payload(id).agents[agent], oauth.cloudflareHash(replacement.split('.').at(-1)));
  assert.ok(calls.every(({ argv }) => !JSON.stringify(argv).includes('r4cf.')));
  upstream = () => new Response(null, { status: 204 });
  assert.equal((await getProxy(id, replacement)).status, 204);
  await delivery.disableAssignment(id, agent);
  await delivery.reapplyWhenReady(agent);
  assert.equal(config, null);
});

test('token lifetime is clamped and a failed refresh save is retried once', async () => {
  for (const failures of [1, 2]) {
    const id = profile();
    seedProxy(id);
    const stream = await openStream(id);
    vault.changeCloudflarePayload(id, (value) => ({ ...value, expiresAt: 0 }));
    let writes = 0;
    let revocations = 0;
    const prepare = Database.prototype.prepare;
    const fetcher = mockFetch((_url, opts) => {
      const args = form(opts);
      if (args.grant_type) return pair(rotated, 'next-refresh', Number.MAX_VALUE);
      assert.deepEqual(args, { token: 'next-refresh', token_type_hint: 'refresh_token', client_id: 'old-client' });
      revocations++;
      return new Response(null);
    });
    Database.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (sql === 'UPDATE credential_secrets SET payload = ? WHERE profile_id = ?' && ++writes <= failures) {
        return { run() { throw new Error('Fixture write failure'); } };
      }
      return statement;
    };
    try {
      const before = Date.now();
      if (failures === 1) {
        assert.equal(await oauth.getCloudflareAccessToken(id, { fetcher }), rotated);
        assert.equal(writes, 2);
        assert.equal(revocations, 0);
        const expiresAt = payload(id).expiresAt;
        assert.ok(expiresAt >= before + 86400000 && expiresAt <= Date.now() + 86400000);
        await stream.reader.cancel();
      } else {
        await assert.rejects(oauth.getCloudflareAccessToken(id, { fetcher }), { status: 409 });
        assert.equal(writes, 4, 'two save attempts, one state update and confirmation');
        assert.equal(revocations, 1);
        assert.equal(payload(id).state, 'needs-reconnect');
        assert.equal(payload(id).refreshToken, undefined);
        await stream.assertCut();
      }
    } finally { Database.prototype.prepare = prepare; }
  }
});

test('re-apply keeps a bearer that still matches its hash and writes nothing', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const header = config.headers.Authorization;
  calls = [];
  globalThis.cloudflareTest.ready = true;
  await delivery.reapplyWhenReady(agent);
  await delivery.reapplyWhenReady(agent);
  assert.equal(config.headers.Authorization, header);
  assert.equal(payload(id).agents[agent], oauth.cloudflareHash(header.split('.').at(-1)));
  assert.ok(calls.every(({ input }) => !input?.includes('"mcp"')));
  assert.equal(getAssignment(id, agent).enabled, true);
  upstream = () => new Response(null, { status: 204 });
  assert.equal((await getProxy(id, header)).status, 204);
});

test('Disconnect closes the profile to the proxy before waiting for its lock', async () => {
  const id = profile();
  seedProxy(id);
  let release;
  const held = oauth.withCloudflareProfileLock(id, () => new Promise((resolve) => { release = resolve; }));
  upstream = (url) => url === endpoints.revoke ? new Response(null) : new Response(null, { status: 204 });
  const pending = disconnect(req('POST'), params(id));
  await flush();
  assert.equal((await getProxy(id)).status, 409);
  release();
  await held;
  assert.equal((await pending).status, 200);
});

test('a second Delete still reports a revocation that failed on the first', async () => {
  const id = profile();
  seedConnected(id);
  recordAssignment(id, agent, { enabled: true, ok: true });
  globalThis.cloudflareTest.running = false;
  upstream = () => new Response(null, { status: 503 });
  const first = await (await profileRoute.DELETE(req('DELETE'), params(id))).json();
  assert.ok(first.warning.includes(oauth.CLOUDFLARE_REVOKE_WARNING));
  assert.ok(vault.getProfile(id));
  globalThis.cloudflareTest.running = true;
  await delivery.reapplyAssignments(agent).catch(() => undefined);
  await delivery.disableAssignment(id, agent).catch(() => undefined);
  const second = await (await profileRoute.DELETE(req('DELETE'), params(id))).json();
  assert.ok(second.warning?.includes(oauth.CLOUDFLARE_REVOKE_WARNING), JSON.stringify(second));
});

test('a damaged key is set aside when no Cloudflare row needs it', async () => {
  const id = profile();
  seedConnected(id);
  await profileRoute.DELETE(req('DELETE'), params(id));
  fs.writeFileSync(keyPath, Buffer.alloc(7));
  const created = profile('after damage');
  assert.ok(created);
  assert.equal(fs.readFileSync(keyPath).length, 32);
  const kept = fs.readdirSync(path.dirname(keyPath)).filter((name) => name.startsWith(path.basename(keyPath) + '.invalid-'));
  assert.equal(kept.length, 1);
  for (const name of kept) fs.rmSync(path.join(path.dirname(keyPath), name));
});

test('Cancel clears an open sign-in and keeps a saved grant', async () => {
  const { POST: cancel } = await import('../app/api/credentials/[id]/cloudflare/cancel/route.ts');
  const id = profile();
  seedConnected(id);
  upstream = registerClient;
  const started = await (await connect(req('POST'), params(id))).json();
  assert.equal(payload(id).pending !== undefined, true);
  const body = await (await cancel(req('POST', { attempt: started.attempt }), params(id))).json();
  assert.equal(body.pending, false);
  assert.equal(body.state, 'connected');
  assert.equal(body.connectedAt, payload(id).connectedAt);
  assert.equal(payload(id).pending, undefined);
  assert.equal(payload(id).refreshToken, refresh);
  const reply = await callback(new Request(cb(started.authorizeUrl)));
  assert.equal(reply.status, 400);
});

test('the effective URL survives header redaction, but malformed or included config cannot prove the bearer hash', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const exec = { run: (_argv, _env, _opts) => globalThis.cloudflareTest.exec(agent, _argv) };
  const expected = payload(id).agents[agent];
  const known = await c.readCloudflareServer(exec);
  assert.equal(known.bearerAgentId, agent);
  assert.equal(known.bearerHash === expected, true);
  const reads = rawReads;
  assert.equal((await delivery.detectCloudflareForAgent(agent)).url, c.cloudflareProxyUrl(id));
  assert.equal(rawReads, reads, 'detection reads the effective URL only');
  for (const raw of ['{ // JSON5\n}', '{"mcp":{"$include":"mcp.json"}}']) {
    rawConfig = () => raw;
    const unknown = await c.readCloudflareServer(exec);
    assert.equal(unknown.url, known.url);
    assert.equal(unknown.bearerHash, null);
  }
  rawConfig = () => JSON.stringify({ mcp: { $include: 'mcp.json' } });
  const old = config;
  inputHook = (patch) => {
    if (patch.mcp?.servers.cloudflare) {
      assert.equal(payload(id).agents[agent] === expected, true);
      rawConfig = () => JSON.stringify({ mcp: { servers: { cloudflare: config } } });
    }
  };
  await delivery.reapplyAssignments(agent);
  assert.notEqual(config, old, 'an unknown digest triggers a replacement');
  assert.equal(getAssignment(id, agent).lastError, null);
});

test('reapply replaces a matching digest with the wrong agent ID, and verifies the patched bearer and transport', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const expected = payload(id).agents[agent];
  config.headers.Authorization = config.headers.Authorization.replace(agent, 'another-agent');
  inputHook = (patch) => {
    if (patch.mcp?.servers.cloudflare) return false;
  };
  await delivery.reapplyAssignments(agent);
  assert.equal(payload(id).agents[agent] === expected, true);
  assert.match(getAssignment(id, agent).lastError, /Could not switch on/);
  inputHook = (patch) => {
    if (patch.mcp?.servers.cloudflare) patch.mcp.servers.cloudflare.transport = 'sse';
  };
  await delivery.reapplyAssignments(agent);
  assert.equal(payload(id).agents[agent] === expected, true);
  assert.match(getAssignment(id, agent).lastError, /Could not switch on/);
  inputHook = undefined;
  await delivery.reapplyAssignments(agent);
  assert.equal(payload(id).agents[agent] !== expected, true);
  assert.equal(getAssignment(id, agent).lastError, null);
});

test('reapply recognizes the former port and keeps the old digest until a verified write to the new port', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const originalPort = process.env.PORT;
  const oldUrl = config.url;
  const previous = payload(id).agents[agent];
  process.env.PORT = originalPort === '8740' ? '9740' : '8740';
  try {
    assert.equal(detectCloudflareCredential({ exists: true, url: oldUrl }, [id]).profileId, id);
    inputHook = (patch) => {
      if (!patch.mcp) return;
      assert.equal(payload(id).agents[agent] === previous, true);
      assert.equal(patch.mcp.servers.cloudflare.url, c.cloudflareProxyUrl(id));
      throw new Error('Fixture write failure');
    };
    await delivery.reapplyAssignments(agent);
    assert.equal(config.url, oldUrl);
    assert.equal(payload(id).agents[agent] === previous, true);
    assert.match(getAssignment(id, agent).lastError, /Could not switch on/);
    inputHook = (patch) => {
      if (patch.mcp) assert.equal(payload(id).agents[agent] === previous, true);
    };
    await delivery.reapplyAssignments(agent);
    assert.match(config.url, new RegExp(':' + process.env.PORT + '/api/'));
    assert.equal(payload(id).agents[agent] !== previous, true);
    assert.equal(getAssignment(id, agent).lastError, null);
  } finally {
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;
  }
});

test('switch-off wins while reapply is matching, replacing or enabling the skill for a new bearer', async () => {
  for (const stage of ['matching', 'patch', 'new-switch']) {
    const id = profile(stage);
    seedConnected(id);
    inputHook = undefined;
    config = null;
    globalThis.cloudflareTest.running = true;
    if (stage !== 'new-switch') assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
    if (stage === 'patch') config = null;
    let release;
    inputHook = (patch) => {
      if (stage === 'patch' ? patch.mcp?.servers.cloudflare : patch.skills?.entries['rev4a-cloudflare']?.enabled) {
        return new Promise((resolve) => { release = resolve; });
      }
    };
    const deliveryInFlight = stage === 'new-switch' ? delivery.enableAssignment(id, agent) : delivery.reapplyAssignments(agent);
    let off;
    try {
      await waitFor(() => release);
      globalThis.cloudflareTest.running = false;
      off = delivery.disableAssignment(id, agent);
      await waitFor(() => getAssignment(id, agent)?.pendingRemoval);
    } finally { release?.(); }
    const result = await deliveryInFlight;
    if (stage === 'new-switch') assert.equal(result.skipped, true);
    assert.equal((await off).status, 'error');
    const assignment = getAssignment(id, agent);
    assert.deepEqual([assignment.enabled, assignment.pendingRemoval, payload(id).agents[agent]], [false, true, undefined]);
    assert.match(assignment.lastError, /Not running/);
    globalThis.cloudflareTest.running = true;
    await delivery.reapplyAssignments(agent);
    assert.equal(config, null);
  }
});

test('switch-off also supersedes a first switch-on before it reserves an assignment', async () => {
  const id = profile();
  seedConnected(id);
  let release;
  readHook = () => new Promise((resolve) => { release = resolve; });
  const deliveryInFlight = delivery.enableAssignment(id, agent);
  try {
    await waitFor(() => release);
    assert.equal((await delivery.disableAssignment(id, agent)).status, 'ok');
  } finally { release?.(); }
  assert.equal((await deliveryInFlight).skipped, true);
  assert.equal(getAssignment(id, agent), null);
  assert.equal(config, null);
});

test('a different vault digest prevents a late success write even when the assignment stays enabled', async () => {
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  let release;
  inputHook = (patch) => {
    if (patch.skills?.entries['rev4a-cloudflare']?.enabled) return new Promise((resolve) => { release = resolve; });
  };
  const reapply = delivery.reapplyAssignments(agent);
  try {
    await waitFor(() => release);
    const sentinel = 'Fixture delivery error';
    recordAssignment(id, agent, { enabled: true, ok: false, error: sentinel });
    oauth.setCloudflareAssignmentHash(id, agent, crypto.randomBytes(32).toString('base64url'));
  } finally { release?.(); }
  await reapply;
  assert.equal(getAssignment(id, agent).lastError, 'Fixture delivery error');
});

test('lifecycle cleanup and switch-on safely reconcile restored entries for deleted or switched-off profiles', async () => {
  const id = profile();
  const next = profile();
  seedConnected(id);
  seedConnected(next);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  const restored = config;
  upstream = () => new Response(null);
  assert.equal((await profileRoute.DELETE(req('DELETE'), params(id))).status, 200);
  assert.equal(config, null);
  config = restored;
  await delivery.reapplyAssignments(agent);
  assert.equal(config, null);
  assert.ok(calls.some(({ input }) => {
    const patch = input && JSON.parse(input);
    return patch?.mcp?.servers.cloudflare === null && patch.skills?.entries['rev4a-cloudflare'] === null;
  }));
  config = restored;
  assert.equal((await delivery.enableAssignment(next, agent)).status, 'ok');
  assert.equal(config.url, c.cloudflareProxyUrl(next));
  const nextRestored = config;
  await delivery.disableAssignment(next, agent);
  config = nextRestored;
  await delivery.reapplyAssignments(agent);
  assert.equal(config, null);
  const foreign = { url: endpoints.mcp };
  config = foreign;
  calls = [];
  await delivery.reapplyAssignments(agent);
  assert.equal(config, foreign);
  assert.ok(calls.every(({ input }) => input === undefined));
});

test('switch-on can replace a switched-off sibling while that sibling still needs cleanup', async () => {
  const id = profile();
  const replacement = profile();
  seedConnected(id);
  seedConnected(replacement);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  globalThis.cloudflareTest.running = false;
  assert.equal((await delivery.disableAssignment(id, agent)).status, 'error');
  assert.equal(getAssignment(id, agent).pendingRemoval, true);
  globalThis.cloudflareTest.running = true;
  assert.equal((await delivery.enableAssignment(replacement, agent)).status, 'ok');
  await delivery.reapplyAssignments(agent);
  assert.equal(config.url, c.cloudflareProxyUrl(replacement));
  assert.equal(getAssignment(id, agent).pendingRemoval, false);
  assert.equal(getAssignment(replacement, agent).enabled, true);
});

test('Cancel rejects missing attempts, leaves a newer attempt pending, and reports a completed attempt', async () => {
  const { POST: cancel } = await import('../app/api/credentials/[id]/cloudflare/cancel/route.ts');
  const id = profile();
  const submitCancel = (attempt) => cancel(req('POST', { attempt }), params(id));
  upstream = registerClient;
  const older = await (await connect(req('POST'), params(id))).json();
  const newer = await (await connect(req('POST'), params(id))).json();
  assert.match(newer.attempt, /^[a-f0-9]{16}$/);
  assert.notEqual(older.attempt, newer.attempt);
  assert.equal((await submitCancel()).status, 400);
  const stale = await (await submitCancel(older.attempt)).json();
  assert.equal(stale.attempt, newer.attempt);
  assert.equal(stale.pending, true);
  assert.equal(stale.alreadyConnected, undefined);
  const waiting = await (await status(req('GET'), params(id))).json();
  assert.equal(waiting.attempt, newer.attempt);
  assert.equal(waiting.pasteBack, true);
  assert.ok(waiting.pendingUntil > Date.now());
  let complete;
  upstream = () => new Promise((resolve) => { complete = resolve; });
  const exchange = callback(new Request(cb(newer.authorizeUrl)));
  await waitFor(() => complete);
  const racingCancel = submitCancel(newer.attempt);
  complete(pair());
  assert.equal((await exchange).status, 200);
  const connected = await (await racingCancel).json();
  assert.equal(connected.alreadyConnected, true);
  assert.equal(connected.pending, false);
  assert.equal(connected.state, 'connected');
  assert.ok(connected.connectedAt);
});

test('Disconnect persists its warning before revocation, through cleanup and Connect then Cancel, and on Delete', async () => {
  const { POST: cancel } = await import('../app/api/credentials/[id]/cloudflare/cancel/route.ts');
  const id = profile();
  seedConnected(id);
  assert.equal((await delivery.enableAssignment(id, agent)).status, 'ok');
  let revoke;
  upstream = () => new Promise((resolve) => { revoke = resolve; });
  const disconnecting = disconnect(req('POST'), params(id));
  try {
    await waitFor(() => revoke);
    assert.equal(vault.getSecret(id).revokePending, true);
    assert.equal(payload(id).refreshToken, undefined);
    await delivery.disableAssignment(id, agent);
    assert.equal(typeof vault.getSecret(id).cloudflareV1, 'string', 'cleanup can re-encrypt the wiped payload');
    assert.equal(vault.getSecret(id).revokePending, true);
  } finally { revoke?.(new Response(null, { status: 503 })); }
  assert.equal((await (await disconnecting).json()).warning, oauth.CLOUDFLARE_REVOKE_WARNING);
  upstream = registerClient;
  const started = await (await connect(req('POST'), params(id))).json();
  assert.equal(vault.getSecret(id).revokePending, true);
  const cancelled = await (await cancel(req('POST', { attempt: started.attempt }), params(id))).json();
  assert.equal(cancelled.revokeWarning, oauth.CLOUDFLARE_REVOKE_WARNING);
  const deleted = await profileRoute.DELETE(req('DELETE'), params(id));
  assert.equal((await deleted.json()).warning, oauth.CLOUDFLARE_REVOKE_WARNING);
});

test('Reconnect flags the previous grant before revocation and preserves the warning through later refreshes', async () => {
  const id = profile();
  seedConnected(id);
  upstream = registerClient;
  const started = await (await connect(req('POST'), params(id))).json();
  upstream = (_url, opts) => {
    if (form(opts).grant_type === 'authorization_code') return pair(rotated, 'replacement-refresh', 5);
    assert.equal(vault.getSecret(id).revokePending, true);
    assert.equal(payload(id).state, 'connected');
    return new Response(null, { status: 503 });
  };
  const reply = await callback(new Request(cb(started.authorizeUrl)));
  assert.equal(reply.status, 200);
  const html = await reply.text();
  assert.match(html, /could not revoke the previous Cloudflare grant/);
  assert.ok(!html.includes(rotated) && !html.includes(code));
  assert.equal(oauth.cloudflareProfileStatus(id).revokeWarning, oauth.CLOUDFLARE_REVOKE_WARNING);
  upstream = () => pair();
  await oauth.getCloudflareAccessToken(id);
  assert.equal(vault.getSecret(id).revokePending, true);
  upstream = () => new Response(null);
  assert.equal(await oauth.disconnectCloudflareLocked(id), oauth.CLOUDFLARE_REVOKE_WARNING, 'an OK for the newer grant does not confirm the earlier revocation');
});

function assertUnsavedRevocationWarning(warn, id, fixtureValues) {
  assert.equal(warn.mock.callCount(), 1);
  const [line] = warn.mock.calls[0].arguments;
  assert.equal(warn.mock.calls[0].arguments.length, 1);
  assert.ok(typeof line === 'string' && fixtureValues.every((value) => !line.includes(value)), 'Warning omits OAuth fixture values');
  assert.ok(line === `[credentials] Cloudflare profile ${id}: Rev4a could not save that a grant still needs revoking and Cloudflare did not confirm the revocation. Revoke "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications in Cloudflare.`,
    'Warning gives the profile ID and manual revocation instructions');
}

test('unsaved refresh grants require reconnect and keep any unconfirmed revocation visible', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const replacementRefresh = 'replacement-refresh';
  for (const [allWritesFail, revokeStatus] of [[false, 503], [true, 200], [true, 503]]) {
    warn.mock.resetCalls();
    const id = profile();
    seedConnected(id, { expiresAt: 0 });
    let saves = 0;
    let revoking = false;
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (sql === 'UPDATE credential_secrets SET payload = ? WHERE profile_id = ?' && (++saves <= 2 || allWritesFail)) {
        return { run() { throw new Error('Fixture write failure'); } };
      }
      return statement;
    };
    try {
      const fetcher = mockFetch((_url, opts) => {
        if (form(opts).grant_type) return pair(rotated, replacementRefresh);
        revoking = true;
        if (!allWritesFail) assert.equal(vault.getSecret(id).revokePending, true);
        return new Response(null, { status: revokeStatus });
      });
      await assert.rejects(oauth.getCloudflareAccessToken(id, { fetcher }), { status: allWritesFail ? 502 : 409 });
      assert.equal(revoking, true);
      const result = await (await status(req('GET'), params(id))).json();
      assert.equal(result.state, 'needs-reconnect');
      assert.equal(result.revokeWarning, revokeStatus === 503 ? oauth.CLOUDFLARE_REVOKE_WARNING : undefined);
      assert.equal(!!vault.getSecret(id).revokePending, !allWritesFail);
      await assert.rejects(oauth.getCloudflareAccessToken(id), { status: 409 });
      if (allWritesFail && revokeStatus === 503) {
        assertUnsavedRevocationWarning(warn, id, [access, refresh, rotated, replacementRefresh, 'old-client']);
      } else {
        assert.equal(warn.mock.callCount(), 0);
      }
    } finally { Database.prototype.prepare = prepare; }
  }
});

test('an unsaved sign-in grant warns once when Cloudflare does not confirm revocation', async (t) => {
  const id = profile();
  const { authorizeUrl } = await oauth.beginCloudflareSignIn(id, new URL(loopback), mockFetch(registerClient));
  const reply = cb(authorizeUrl);
  const { clientId, verifier } = payload(id).pending;
  const warn = t.mock.method(console, 'warn', () => {});
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function (sql) {
    if (sql === 'UPDATE credential_secrets SET payload = ? WHERE profile_id = ?') {
      return { run() { throw new Error('Fixture write failure'); } };
    }
    return prepare.call(this, sql);
  };
  try {
    let revoking = false;
    const fetcher = mockFetch((_url, opts) => {
      if (form(opts).grant_type) return pair();
      revoking = true;
      return new Response(null, { status: 503 });
    });
    await assert.rejects(oauth.finishCloudflareSignIn(id, reply.href, fetcher), { message: 'Fixture write failure' });
    assert.equal(revoking, true);
    assert.equal(vault.cloudflareRevokePending(id), false);
    assertUnsavedRevocationWarning(warn, id, [access, refresh, code, clientId, verifier, reply.searchParams.get('state')]);
  } finally { Database.prototype.prepare = prepare; }
});

test('a profile deleted during the sign-in exchange still gets the manual revocation warning', async (t) => {
  const id = profile();
  const { authorizeUrl } = await oauth.beginCloudflareSignIn(id, new URL(loopback), mockFetch(registerClient));
  const reply = cb(authorizeUrl);
  const warn = t.mock.method(console, 'warn', () => {});
  let revoking = false;
  const fetcher = mockFetch((_url, opts) => {
    if (form(opts).grant_type) {
      const db = new Database(process.env.REV4A_CREDENTIALS_DB);
      try { db.prepare('DELETE FROM credential_secrets WHERE profile_id = ?').run(id); } finally { db.close(); }
      return pair();
    }
    revoking = true;
    return new Response(null, { status: 503 });
  });
  await assert.rejects(oauth.finishCloudflareSignIn(id, reply.href, fetcher));
  assert.equal(revoking, true);
  assertUnsavedRevocationWarning(warn, id, [access, refresh, code]);
});

test('a different 32-byte key cannot split the vault and a readable broad mode is tightened', () => {
  const id = profile();
  const original = fs.readFileSync(keyPath);
  fs.chmodSync(keyPath, 0o644);
  assert.equal(payload(id).state, 'not-connected');
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  try {
    fs.writeFileSync(keyPath, crypto.randomBytes(32));
    assert.throws(() => profile(), { message: CLOUDFLARE_KEY_ERROR });
    assert.equal(vault.listProfiles().length, 1);
  } finally { fs.writeFileSync(keyPath, original); }
  assert.equal(payload(id).state, 'not-connected');
  assert.ok(profile());
});

test('a key read denied by the filesystem reports the distinct permissions error', async () => {
  const id = profile();
  const open = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (file === keyPath) throw Object.assign(new Error('Fixture key read denied'), { code: 'EACCES' });
    return open(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => profile(), { message: CLOUDFLARE_KEY_PERMISSIONS_ERROR });
    const result = await (await status(req('GET'), params(id))).json();
    assert.equal(result.message, CLOUDFLARE_KEY_PERMISSIONS_ERROR);
    const signIn = await connect(req('POST'), params(id));
    assert.equal(signIn.status, 409);
    assert.equal((await signIn.json()).error, CLOUDFLARE_KEY_PERMISSIONS_ERROR);
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
});

test('a switch-off wins over a switch-on request that started before it', async () => {
  const id = profile();
  seedConnected(id);
  const requestedAt = Date.now() - 1000;
  recordAssignment(id, agent, { enabled: true, ok: true });
  await delivery.disableAssignment(id, agent);
  const late = await delivery.enableAssignment(id, agent, 'env', { requestedAt });
  assert.equal(late.skipped, true);
  assert.equal(getAssignment(id, agent).enabled, false);
  assert.deepEqual(payload(id).agents, {});
  await sleep(2);
  const fresh = await delivery.enableAssignment(id, agent, 'env', { requestedAt: Date.now() });
  assert.equal(fresh.status, 'ok');
  assert.equal(getAssignment(id, agent).enabled, true);
});

test('a first switch-on whose skill patch fails leaves no authorized bearer', async () => {
  const id = profile();
  seedConnected(id);
  inputHook = (patch) => { if (patch.skills) throw new Error('skill patch failed'); };
  const result = await delivery.enableAssignment(id, agent);
  assert.equal(result.status, 'error');
  assert.equal(payload(id).agents[agent], undefined);
  upstream = () => new Response(null, { status: 204 });
  if (config?.headers?.Authorization) assert.equal((await getProxy(id, config.headers.Authorization)).status, 401);
});
