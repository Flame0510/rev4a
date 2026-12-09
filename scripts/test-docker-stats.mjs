#!/usr/bin/env node
/**
 * Tests for lib/docker-stats.js — the parsing, the rate arithmetic and the container sampler
 * behind the System page's per-container consumption. No Docker, no database: the sampler is
 * given a fake Docker. Run it with
 *
 *   node scripts/test-docker-stats.mjs
 *
 * It exits non-zero on the first failing case and is also picked up by npm test.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = createRequire(import.meta.url)(path.join(ROOT, 'lib', 'docker-stats.js'));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n${e?.stack || e}`);
    process.exit(1);
  }
}

// ── parsing ──────────────────────────────────────────────────────────────────
await test('working set: usage minus inactive_file (cgroup v2)', () => {
  assert.equal(S.workingSetBytes({ usage: 1000, stats: { inactive_file: 300 } }), 700);
});
await test('working set: total_inactive_file (cgroup v1)', () => {
  assert.equal(S.workingSetBytes({ usage: 1000, stats: { total_inactive_file: 400 } }), 600);
});
await test('working set never negative, null when unknown', () => {
  assert.equal(S.workingSetBytes({ usage: 100, stats: { inactive_file: 500 } }), 0);
  assert.equal(S.workingSetBytes({}), null);
});
await test('network and block I/O sums, v1 and v2 op names', () => {
  assert.deepEqual(S.sumNetwork({ a: { rx_bytes: 1, tx_bytes: 2 }, b: { rx_bytes: 10, tx_bytes: 20 } }), { rx: 11, tx: 22 });
  assert.deepEqual(S.sumNetwork(undefined), { rx: null, tx: null });
  assert.deepEqual(S.sumBlockIo({ io_service_bytes_recursive: [{ op: 'read', value: 5 }, { op: 'Write', value: 7 }, { op: 'sync', value: 9 }] }), { rd: 5, wr: 7 });
});
await test('stats without a CPU figure (stopped, just started) give no counters', () => {
  assert.equal(S.readCounters({}, 1), null);
});
await test('cleanName strips control characters and falls back', () => {
  assert.equal(S.cleanName('a\tb\nc', 'x'), 'a b c');
  assert.equal(S.cleanName('  ', 'x'), 'x');
});
await test('primaryName: the name with one leading slash, whatever the order (legacy links)', () => {
  assert.equal(S.primaryName(['/db']), 'db');
  assert.equal(S.primaryName(['/app/db', '/db']), 'db');
  assert.equal(S.primaryName(['/db', '/app/db']), 'db');
  assert.equal(S.primaryName(['/app/db']), '');
  assert.equal(S.primaryName(undefined), '');
});

// ── rates ────────────────────────────────────────────────────────────────────
const c1 = { t: 0, cpuNs: 0, rx: 100, tx: 100, rd: 0, wr: 0 };
const c2 = { t: 10_000, cpuNs: 2e9, rx: 600, tx: 100, rd: 1000, wr: 0 };
await test('rates: 2 CPU-seconds in 10 s is 0.2 cores; bytes per second', () => {
  const r = S.ratesBetween(c1, c2);
  assert.equal(r.cpuCores, 0.2);
  assert.equal(r.rxBps, 50);
  assert.equal(r.txBps, 0);
  assert.equal(r.rdBps, 100);
});
await test('rates: no earlier reading, or a window under a second, is null', () => {
  assert.deepEqual(S.ratesBetween(null, c2), { cpuCores: null, rxBps: null, txBps: null, rdBps: null, wrBps: null });
  assert.equal(S.ratesBetween(c2, { ...c2, t: 10_500 }).cpuCores, null);
});
await test('rates: a counter going backwards is null on its own, the others are kept', () => {
  const r = S.ratesBetween(c2, { t: 20_000, cpuNs: 1e9, rx: 700, tx: 5, rd: 2000, wr: 0 });
  assert.equal(r.cpuCores, null);
  assert.equal(r.txBps, null);
  assert.equal(r.rxBps, 10);
});
await test('rates: a window over the limit is null (a laptop that slept is not a near-zero CPU)', () => {
  const slept = { ...c2, t: 8 * 3600 * 1000, cpuNs: 2e9 + 1e9 };
  assert.ok(S.ratesBetween(c2, slept).cpuCores > 0, 'without a limit it would invent a tiny figure');
  assert.equal(S.ratesBetween(c2, slept, 180).cpuCores, null);
  assert.equal(S.ratesBetween(c1, c2, 180).cpuCores, 0.2);
});

// ── the sampler, against a fake Docker ───────────────────────────────────────
function fakeDocker() {
  const d = {
    clock: 1_000_000_000_000,
    calls: [],
    list: [
      { Id: 'A', Names: ['/agent_a'], Labels: { AGENT_ID: 'agent_a' }, Mounts: [{ Type: 'volume', Name: 'vol-a' }, { Type: 'bind' }] },
      { Id: 'B', Names: ['/registry'], Labels: {}, Mounts: [] },
      { Id: 'C', Names: ['/bad name!'], Labels: {} },
    ],
    stats: { A: { cpu: 0, rx: 0 }, B: { cpu: 0, rx: 0 } },
    failStats: new Set(),
    inspectDelayMs: 0,
  };
  d.request = async (_method, p) => {
    d.calls.push(p);
    if (p === '/containers/json') return d.list;
    if (p === '/info') return { NCPU: 4, MemTotal: 4 * 1024 * 1024 * 1024 };
    const inspect = /^\/containers\/(\w+)\/json$/.exec(p);
    if (inspect) {
      if (d.inspectDelayMs) await new Promise((r) => setTimeout(r, d.inspectDelayMs));
      return { Config: { Env: ['X=1', 'AGENT_NAME=My\tAgent\nTwo'] } };
    }
    const id = /containers\/(\w+)\/stats/.exec(p)?.[1];
    if (d.failStats.has(id)) throw new Error('boom');
    const s = d.stats[id];
    if (!s) return {};
    return {
      cpu_stats: { cpu_usage: { total_usage: s.cpu } },
      memory_stats: { usage: 200 * 1048576, stats: { inactive_file: 100 * 1048576 } },
      pids_stats: { current: 7 },
      networks: { eth0: { rx_bytes: s.rx, tx_bytes: 0 } },
    };
  };
  return d;
}

await test('sampler: the first sample primes (gauges kept, rates null); invalid names skipped; host read', async () => {
  const d = fakeDocker();
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
  const a = await sampler.sample();
  assert.equal(a.rows.length, 2);
  assert.equal(a.rows[0].cpu_cores, null);
  assert.equal(a.rows[0].mem_mb, 100);
  assert.equal(a.rows[0].pids, 7);
  assert.ok(!a.rows.some((r) => r.container === 'bad name!'));
  assert.deepEqual(a.host, { ncpu: 4, memTotalMb: 4096 });
});
await test('sampler: agent name cleaned, volumes from mounts, non-agents flagged', async () => {
  const d = fakeDocker();
  const a = await S.createContainerSampler({ request: d.request, now: () => d.clock }).sample();
  const src = a.sources.find((x) => x.container === 'agent_a');
  assert.equal(src.name, 'My Agent Two');
  assert.equal(src.volumes, 'vol-a');
  assert.equal(src.is_agent, 1);
  assert.equal(a.sources.find((x) => x.container === 'registry').is_agent, 0);
});
await test('sampler: a container listed under a legacy-link alias is still sampled', async () => {
  const d = fakeDocker();
  d.list = [{ Id: 'B', Names: ['/app/registry', '/registry'], Labels: {}, Mounts: [] }];
  const a = await S.createContainerSampler({ request: d.request, now: () => d.clock }).sample();
  assert.deepEqual(a.rows.map((r) => r.container), ['registry']);
});
await test('sampler: second sample gives the rates; an agent is inspected once', async () => {
  const d = fakeDocker();
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
  await sampler.sample();
  d.clock += 60_000;
  d.stats.A.cpu = 6e9;
  d.stats.A.rx = 6000;
  const a = await sampler.sample();
  const row = a.rows.find((r) => r.container === 'agent_a');
  assert.equal(row.cpu_cores, 0.1);
  assert.equal(row.net_rx_bps, 100);
  assert.equal(d.calls.filter((p) => p === '/containers/A/json').length, 1);
});
await test('sampler: a counter reset (container restarted) gives no CPU figure, never a spike', async () => {
  const d = fakeDocker();
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
  await sampler.sample();
  d.clock += 60_000; d.stats.A.cpu = 6e9; await sampler.sample();
  d.clock += 60_000; d.stats.A.cpu = 1e9;
  const a = await sampler.sample();
  assert.equal(a.rows.find((r) => r.container === 'agent_a').cpu_cores, null);
});
await test('sampler: a long gap between passes gives no CPU figure, the next pass does', async () => {
  const d = fakeDocker();
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock, maxWindowS: 180 });
  await sampler.sample();
  d.clock += 8 * 3600 * 1000; d.stats.A.cpu = 3e9;
  assert.equal((await sampler.sample()).rows.find((r) => r.container === 'agent_a').cpu_cores, null);
  d.clock += 60_000; d.stats.A.cpu = 9e9;
  assert.equal((await sampler.sample()).rows.find((r) => r.container === 'agent_a').cpu_cores, 0.1);
});
await test('sampler: a stats call that fails skips that container only, and it keeps its counters', async () => {
  const d = fakeDocker();
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
  await sampler.sample();
  d.clock += 60_000; d.stats.B.cpu = 1e9;
  d.failStats.add('B');
  const failed = await sampler.sample();
  assert.deepEqual(failed.rows.map((r) => r.container), ['agent_a']);
  // The failed container was still seen: it stays on the page (as stopped) instead of vanishing.
  assert.deepEqual(failed.sources.map((r) => r.container), ['agent_a', 'registry']);
  assert.equal(failed.sources.find((r) => r.container === 'registry').name, 'registry');
  d.failStats.delete('B');
  d.clock += 60_000; d.stats.B.cpu = 2e9;
  const back = await sampler.sample();
  // 2 CPU-seconds since the last good reading, 120 s ago: the failed pass did not lose the counters.
  assert.equal(back.rows.find((r) => r.container === 'registry').cpu_cores, 0.0167);
});
await test('sampler: the agent name is fetched beside the stats call, not after it', async () => {
  const d = fakeDocker();
  d.list = Array.from({ length: 4 }, (_, i) => ({ Id: `A${i}`, Names: [`/agent_${i}`], Labels: { AGENT_ID: `agent_${i}` }, Mounts: [] }));
  d.stats = Object.fromEntries(d.list.map((c) => [c.Id, { cpu: 0, rx: 0 }]));
  d.inspectDelayMs = 150;
  const t0 = Date.now();
  await S.createContainerSampler({ request: d.request, now: () => d.clock }).sample();
  assert.ok(Date.now() - t0 < 4 * 150, `4 inspects of 150 ms took ${Date.now() - t0} ms: they ran one after another`);
});
// A cold-backup helper: named for its agent while it runs, still a plain (non-agent) row.
function helperDocker(labels, name = 'rev4a-backup-agent_a', { agentFound = true } = {}) {
  const d = fakeDocker();
  d.list = [{ Id: 'H', Names: [`/${name}`], Labels: labels, Mounts: [] }];
  d.stats = { H: { cpu: 0, rx: 0 } };
  d.agentFound = agentFound;
  const base = d.request;
  d.request = async (m, p, t) => {
    if (p.startsWith('/containers/json?all=true')) {
      d.calls.push(p);
      if (!d.agentFound) throw new Error('lookup failed');
      assert.ok(decodeURIComponent(p).includes('"AGENT_ID=agent_a"'), p);
      return [{ Id: 'A', Names: ['/agent_a'] }];
    }
    return base(m, p, t);
  };
  return d;
}
for (const [kind, text] of [['manual', 'manual'], ['preupdate', 'before update'], ['prerecreate', 'before recreate'], ['weird', 'manual'], [undefined, 'manual']]) {
  await test(`sampler: a running backup helper (${kind}) is "Backup of <agent> (${text})" and not an agent`, async () => {
    const labels = { 'rev4a.backup.agent': 'agent_a' };
    if (kind) labels['rev4a.backup.kind'] = kind;
    const d = helperDocker(labels);
    const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
    const src = (await sampler.sample()).sources[0];
    assert.equal(src.name, `Backup of My Agent Two (${text})`);
    assert.equal(src.is_agent, 0);
    assert.equal(src.agent_id, null);
    assert.equal(src.container, 'rev4a-backup-agent_a');
    await sampler.sample();
    assert.equal(d.calls.filter((p) => p === '/containers/H/json').length, 0, 'the helper itself is never inspected');
    assert.equal(d.calls.filter((p) => p.startsWith('/containers/json?all=true')).length, 1, 'cached per container id');
  });
}
await test('sampler: a failed agent lookup falls back to the agent id and is asked again next pass', async () => {
  const d = helperDocker({ 'rev4a.backup.agent': 'agent_a', 'rev4a.backup.kind': 'manual' }, 'rev4a-backup-agent_a', { agentFound: false });
  const sampler = S.createContainerSampler({ request: d.request, now: () => d.clock });
  assert.equal((await sampler.sample()).sources[0].name, 'Backup of agent_a (manual)');
  d.agentFound = true;
  assert.equal((await sampler.sample()).sources[0].name, 'Backup of My Agent Two (manual)');
  assert.equal(d.calls.filter((p) => p.startsWith('/containers/json?all=true')).length, 2);
});
await test('sampler: a helper without the label, or a labelled container with another name, keeps its container name', async () => {
  const noLabel = helperDocker({});
  assert.equal((await S.createContainerSampler({ request: noLabel.request, now: () => noLabel.clock }).sample()).sources[0].name, 'rev4a-backup-agent_a');
  const other = helperDocker({ 'rev4a.backup.agent': 'agent_a' }, 'something-else');
  assert.equal((await S.createContainerSampler({ request: other.request, now: () => other.clock }).sample()).sources[0].name, 'something-else');
});
await test('sampler: no containers is an empty pass; Docker down throws', async () => {
  const d = fakeDocker();
  d.list = [];
  assert.equal((await S.createContainerSampler({ request: d.request, now: () => d.clock }).sample()).rows.length, 0);
  await assert.rejects(S.createContainerSampler({ request: async () => { throw new Error('down'); } }).sample(), /down/);
});

// ── /system/df ───────────────────────────────────────────────────────────────
await test('parseStorage: volumes (unused flagged), layers by primary name, images and cache with what nothing uses', () => {
  const df = S.parseStorage({
    LayersSize: 5000,
    Volumes: [
      { Name: 'v-used', UsageData: { Size: 100, RefCount: 1 } },
      { Name: 'v-unused', UsageData: { Size: 700, RefCount: 0 } },
      { Name: 'v-unsized', UsageData: { Size: -1, RefCount: 1 } },
    ],
    Containers: [{ Names: ['/app/agent_a', '/agent_a'], SizeRw: 10 }, { Names: ['/bad name'], SizeRw: 1 }],
    Images: [{ Size: 3000, Containers: 2 }, { Size: 1500, Containers: 0 }],
    BuildCache: [{ Size: 400, InUse: false }, { Size: 50, InUse: true }],
  });
  assert.deepEqual(df.volumes.map((v) => [v.name, v.sizeBytes, v.unused]), [['v-used', 100, false], ['v-unused', 700, true], ['v-unsized', null, false]]);
  assert.deepEqual(df.layers, [{ container: 'agent_a', sizeBytes: 10 }]);
  assert.deepEqual(df.images, { sizeBytes: 5000, reclaimableBytes: 1500 });
  assert.deepEqual(df.buildCache, { sizeBytes: 450, reclaimableBytes: 400 });
});

await test('parseStorage: an error body is not a df answer — null, never zeros', () => {
  assert.equal(S.parseStorage(null), null);
  assert.equal(S.parseStorage({}), null);
  assert.equal(S.parseStorage({ message: 'error processing /system/df' }), null);
});

const storageParts = [
  ['/system/df?type=build-cache', 300_000, { BuildCache: [{ Size: 400, InUse: false }] }],
  ['/system/df?type=image', 60_000, { Images: [{ Size: 1500, Containers: 0 }], LayersSize: 5000 }],
  ['/system/df?type=container', 60_000, { Containers: [{ Names: ['/agent_a'], SizeRw: 10 }] }],
  ['/system/df?type=volume', 300_000, { Volumes: [{ Name: 'v-used', UsageData: { Size: 100, RefCount: 1 } }] }],
];
const fullStorage = Object.assign({}, ...storageParts.map(([, , body]) => body));

await test('readStorageParts: reads one part at a time with the right timeout and merges the answer', async () => {
  const calls = [];
  let running = false;
  const result = await S.readStorageParts(async (method, path, timeout) => {
    calls.push([method, path, timeout]);
    assert.equal(running, false);
    running = true;
    await Promise.resolve();
    running = false;
    return storageParts.find(([partPath]) => partPath === path)[2];
  });
  assert.deepEqual(calls, storageParts.map(([path, timeout]) => ['GET', path, timeout]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.df, S.parseStorage(fullStorage));
  assert.deepEqual(Object.keys(result.durationsMs), ['buildCache', 'images', 'containers', 'volumes']);
  const measured = Object.values(result.durationsMs);
  assert.ok(measured.every((ms) => ms >= 0));
  assert.ok(result.totalMs >= measured.reduce((sum, ms) => sum + ms, 0));
});

await test('readStorageParts: a request error stops the pass at that part', async () => {
  const calls = [];
  const result = await S.readStorageParts(async (_method, path) => {
    calls.push(path);
    if (path === storageParts[1][0]) throw new Error('timed out');
    return storageParts[0][2];
  });
  assert.deepEqual(calls, storageParts.slice(0, 2).map(([path]) => path));
  assert.deepEqual(result, { ok: false, part: 'images', error: 'timed out', totalMs: result.totalMs });
  assert.ok(result.totalMs >= 0);
});

await test('readStorageParts: an older engine returns the full df in one call', async () => {
  for (const answer of [fullStorage, { ...fullStorage, Volumes: null }]) {
    const calls = [];
    const result = await S.readStorageParts(async (...args) => {
      calls.push(args);
      return answer;
    });
    assert.deepEqual(calls, [['GET', storageParts[0][0], 300_000]]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.df, S.parseStorage(answer));
    assert.deepEqual(result.durationsMs, { buildCache: 0, images: 0, containers: 0, volumes: result.durationsMs.volumes });
    assert.ok(result.durationsMs.volumes >= 0 && result.durationsMs.volumes <= result.totalMs);
  }
});

await test('readStorageParts: Docker 23-28 null categories in a filtered answer are not a full df', async () => {
  // Docker 23-28 keep the other categories in a filtered answer, as null (Docker 29 leaves them out).
  const filtered = { LayersSize: 0, Images: null, Containers: null, Volumes: null, BuildCache: storageParts[0][2].BuildCache };
  const calls = [];
  const result = await S.readStorageParts(async (method, path, timeout) => {
    calls.push(path);
    return path === storageParts[0][0] ? filtered : storageParts.find(([p]) => p === path)[2];
  });
  assert.deepEqual(calls, storageParts.map(([path]) => path));
  assert.equal(result.ok, true);
  assert.ok(result.df.volumes.length > 0, 'the volume part is still read');
});

await test('readStorageParts: a malformed part fails at that part and stops the pass', async () => {
  for (const [bad, failedPart, callsMade] of [
    [{ Images: [null], LayersSize: 0 }, 'images', 2],
    [{ Images: [{}], LayersSize: 0 }, 'images', 2],
    [{ Images: [{ Size: '100' }], LayersSize: 0 }, 'images', 2],
    [{ Containers: [[]] }, 'containers', 3],
    [{ Containers: [{}] }, 'containers', 3],
    [{ BuildCache: [{}] }, 'build cache', 1],
    [{ BuildCache: [{ Size: Infinity }] }, 'build cache', 1],
    [{ BuildCache: [{ Size: -1 }] }, 'build cache', 1],
    [{ Volumes: [null, {}, false] }, 'volumes', 4],
    [{ Volumes: [{ UsageData: { Size: 1 } }] }, 'volumes', 4],
  ]) {
    const calls = [];
    const field = Object.keys(bad)[0];
    const result = await S.readStorageParts(async (_method, path) => {
      calls.push(path);
      const body = storageParts.find(([p]) => p === path)[2];
      return field in body ? bad : body;
    });
    assert.equal(result.ok, false);
    assert.equal(result.part, failedPart);
    assert.equal(calls.length, callsMade);
  }
});

await test('readStorageParts: a malformed full answer from an older engine fails', async () => {
  const result = await S.readStorageParts(async () => ({ ...fullStorage, Volumes: [null] }));
  assert.equal(result.ok, false);
  assert.equal(result.part, 'full df');
});

await test('readStorageParts: rejects a non-df body even after a valid answer', async () => {
  const calls = [];
  const result = await S.readStorageParts(async (_method, path) => {
    calls.push(path);
    return path === storageParts[0][0] ? storageParts[0][2] : { message: 'x' };
  });
  assert.deepEqual(calls, storageParts.slice(0, 2).map(([path]) => path));
  assert.equal(result.ok, false);
  assert.equal(result.part, 'images');
  assert.match(result.error, /expected Images/);
});

await test('readStorageParts: accepts null collections when Docker has no items of that kind', async () => {
  const answers = [{ BuildCache: null }, { Images: null, LayersSize: 0 }, { Containers: null }, { Volumes: null }];
  const result = await S.readStorageParts(async () => answers.shift());
  assert.equal(result.ok, true);
  assert.deepEqual(result.df, S.parseStorage({ BuildCache: [], Images: [], Containers: [], Volumes: [] }));
  assert.equal(answers.length, 0);
});

await test('nextStorageDelayMs: clamps successful passes to 10–60 min and retries failures after 30 min', () => {
  for (const [totalMs, delay] of [[0, 600_000], [30_000, 600_000], [33_900, 678_000], [180_000, 3_600_000], [600_000, 3_600_000]]) {
    assert.equal(S.nextStorageDelayMs({ ok: true, totalMs }), delay, `totalMs=${totalMs}`);
  }
  assert.equal(S.nextStorageDelayMs({ ok: false }), 1_800_000);
});

await test('dockerRequestJson: an HTTP error is not data — error status rejects, valid 200 resolves', async () => {
  const http = (await import('node:http')).default;
  const fs = (await import('node:fs')).default;
  const os = (await import('node:os')).default;
  const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'docker-sock-')), 'docker.sock');
  const answers = new Map([
    ['/error.json', [500, '{"message":"boom"}']],
    ['/missing', [404, '{"message":"no such thing"}']],
    ['/good', [200, '{"fine":true}']],
  ]);
  const server = http.createServer((req, res) => {
    const [code, body] = answers.get(req.url) ?? [500, '{}'];
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  // First resolution of the process: the env wins, so the helper talks to this fake.
  process.env.DOCKER_HOST = `unix://${socket}`;
  const { dockerRequestJson } = createRequire(import.meta.url)(path.join(ROOT, 'lib', 'docker-socket-path.js'));
  try {
    await assert.rejects(dockerRequestJson('GET', '/error.json'), /^Error: Docker error 500: \{"message":"boom"\}$/);
    await assert.rejects(dockerRequestJson('GET', '/missing'), /^Error: Docker error 404/);
    assert.deepEqual(await dockerRequestJson('GET', '/good'), { fine: true });
  } finally {
    server.close();
  }
});

console.log(`\n${passed} cases passed`);
