#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const containerFile = 'lib/container.ts';
const routeFile = 'app/api/agents/[id]/route.ts';
const agentId = 'agent_fixture';
const containerName = 'legacy-fixture';
const inspectPath = `/containers/${agentId}/json`;
const listPath = '/containers/json?all=true&filters='
  + encodeURIComponent(JSON.stringify({ label: [`AGENT_ID=${agentId}`] }));
const removalPath = `/containers/${containerName}?force=true`;
const volumePath = `/volumes/agent-${agentId}-data`;
const notFound = 'Docker error 404: {"message":"No such container"}';
const lifecycleBusy = 'A lifecycle operation for this agent is in progress';

const source = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function load(file, dependencies, globalThis = {}) {
  const { outputText } = ts.transpileModule(source(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, globalThis, Error, AbortSignal, setTimeout, clearTimeout, console, process: { env: {} },
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename: file });
  return exports;
}

function recordDocker(handle) {
  const calls = [];
  const dockerFetch = async (method, url, timeout, signal) => {
    calls.push({ method, url, timeout, signal });
    return handle(method, url);
  };
  return { calls, dockerFetch };
}

function expectDocker(calls, expected) {
  assert.deepEqual(calls.map(({ method, url, timeout }) => [method, url, timeout]), expected);
  // Reads go through the socket client with a deadline signal; removals go through the CLI.
  for (const { method, signal } of calls) if (method === 'GET') assert.ok(signal instanceof AbortSignal);
}

// The delete route's removals run `docker` through execFile: record them as DELETE calls on the
// paths the socket API would use, so the expectations read the same.
function fakeExecFile(docker) {
  return (command, args, opts, callback) => {
    assert.equal(command, 'docker');
    const url = args[0] === 'rm' && args[1] === '-f' && args.length === 3 ? `/containers/${args[2]}?force=true`
      : args[0] === 'volume' && args[1] === 'rm' && args.length === 3 ? `/volumes/${args[2]}`
        : assert.fail(`Unexpected docker command: ${args.join(' ')}`);
    const child = { killed: false };
    docker.dockerFetch('DELETE', url, opts.timeout, undefined)
      .then(() => callback(null, '', ''), error => callback(error, '', ''));
    return child;
  };
}

const inspectCall = ['GET', inspectPath, 5_000];
const listCall = ['GET', listPath, 5_000];
const removalCall = ['DELETE', removalPath, 30_000];
const volumeCall = ['DELETE', volumePath, 15_000];
const legacyList = [{ Names: [`/${containerName}`] }, { Names: ['/other'] }];

for (const [label, inspect, list, expectedName, expectedCalls] of [
  ['matching inspect skips list', () => ({ Name: `/${agentId}`, Config: { Labels: { AGENT_ID: agentId } } }),
    undefined, agentId, [inspectCall]],
  ['inspect 404 falls back to the first listed name', () => { throw new Error(notFound); },
    () => legacyList, containerName, [inspectCall, listCall]],
  ['label mismatch falls back to list', () => ({ Name: `/${agentId}`, Config: { Labels: { AGENT_ID: 'other' } } }),
    () => legacyList, containerName, [inspectCall, listCall]],
  ['errors from both Docker calls return null', () => { throw new Error('Docker socket not found'); },
    () => { throw new Error('Docker socket not found'); }, null, [inspectCall, listCall]],
]) {
  test(label, async () => {
    const docker = recordDocker((_method, url) => url === inspectPath ? inspect() : list());
    const { resolveAgentedContainer } = load(containerFile, { '@/lib/docker-socket': docker });
    assert.equal(await resolveAgentedContainer(agentId), expectedName);
    expectDocker(docker.calls, expectedCalls);
  });
}

test('invalid id is rejected before loading the Docker client', async () => {
  const { resolveAgentedContainer } = load(containerFile, {});
  assert.equal(await resolveAgentedContainer('agent/invalid'), null);
});

function fixture({ listedContainers = legacyList, remove, removeVolume, earlyBusyReason } = {}) {
  const globals = {};
  const effects = [];
  const docker = recordDocker((_method, url) => {
    if (url === inspectPath) throw new Error(notFound);
    if (url === listPath) return listedContainers;
    if (url === removalPath) return remove?.(globals.__rev4aDeletedAgentIds);
    if (url === volumePath) return removeVolume?.();
    assert.fail(`Unexpected Docker call: ${url}`);
  });
  const coldBackup = {
    isColdBackupClaimed: () => false,
    isColdBackupRunning: async () => false,
    removeColdBackupRestart: () => effects.push('cold backup restart'),
  };
  const busy = load('lib/agent-busy.ts', {
    '@/lib/cold-backup': coldBackup,
    '@/lib/agent-update-state': { isUpdateActive: () => false },
    '@/lib/agent-recreate-state': { isRecreateActive: () => false },
    '@/lib/agent-restore-state': { isRestoreActive: () => false },
    '@/lib/agent-edit-state': { isEditActive: () => false },
    '@/lib/subscription-login': { isLoginActive: () => false },
    '@/lib/subscription-actions': { actionBusyReason: () => null },
  }, globals);
  const operation = load('lib/agent-operation.ts', {
    '@/lib/agent-busy': busy,
    '@/lib/db': { openDb: () => ({
      transaction: callback => ({ immediate: callback }),
      prepare: () => ({ get: () => undefined }),
      close() {},
    }) },
  }, globals);
  const container = load(containerFile, { '@/lib/docker-socket': docker });
  const { DELETE } = load(routeFile, {
    'next/server': { NextResponse: Response },
    fs: { existsSync: () => false },
    'better-sqlite3': {},
    child_process: { execFile: fakeExecFile(docker) },
    '@/lib/container': container,
    '@/lib/agent-busy': { agentBusyReason: earlyBusyReason ?? busy.agentBusyReason },
    '@/lib/agent-operation': operation,
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/rev4a-paths': { REV4A_DATA: '/fixture', DB_FILE: '/fixture/events.db' },
    '@/lib/agent-edit': {},
    '@/lib/agent-read-cache': { invalidateAgentReads: name => effects.push(`invalidate ${name}`) },
    '@/lib/rev4a-settings': { forgetAgentPin: () => effects.push('pin') },
    '@/lib/cold-backup': coldBackup,
    '@/lib/caddy': { removeAgentDomainPublicPorts: async () => effects.push('public ports') },
    '@/lib/backups-volume': { deleteAgentBackups: async () => { effects.push('backups'); return []; } },
    '@/lib/credentials/assignments': {
      deleteAssignmentsForAgent() {
        effects.push(busy.currentBusyReason(agentId, { includePreparing: true }));
        return 0;
      },
    },
  }, globals);
  return {
    ...operation, ...busy, ...docker, globals, effects,
    deleteAgent: () => DELETE({}, { params: Promise.resolve({ id: agentId }) }),
  };
}

test('delete removes through the CLI, invalidates the reads and removes only the agent volume', async () => {
  const f = fixture({ remove: marked => {
    assert.equal(marked.has(agentId), true);
  } });
  const response = await f.deleteAgent();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  expectDocker(f.calls, [inspectCall, listCall, removalCall, volumeCall]);
  assert.deepEqual(f.effects, [`invalidate ${containerName}`, 'pin', 'cold backup restart', 'public ports', 'backups', lifecycleBusy]);
  assert.equal(f.globals.__rev4aDeletedAgentIds.has(agentId), true);
  assert.equal(f.currentBusyReason(agentId, { includePreparing: true }), null);
});

test('an already busy agent gets 409 before Docker is called', async () => {
  const f = fixture();
  const release = f.holdAgentOperation(agentId);
  try {
    const response = await f.deleteAgent();
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: lifecycleBusy });
    assert.deepEqual(f.calls, []);
  } finally {
    release();
  }
});

test('a missing container gets 404 and releases the claim without any removal', async () => {
  const f = fixture({ listedContainers: [] });
  const response = await f.deleteAgent();
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: `No container found with AGENT_ID '${agentId}'` });
  expectDocker(f.calls, [inspectCall, listCall]);
  assert.equal(f.globals.__rev4aDeletedAgentIds, undefined);
  assert.equal(f.currentBusyReason(agentId, { includePreparing: true }), null);
});

test('a pending removal blocks other operations and a competing delete that passed the early check', async () => {
  const removing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  // Simulate a competing delete whose initial busy check was already clear.
  const f = fixture({ earlyBusyReason: async () => null, remove: () => {
    removing.resolve();
    return finish.promise;
  } });
  const deletion = f.deleteAgent();
  try {
    await Promise.race([removing.promise, deletion.then(() => assert.fail('Deletion ended before removal'))]);
    await assert.rejects(f.runAgentOperation(agentId, () => assert.fail('Competing operation ran')), {
      name: 'Error', message: lifecycleBusy,
    });
    const competingDelete = await f.deleteAgent();
    assert.equal(competingDelete.status, 409);
    assert.deepEqual(await competingDelete.json(), { error: lifecycleBusy });
    expectDocker(f.calls, [inspectCall, listCall, removalCall]);
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await (await deletion).json(), { success: true });
  await f.runAgentOperation(agentId, () => {});
});

for (const message of [notFound, 'Docker request timed out']) {
  test(`container removal failure clears the deletion marker and skips cleanup (${message})`, async () => {
    const f = fixture({ remove: () => { throw new Error(message); } });
    const response = await f.deleteAgent();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { success: false, error: message });
    assert.equal(f.globals.__rev4aDeletedAgentIds.has(agentId), false);
    assert.equal(f.currentBusyReason(agentId, { includePreparing: true }), null);
    expectDocker(f.calls, [inspectCall, listCall, removalCall]);
    assert.deepEqual(f.effects, []);
  });
}

for (const status of [404, 500]) {
  test(`Docker volume removal error ${status} still returns success`, async () => {
    const f = fixture({ removeVolume: () => { throw new Error(`Docker error ${status}`); } });
    const response = await f.deleteAgent();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
    expectDocker(f.calls, [inspectCall, listCall, removalCall, volumeCall]);
    assert.equal(f.effects.at(-1), lifecycleBusy, 'cleanup still completes under the claim');
  });
}

test('a removal whose client the deadline killed is a failure even with exit 0', async () => {
  const f = fixture();
  const forgotten = [];
  f.globals.__rev4aForgetDockerSnapshot = what => forgotten.push(what);
  const { DELETE } = (() => {
    const container = { resolveAgentedContainer: async () => containerName, isValidAgentId: () => true };
    return load(routeFile, {
      'next/server': { NextResponse: Response }, fs: { existsSync: () => false }, 'better-sqlite3': {},
      child_process: { execFile: (_c, _a, _o, callback) => { const child = { killed: true }; queueMicrotask(() => callback(null, '', '')); return child; } },
      '@/lib/container': container, '@/lib/agent-busy': { agentBusyReason: async () => null },
      '@/lib/agent-operation': { runAgentOperation: async (_id, run) => run(), AgentOperationBusyError: class extends Error {} },
      '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
      '@/lib/rev4a-paths': { REV4A_DATA: '/fixture', DB_FILE: '/fixture/events.db' },
      '@/lib/agent-edit': {}, '@/lib/agent-read-cache': { invalidateAgentReads: () => assert.fail('no invalidation after a failed removal') },
      '@/lib/rev4a-settings': {}, '@/lib/cold-backup': {}, '@/lib/caddy': {}, '@/lib/backups-volume': {}, '@/lib/credentials/assignments': {},
    }, f.globals);
  })();
  const response = await DELETE({}, { params: Promise.resolve({ id: agentId }) });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /timed out: docker rm -f legacy-fixture/);
  // Docker may have removed it anyway, so the display list is read again.
  assert.deepEqual(forgotten, ['containers']);
});

for (const [label, inspect, list] of [
  ['numeric inspect name', () => ({ Name: 42, Config: { Labels: { AGENT_ID: agentId } } }), () => []],
  ['numeric listed name', () => { throw new Error(notFound); }, () => [{ Names: [42] }]],
  ['non-array list', () => { throw new Error(notFound); }, () => ({ message: 'odd' })],
]) {
  test(`malformed Docker payloads do not throw (${label})`, async () => {
    const docker = recordDocker((_method, url) => url === inspectPath ? inspect() : list());
    const { resolveAgentedContainer } = load(containerFile, { '@/lib/docker-socket': docker });
    const result = await resolveAgentedContainer(agentId);
    assert.ok(result === null || result === agentId, String(result));
  });
}

test('lookup and delete contain no synchronous child-process calls', () => {
  for (const file of [containerFile, routeFile]) {
    assert.doesNotMatch(source(file), /\b(?:execSync|execFileSync|spawnSync)\b/, file);
  }
});
