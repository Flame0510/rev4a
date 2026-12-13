#!/usr/bin/env node
/** BUG-55: an Edit never changes whether the agent is on. Real edit, recreate and job-row code, mocked Docker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after as afterAll, test } from 'node:test';
import { initializeRev4aDb } from '../lib/db-bootstrap.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Database = require('better-sqlite3');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function load(file, dependencies = {}, extra = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console, process, Error, Set, Object, Array, Map, Number, Promise, Buffer, AbortSignal, Date, setTimeout, clearTimeout, ...extra,
    require: (name) => { assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency in ${file}: ${name}`); return dependencies[name]; },
  }, { filename: file });
  return module.exports;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-edit-power-'));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
let databases = 0;
const newDbPath = () => path.join(dataDir, `${++databases}.db`);
/** The schema runs at every open, as in lib/db.ts. */
function openDb(file) {
  initializeRev4aDb(file);
  return new Database(file);
}
function query(file, sql) {
  const db = openDb(file);
  try { const statement = db.prepare(sql); return statement.reader ? statement.get() : statement.run(); } finally { db.close(); }
}

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const OFF = { Running: false, Restarting: false, Status: 'exited' };
const ON = { Running: true, Restarting: false, Status: 'running' };

/** `failures`: how many of the first container creations fail. `afterWait`: the state once a background power command ended. */
function fixture(state, { failures = 0, afterWait, duringPorts, reread } = {}) {
  const dbPath = newDbPath();
  const docker = [];
  const after = [];
  const started = [];
  let waited = false;
  let current = { Id: 'old', Name: '/agent_x', State: state, Config: { Env: [] }, HostConfig: {
    NetworkMode: 'bridge', Memory: 536_870_912, NanoCpus: 1_000_000_000,
    PortBindings: { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '3700' }] },
  } };
  const jobState = load('lib/agent-job-state.ts', { '@/lib/db': { openDb: () => openDb(dbPath) } });
  const editState = load('lib/agent-edit-state.ts', { '@/lib/agent-job-state': jobState });
  const ports = load('lib/agent-ports.ts');
  const images = {
    inspectImageId: async () => IMAGE_ID, resolveEditImage: async () => 'image',
    runDocker: async (args, opts) => {
      if (args[0] === 'info') { opts.onStdout?.('4'); return; }
      docker.push(Array.from(args));
      if ((args[0] === 'run' || args[0] === 'create') && failures-- > 0) throw new Error('transient');
    },
  };
  const recreate = load('lib/agent-recreate.ts', {
    '@/lib/agent-images': images, '@/lib/agent-ports': ports,
    '@/lib/docker-socket': { dockerFetch: async (_method, url) => {
      // After the wait, the label lookup would find another container: the rebuild must read its own.
      if (url.startsWith('/containers/json')) return [{ Id: waited ? 'other' : 'old' }];
      if (url === '/containers/other/json') return { ...current, Id: 'other', State: ON };
      assert.equal(url, '/containers/old/json');
      if (waited && reread) return reread();
      return current;
    } },
    '@/lib/agent-ports-server': { getHostPortHolders: async () => { if (duringPorts) current = { ...current, State: duringPorts }; return new Map(); }, describeHolder: () => '', agentPortsHostIp: () => null, assertPortArgsHostIps: () => {} },
    '@/lib/agent-setup': { getMountFlags: () => [] }, '@/lib/container': {}, '@/lib/backups-volume': {}, '@/lib/cold-backup': {},
    '@/lib/agent-readiness': {}, '@/app/api/gateway/sync': {}, '@/lib/agent-recreate-state': {}, '@/lib/agent-busy': {},
    '@/lib/agent-memory-limit': require('../lib/agent-memory-limit.js'), '@/lib/agent-cpu-limit': require('../lib/agent-cpu-limit.js'),
    '@/lib/agent-stop': { removeAgentContainer: async () => { docker.push(['rm-old']); }, stopAgentContainer: async () => {} },
  }, { __rev4aWaitForBackgroundPower: async () => { waited = true; if (afterWait) current = { ...current, State: afterWait }; } });
  const edit = load('lib/agent-edit.ts', {
    '@/lib/container': { isValidAgentId: () => true }, '@/lib/agent-ports': ports,
    '@/lib/agent-ports-server': { getUsedHostPorts: async () => new Set(), agentPortsHostIp: () => null },
    '@/lib/agent-images': images,
    '@/lib/agent-recreate': { ...recreate, startAndVerifyContainer: async (id) => { started.push(id); return { ok: true }; } },
    '@/lib/agent-busy': { agentBusyReason: async () => null },
    '@/lib/agent-update': { editRecoveryBlockReason: async () => null },
    '@/lib/agent-operation': { AgentOperationBusyError: class extends Error {}, runAgentOperation: async (_id, run) => run() },
    '@/lib/agent-readiness': { waitForGatewayReady: async () => { after.push('ready'); return true; } },
    '@/lib/agent-setup': { applyRuntimeConfig: async () => { after.push('config'); } },
    '@/app/api/gateway/sync': { patchRev4aProvider: async () => { after.push('provider'); } },
    '@/lib/agent-edit-state': editState,
  });
  const run = async (change) => {
    await edit.startAgentEdit('agent_x', change);
    for (let i = 0; i < 200 && edit.agentEditView('agent_x').status === 'rebuilding'; i++) await new Promise(setImmediate);
    return edit.agentEditView('agent_x');
  };
  const commands = () => docker.map(args => args[0]).filter(name => ['run', 'create', 'start'].includes(name));
  return { dbPath, docker, after, started, edit, editState, recreate, run, commands, container: () => current };
}

const CHANGES = {
  name: { displayName: 'Renamed' }, ports: { portRange: '3710-3719' },
  'memory limit removal': { removeMemoryLimit: true }, 'CPU limit removal': { cpuLimitCores: null },
};
for (const [name, change] of Object.entries(CHANGES)) {
  test(`${name}: a stopped agent gets its new container and is not started`, async () => {
    const h = fixture(OFF);
    const view = await h.run(change);
    assert.deepEqual([view.status, view.error, view.wasRunning], ['done', null, false]);
    assert.deepEqual(h.commands(), ['create']);
    assert.ok(!h.docker.find(args => args[0] === 'create').includes('-d'), 'docker create has no -d flag');
    assert.deepEqual(h.after, [], 'nothing waits for, or patches, an agent that is off');
  });
  test(`${name}: a running agent comes back as before`, async () => {
    const h = fixture(ON);
    const view = await h.run(change);
    assert.deepEqual([view.status, view.error, view.wasRunning], ['done', null, true]);
    assert.deepEqual(h.commands(), ['run']);
    assert.deepEqual(h.after, ['ready', 'config', 'provider']);
  });
}

test('apart from the start, the created container has the arguments of a started one', async () => {
  const off = fixture(OFF), on = fixture(ON);
  await off.run({ displayName: 'Renamed' });
  await on.run({ displayName: 'Renamed' });
  assert.deepEqual(off.docker.find(args => args[0] === 'create').slice(1), on.docker.find(args => args[0] === 'run').slice(2));
});

test('the retry of a stopped agent also creates, without a pull', async () => {
  const h = fixture(OFF, { failures: 1 });
  assert.equal((await h.run({ displayName: 'Renamed' })).status, 'done');
  assert.deepEqual(h.commands(), ['create', 'create']);
  assert.equal(h.docker.findLast(args => args[0] === 'create')[1], '--pull=never');
});

test('an agent in a restart loop counts as on', async () => {
  const h = fixture({ Running: false, Restarting: true, Status: 'restarting' });
  assert.equal((await h.run({ displayName: 'Renamed' })).wasRunning, true);
  assert.deepEqual(h.commands(), ['run']);
});

test('a slow Start or Stop that lands before the rebuild decides', async () => {
  const start = fixture(OFF, { afterWait: ON });
  await start.run({ displayName: 'Renamed' });
  assert.deepEqual(start.commands(), ['run']);
  assert.deepEqual(start.after, ['ready', 'config', 'provider']);
  const stop = fixture(ON, { afterWait: OFF });
  await stop.run({ displayName: 'Renamed' });
  assert.deepEqual(stop.commands(), ['create']);
  const late = fixture(ON, { duringPorts: OFF });
  await late.run({ displayName: 'Renamed' });
  assert.deepEqual(late.commands(), ['create'], 'a Stop during the port check counts too');
});

test('an edit that cannot read the power state again fails before it removes anything', async () => {
  const answers = [() => { throw new Error('timed out with a secret'); }, () => null, () => ({}), () => ({ Id: 'old', State: {} }), () => ({ Id: 'other', State: ON })];
  for (const reread of answers) {
    const h = fixture(ON, { reread });
    const view = await h.run({ displayName: 'Renamed' });
    assert.equal(view.status, 'failed');
    assert.match(view.error, /did not say whether the agent is running\. Nothing was changed/);
    assert.ok(!view.error.includes('secret'));
    assert.deepEqual(h.docker, []);
  }
});

test('other rebuilds (update, rollback, recreate, move and start) still start a stopped agent', async () => {
  const h = fixture(OFF);
  assert.equal((await h.recreate.recreateAgentContainer('agent_x', h.container(), 'image')).started, true);
  assert.deepEqual(h.commands(), ['run']);
});

test('the startup recovery starts only an agent that was on, or one of unknown state', async () => {
  for (const [wasRunning, expected] of [[0, []], [1, ['agent_x']], [null, ['agent_x']]]) {
    const h = fixture(OFF);
    h.editState.insertEdit('agent_x', 'Renamed', null, false, wasRunning === 1);
    if (wasRunning === null) query(h.dbPath, 'UPDATE agent_edits SET was_running = NULL');
    assert.equal(await h.edit.recoverInterruptedEdits(), 1);
    assert.deepEqual(h.started, expected, `was_running ${wasRunning}`);
    assert.equal(h.edit.agentEditView('agent_x').status, 'interrupted');
  }
});

test('the startup recovery leaves an agent in a restart loop to Docker', async () => {
  const h = fixture({ Running: false, Restarting: true, Status: 'restarting' });
  h.editState.insertEdit('agent_x', 'Renamed', null, false, true);
  await h.edit.recoverInterruptedEdits();
  assert.deepEqual(h.started, []);
});

test('a database from an older release gets the column once and keeps its rows', () => {
  const file = newDbPath();
  const old = openDb(file);
  old.exec('ALTER TABLE agent_edits DROP COLUMN was_running');
  old.prepare("INSERT INTO agent_edits (agent_id, status, started_at, updated_at) VALUES ('agent_x', 'done', 1, 1)").run();
  old.close();
  assert.deepEqual(query(file, 'SELECT agent_id, was_running FROM agent_edits'), { agent_id: 'agent_x', was_running: null });
  assert.equal(query(file, 'SELECT COUNT(*) AS n FROM agent_edits').n, 1);
});
