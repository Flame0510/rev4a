#!/usr/bin/env node
/**
 * Tests for lib/agent-volumes.ts (volume names, orphan detection, create readiness window).
 *
 *   node scripts/test-agent-volumes.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import dockerStats from '../lib/docker-stats.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hooks = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const ROOT = ${JSON.stringify(root)};
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    const base = ROOT + '/' + specifier.slice(2);
    for (const e of ['.ts', '.js']) if (existsSync(base + e)) return next(pathToFileURL(base + e).href, context);
  }
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(root + '/'));

const m = await import('../lib/agent-volumes.ts');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.error(`FAIL ${name}\n${e?.stack || e}`); process.exit(1); }
}

test('the volume name is agent-<container>-data', () => {
  assert.equal(m.agentVolumeName('agent_1a2b3c4d'), 'agent-agent_1a2b3c4d-data');
});

test('only agent-*-data names are valid', () => {
  assert.equal(m.isAgentVolumeName('agent-agent_1a2b3c4d-data'), true);
  assert.equal(m.isAgentVolumeName('agent-atlas-data'), true);
  for (const bad of ['rev4a-data', 'rev4a-skills', 'agent--data', 'agent-x', 'agent-a/b-data', 'agent-../x-data', 'agent-a b-data', 'agent-a;rm-data', '', 'xagent-a-data', 'agent-a-data\n', null, undefined, 42]) {
    assert.equal(m.isAgentVolumeName(bad), false, String(bad));
  }
});

test('orphans: agent volumes no container mounts, any state, newest first', () => {
  const volumes = [
    { Name: 'agent-agent_aaaaaaaa-data', CreatedAt: '2026-10-20T10:00:00Z' },
    { Name: 'agent-agent_bbbbbbbb-data', CreatedAt: '2026-10-22T10:00:00Z' },
    { Name: 'agent-agent_dddddddd-data', CreatedAt: '2026-10-19T10:00:00Z' },
    { Name: 'agent-agent_cccccccc-data', CreatedAt: '2026-10-21T10:00:00Z' },
    { Name: 'rev4a-shared', CreatedAt: '2026-10-01T10:00:00Z' },
    { Name: 'other-data', CreatedAt: '2026-10-01T10:00:00Z' },
  ];
  const containers = [
    { Mounts: [{ Type: 'volume', Name: 'agent-agent_cccccccc-data' }, { Type: 'bind' }] },
    { Mounts: null },
    {},
  ];
  const ts = 1792590000;
  const sizes = new Map([
    ['agent-agent_aaaaaaaa-data', { sizeBytes: 570, ts }],
    ['agent-agent_cccccccc-data', { sizeBytes: 40, ts }],
    ['agent-agent_dddddddd-data', { sizeBytes: null, ts }],
    ['rev4a-shared', { sizeBytes: 5, ts }],
  ]);
  const out = m.findOrphanVolumes(volumes, containers, sizes);
  assert.deepEqual(out.map((v) => [v.name, v.sizeBytes, v.sizeMeasuredAt]), [
    ['agent-agent_bbbbbbbb-data', null, null],
    ['agent-agent_aaaaaaaa-data', 570, ts],
    ['agent-agent_dddddddd-data', null, ts],
  ]);
});

test('a bind mount with the same name does not make a volume used', () => {
  const out = m.findOrphanVolumes(
    [{ Name: 'agent-x-data' }],
    [{ Mounts: [{ Type: 'bind', Name: 'agent-x-data' }] }],
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].sizeBytes, null);
  assert.equal(out[0].sizeMeasuredAt, null);
});

test('architectures: Docker and image spellings compare equal', () => {
  assert.equal(m.isEmulated('amd64', 'x86_64'), false);
  assert.equal(m.isEmulated('arm64', 'aarch64'), false);
  assert.equal(m.isEmulated('amd64', 'aarch64'), true);
  assert.equal(m.isEmulated('arm64', 'x86_64'), true);
});

test('readiness window: 300 s for native, emulated and unknown architectures', () => {
  assert.equal(m.readyTimeoutMs('amd64', 'aarch64'), 300_000);
  assert.equal(m.readyTimeoutMs('arm64', 'aarch64'), 300_000);
  assert.equal(m.readyTimeoutMs(undefined, 'aarch64'), 300_000);
  assert.equal(m.readyTimeoutMs('amd64', null), 300_000);
});


test('agent id comes from the volume name', () => {
  assert.equal(m.agentIdFromVolumeName('agent-agent_1a2b3c4d-data'), 'agent_1a2b3c4d');
  assert.equal(m.agentIdFromVolumeName('agent-atlas-data'), 'atlas');
  assert.equal(m.agentIdFromVolumeName('rev4a-data'), null);
  assert.equal(m.agentIdFromVolumeName(undefined), null);
});

test('keep decision: busy hides, unfinished recreate/update keeps, finished is deletable', () => {
  const base = { busy: false, recreateStatus: null, updateStatus: null };
  assert.equal(m.volumeKeepDecision(base), null);
  assert.equal(m.volumeKeepDecision({ ...base, busy: true }), 'busy');
  assert.equal(m.volumeKeepDecision({ ...base, editStatus: 'failed' }), m.UNFINISHED_KEPT_REASON);
  assert.equal(m.volumeKeepDecision({ ...base, editStatus: 'interrupted' }), m.UNFINISHED_KEPT_REASON);
  assert.equal(m.volumeKeepDecision({ ...base, editStatus: 'done' }), null);
  assert.equal(m.volumeKeepDecision({ ...base, busy: true, recreateStatus: 'failed' }), 'busy');
  assert.equal(m.volumeKeepDecision({ ...base, recreateStatus: 'done' }), null);
  for (const s of ['failed', 'interrupted', 'recreating', 'backing_up']) {
    assert.equal(m.volumeKeepDecision({ ...base, recreateStatus: s }), m.UNFINISHED_KEPT_REASON, s);
  }
  assert.equal(m.volumeKeepDecision({ ...base, updateStatus: 'done' }), null);
  assert.equal(m.volumeKeepDecision({ ...base, updateStatus: 'rolled_back' }), null);
  assert.equal(m.volumeKeepDecision({ ...base, updateStatus: 'failed' }), m.UNFINISHED_KEPT_REASON);
  assert.equal(m.volumeKeepDecision({ ...base, updateStatus: 'rollback_failed' }), m.UNFINISHED_KEPT_REASON);
  assert.equal(m.volumeKeepDecision({ ...base, updateStatus: 'failed', updateResolved: true }), null);
});

test('a volume created at or after the pass start does not inherit its size', () => {
  const ts = 1792590000; // 2026-10-21T13:40:00Z
  const sizes = new Map([
    ['agent-agent_aaaaaaaa-data', { sizeBytes: 33285996544, ts }],
    ['agent-agent_bbbbbbbb-data', { sizeBytes: 7, ts }],
    ['agent-agent_cccccccc-data', { sizeBytes: 9, ts }],
    ['agent-agent_dddddddd-data', { sizeBytes: 11, ts }],
  ]);
  const out = m.findOrphanVolumes(
    [
      { Name: 'agent-agent_aaaaaaaa-data', CreatedAt: '2026-10-21T13:40:01Z' },
      { Name: 'agent-agent_bbbbbbbb-data', CreatedAt: '2026-10-21T13:40:00Z' },
      { Name: 'agent-agent_cccccccc-data', CreatedAt: 'not a date' },
      { Name: 'agent-agent_dddddddd-data', CreatedAt: '2026-10-21T13:39:59Z' },
    ],
    [],
    sizes,
  );
  const byName = Object.fromEntries(out.map((v) => [v.name, [v.sizeBytes, v.sizeMeasuredAt]]));
  assert.deepEqual(byName['agent-agent_aaaaaaaa-data'], [null, null]);
  // The same second as the pass start: the reading may be its predecessor (seconds precision).
  assert.deepEqual(byName['agent-agent_bbbbbbbb-data'], [null, null]);
  assert.deepEqual(byName['agent-agent_dddddddd-data'], [11, ts]);
  assert.deepEqual(byName['agent-agent_cccccccc-data'], [9, ts]);
});

await test('the daemon records pass start time and keeps the previous reading on a malformed pass', async () => {
  const daemon = readFileSync(new URL('../daemon.js', import.meta.url), 'utf8');
  const source = daemon.match(/^async function collectDockerStorage\(\) \{[\s\S]*?^\}/m)[0];
  const name = 'agent-reused-data';
  const start = Date.parse('2026-10-21T13:40:00Z');
  let now = start;
  let malformed = false;
  const rows = [];
  let transactions = 0;
  const collect = vm.runInNewContext(`let storageRunning = false;\n${source}\ncollectDockerStorage`, {
    Date: { now: () => now },
    dockerStats,
    dockerRequestJson: async (_method, url) => {
      now += 1_000;
      if (url.endsWith('build-cache')) return { BuildCache: malformed ? [{}] : [] };
      if (url.endsWith('image')) return { Images: [] };
      if (url.endsWith('container')) return { Containers: [] };
      return { Volumes: [{ Name: name, UsageData: { Size: dockerStats.MB } }] };
    },
    metrics: {
      db: { transaction: run => () => { transactions++; run(); } },
      insertDockerStorage: { run: row => rows.push(row) },
      pruneDockerStorage: { run() {} },
    },
    METRICS_RETENTION_S: 60,
  });
  assert.equal((await collect()).ok, true);
  assert.ok(now > start);
  assert.equal(rows[0].ts, start / 1000);
  assert.ok(rows.every(row => row.ts === start / 1000));
  const sizes = new Map([[name, { ts: rows[0].ts, sizeBytes: rows[0].size_mb * dockerStats.MB }]]);
  const [orphan] = m.findOrphanVolumes([{ Name: name, CreatedAt: new Date(start + 2_000).toISOString() }], [], sizes);
  assert.deepEqual([orphan.sizeBytes, orphan.sizeMeasuredAt], [null, null]);
  malformed = true;
  assert.equal((await collect()).ok, false);
  assert.equal(transactions, 1);
});
