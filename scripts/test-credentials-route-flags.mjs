#!/usr/bin/env node
/**
 * REG (BUG-107): the three routes that deliver a stored credential pass the right flags.
 * Switch/Redeliver (PUT assignments) must force (userRequested: true); a secret edit (PATCH)
 * must not force (onlyIfEnabled, automatic skip allowed); the legacy POST sync must go through
 * syncProfileToAgents, which forces (covered in test-credentials-delivery.mjs).
 * Offline: every dependency of the route files is stubbed; delivery calls are only recorded.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const S = 'globalThis.__routeFlags';
const stubs = {
  'next/server': 'export const NextResponse = { json: (body, init) => Response.json(body, init) };',
  '@/lib/rev4a-auth': 'export async function requireAuthJWT() { return null; }',
  '@/lib/credentials/vault': `export function getProfile() { return { providerId: ${S}.provider }; }
    export function updateProfile(...a) { ${S}.updates.push(a.slice(0, 2)); } export function deleteProfile() {}`,
  '@/lib/credentials/assignments': `export function listAssignments() { return ${S}.rows; }
    export function deleteAssignment() {} export function deleteAssignments() {}
    export function parseMode(m) { return m === 'env' || m === 'protected' ? m : null; }`,
  '@/lib/credentials/delivery': `
    export async function enableAssignment(id, agent, mode, opts) { ${S}.enables.push({ id, agent, mode, opts: opts ?? {} }); return { container: agent, status: 'ok', ...${S}.results?.[agent] }; }
    export async function disableAssignment(id, agent) { ${S}.disables.push(agent); return { container: agent, status: 'ok' }; }
    export async function syncProfileToAgents(id, provider, containers) { ${S}.syncs.push({ id, provider, containers }); return ${S}.syncResults ?? []; }
    export async function agentWriteRefusal() { return null; }
    export async function disconnectCloudflareAssignments() { return {}; }`,
  '@/lib/credentials/native': 'export function nativeProvider() { return {}; }',
  '@/lib/credentials/cloudflare-profile': "export const CLOUDFLARE_PROVIDER_ID = 'cloudflare';",
  '@/lib/credentials/cloudflare-oauth': 'export async function withCloudflareProfileLock(_id, fn) { return fn(); }',
  '@/lib/credentials/cloudflare-proxy': 'export async function withCloudflareProfileClosed(_id, fn) { return fn(); }',
  '@/lib/credentials/runtime': 'export async function agentUsesCodex() { return false; }',
  '@/lib/credentials/providers': 'export function validateSecret() { return null; }',
  '@/lib/credentials/guard': 'export function requiresContainerWrite(p) { return !p.forget && !p.intentOnly; }',
  '@/lib/subscriptions': `export async function listAgentContainers() { return [{ container: 'agent-a', agentId: 'a', running: true }, { container: 'agent-b', agentId: 'b', running: true }]; }`,
  '@/lib/docker-exec': 'export async function mapWithConcurrency(items, _n, fn) { return Promise.all(items.map(fn)); }',
};
register('data:text/javascript,' + encodeURIComponent(`
  const stubs = ${JSON.stringify(stubs)};
  export async function resolve(specifier, context, next) {
    if (context.parentURL?.includes('/app/api/credentials/') && stubs[specifier]) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    }
    return next(specifier, context);
  }`), pathToFileURL(import.meta.dirname + '/'));

const reset = (provider = 'github-pat') => { globalThis.__routeFlags = { provider, rows: [], enables: [], disables: [], syncs: [], updates: [] }; return globalThis.__routeFlags; };
const req = (method, body) => new Request('http://offline/api', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const params = { params: Promise.resolve({ id: 'cred-1' }) };
const put = (await import('../app/api/credentials/[id]/assignments/route.ts')).PUT;
const post = (await import('../app/api/credentials/[id]/sync/route.ts')).POST;
const patch = (await import('../app/api/credentials/[id]/route.ts')).PATCH;
let passed = 0;
const ok = (name) => { passed++; console.log(`ok   ${name}`); };

for (const provider of ['github-pat', 'supabase', 'vercel']) {
  let s = reset(provider);
  let res = await put(req('PUT', { agent: 'agent-a', enabled: true, rows: false }), params);
  assert.equal(res.status, 200);
  assert.equal(s.enables.length, 1);
  assert.equal(s.enables[0].opts.userRequested, true, 'Switch/Redeliver must force');
  assert.equal(s.enables[0].opts.onlyIfEnabled, undefined);
  ok(`PUT assignments (Switch/Redeliver) forces the delivery: ${provider}`);

  s = reset(provider);
  res = await put(req('PUT', { agent: 'agent-a', enabled: false, rows: false }), params);
  assert.equal(res.status, 200);
  assert.deepEqual([s.enables.length, s.disables], [0, ['agent-a']]);
  ok(`PUT assignments switch-off never enables: ${provider}`);

  s = reset(provider);
  s.rows = [{ agentId: 'agent-a', mode: 'env', enabled: true }, { agentId: 'agent-b', mode: 'env', enabled: false }];
  res = await patch(req('PATCH', { label: 'L', secret: { token: 'fixture-new-value' } }), params); // secret-ok: fixture
  assert.equal(res.status, 200);
  assert.deepEqual(s.enables.map((e) => e.agent), ['agent-a'], 'only enabled rows are re-delivered');
  assert.equal(s.enables[0].opts.onlyIfEnabled, true);
  assert.deepEqual(await res.json(), { ok: true });
  assert.notEqual(s.enables[0].opts.userRequested, true, 'a secret edit must not force');
  ok(`PATCH secret edit re-delivers enabled rows without forcing: ${provider}`);

  s = reset(provider);
  s.rows = [{ agentId: 'agent-a', mode: 'env', enabled: true }];
  res = await patch(req('PATCH', { label: 'Renamed only' }), params);
  assert.equal(res.status, 200);
  assert.equal(s.enables.length, 0, 'a label-only edit delivers nothing');
  ok(`PATCH label-only edit delivers nothing: ${provider}`);

  s = reset(provider);
  res = await post(req('POST', { containers: ['agent-a'] }), params);
  assert.equal(res.status, 200);
  assert.deepEqual(s.syncs, [{ id: 'cred-1', provider, containers: ['agent-a'] }]);
  assert.equal(s.enables.length, 0, 'the legacy route goes through syncProfileToAgents (which forces)');
  ok(`POST legacy sync delegates to syncProfileToAgents: ${provider}`);
}
const s = reset('cloudflare');
const res = await post(req('POST', {}), params);
assert.equal(res.status, 400);
assert.equal(s.syncs.length, 0);
ok('POST legacy sync refuses Cloudflare');
const mixed = reset();
mixed.rows = ['agent-a', 'agent-b', 'agent-c'].map((agentId) => ({ agentId, mode: 'env', enabled: true }));
mixed.results = { 'agent-a': { githubTokenRemains: true }, 'agent-b': { status: 'error' } };
assert.deepEqual(await (await patch(req('PATCH', { label: 'L', secret: { token: 'fixture-new-value' } }), params)).json(), {
  ok: true, redeliveryFailed: ['agent-b'], githubTokenRemains: ['agent-a'],
});
ok('PATCH reports both retired token and delivery failure without listing unflagged agents');
const flagged = { container: 'agent-a', status: 'ok', githubTokenRemains: true };
const switches = reset();
switches.results = { 'agent-a': { githubTokenRemains: true } };
assert.deepEqual(await (await put(req('PUT', { agent: 'agent-a', enabled: true, rows: false }), params)).json(), { results: [flagged] });
ok('PUT assignments forwards the retired-token flag on results');
const legacy = reset();
legacy.syncResults = [flagged];
assert.deepEqual(await (await post(req('POST', { containers: ['agent-a'] }), params)).json(), { results: [flagged] });
ok('POST legacy sync forwards the retired-token flag on results');
delete globalThis.__routeFlags;
console.log(`\n${passed} passed`);
