#!/usr/bin/env node
/**
 * The shared copy of Docker's container and image lists (lib/docker-snapshot.ts) and its readers.
 * Docker and every process are mocked. Run: node scripts/test-docker-snapshot.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mock, test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
let now = Date.now();
mock.method(Date, 'now', () => now);

/** One shared realm, so `globalThis` hooks link the modules as they do in the dashboard. */
const timers = [];
const context = vm.createContext({
  console: { ...console, warn() {}, error() {} }, Buffer, AbortController, AbortSignal, Date, process: { env: {} },
  setTimeout: (run, ms) => { const timer = { run, ms, cleared: false }; timers.push(timer); return timer; },
  clearTimeout: (timer) => { if (timer) timer.cleared = true; },
});
function load(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  vm.runInContext(`(function (module, exports, require) {${outputText}\n})`, context, { filename: file })(module, module.exports, (id) => {
    assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency in ${file}: ${id}`);
    return dependencies[id];
  });
  return module.exports;
}
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

const agent = (id, over = {}) => ({ Id: `c-${id}`, Names: [`/agent-${id}`], Image: 'openclaw-agent-base:2026.12.3', ImageID: 'sha256:a', State: 'running', Status: 'Up', Labels: { AGENT_ID: id }, ...over });
const IMAGE = { Id: 'sha256:a', RepoTags: ['openclaw-agent-base:2026.12.3'], Labels: {}, Size: 1 };
const docker = { containers: [], images: [], requests: [], answer: null };
const lists = (kind) => docker.requests.filter((path) => path.startsWith(`/${kind}/json`)).length;
const dockerSocket = {
  dockerAvailable: () => true,
  dockerFetch: async (method, path, _timeout, signal) => {
    assert.equal(method, 'GET');
    docker.requests.push(path);
    if (docker.answer) return docker.answer(path, signal);
    if (path.startsWith('/containers/json')) return docker.containers;
    if (path.startsWith('/images/json')) return docker.images;
    return { Config: { Env: [] }, State: { Running: true }, HostConfig: {}, NetworkSettings: {} };
  },
};
const children = [];
const spawn = (program, args) => {
  assert.equal(program, 'docker');
  const child = Object.assign(new EventEmitter(), { args, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  children.push(child);
  return child;
};

const versions = load('lib/agent-versions.ts', { './agent-versions.json': require('../lib/agent-versions.json'), './image-revision': require('../lib/image-revision.js') });
const readCache = load('lib/agent-read-cache.ts');
const images = load('lib/agent-images.ts', {
  child_process: { spawn, execFile: () => assert.fail('No CLI read') },
  '@/lib/docker-socket': dockerSocket, '@/lib/docker-exec': { dockerExecNoFail: async () => '' }, '@/lib/agent-versions': versions,
});
assert.equal(context.__rev4aForgetDockerSnapshot, undefined);
await test('a command in a process that never read a snapshot has nothing to forget', async () => {
  const done = images.runDocker(['rm', 'x'], { timeoutMs: 1000 });
  children.pop().emit('close', 0);
  await done;
});
const snapshot = load('lib/docker-snapshot.ts', {
  '@/lib/agent-read-cache': readCache, '@/lib/docker-socket': dockerSocket, '@/lib/agent-versions': versions,
  '@/lib/docker-stats': { primaryName: (names) => (names?.[0] ?? '').replace(/^\//, '') },
});
const { snapshotContainers, snapshotAgentContainers, snapshotImages, snapshotAgents } = snapshot;

function reset() {
  now += 3_600_000;
  Object.assign(docker, { containers: [agent('atlas')], images: [IMAGE], requests: [], answer: null });
}

await test('a burst shares one list and copies expire after 3 s and 30 s', async () => {
  reset();
  await Promise.all([snapshotContainers(), snapshotAgentContainers(), snapshotAgents(), snapshotContainers(), snapshotImages(), snapshotImages()]);
  assert.deepEqual([lists('containers'), lists('images')], [1, 1]);
  now += 2_999;
  await Promise.all([snapshotContainers(), snapshotImages()]);
  assert.deepEqual([lists('containers'), lists('images')], [1, 1]);
  // Expired: the caller waits for the new list, it never gets the old one.
  now += 1; docker.containers = [agent('atlas', { State: 'exited' })];
  assert.equal((await snapshotContainers())[0].State, 'exited');
  now += 26_999; await snapshotImages(); assert.equal(lists('images'), 1);
  now += 1; await snapshotImages(); assert.equal(lists('images'), 2);
});

await test('agents are selected by label, with their names and states', async () => {
  reset();
  docker.containers = [agent('atlas'), agent('p', { State: 'paused' }), agent('r', { State: 'restarting' }), agent('e', { State: 'exited' }),
    agent('', { Id: 'empty', Names: ['/empty'] }), agent('n', { Names: [] }), { Id: 'db', Names: ['/db'], State: 'running', Labels: null }, { Id: 'web', Names: ['/web'], Labels: {} }];
  assert.deepEqual((await snapshotAgentContainers()).map((c) => c.Id).join(), 'c-atlas,c-p,c-r,c-e,empty,c-n');
  assert.deepEqual(plain(await snapshotAgents()).map((a) => [a.name, a.agentId, a.running, a.active]), [
    ['agent-atlas', 'atlas', true, true], ['agent-p', 'p', false, true], ['agent-r', 'r', false, true], ['agent-e', 'e', false, false], ['empty', '', true, true]]);
  assert.equal((await snapshotContainers()).length, 8);
});

await test('a failure reaches every reader, is not stored and never becomes an empty list', async () => {
  reset();
  for (const [answer, message] of [[() => { throw new Error('Docker is down'); }, /Docker is down/], [() => ({ message: 'server error' }), /unreadable list/], [() => null, /unreadable list/]]) {
    docker.answer = answer;
    for (const read of [snapshotContainers, snapshotAgents, snapshotImages]) await assert.rejects(read(), message);
  }
  docker.answer = null;
  assert.equal((await snapshotContainers()).length, 1);
  // An expired copy is not served in place of an error either.
  now += 3_000; docker.answer = () => { throw new Error('Docker is down'); };
  await assert.rejects(snapshotContainers(), /Docker is down/);
});

await test('a list Docker never answers is dropped after 30 s', async () => {
  reset(); timers.length = 0;
  docker.answer = (_path, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const read = snapshotContainers();
  await flush();
  assert.equal(timers.at(-1).ms, 30_000);
  timers.at(-1).run();
  await assert.rejects(read, /did not list its containers in time/);
  docker.answer = null;
  assert.equal((await snapshotContainers()).length, 1);
});

await test('a change during a read is seen by every later reader', async () => {
  reset();
  const gate = Promise.withResolvers();
  docker.answer = () => gate.promise;
  const before = snapshotContainers();
  await flush();
  readCache.invalidateAgentReads('agent-atlas');
  docker.answer = null; docker.containers = [];
  const after = [snapshotContainers(), snapshotAgents()];
  gate.resolve([agent('atlas')]);
  assert.equal((await before).length, 1);
  assert.deepEqual((await Promise.all(after)).map((list) => list.length), [0, 0]);
  assert.equal((await snapshotContainers()).length, 0);
  assert.equal(lists('containers'), 2);
});

await test('each command that changes a list forgets it, also when it fails or times out', async () => {
  for (const [commands, kind] of [[['run', 'create', 'start', 'stop', 'restart', 'kill', 'rm', 'rename', 'pause', 'unpause'], 'containers'], [['pull', 'tag', 'rmi', 'load', 'build', 'import'], 'images']]) {
    for (const command of commands) for (const outcome of ['ok', 'failed', 'timeout']) {
      reset(); timers.length = 0;
      await Promise.all([snapshotContainers(), snapshotImages()]);
      const done = images.runDocker([command, 'x'], { timeoutMs: 1000 });
      if (outcome === 'timeout') timers.at(-1).run();
      children.pop().emit('close', outcome === 'ok' ? 0 : 1);
      if (outcome === 'ok') await done; else await assert.rejects(done);
      await Promise.all([snapshotContainers(), snapshotImages()]);
      assert.deepEqual([lists('containers'), lists('images')], kind === 'containers' ? [2, 1] : [1, 2], `${command} ${outcome}`);
    }
  }
  reset(); await Promise.all([snapshotContainers(), snapshotImages()]);
  const done = images.runDocker(['logs', 'x'], { timeoutMs: 1000 });
  children.pop().emit('close', 0); await done;
  await Promise.all([snapshotContainers(), snapshotImages()]);
  assert.deepEqual([lists('containers'), lists('images')], [1, 1]);
});

await test('pruning asks Docker again, so an agent created a moment ago keeps its image', async () => {
  reset();
  docker.images = [IMAGE, { Id: 'sha256:old', RepoTags: ['openclaw-agent-base:2026.9.3'], Labels: {}, Size: 1 }, { Id: 'sha256:mid', RepoTags: ['openclaw-agent-base:2026.10.10'], Labels: {}, Size: 1 }];
  await Promise.all([snapshotContainers(), snapshotImages()]);
  docker.containers = [agent('atlas'), agent('new', { ImageID: 'sha256:old' })];
  assert.deepEqual(plain(await images.pruneAgentImages()), []);
  assert.equal(children.length, 0);
  assert.deepEqual([lists('containers'), lists('images')], [2, 2]);
});

await test('describeAgentImages derives who uses an image from the containers it is given', () => {
  const rows = plain(images.describeAgentImages([IMAGE], [agent('atlas'), agent('b'), agent('c', { ImageID: 'other' }), { Id: 'x', ImageID: 'sha256:a', Labels: {} }]));
  assert.deepEqual(rows[0].usedBy, ['atlas', 'b']);
  assert.equal(rows[0].version, '2026.12.3');
});

const next = { NextResponse: { json: (body, init) => ({ body: plain(body), status: init?.status ?? 200 }) } };
const auth = { requireAuthJWT: async () => null };
const agentsRoute = load('app/api/agents/route.ts', {
  'next/server': next, '@/lib/rev4a-auth': auth, '@/lib/docker-socket': dockerSocket, '@/lib/docker-snapshot': snapshot,
  '@/lib/agent-images': images, '@/lib/agent-versions': versions, '@/lib/agent-ports-server': { currentAgentPortsListen: () => ({ hostIp: null }) },
  '@/lib/agent-ports': load('lib/agent-ports.ts'), '@/lib/domain': require('../lib/domain.js'),
  '@/lib/domain-urls': { domainIsConfigured: () => false, readAgentPublicRoutes: async () => null },
});
const containersRoute = load('app/api/containers/route.ts', {
  'next/server': next, '@/lib/rev4a-auth': auth, '@/lib/docker-socket': dockerSocket, '@/lib/docker-snapshot': snapshot,
  '@/lib/docker-stats': { primaryName: (names) => (names?.[0] ?? '').replace(/^\//, '') },
});
const { runningColdBackupsIn } = load('lib/cold-backup.ts', new Proxy({}, {
  getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 1 }),
  get: (_target, id) => id === '@/lib/container' ? { isValidAgentId: (value) => /^[a-z0-9_-]+$/.test(value) }
    : id === '@/lib/backup-helper' ? { LABEL_AGENT: 'backup.agent' } : id.startsWith('@/') || id.startsWith('./') ? new Proxy({}, { get: () => () => undefined }) : require(id),
}));

await test('the Agents routes share one container list and one image list', async () => {
  reset();
  const [list, all] = await Promise.all([agentsRoute.GET({}), containersRoute.GET({}), snapshotAgents()]);
  assert.equal(list.body[0].agentId, 'atlas');
  assert.equal(list.body[0].openclawVersion, '2026.12.3');
  assert.equal(all.body[0].name, 'agent-atlas');
  assert.deepEqual([lists('containers'), lists('images')], [1, 1]);
});

await test('GET /api/agents lists the agents without an image list and fails without a container list', async () => {
  reset();
  const broken = (kind) => (path) => {
    if (path.startsWith(`/${kind}/json`)) throw new Error(`no ${kind}`);
    if (path.startsWith('/containers/json')) return docker.containers;
    return path.startsWith('/images/json') ? docker.images : { Config: { Env: [] }, State: {}, HostConfig: {}, NetworkSettings: {} };
  };
  docker.answer = broken('images');
  const partial = await agentsRoute.GET({});
  assert.equal(partial.status, 200);
  assert.equal(partial.body[0].agentId, 'atlas');
  // A row Docker could not describe costs the versions, not the list.
  now += 3_000; docker.answer = null; docker.images = [null];
  assert.equal((await agentsRoute.GET({})).body[0].agentId, 'atlas');
  now += 3_000; docker.answer = broken('containers');
  const failed = await agentsRoute.GET({});
  assert.equal(failed.status, 500);
  assert.equal((await containersRoute.GET({})).status, 500);
});

await test('the activity chips take running backup helpers from the shared list', () => {
  const helper = (id, State) => ({ State, Labels: { 'backup.agent': id } });
  assert.deepEqual(plain(runningColdBackupsIn([helper('a', 'running'), helper('b', 'exited'), helper('../x', 'running'), agent('c'), { State: 'running', Labels: null }])), ['a']);
});
