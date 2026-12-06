#!/usr/bin/env node
/**
 *   node scripts/test-agent-read-cache.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { mock, test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';

// Use the same alias and extension resolution as the dashboard.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hooks = `
import { existsSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
const ROOT = ${JSON.stringify(root)};
function withExt(p) {
  for (const e of ['', '.ts', '.js', '/index.ts']) if (existsSync(p + e) && !(e === '' && !/\\.\\w+$/.test(p))) return p + e;
  return null;
}
export async function resolve(specifier, context, next) {
  let base = null;
  if (specifier.startsWith('@/')) base = ROOT + '/' + specifier.slice(2);
  else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    base = new URL(specifier, context.parentURL).pathname;
  }
  if (base) {
    const hit = withExt(base);
    if (hit) return next(pathToFileURL(hit).href, context);
  }
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(root + '/'));

const cacheUrl = new URL('../lib/agent-read-cache.ts', import.meta.url);
const readCache = await import(cacheUrl.href);
const { cachedRead, cachedAgentRead, invalidate, invalidatePrefix, invalidateAgentReads } = readCache;
const workspace = await import('../lib/workspace-fs.ts');

let now = Date.now();
mock.method(Date, 'now', () => now);
const advance = (ms) => { now += ms; };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const ttl = 100;
const identity = (name, containerId = 'id') => ({ name, containerId });

await test('fresh hits reuse the value', async () => {
  const load = mock.fn(() => 'loaded');
  assert.equal(await cachedRead('fresh', ttl, load), 'loaded');
  advance(ttl - 1);
  assert.equal(await cachedRead('fresh', ttl, load), 'loaded');
  assert.equal(load.mock.callCount(), 1);
});

await test('concurrent cold reads share the same promise', async () => {
  const load = mock.fn(async () => 'shared');
  const reads = Array.from({ length: 10 }, () => cachedRead('flight', ttl, load));
  for (const read of reads) assert.equal(read, reads[0]);
  assert.deepEqual(await Promise.all(reads), Array(10).fill('shared'));
  assert.equal(load.mock.callCount(), 1);
});

await test('stale hits return immediately and start one refresh', async () => {
  assert.equal(await cachedRead('stale', ttl, () => 'old'), 'old');
  advance(ttl);
  const refresh = Promise.withResolvers();
  const load = mock.fn(() => refresh.promise);
  const reads = Array.from({ length: 10 }, () => cachedRead('stale', ttl, load));
  assert.deepEqual(await Promise.all(reads), Array(10).fill('old'));
  assert.equal(load.mock.callCount(), 1);
  refresh.resolve('new');
  await flush();
  assert.equal(await cachedRead('stale', ttl, load), 'new');
  assert.equal(load.mock.callCount(), 1);
});

await test('stale device refreshes keep the three-agent concurrency limit', async () => {
  const agents = ['one', 'two', 'three', 'four', 'five'];
  await Promise.all(agents.map((name) => cachedAgentRead('devices', identity(name), async () => 'old')));
  advance(30_000);
  const refresh = Promise.withResolvers();
  const load = mock.fn(() => refresh.promise);
  const reads = agents.map((name) => cachedAgentRead('devices', identity(name), load));
  assert.deepEqual(await Promise.all(reads), Array(agents.length).fill('old'));
  assert.equal(load.mock.callCount(), 3);
  refresh.resolve('new');
  await flush();
  assert.deepEqual(
    await Promise.all(agents.map((name) => cachedAgentRead('devices', identity(name), load))),
    Array(agents.length).fill('new'),
  );
  assert.equal(load.mock.callCount(), agents.length);
});

await test('values past the max stale age wait for a new read', async () => {
  await cachedRead('too-old', ttl, () => 'old');
  advance(ttl * 10);
  assert.equal(await cachedRead('too-old', ttl, () => 'new'), 'new');
});

await test('loader errors are shared and expire at the configured time', async () => {
  const error = new Error('unavailable');
  const fail = mock.fn(() => { throw error; });
  const recover = mock.fn(() => 'recovered');
  await assert.rejects(cachedRead('error', ttl, fail, { errorTtlMs: 200 }), (e) => e === error);
  advance(199);
  await assert.rejects(cachedRead('error', ttl, recover), (e) => e === error);
  assert.equal(fail.mock.callCount(), 1);
  assert.equal(recover.mock.callCount(), 0);
  advance(1);
  assert.equal(await cachedRead('error', ttl, recover), 'recovered');
});

await test('a failed refresh keeps good stale data and honors the retry lease', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const error = new Error('unavailable');
  await cachedRead('refresh-error', 30_000, () => 'old');
  advance(30_000);
  const refresh = Promise.withResolvers();
  const load = t.mock.fn(() => refresh.promise);
  assert.equal(await cachedRead('refresh-error', 30_000, load), 'old');
  assert.equal(await cachedRead('refresh-error', 30_000, load), 'old');
  refresh.reject(error);
  await flush();
  advance(9_999);
  assert.equal(await cachedRead('refresh-error', 30_000, load), 'old');
  assert.equal(load.mock.callCount(), 1);
  assert.equal(log.mock.callCount(), 1);
  advance(1);
  assert.equal(await cachedRead('refresh-error', 30_000, () => 'recovered'), 'old');
  await flush();
  assert.equal(await cachedRead('refresh-error', 30_000, assert.fail), 'recovered');
});

await test('invalidating an in-flight read prevents its older value from overwriting a new one', async () => {
  const original = Promise.withResolvers();
  const first = cachedRead('race', ttl, () => original.promise);
  await flush();
  invalidate('race');
  const next = cachedRead('race', ttl, () => 'new');
  original.resolve('old');
  assert.equal(await first, 'old');
  assert.equal(await next, 'new');
  assert.equal(await cachedRead('race', ttl, () => 'unexpected'), 'new');
});

await test('prefix invalidation clears matching entries and detaches matching flights', async () => {
  const original = Promise.withResolvers();
  await cachedRead('prefix:a', ttl, () => 'old');
  await cachedRead('prefix-other:a', ttl, () => 'keep');
  const oldRead = cachedRead('prefix:b', ttl, () => original.promise);
  await flush();
  invalidatePrefix('prefix:');
  original.resolve('old');
  await oldRead;
  assert.equal(await cachedRead('prefix:a', ttl, () => 'new'), 'new');
  assert.equal(await cachedRead('prefix:b', ttl, () => 'new'), 'new');
  assert.equal(await cachedRead('prefix-other:a', ttl, () => 'unexpected'), 'keep');
});

await test('a reused container name cannot return the previous container read', async () => {
  const first = identity('reused', 'first');
  const second = identity('reused', 'second');
  assert.equal(await cachedAgentRead('model-config', first, async () => 'first model'), 'first model');
  assert.equal(await cachedAgentRead('model-config', second, async () => 'second model'), 'second model');
  assert.equal(await cachedAgentRead('model-config', first, assert.fail), 'first model');
});

await test('prefix invalidation works on a whole name segment', async () => {
  const agentA = identity('a', 'one');
  const agentAB = identity('ab', 'two');
  await cachedAgentRead('cron', agentA, async () => 'before');
  await cachedAgentRead('cron', agentAB, async () => 'untouched');
  invalidatePrefix('cron:a');
  assert.equal(await cachedAgentRead('cron', agentA, async () => 'after'), 'after');
  assert.equal(await cachedAgentRead('cron', agentAB, assert.fail), 'untouched');
});

await test('repeated invalidation queues at most one follow-up and runs one loader at a time', async () => {
  const original = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  let active = 0;
  let maxActive = 0;
  const load = mock.fn(async () => {
    maxActive = Math.max(maxActive, ++active);
    try { return await (load.mock.callCount() === 0 ? original.promise : replacement.promise); }
    finally { active--; }
  });
  const first = cachedRead('repeated', ttl, load);
  await flush();
  const reads = Array.from({ length: 1500 }, () => {
    invalidate('repeated');
    return cachedRead('repeated', ttl, load);
  });
  await flush();
  assert.equal(load.mock.callCount(), 1);
  assert.ok(reads.every((read) => read === reads[0]));
  original.resolve('old');
  assert.equal(await first, 'old');
  await flush();
  assert.equal(load.mock.callCount(), 2);
  assert.equal(maxActive, 1);
  replacement.resolve('new');
  assert.deepEqual(await Promise.all(reads), Array(reads.length).fill('new'));
});

await test('agent invalidation clears its four reads and discovery', async () => {
  const keys = ['containers:all', 'cron:agent1:first', 'cron:agent1:second', 'devices:agent1:id', 'model-config:agent1:id', 'channels:agent1:id'];
  await Promise.all(keys.map((key) => cachedRead(key, ttl, () => 'old')));
  await cachedRead('cron:agent10:id', ttl, () => 'keep');
  invalidateAgentReads('agent1');
  for (const key of keys) assert.equal(await cachedRead(key, ttl, () => 'new'), 'new');
  assert.equal(await cachedRead('cron:agent10:id', ttl, () => 'unexpected'), 'keep');
});

await test('independent module imports share values, flights and invalidation', async () => {
  const other = await import(`${cacheUrl.href}?second`);
  assert.notEqual(other.cachedRead, cachedRead);
  const pending = Promise.withResolvers();
  const first = cachedRead('global', ttl, () => pending.promise);
  const unexpected = mock.fn(() => 'unexpected');
  assert.equal(other.cachedRead('global', ttl, unexpected), first);
  pending.resolve('shared');
  assert.equal(await first, 'shared');
  assert.equal(await other.cachedRead('global', ttl, unexpected), 'shared');
  assert.equal(unexpected.mock.callCount(), 0);
  other.invalidate('global');
  assert.equal(await cachedRead('global', ttl, () => 'new'), 'new');
});

await test('the completed cache evicts old entries when capacity is reached', async () => {
  await cachedRead('evicted', ttl, () => 'old');
  for (let i = 0; i < 1024; i++) await cachedRead(`capacity:${i}`, ttl, () => i);
  assert.equal(await cachedRead('capacity:1023', ttl, () => -1), 1023);
  assert.equal(await cachedRead('evicted', ttl, () => 'new'), 'new');
});

await test('the fleet queue stays bounded while its loaders are blocked', async () => {
  const blocked = Promise.withResolvers();
  const load = mock.fn(() => blocked.promise);
  const reads = Array.from({ length: 1030 }, (_, i) => cachedAgentRead('devices', identity(`fleet-${i}`), load));
  const outcomes = Promise.allSettled(reads);
  await flush();
  assert.equal(load.mock.callCount(), 3);
  blocked.resolve('done');
  const results = await outcomes;
  assert.equal(load.mock.callCount(), 1024);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 6);
});

function loadFixture(file, dependencies) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, process, URLSearchParams, Date,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

function cronFixture(name) {
  invalidate('containers:all');
  const fixture = { ...identity(name, 'a'.repeat(64)), jobs: [{ id: 'watchdog' }], dockerError: null };
  const execFile = mock.fn((command, args, _options, callback) => {
    assert.equal(command, 'docker');
    assert.equal(args[0], 'ps');
    if (fixture.dockerError) return callback(fixture.dockerError);
    const row = [fixture.name, 'atlas', 'running'];
    if (args.includes('--no-trunc')) row.push(fixture.containerId);
    callback(null, { stdout: row.join('|') });
  });
  const discovery = loadFixture('lib/agent-containers.ts', {
    child_process: { execFile }, util: { promisify },
    './agent-names': { getAgentDisplayNames: async () => new Map() },
    './agent-read-cache': readCache, './workspace-fs': workspace,
    './docker-socket': { resolveDockerSocket: () => '/fixture/docker.sock' },
  });
  const listJobs = mock.fn(async (id) => {
    assert.equal(id, fixture.containerId);
    return JSON.stringify(await fixture.jobs);
  });
  const cron = loadFixture('lib/openclaw-cron.ts', {
    child_process: {},
    '@/lib/docker-exec': { dockerExecNoFail: listJobs },
    '@/lib/agent-containers': discovery, '@/lib/agent-read-cache': readCache,
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => args },
    '@/lib/agent-names': {}, '@/lib/cron-ids': {},
  });
  const health = loadFixture('app/api/system-health/route.ts', {
    'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/db': { openDb: () => ({}) }, '@/lib/agent-sessions-db': { sessionsSummary: () => ({ total: 0 }) },
    '@/lib/metrics-db': { latestMetricSample: () => null }, '@/lib/alerts': { maybeSendAlert: async () => {} },
    '@/lib/agent-costs': { dashboardCosts: () => null }, '@/lib/runtime-errors': { countFailureEvents: () => 0 },
    '@/lib/openclaw-cron': cron,
  });
  return {
    fixture, execFile, discovery, listJobs, crons: cron.listOpenClawCronJobs,
    health: async () => (await (await health.GET({})).json()).checks.find((check) => check.id === 'cron.jobs'),
  };
}

await test('live discovery stays fresh and summary discovery retries failed checks', async () => {
  const { fixture, execFile, discovery, crons } = cronFixture('discovery');
  assert.equal((await discovery.listAgentContainersCached())[0].containerId, fixture.containerId);
  await discovery.listAgentContainersCached();
  assert.equal(execFile.mock.callCount(), 1);
  await discovery.listAgentContainers();
  await discovery.listAgentContainers();
  assert.equal(execFile.mock.callCount(), 3);
  assert.equal(execFile.mock.calls[2].arguments[1].at(-1), workspace.AGENT_PS_FORMAT);
  fixture.dockerError = new Error('docker failed');
  assert.equal((await crons()).dockerUnavailable, true);
  await assert.rejects(discovery.listAgentContainersCached(), { message: 'Docker is not available' });
  fixture.dockerError = null;
  assert.equal((await crons()).dockerUnavailable, false);
  assert.equal(execFile.mock.callCount(), 6);
});

await test('System Health keeps its last result after invalidation while Crons waits for fresh jobs', async () => {
  const { fixture, crons, health, listJobs } = cronFixture('health');
  assert.equal((await health()).value, 1);
  assert.equal((await health()).value, 1);
  assert.equal(listJobs.mock.callCount(), 1);
  const pending = Promise.withResolvers();
  fixture.jobs = pending.promise;
  invalidateAgentReads(fixture.name);
  assert.equal((await health()).value, 1);
  let completed = false;
  const fresh = crons().then((result) => { completed = true; return result; });
  await flush();
  assert.equal(listJobs.mock.callCount(), 2);
  assert.equal(completed, false);
  pending.resolve([{ id: 'replacement', enabled: false }]);
  assert.equal((await fresh).jobs[0].id, 'replacement');
  assert.equal((await health()).value, 0);
});

await test('System Health reuses even a cold failure while retrying an agent', async () => {
  const { fixture, health, listJobs } = cronFixture('health-retry');
  fixture.jobs = [null];
  assert.equal((await health()).health, 'warning');
  advance(10_000);
  const pending = Promise.withResolvers();
  fixture.jobs = pending.promise;
  assert.equal((await health()).health, 'warning');
  assert.equal(listJobs.mock.callCount(), 2);
  pending.resolve([{ id: 'watchdog' }]);
  await flush();
  assert.equal((await health()).health, 'ok');
});

await test('malformed cron rows produce a warning on cold and background reads', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { fixture, crons, health } = cronFixture('malformed');
  fixture.jobs = [null];
  assert.equal((await health()).health, 'warning');
  const failed = await crons();
  assert.equal(failed.total, 0);
  assert.equal(failed.errors.length, 1);
  fixture.jobs = [{ id: 'watchdog' }];
  invalidateAgentReads(fixture.name);
  assert.equal((await crons()).total, 1);
  fixture.jobs = { jobs: [{ id: 'valid' }, { id: 42 }] };
  advance(60_000);
  await health();
  await flush();
  const warmed = await health();
  assert.equal(warmed.health, 'warning');
  assert.equal(warmed.value, 1);
  assert.equal((await crons()).jobs[0].id, 'watchdog');
});

await test('device detail stays live and summary preserves the Docker socket error', async () => {
  let pending = [];
  let socketExists = true;
  const container = identity('device-fixture', 'd'.repeat(64));
  const agentId = 'atlas';
  const devices = loadFixture('lib/agent-devices.ts', {
    '@/lib/docker-exec': {
      dockerExec: async () => JSON.stringify({ pending, paired: [] }),
      dockerExecNoFail: async () => '{"version":"fixture"}',
    },
    '@/lib/docker-socket': {
      resolveDockerSocket: () => socketExists ? '/fixture/docker.sock' : null,
      dockerFetch: async () => {
        if (!socketExists) throw new Error('Docker socket not found');
        return [{ Id: container.containerId, Names: [`/${container.name}`], State: 'running' }];
      },
    },
    '@/lib/container': { isValidAgentId: () => true },
    '@/lib/gateway-cli': { gatewayCliArgv: (args) => args },
    '@/lib/agent-containers': { listAgentContainersCached: async () => [{ ...container, agentId, running: true }] },
  });
  const dependencies = {
    'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/agent-read-cache': readCache, '@/lib/agent-devices': devices,
  };
  const summary = loadFixture('app/api/agents/devices-summary/route.ts', dependencies);
  const detail = loadFixture('app/api/agents/[id]/devices/route.ts', dependencies);
  assert.equal((await (await summary.GET({})).json()).agents[0].pending, 0);
  pending = [{ requestId: 'new-pairing', deviceId: 'new-device' }];
  const result = await detail.GET({}, { params: Promise.resolve({ id: agentId }) });
  assert.equal((await result.json()).pending[0].requestId, 'new-pairing');
  assert.equal((await (await summary.GET({})).json()).agents[0].pending, 0);
  socketExists = false;
  const failed = await summary.GET({});
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { agents: [], error: 'Docker is unreachable: Docker socket not found' });
});

await test('a persistent failure stays reported after the stale window, until a read succeeds', async () => {
  const { agentReadFailed } = readCache;
  const container = identity('persist-agent', 'persist-id');
  let fail = false;
  const load = async () => { if (fail) throw new Error('agent down'); return ['job']; };
  assert.deepEqual(await cachedAgentRead('cron', container, load, { useLastKnown: true }), ['job']);
  assert.equal(agentReadFailed('cron', container), false);
  fail = true;
  // Well past ttl × MAX_STALE_FACTOR: the value and any error lease have expired.
  for (const step of [61_000, 660_000, 15_000, 15_000]) {
    advance(step);
    assert.deepEqual(await cachedAgentRead('cron', container, load, { useLastKnown: true }), ['job']);
    await flush(); await flush();
    assert.equal(agentReadFailed('cron', container), true, `failure must stay reported after +${step} ms`);
  }
  fail = false;
  advance(15_000);
  await cachedAgentRead('cron', container, load, { useLastKnown: true });
  await flush(); await flush();
  assert.equal(agentReadFailed('cron', container), false);
});

await test('discovery is never refused because the per-agent flights are full', async () => {
  const held = [];
  const release = [];
  for (let i = 0; i < 1100; i++) {
    held.push(cachedRead(`hold:${i}`, ttl, () => new Promise((resolve) => release.push(resolve))).catch(() => {}));
  }
  const discovery = mock.fn(() => ['container']);
  assert.deepEqual(await cachedRead('containers:all', ttl, discovery), ['container']);
  assert.equal(discovery.mock.callCount(), 1);
  for (const r of release) r('done');
  await Promise.all(held);
  invalidate('containers:all');
});

await test('model-config can be invalidated by Docker ID as well as by name', async () => {
  const { invalidateAgentReadKind } = readCache;
  const id = 'a'.repeat(64);
  const container = identity('by-id-agent', id);
  let value = 'before';
  const load = async () => value;
  assert.equal(await cachedAgentRead('model-config', container, load), 'before');
  value = 'after';
  invalidateAgentReadKind('model-config', id.slice(0, 12));
  assert.equal(await cachedAgentRead('model-config', container, load), 'after');
  value = 'third';
  invalidateAgentReadKind('model-config', 'by-id-agent');
  assert.equal(await cachedAgentRead('model-config', container, load), 'third');
});
