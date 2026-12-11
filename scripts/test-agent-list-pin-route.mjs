import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { parseAgentSort } from '../lib/agent-list-order.ts';

function compile(file) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  return new vm.Script(outputText, { filename: file });
}

const settingsScript = compile('lib/rev4a-settings.ts');
const pinScript = compile('app/api/settings/agent-list/route.ts');
const deleteScript = compile('app/api/agents/[id]/route.ts');

class DockerDownError extends Error {}

function fixture(t, listContainers, { busy = new Set() } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-pin-route-'));
  const file = path.join(dataDir, 'settings.json');
  t.after(() => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dataDir);
  });

  const globals = {};
  const info = mock.fn();
  function load(script, dependencies) {
    const exports = {};
    script.runInNewContext({
      exports, globalThis: globals, AbortSignal, console: { info, warn: console.warn },
      process: { pid: process.pid, env: {} }, setTimeout, clearTimeout,
      require(name) {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
        return dependencies[name];
      },
    });
    return exports;
  }

  const settings = load(settingsScript, { fs, path, '@/lib/agent-list-order': { parseAgentSort } });
  const listAgentContainersCached = mock.fn(async options => {
    assert.equal(options.revalidate, true);
    return listContainers();
  });
  const sharedDependencies = {
    'next/server': { NextResponse: Response },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/rev4a-paths': { REV4A_DATA: dataDir, DB_FILE: path.join(dataDir, 'events.db') },
    '@/lib/rev4a-settings': settings,
  };
  const { PUT } = load(pinScript, {
    ...sharedDependencies,
    '@/lib/agent-containers': { DockerDownError, listAgentContainersCached },
    '@/lib/agent-busy': {
      currentBusyReason(id, options) {
        assert.equal(options?.includePreparing, true);
        return busy.has(id) ? 'A recreate of this agent is running' : null;
      },
    },
  });

  return {
    read: () => fs.readFileSync(file, 'utf8'),
    seed(pinned) {
      const contents = JSON.stringify({ timezone: 'UTC', agentList: { sort: 'status', pinned } });
      fs.writeFileSync(file, contents);
      return contents;
    },
    info,
    listAgentContainersCached,
    pin: (agentId, pinned = true) => PUT(new Request('http://localhost/api/settings/agent-list', {
      method: 'PUT', body: JSON.stringify({ agentId, pinned }),
    })),
    deleted: () => globals.__rev4aDeletedAgentIds,
    async deleteAgent(agentId, { failRemoval = false } = {}) {
      const removal = '/containers/test-container?force=true';
      const dockerFetch = mock.fn(async (_method, url) => {
        if (url === removal) {
          assert.equal(globals.__rev4aDeletedAgentIds?.has(agentId), true, 'mark before removal');
          if (failRemoval) throw new Error('Docker request timed out');
        }
      });
      const { DELETE } = load(deleteScript, {
        ...sharedDependencies,
        fs, path, 'better-sqlite3': {}, child_process: { execFile: (_command, args, _options, callback) => {
        // The route removes through the async Docker CLI; map it onto the socket stub's paths.
        const url = args[0] === 'rm' ? `/containers/${args[2]}?force=true` : `/volumes/${args[1] === 'rm' ? args[2] : args[1]}`;
        Promise.resolve().then(() => (dockerFetch)('DELETE', url)).then(() => callback(null, '', ''), error => callback(error, '', ''));
        return { killed: false };
      } },
        '@/lib/container': { isValidAgentId: settings.isValidAgentListId, resolveAgentedContainer: () => 'test-container' },
        '@/lib/agent-busy': { agentBusyReason: async () => null },
        '@/lib/agent-operation': {
          AgentOperationBusyError: class extends Error {},
          runAgentOperation: async (_id, operation) => operation(),
        },
        '@/lib/agent-edit': {},
        '@/lib/agent-read-cache': { invalidateAgentReads() {} },
        '@/lib/cold-backup': { removeColdBackupRestart() {} },
        '@/lib/caddy': { removeAgentDomainPublicPorts: async () => {} },
        '@/lib/credentials/assignments': { deleteAssignmentsForAgent: () => 0 },
        '@/lib/backups-volume': { deleteAgentBackups: async () => [] },
      });
      const response = await DELETE(new Request(`http://localhost/api/agents/${agentId}`, { method: 'DELETE' }), {
        params: Promise.resolve({ id: agentId }),
      });
      const [method, url] = dockerFetch.mock.calls[0]?.arguments ?? [];
      assert.equal(method, 'DELETE');
      assert.equal(url, removal);
      return response;
    },
  };
}

await test('pinning accepts an existing stopped agent', async t => {
  const f = fixture(t, () => [{ agentId: 'stopped', running: false }]);
  const response = await f.pin('stopped');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sort: 'name', pinned: ['stopped'] });
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, ['stopped']);
  assert.equal(f.listAgentContainersCached.mock.callCount(), 1);
});

await test('pinning refuses a missing agent without saving or dropping pins', async t => {
  const f = fixture(t, () => []);
  const original = f.seed(['orphan']);
  const response = await f.pin('missing');
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'This agent no longer exists' });
  assert.equal(f.read(), original);
  assert.equal(f.info.mock.callCount(), 0);
});

await test('a pin waiting for Docker cannot restore the pin cleared by DELETE', async t => {
  const started = Promise.withResolvers();
  const containers = Promise.withResolvers();
  const f = fixture(t, () => {
    started.resolve();
    return containers.promise;
  });
  f.seed(['deleted']);
  const pendingPin = f.pin('deleted');
  await started.promise;
  assert.equal((await f.deleteAgent('deleted')).status, 200);
  const afterDelete = f.read();
  assert.deepEqual(JSON.parse(afterDelete).agentList.pinned, []);

  containers.resolve([{ agentId: 'deleted' }]);
  const response = await pendingPin;
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'This agent no longer exists' });
  assert.equal(f.read(), afterDelete);
});

await test('unpinning skips Docker and removes only the requested pin', async t => {
  const f = fixture(t, () => { throw new DockerDownError(); });
  f.seed(['target', 'orphan']);
  for (const id of ['target', 'already-absent']) {
    const response = await f.pin(id, false);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sort: 'status', pinned: ['orphan'] });
  }
  assert.equal(f.listAgentContainersCached.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, ['orphan']);
});

await test('pinning a saved pin also repairs orphan pins and logs one count', async t => {
  const f = fixture(t, () => [{ agentId: 'kept' }]);
  f.seed(['orphan-a', 'kept', 'orphan-b']);
  const response = await f.pin('kept');
  const agentList = { sort: 'status', pinned: ['kept'] };
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), agentList);
  assert.deepEqual(JSON.parse(f.read()), { timezone: 'UTC', agentList });
  assert.deepEqual(f.info.mock.calls.map(call => call.arguments[0]), ['[agents] dropped 2 pin(s) of deleted agents']);
});

await test('a Docker outage returns 503 without saving or dropping pins', async t => {
  const f = fixture(t, () => { throw new DockerDownError(); });
  const original = f.seed(['orphan']);
  const response = await f.pin('target');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Docker is not answering; try again' });
  assert.equal(f.read(), original);
  assert.equal(f.info.mock.callCount(), 0);
});

await test('repair frees three orphan slots before checking the pin limit', async t => {
  const kept = Array.from({ length: 497 }, (_, i) => `agent_${i}`);
  const pinned = [...kept, 'target'];
  const f = fixture(t, () => pinned.map(agentId => ({ agentId })));
  f.seed(['orphan-a', ...kept, 'orphan-b', 'orphan-c']);
  const response = await f.pin('target');
  const agentList = { sort: 'status', pinned };
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), agentList);
  assert.deepEqual(JSON.parse(f.read()), { timezone: 'UTC', agentList });
  assert.deepEqual(f.info.mock.calls.map(call => call.arguments[0]), ['[agents] dropped 3 pin(s) of deleted agents']);
});

await test('500 existing pins still reject a new pin with 400', async t => {
  const pinned = Array.from({ length: 500 }, (_, i) => `agent_${i}`);
  const f = fixture(t, () => [...pinned, 'target'].map(agentId => ({ agentId })));
  const original = f.seed(pinned);
  const response = await f.pin('target');
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'At most 500 agents can be pinned' });
  assert.equal(f.read(), original);
});

await test('a pin keeps the pin of an agent between containers during a rebuild', async t => {
  const f = fixture(t, () => [{ agentId: 'other' }], { busy: new Set(['rebuilding']) });
  f.seed(['rebuilding', 'gone']);
  const response = await f.pin('other');
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, ['rebuilding', 'other']);
  assert.equal(f.info.mock.calls[0]?.arguments[0], '[agents] dropped 1 pin(s) of deleted agents');
});

await test('an older pin waiting for Docker cannot undo a newer unpin', async t => {
  const started = Promise.withResolvers();
  const containers = Promise.withResolvers();
  const f = fixture(t, () => {
    started.resolve();
    return containers.promise;
  });
  f.seed([]);
  const olderPin = f.pin('target');
  await started.promise;
  const unpin = await f.pin('target', false);
  assert.equal(unpin.status, 200);
  containers.resolve([{ agentId: 'target' }]);
  const response = await olderPin;
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).pinned, []);
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, []);

  // The next pin of the same agent is the latest again and is saved.
  assert.equal((await f.pin('target')).status, 200);
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, ['target']);
});

await test('a failed DELETE does not block pinning the agent that still exists', async t => {
  const f = fixture(t, () => [{ agentId: 'alive' }]);
  f.seed([]);
  const failed = await f.deleteAgent('alive', { failRemoval: true });
  assert.equal(failed.status, 500);
  assert.equal(f.deleted()?.has('alive'), false);
  assert.equal((await f.pin('alive')).status, 200);
  assert.deepEqual(JSON.parse(f.read()).agentList.pinned, ['alive']);
});
