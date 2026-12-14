#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const cpu = require('../lib/agent-cpu-limit.js');
const memory = require('../lib/agent-memory-limit.js');

function load(file, dependencies, globals = {}) {
  const filename = new URL(`../${file}`, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, console: { warn() {} }, setTimeout, clearTimeout, AbortController, AbortSignal,
    process: { pid: 123, env: {} }, ...globals,
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`);
      return dependencies[id];
    },
  }, { filename: filename.pathname });
  return exports;
}

test('validates decimal limits against the host size', () => {
  for (const empty of [null, undefined, '', '  ']) assert.equal(cpu.parseCpuLimitCores(empty, 16), null);
  for (const [input, expected] of [[0.1, 0.1], ['.5', 0.5], [' 2.25 ', 2.25], [2.01, 2.01], [16, 16]]) {
    assert.equal(cpu.parseCpuLimitCores(input, 16), expected);
  }
  for (const invalid of [0, -0.5, '0', 0.09, 16.01, '17']) {
    assert.throws(() => cpu.parseCpuLimitCores(invalid, 16), /between 0.1 and 16 cores/);
  }
  for (const invalid of [0.101, '1.000', '1e0', '0x1', '1,5', '2 cores', '2.', NaN, Infinity, true, [], {}]) {
    assert.throws(() => cpu.parseCpuLimitCores(invalid, 16), /number of cores with at most two decimal places/);
  }
});

test('validates the required API field and explicit removal', () => {
  assert.throws(() => cpu.parseCpuLimitRequest(null, 8), /limitCores is required/);
  assert.throws(() => cpu.parseCpuLimitRequest({}, 8), /limitCores is required/);
  assert.throws(() => cpu.parseCpuLimitRequest({ limitCores: 0 }, 8), /between 0.1 and 8 cores/);
  assert.throws(() => cpu.parseCpuLimitRequest({ limitCores: 8.5 }, 8), /between 0.1 and 8 cores/);
  assert.equal(cpu.parseCpuLimitRequest({ limitCores: null }, 8), null);
  assert.equal(cpu.parseCpuLimitRequest({ limitCores: '  ' }, 8), null);
  assert.equal(cpu.parseCpuLimitRequest({ cpuLimitCores: 4.25 }, 8, 'cpuLimitCores'), 4.25);
});

test('converts and emits decimal arguments, preserving hand-set NanoCpus precision', () => {
  assert.equal(cpu.coresToNanoCpus(2.01), 2_010_000_000);
  assert.equal(cpu.nanoCpusToCores(500_000_000), 0.5);
  for (const none of [undefined, null, 0, -1, 0.25, Infinity, '500000000']) {
    assert.equal(cpu.nanoCpusToCores(none), null);
    assert.deepEqual(cpu.cpuLimitArgs(none), []);
  }
  assert.deepEqual(cpu.cpuLimitArgs(1), ['--cpus', '0.000000001']);
  assert.deepEqual(cpu.cpuLimitArgs(1_234_567_891), ['--cpus', '1.234567891']);
  assert.deepEqual(cpu.cpuLimitArgs(10_000_000_000), ['--cpus', '10']);
});

test('displays the inspected NanoCpus or effective CFS quota', () => {
  assert.equal(cpu.readCpuLimitCores({ NanoCpus: 1_500_000_000 }), 1.5);
  assert.equal(cpu.readCpuLimitCores({ CpuQuota: 37_500, CpuPeriod: 50_000 }), 0.75);
  assert.equal(cpu.readCpuLimitCores({ CpuQuota: 50_000 }), 0.5);
  assert.equal(cpu.readCpuLimitCores({ CpuQuota: -1, CpuPeriod: 50_000 }), null);
  assert.equal(cpu.readCpuLimitCores({ CpusetCpus: '0,3' }), null);
});

test('live updates keep the Docker representation and adjust the CFS period only when necessary', () => {
  assert.deepEqual(cpu.cpuUpdateArgs({}, 2.25), ['--cpus', '2.25']);
  assert.deepEqual(cpu.cpuUpdateArgs({ CpuQuota: 50_000 }, 0.1), ['--cpu-quota', '10000']);
  assert.deepEqual(cpu.cpuUpdateArgs({ CpuPeriod: 2_500 }, 0.5), ['--cpu-quota', '1250']);
  assert.deepEqual(cpu.cpuUpdateArgs({ CpuPeriod: 2_500 }, 0.1), ['--cpu-period', '100000', '--cpu-quota', '10000']);
  assert.deepEqual(cpu.cpuUpdateArgs({ CpuPeriod: 99_999 }, 0.12), ['--cpu-period', '100000', '--cpu-quota', '12000']);
});

test('rebuild carries NanoCpus, legacy quota/period, affinity and shares without conflicting flags', () => {
  assert.deepEqual(cpu.rebuildCpuArgs(undefined), []);
  assert.deepEqual(cpu.rebuildCpuArgs({ NanoCpus: 0, CpuQuota: 0, CpuPeriod: 0, CpusetCpus: '', CpuShares: 0 }), []);
  assert.deepEqual(cpu.rebuildCpuArgs({ NanoCpus: 1_500_000_000 }), ['--cpus', '1.5']);
  assert.deepEqual(cpu.rebuildCpuArgs({ CpuQuota: 37_500, CpuPeriod: 50_000 }), ['--cpu-quota', '37500', '--cpu-period', '50000']);
  assert.deepEqual(cpu.rebuildCpuArgs({ CpuQuota: -1, CpuPeriod: 100_000 }), ['--cpu-quota', '-1', '--cpu-period', '100000']);
  assert.deepEqual(cpu.rebuildCpuArgs({ CpusetCpus: '0,3' }), ['--cpuset-cpus', '0,3']);
  assert.deepEqual(cpu.rebuildCpuArgs({ CpuShares: 768 }), ['--cpu-shares', '768']);
  const pinned = { CpuQuota: 150_000, CpuPeriod: 100_000, CpusetCpus: '0-3', CpuShares: 512 };
  const schedulingArgs = ['--cpuset-cpus', '0-3', '--cpu-shares', '512'];
  assert.deepEqual(cpu.rebuildCpuArgs(pinned, null), schedulingArgs);
  assert.deepEqual(cpu.rebuildCpuArgs({ NanoCpus: 1_500_000_000 }, null), []);
  assert.deepEqual(cpu.rebuildCpuArgs(pinned, 0.5), ['--cpus', '0.5', ...schedulingArgs]);
  assert.deepEqual(cpu.rebuildCpuArgs({ ...pinned, NanoCpus: 600_000_000 }), ['--cpus', '0.6', ...schedulingArgs]);
});

test('create emits the selected cap alongside the memory limit and omits it by default', () => {
  const { buildCreateRunArgs } = load('lib/agent-create-args.ts', { '@/lib/agent-cpu-limit': cpu });
  const params = {
    containerName: 'agent', network: 'bridge', image: 'image', memoryBytes: 536_870_912,
    labels: [], envVars: [], mountFlags: [], portArgs: [],
  };
  assert.ok(!buildCreateRunArgs(params).includes('--cpus'));
  const args = Array.from(buildCreateRunArgs({ ...params, cpuLimitCores: 2.25 }));
  assert.deepEqual(args.slice(args.indexOf('--memory'), -1), ['--memory', '536870912', '--memory-swap', '536870912', '--cpus', '2.25']);
});

/** The real server helper on a given answer of Docker. */
function cpuServer(dockerCoreCount, extra = {}, globals = {}) {
  return load('lib/agent-cpu-limit-server.ts', {
    '@/lib/agent-cpu-limit': cpu,
    '@/lib/agent-images': { dockerCoreCount, ...extra['@/lib/agent-images'] },
    '@/lib/agent-recreate': extra['@/lib/agent-recreate'] ?? {},
  }, { setTimeout, clearTimeout, ...globals });
}

function recreateFixture(engineCores = 4, portHolders = () => new Map()) {
  const calls = [];
  const runs = [];
  const warnings = [];
  const imageId = `sha256:${'a'.repeat(64)}`;
  const module = load('lib/agent-recreate.ts', {
    '@/lib/agent-images': {
      inspectImageId: async () => imageId,
      dockerCoreCount: async (options) => {
        assert.equal(options?.fresh, true, 'a rebuild never uses the kept count');
        calls.push('/info');
        if (engineCores === 'timeout') throw new Error('docker info timed out');
        if (engineCores === 0) throw new Error('Docker did not report its core count');
        return engineCores === 'no network' ? 4 : engineCores;
      },
      runDocker: async (args) => {
        calls.push(args[0]);
        if (args[0] === 'network' && engineCores === 'no network') throw new Error('network bridge not found');
        if (args[0] !== 'run') return;
        runs.push(Array.from(args));
        if (runs.length === 1) throw new Error('test first run failure');
      },
    },
    '@/lib/docker-socket': { dockerFetch: async () => assert.fail('recreate must ask the CLI engine for its cores') },
    '@/lib/agent-ports': { hostPortsFromArgs: () => [3700], portArgsFromBindings: () => [] },
    '@/lib/agent-ports-server': { agentPortsHostIp: () => null, assertPortArgsHostIps: () => {}, getHostPortHolders: async opts => portHolders(opts), describeHolder: name => name },
    '@/lib/agent-setup': { getMountFlags: () => [] }, '@/lib/container': {}, '@/lib/backups-volume': {},
    '@/lib/cold-backup': {}, '@/lib/agent-readiness': {}, '@/app/api/gateway/sync': {},
    '@/lib/agent-recreate-state': {}, '@/lib/agent-busy': {}, '@/lib/agent-memory-limit': memory, '@/lib/agent-stop': {},
  });
  const recreate = (cpuConfig) => module.recreateAgentContainer('agent', {
    HostConfig: { NetworkMode: 'bridge', Memory: 536_870_912, ...cpuConfig },
  }, 'image', { onWarning: (message) => { warnings.push(message); calls.push('warning'); } });
  return { module, recreate, calls, runs, warnings, imageId };
}

test('recreate and its BUG-48 retry use the same inspected CPU flags with memory', async () => {
  const { recreate, runs, imageId } = recreateFixture();
  await recreate({ CpuQuota: 40_000, CpuPeriod: 100_000 });
  assert.equal(runs.length, 2);
  assert.equal(runs[1].at(-1), imageId);
  assert.ok(runs[1].includes('--pull=never'));
  for (const args of runs) {
    assert.deepEqual(args.slice(args.indexOf('--memory'), -1), ['--memory', '536870912', '--cpu-quota', '40000', '--cpu-period', '100000']);
    assert.ok(!args.includes('--cpus'));
  }
});

test('recreate clamps an 8-core bandwidth cap to 4 cores before removal and reuses it on retry', async () => {
  for (const [config, expected] of [
    [{ NanoCpus: 8_000_000_000 }, ['--cpus', '4']],
    [{ CpuQuota: 400_000, CpuPeriod: 50_000 }, ['--cpu-quota', '200000', '--cpu-period', '50000']],
    [{ CpuQuota: 800_000 }, ['--cpu-quota', '400000']],
  ]) {
    const { recreate, calls, runs, warnings, imageId } = recreateFixture();
    await recreate(config);
    assert.deepEqual(calls, ['/info', 'warning', 'rm', 'run', 'rm', 'run']);
    assert.match(warnings[0], /8 cores was reduced.*4 cores/);
    assert.equal(runs[1].at(-1), imageId);
    for (const args of runs) assert.deepEqual(args.slice(args.indexOf('--memory') + 2, -1), expected);
  }
});

test('recreate drops affinity 0-15 on a 4-core engine before removal and never retries it', async () => {
  const { recreate, calls, runs, warnings } = recreateFixture();
  await recreate({ CpusetCpus: '0-15', CpuShares: 512 });
  assert.deepEqual(calls, ['/info', 'warning', 'rm', 'run', 'rm', 'run']);
  assert.match(warnings[0], /"0-15" was dropped.*4 cores/);
  for (const args of runs) assert.deepEqual(args.slice(args.indexOf('--memory') + 2, -1), ['--cpu-shares', '512']);

  const valid = recreateFixture();
  await valid.recreate({ CpusetCpus: '0,2-3' });
  assert.deepEqual(valid.warnings, []);
  for (const args of valid.runs) assert.deepEqual(args.slice(args.indexOf('--memory') + 2, -1), ['--cpuset-cpus', '0,2-3']);
});

test('recreate leaves the old container in place when it cannot verify Docker CPU capacity', async () => {
  const { recreate, calls } = recreateFixture(0);
  await assert.rejects(recreate({ NanoCpus: 8_000_000_000 }), /Docker did not report its core count/);
  assert.deepEqual(calls, ['/info']);
});

test('BUG-58: a rebuild can be planned first; the plan is not read again, the ports are', async () => {
  const agent = { HostConfig: { NetworkMode: 'bridge', Memory: 536_870_912, NanoCpus: 1_000_000_000 } };
  const slow = recreateFixture('timeout');
  await assert.rejects(slow.module.prepareAgentRebuild('agent', agent), /Cannot verify CPU settings for the rebuild: docker info timed out/);
  const noNetwork = recreateFixture('no network');
  await assert.rejects(noNetwork.module.prepareAgentRebuild('agent', agent), /Docker network bridge: network bridge not found/);
  const taken = recreateFixture(4, opts => {
    assert.equal(opts.strict, true, 'a failed read is not a free port');
    return new Map([[3700, 'other']]);
  });
  await assert.rejects(taken.module.prepareAgentRebuild('agent', agent), /already published by other.*nothing was changed/);
  assert.deepEqual([slow.calls, taken.calls], [['/info'], ['/info', 'network']], 'only reads');

  let holders = new Map();
  const h = recreateFixture(4, () => holders);
  const plan = await h.module.prepareAgentRebuild('agent', agent);
  await h.module.recreateAgentContainer('agent', agent, 'image', { plan });
  assert.deepEqual(h.calls, ['/info', 'network', 'rm', 'run', 'rm', 'run']);
  const direct = recreateFixture();
  await direct.recreate({ NanoCpus: 1_000_000_000 });
  assert.deepEqual(h.runs, direct.runs, 'same docker run as without a plan');

  holders = new Map([[3700, 'late']]);
  h.calls.length = 0;
  await assert.rejects(h.module.recreateAgentContainer('agent', agent, 'image', { plan }),
    /^Error: Port 3700 is already published by late\. The agent stays stopped\. Free the port, then use Roll back again\.$/);
  assert.deepEqual(h.calls, [], 'the old container is not removed');
});

test('old defaults read as no CPU cap and writes of either field preserve the other', () => {
  let contents = '{"memoryLimitMb":2048}';
  const { readAgentDefaults, writeAgentDefaults } = load('lib/agent-defaults.ts', {
    fs: {
      readFileSync: () => contents,
      mkdirSync: () => {},
      writeFileSync: (_file, next) => { contents = next; },
      renameSync: () => {},
    },
    path: require('node:path'),
    '@/lib/rev4a-paths': { REV4A_DATA: '/fixture' },
    '@/lib/agent-memory-limit': memory, '@/lib/agent-cpu-limit': cpu,
  });
  assert.equal(readAgentDefaults().cpuLimitCores, null);
  writeAgentDefaults({ cpuLimitCores: 1.5 });
  assert.deepEqual(JSON.parse(contents), { memoryLimitMb: 2048, cpuLimitCores: 1.5 });
  writeAgentDefaults({ memoryLimitMb: null });
  assert.deepEqual(JSON.parse(contents), { memoryLimitMb: null, cpuLimitCores: 1.5 });
});

test('defaults PUT never overwrites an unreadable file and repairs an invalid one', async () => {
  let contents = '{"memoryLimitMb":2048,"cpuLimitCores":2.25}';
  let readError;
  const mutations = [];
  const defaults = load('lib/agent-defaults.ts', {
    fs: {
      readFileSync: () => {
        if (readError) throw Object.assign(new Error('Fixture read failure'), { code: readError });
        return contents;
      },
      mkdirSync: () => mutations.push('mkdir'),
      writeFileSync: (_file, next) => { mutations.push('write'); contents = next; },
      renameSync: () => mutations.push('rename'),
    },
    path: require('node:path'),
    '@/lib/rev4a-paths': { REV4A_DATA: '/fixture' },
    '@/lib/agent-memory-limit': memory, '@/lib/agent-cpu-limit': cpu,
  });
  const { GET, PUT } = load('app/api/agent-defaults/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/agent-defaults': defaults, '@/lib/agent-cpu-limit': cpu,
    '@/lib/agent-memory-limit': memory, '@/lib/agent-cpu-limit-server': cpuServer(async () => 4),
  });
  const url = 'http://localhost/api/agent-defaults';
  const update = () => PUT(new Request(url, { method: 'PUT', body: '{"memoryLimitMb":4096}' }));
  // A file that cannot be read is never overwritten: the value the write promises to keep is unknown.
  readError = 'EACCES';
  assert.deepEqual(await (await GET(new Request(url))).json(), { memoryLimitMb: null, cpuLimitCores: null, hostCores: 4 });
  assert.equal((await update()).status, 500);
  assert.equal(contents, '{"memoryLimitMb":2048,"cpuLimitCores":2.25}');
  assert.deepEqual(mutations, []);
  readError = undefined;
  // Invalid JSON or an invalid stored value reads as none and the save repairs it.
  for (const [disk, keptCpu] of [['{invalid JSON', null], ['{"cpuLimitCores":"invalid"}', null], ['{"memoryLimitMb":100,"cpuLimitCores":1.5}', 1.5]]) {
    contents = disk;
    mutations.length = 0;
    const repaired = await update();
    assert.equal(repaired.status, 200);
    assert.deepEqual(await repaired.json(), { memoryLimitMb: 4096, cpuLimitCores: keptCpu, hostCores: 4 });
    assert.deepEqual(mutations, ['mkdir', 'write', 'rename']);
  }
  mutations.length = 0;
  readError = 'ENOENT';
  const response = await update();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { memoryLimitMb: 4096, cpuLimitCores: null, hostCores: 4 });
  assert.deepEqual(mutations, ['mkdir', 'write', 'rename']);
});

test('the CPU inspect deadline aborts an in-flight Docker inspect request', async () => {
  let markInspectStarted;
  const inspectStarted = new Promise((resolve) => { markInspectStarted = resolve; });
  const { inspectAgentContainer } = load('lib/agent-recreate.ts', {
    '@/lib/agent-images': {}, '@/lib/agent-ports': {}, '@/lib/agent-ports-server': {},
    '@/lib/agent-setup': {}, '@/lib/container': {}, '@/lib/backups-volume': {}, '@/lib/cold-backup': {},
    '@/lib/agent-readiness': {}, '@/app/api/gateway/sync': {}, '@/lib/agent-recreate-state': {},
    '@/lib/agent-busy': {}, '@/lib/agent-memory-limit': memory, '@/lib/agent-stop': {},
    '@/lib/docker-socket': {
      dockerFetch: async (_method, path, _timeout, signal) => {
        if (path.startsWith('/containers/json?')) {
          assert.ok(signal);
          return [{ Id: 'container' }];
        }
        assert.equal(path, '/containers/container/json');
        markInspectStarted(signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    },
  });
  let expire;
  const { inspectCpuLimit } = load('lib/agent-cpu-limit-server.ts', {
    '@/lib/agent-cpu-limit': cpu,
    '@/lib/agent-images': {}, '@/lib/agent-recreate': { inspectAgentContainer },
  }, {
    setTimeout: (callback, ms) => { assert.equal(ms, 5000); expire = callback; },
  });
  const pending = inspectCpuLimit('agent');
  const inspectSignal = await inspectStarted;
  assert.equal(inspectSignal.aborted, false);
  expire();
  await assert.rejects(pending, /Docker inspect timed out/);
  assert.equal(inspectSignal.aborted, true);
});

test('memory and CPU rebuilds respect the shared rollback hold', async () => {
  const updateState = load('lib/agent-update-state.ts', {
    '@/lib/agent-job-state': { createJobState: () => ({}) }, '@/lib/db': {},
    '@/lib/cron-account-adoption-state': {}, '@/lib/agent-update-resolution': {}, '@/lib/agent-update-cron': {},
  });
  const resolution = load('lib/agent-update-resolution.ts', {});
  const message = "A rollback that did not finish may have left this agent's data half restored, so it stays stopped. Use Roll back in its OpenClaw Version section to restore the pre-update backup, or restore another backup if that one is damaged.";
  let version = '2026.10.10';
  let update = {
    status: 'interrupted', error: resolution.INTERRUPTED_ROLLBACK, from_version: '2026.9.9',
    backup_file: 'pre-update.tar.gz', rollback_phase: 'extracted',
  };
  const recovery = load('lib/agent-update.ts', {
    'node:crypto': {}, 'node:fs': {}, 'node:path': {},
    '@/lib/docker-exec': {}, '@/lib/container': {}, '@/lib/gateway-cli': {}, '@/lib/agent-versions': {},
    '@/lib/agent-images': {
      runDocker: async args => { assert.equal(args[0], 'ps'); },
      listLocalAgentImages: async () => [],
      containerOpenClawVersion: async (container) => {
        assert.equal(container.running, false);
        return version;
      },
    },
    '@/lib/agent-power': {}, '@/lib/backups': { isArchiveName: () => false },
    '@/lib/backups-volume': { locateBackup: async () => 'dir' }, '@/lib/cold-backup': {},
    '@/lib/agent-recreate': {}, '@/lib/agent-setup': {}, '@/lib/agent-readiness': {}, '@/app/api/gateway/sync': {},
    '@/lib/agent-update-state': { ...updateState, latestUpdate: () => update },
    '@/lib/agent-update-resolution': resolution, '@/lib/agent-update-cron': {}, '@/lib/agent-busy': {},
    '@/lib/agent-recreate-state': {}, '@/lib/agent-restore-state': { latestRestore: () => null }, '@/lib/agent-update-later-job': {},
    '@/lib/credentials/delivery': {}, '@/lib/agent-update-cron-account': {}, '@/lib/backup-cron-evidence': {},
    '@/lib/redact-secret': {}, '@/lib/rev4a-paths': {}, '@/lib/agent-resource-preflight': {},
  });
  const rebuilds = [];
  const completed = [];
  const recovered = [];
  const edit = load('lib/agent-edit.ts', {
    '@/lib/container': { isValidAgentId: () => true },
    '@/lib/agent-ports': {}, '@/lib/agent-ports-server': {},
    '@/lib/agent-images': { resolveEditImage: async () => 'current-image' },
    '@/lib/agent-recreate': {
      isAgentPoweredOn: container => container.State.Running,
      inspectAgentContainer: async () => ({ Id: 'container', Name: '/agent', State: { Running: false } }),
      recreateAgentContainer: async (_id, container, target, opts) => { rebuilds.push([container.Id, target, opts]); return { started: true }; },
      startAndVerifyContainer: async (...args) => { recovered.push(args); return { ok: true }; },
    },
    '@/lib/agent-busy': { agentBusyReason: async () => null },
    '@/lib/agent-readiness': { waitForGatewayReady: async () => true },
    '@/lib/agent-setup': { applyRuntimeConfig: async () => {} },
    '@/app/api/gateway/sync': { patchRev4aProvider: async () => {} },
    '@/lib/agent-update': recovery,
    '@/lib/agent-operation': { AgentOperationBusyError: class extends Error {}, runAgentOperation: async (_id, run) => run() },
    '@/lib/agent-edit-state': {
      isEditActive: () => false,
      activeEditAgentIds: () => new Set(['agent']), markInterruptedEdits: () => 1,
      latestEdit: () => ({ was_running: 1 }),
      insertEdit: () => rebuilds.length + 1,
      updateEditRow: (_id, row) => completed.push(row.status),
    },
  });
  const changes = [{ displayName: 'Renamed' }, { portRange: '3700' }, { cpuLimitCores: null }, { cpuLimitCores: 1.5 }, { removeMemoryLimit: true }];
  for (const change of changes) await assert.rejects(edit.startAgentEdit('agent', change), { message });
  version = null;
  await assert.rejects(edit.startAgentEdit('agent', { cpuLimitCores: null }), { message });
  assert.deepEqual(rebuilds, []);
  update = { ...update, status: 'rollback_failed', error: 'boom', rollback_phase: null };
  version = update.from_version;
  await assert.rejects(edit.startAgentEdit('agent', { cpuLimitCores: null }), { message });
  assert.deepEqual(rebuilds, []);
  console.log(`EDIT_ROLLBACK_HOLD ${message} rebuilds=${rebuilds.length}`);
  assert.equal(await edit.recoverInterruptedEdits(), 1);
  assert.deepEqual(recovered, []);
  update = { ...update, status: 'interrupted', error: resolution.INTERRUPTED_ROLLBACK, rollback_phase: 'extracted' };
  assert.equal(await edit.recoverInterruptedEdits(), 1);
  assert.deepEqual(recovered, [['agent', 'agent', false, 'container']]);
  console.log(`EDIT_RECOVERY ${JSON.stringify(recovered)}`);
  assert.equal(await edit.startAgentEdit('agent', { cpuLimitCores: null }), 1);
  await new Promise(setImmediate);
  update = null;
  assert.equal(await edit.startAgentEdit('agent', { removeMemoryLimit: true }), 2);
  await new Promise(setImmediate);
  assert.deepEqual(completed, ['done', 'done']);
  assert.equal(rebuilds[0][2].cpuLimitCores, null);
  assert.equal(rebuilds[1][2].memoryLimitMb, null);
});

test('CPU API validates before writes, updates live under a claim and uses an edit for removal', async () => {
  const calls = [];
  let current = { Id: 'container', HostConfig: { NanoCpus: 1_000_000_000 } };
  let busy = null;
  let engine = async () => 8;
  const server = cpuServer(() => engine(), {
    '@/lib/agent-images': { runDocker: async (args) => { calls.push(Array.from(args)); } },
    '@/lib/agent-recreate': { inspectAgentContainer: async () => current },
  });
  const { GET, PUT } = load('app/api/agents/[id]/cpu-limit/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null }, '@/lib/container': { isValidAgentId: () => true },
    '@/lib/agent-busy': {
      agentBusyReason: async () => busy,
      claimCpuLimit: () => { calls.push('claim'); return null; },
      releaseCpuLimit: () => { calls.push('release'); },
    },
    '@/lib/agent-cpu-limit': cpu, '@/lib/agent-cpu-limit-server': server,
    '@/lib/agent-edit': {
      EditRefusedError: class extends Error {},
      startAgentEdit: async (_id, options) => { calls.push(['edit', options.cpuLimitCores]); return 7; },
    },
  });
  const params = { params: Promise.resolve({ id: 'agent' }) };
  const url = 'http://localhost/api/agents/agent/cpu-limit';
  const put = (limit) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(limit) }), params);
  const read = await GET(new Request(url), params);
  assert.deepEqual(await read.json(), { limitCores: 1, hostCores: 8, cpusetCpus: null });
  assert.equal((await put({ limitCores: 8.01 })).status, 400);
  assert.equal((await put({})).status, 400);
  busy = 'A recreate of this agent is running';
  assert.equal((await put({ limitCores: 2 })).status, 409);
  assert.deepEqual(calls, []);
  busy = null;
  assert.equal((await put({ limitCores: 0.5 })).status, 200);
  assert.deepEqual(calls.splice(0), ['claim', ['update', '--cpus', '0.5', 'container'], 'release']);
  assert.equal((await put({ limitCores: '' })).status, 202);
  assert.deepEqual(calls.splice(0), ['claim', 'release', ['edit', null]]);
  current = { Id: 'container', HostConfig: { CpuQuota: 50_000, CpuPeriod: 100_000 } };
  assert.equal((await put({ limitCores: 2 })).status, 200);
  assert.deepEqual(calls.splice(0), ['claim', ['update', '--cpu-quota', '200000', 'container'], 'release']);

  // BUG-56: the page still loads, a limit is refused before any claim, and removing one needs no count.
  engine = async () => { throw new Error('docker info timed out'); };
  assert.deepEqual(await (await GET(new Request(url), params)).json(), { limitCores: 0.5, hostCores: null, cpusetCpus: null });
  const refused = await put({ limitCores: 2 });
  assert.equal(refused.status, 503);
  assert.match((await refused.json()).error, /did not report how many cores/);
  assert.equal((await put({ limitCores: 'many' })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await put({ limitCores: null })).status, 202);
  assert.deepEqual(calls, ['claim', 'release', ['edit', null]]);
});

test('BUG-56: the defaults check a CPU value against Docker and never need it for anything else', async () => {
  let written = null;
  let engine = async () => 2;
  const { GET, PUT } = load('app/api/agent-defaults/route.ts', {
    'next/server': { NextResponse: Response }, '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/agent-defaults': { readAgentDefaults: () => ({ memoryLimitMb: null, cpuLimitCores: 6 }), writeAgentDefaults: patch => { written = patch; return { memoryLimitMb: null, cpuLimitCores: 6, ...patch }; } },
    '@/lib/agent-cpu-limit': cpu, '@/lib/agent-memory-limit': memory, '@/lib/agent-cpu-limit-server': cpuServer(() => engine()),
  });
  const url = 'http://localhost/api/agent-defaults';
  const put = body => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(body) }));
  assert.deepEqual(await (await GET(new Request(url))).json(), { memoryLimitMb: null, cpuLimitCores: 6, hostCores: 2 }, 'a default saved above the count is shown as it is');
  const tooMany = await put({ cpuLimitCores: 3 });
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /between 0\.1 and 2 cores/);
  engine = async () => { throw new Error('docker info timed out'); };
  assert.equal((await put({ cpuLimitCores: 1 })).status, 503);
  assert.equal(written, null);
  for (const body of [{ memoryLimitMb: 4096 }, { cpuLimitCores: null }]) {
    const saved = await put(body);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).hostCores, null);
    assert.deepEqual({ ...written }, body);
  }
});

test('BUG-56: a page shows an unknown count after 3 seconds instead of waiting for Docker', async () => {
  let fire;
  const server = cpuServer(() => new Promise(() => {}), {}, { setTimeout: (fn, ms) => { assert.equal(ms, 3_000); fire = fn; }, clearTimeout: () => {} });
  const shown = server.displayCoreCount();
  fire();
  assert.equal(await shown, null);
});

test('BUG-56: one docker info serves callers for 30 seconds; a rebuild and a failure ask again', async () => {
  const source = fs.readFileSync(new URL('../lib/agent-images.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source.slice(source.indexOf('const CORE_COUNT_TTL_MS')), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let now = 1_000_000;
  let reads = 0;
  let answer = '2';
  const module = { exports: {} };
  vm.runInNewContext(code, { exports: module.exports, module, Error, Number, Promise, Date: { now: () => now }, runDocker: async (args, opts) => {
    assert.deepEqual(Array.from(args), ['info', '--format', '{{.NCPU}}']);
    assert.equal(opts.timeoutMs, 10_000);
    reads++;
    if (answer === 'timeout') throw new Error('docker info timed out');
    if (typeof answer === 'function') answer = await new Promise(answer);
    for (const line of String(answer).split('\n')) opts.onStdout(line);
  } });
  const { dockerCoreCount } = module.exports;
  assert.deepEqual(Array.from(await Promise.all([dockerCoreCount(), dockerCoreCount()])), [2, 2]);
  now += 29_999;
  assert.equal(await dockerCoreCount(), 2);
  assert.equal(reads, 1);
  answer = '4';
  assert.equal(await dockerCoreCount({ fresh: true }), 4);
  assert.equal(await dockerCoreCount(), 4);
  assert.equal(reads, 2);
  now += 30_000;
  for (const [next, expected] of [['timeout', /timed out/], ['', /did not report/], ['0', /did not report/], ['1.5', /did not report/], ['0x10', /did not report/], ['2\n99', /did not report/]]) {
    answer = next;
    await assert.rejects(dockerCoreCount(), expected);
  }
  answer = '6';
  assert.equal(await dockerCoreCount(), 6);
  assert.equal(reads, 9);

  // A slow earlier read ends after a fresh one: it neither replaces its answer nor hides its failure.
  for (const fresh of ['2', 'timeout']) {
    now += 30_000;
    let finish;
    answer = resolve => { finish = resolve; };
    const slow = dockerCoreCount();
    answer = fresh;
    await dockerCoreCount({ fresh: true }).catch(() => {});
    finish('8');
    assert.equal(await slow, 8);
    answer = '3';
    assert.equal(await dockerCoreCount(), fresh === '2' ? 2 : 3);
  }
});

test('live CPU writes and lifecycle preflight exclude each other before Docker inspect', async () => {
  const busy = load('lib/agent-busy.ts', {
    '@/lib/cold-backup': { isColdBackupClaimed: () => false, isColdBackupRunning: async () => false },
    '@/lib/agent-update-state': { isUpdateActive: () => false },
    '@/lib/agent-recreate-state': { isRecreateActive: () => false },
    '@/lib/agent-restore-state': { isRestoreActive: () => false },
    '@/lib/agent-edit-state': { isEditActive: () => false },
    '@/lib/subscription-login': { isLoginActive: () => false },
    '@/lib/subscription-actions': { actionBusyReason: () => null },
  });
  let resolveInspect;
  const inspect = new Promise((resolve) => { resolveInspect = resolve; });
  let inspections = 0;
  const { startAgentEdit } = load('lib/agent-edit.ts', {
    '@/lib/container': { isValidAgentId: () => true },
    '@/lib/agent-ports': {}, '@/lib/agent-ports-server': {}, '@/lib/agent-images': {},
    '@/lib/agent-recreate': { inspectAgentContainer: () => { inspections++; return inspect; } },
    '@/lib/agent-busy': busy, '@/lib/agent-readiness': {}, '@/lib/agent-setup': {},
    '@/app/api/gateway/sync': {}, '@/lib/agent-edit-state': { isEditActive: () => false },
  });
  const edit = startAgentEdit('agent', { displayName: 'Renamed' });
  assert.match(busy.claimCpuLimit('agent'), /lifecycle operation/);
  assert.equal(busy.claimMemoryLimit('agent'), false);
  resolveInspect(null);
  await assert.rejects(edit, /No container found/);
  assert.equal(inspections, 1);
  assert.equal(busy.claimCpuLimit('agent'), null);
  assert.equal(busy.claimMemoryLimit('agent'), false);
  await assert.rejects(startAgentEdit('agent', { displayName: 'Renamed' }), /CPU limit change/);
  assert.equal(inspections, 1);
  busy.releaseCpuLimit('agent');
  assert.equal(busy.claimMemoryLimit('agent'), true);
  assert.match(busy.claimCpuLimit('agent'), /memory limit change/);
  busy.releaseMemoryLimit('agent');
});
