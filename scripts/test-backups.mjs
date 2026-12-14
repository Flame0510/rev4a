#!/usr/bin/env node
/**
 * Tests for the backups-as-files code: lib/backups.ts (name validation, fs listing/deletion on a
 * temp dir, no path traversal, merge of the dir and the legacy volume listings, pruning order) and
 * lib/backups-migration.ts (planner, resume, stop conditions, idempotence) with a fake runner.
 * No Docker, no network.
 *
 *   node scripts/test-backups.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testData = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-backups-data-'));
process.env.REV4A_DATA_DIR = testData;
process.env.REV4A_DB = path.join(testData, 'events.db');
process.on('exit', () => fs.rmSync(testData, { recursive: true, force: true }));

// Exercise backup behavior at the Docker API boundary without opening a socket.
let dockerMode = 404;
let volumeLookups = 0;
globalThis.rev4aTestBackupDockerFetch = async (method, url, _timeoutMs, signal) => {
  assert.equal(method, 'GET');
  assert.ok(signal instanceof AbortSignal, 'the lookup has a deadline: jobs wait for it');
  assert.equal(url, '/volumes/rev4a-backups');
  volumeLookups++;
  if (dockerMode === 200) return { Name: 'rev4a-backups' };
  throw new Error(`Docker error ${dockerMode}: {"message":"x"}`);
};
const hooks = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const ROOT = ${JSON.stringify(root)};
export async function resolve(specifier, context, next) {
  if (specifier === '@/lib/docker-socket') return {
    url: 'data:text/javascript,' + encodeURIComponent(
      'export const dockerFetch = globalThis.rev4aTestBackupDockerFetch; export const resolveDockerSocket = () => null;'),
    shortCircuit: true,
  };
  if (specifier.startsWith('@/')) {
    const base = ROOT + '/' + specifier.slice(2);
    for (const e of ['.ts', '.js']) if (existsSync(base + e)) return next(pathToFileURL(base + e).href, context);
  }
  if (specifier.startsWith('.') && !/\\.[a-z]+$/.test(specifier) && context.parentURL?.startsWith('file:')) {
    const base = new URL(specifier, context.parentURL).pathname;
    for (const e of ['.ts', '.js']) if (existsSync(base + e)) return next(pathToFileURL(base + e).href, context);
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.endsWith('.json')) return next(url, { ...context, importAttributes: { type: 'json' } });
  return next(url, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(root + '/'));

const b = await import('../lib/backups.ts');
const mig = await import('../lib/backups-migration.ts');

// Child mode: REV4A_LEGACY_BACKUP_VOLUME is set to something invalid, so the legacy side must be disabled.
if (process.env.REV4A_TEST_CHILD === 'disabled-legacy') {
  const v = await import('../lib/backups-volume.ts');
  assert.equal(b.LEGACY_VOLUME_ENABLED, false);
  assert.notEqual(b.BACKUP_VOLUME, 'rev4a-backups');
  assert.equal(await v.legacyVolumeExists(), false);
  assert.deepEqual(await v.listVolumeBackups('a1'), []);
  assert.equal(await v.locateBackup('agent-a1-cold-2026-10-24_000000001.tar.gz', fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-bk-child-'))), null);
  console.log('child ok');
  process.exit(0);
}

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.error(`FAIL ${name}\n${e?.stack || e}`); process.exit(1); }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-backups-test-'));
const put = (dir, name, size = 10, mtimeSec) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(size, 1));
  if (mtimeSec) fs.utimesSync(p, mtimeSec, mtimeSec);
};

// ── Names ────────────────────────────────────────────────────────────────────

await test('a valid name is agent-<id>-….tar.gz of that agent', () => {
  assert.equal(b.isValidBackupFile('a1', 'agent-a1-cold-2026-10-24_101010123.tar.gz'), true);
  assert.equal(b.isValidBackupFile('a1', 'agent-a1-preupdate-2026.9.9-2026-10-24_101010123.tar.gz'), true);
});
await test('another agent, wrong suffix, separators and traversal are refused', () => {
  for (const f of ['agent-a2-cold-2026-10-24_000000001.tar.gz', 'agent-a1-cold-2026-10-24_000000001.tar', 'agent-a1-../x.tar.gz', 'agent-a1-/etc/passwd.tar.gz',
    'agent-a1-..%2Fx.tar.gz', '../agent-a1-cold-2026-10-24_000000001.tar.gz', 'agent-a1-a\\b.tar.gz', 'agent-a1-cold-2026-10-24_000000001.tar.gz.partial', '', 'agent-a1-a b.tar.gz', 'agent-a1-x;rm.tar.gz']) {
    assert.equal(b.isValidBackupFile('a1', f), false, f);
  }
  assert.equal(b.isValidBackupFile('a1', undefined), false);
});
await test('isArchiveName and isTempName', () => {
  assert.equal(b.isArchiveName('agent-x-cold-2026-10-24_000000001.tar.gz'), true);
  assert.equal(b.isArchiveName('agent-x-cold-2026-10-24_000000001.tar.gz.partial'), false);
  assert.equal(b.isTempName('agent-x-cold-2026-10-24_000000001.tar.gz.partial'), true);
  assert.equal(b.isTempName('agent-x-cold-2026-10-24_000000001.tar.gz.migrating'), true);
  assert.equal(b.isTempName('agent-x-cold-2026-10-24_000000001.tar.gz.other'), false);
  assert.equal(b.isTempName('../agent-x-cold-2026-10-24_000000001.tar.gz.partial'), false);
});

// ── fs listing and deletion ──────────────────────────────────────────────────

await test('listing a missing directory is empty', () => {
  assert.deepEqual(b.listDirBackups('a1', path.join(os.tmpdir(), 'rev4a-does-not-exist-xyz')), []);
});
await test('listing returns only this agent, valid names, regular files, newest first, with size and mtime', () => {
  const d = tmp();
  put(d, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 100, 1_000);
  put(d, 'agent-a1-prerecreate-2026-10-24_000000002.tar.gz', 200, 3_000);
  put(d, 'agent-a2-cold-2026-10-24_000000003.tar.gz', 5, 2_000);
  put(d, 'agent-a1-cold-2026-10-24_000000004.tar.gz.partial', 5, 4_000);
  put(d, 'notes.txt', 5);
  fs.mkdirSync(path.join(d, 'agent-a1-dir-5.tar.gz'));
  const list = b.listDirBackups('a1', d);
  assert.deepEqual(list.map((x) => x.name), ['agent-a1-prerecreate-2026-10-24_000000002.tar.gz', 'agent-a1-cold-2026-10-24_000000001.tar.gz']);
  assert.equal(list[0].sizeBytes, 200);
  assert.equal(list[0].epoch, 3_000);
  assert.equal(list[0].location, 'dir');
});
await test('a symlink is neither listed nor followed nor deleted through', () => {
  const d = tmp();
  const outside = tmp();
  put(outside, 'secret.tar.gz', 50);
  fs.symlinkSync(path.join(outside, 'secret.tar.gz'), path.join(d, 'agent-a1-cold-2026-10-24_000000009.tar.gz'));
  assert.deepEqual(b.listDirBackups('a1', d), []);
  assert.equal(b.dirHasBackup('agent-a1-cold-2026-10-24_000000009.tar.gz', d), false);
  assert.equal(b.removeDirFile('agent-a1-cold-2026-10-24_000000009.tar.gz', d), 'denied');
  assert.equal(fs.existsSync(path.join(outside, 'secret.tar.gz')), true);
});
await test('removeDirFile removes a file, reports missing, refuses names that are not archive names', () => {
  const d = tmp();
  put(d, 'agent-a1-cold-2026-10-24_000000001.tar.gz');
  assert.equal(b.removeDirFile('agent-a1-cold-2026-10-24_000000001.tar.gz', d), 'removed');
  assert.equal(b.removeDirFile('agent-a1-cold-2026-10-24_000000001.tar.gz', d), 'missing');
  assert.throws(() => b.removeDirFile('../x.tar.gz', d));
  assert.throws(() => b.removeDirFile('agent-a1-../../etc.tar.gz', d));
  assert.throws(() => b.removeDirFile('/etc/passwd', d));
});
await test('removing a cancelled backup partial preserves a finished archive of the same name', () => {
  const d = tmp();
  const file = 'agent-a1-preupdate-2026.10.10-2026-12-10_000000001.tar.gz';
  put(d, file, 7);
  put(d, `${file}.partial`, 11);
  assert.equal(b.removeDirFile(`${file}.partial`, d), 'removed');
  assert.equal(b.removeDirFile(`${file}.partial`, d), 'missing');
  assert.equal(fs.statSync(path.join(d, file)).size, 7);
  assert.deepEqual(b.listDirBackups('a1', d).map((entry) => entry.name), [file]);
});
await test('a file outside the directory is never touched by a traversal name', () => {
  const d = tmp();
  const parent = path.dirname(d);
  const victim = path.join(parent, 'agent-victim-cold-2026-10-24_000000001.tar.gz');
  fs.writeFileSync(victim, 'x');
  assert.throws(() => b.removeDirFile(`../${path.basename(victim)}`, d));
  assert.equal(fs.existsSync(victim), true);
  fs.unlinkSync(victim);
});
await test('removeAgentDirBackups removes archives and temp files of the agent, keeps the others', () => {
  const d = tmp();
  put(d, 'agent-a1-cold-2026-10-24_000000001.tar.gz');
  put(d, 'agent-a1-cold-2026-10-24_000000002.tar.gz.partial');
  put(d, 'agent-a2-cold-2026-10-24_000000001.tar.gz');
  const r = b.removeAgentDirBackups('a1', d);
  assert.deepEqual(r.removed.sort(), ['agent-a1-cold-2026-10-24_000000001.tar.gz', 'agent-a1-cold-2026-10-24_000000002.tar.gz.partial']);
  assert.deepEqual(r.denied, []);
  assert.equal(fs.existsSync(path.join(d, 'agent-a2-cold-2026-10-24_000000001.tar.gz')), true);
});
await test('listDirArchives returns archives and temp files with sizes', () => {
  const d = tmp();
  put(d, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  put(d, 'agent-a1-cold-2026-10-24_000000002.tar.gz.migrating', 3);
  put(d, 'other.txt', 3);
  const l = b.listDirArchives(d).sort((x, y) => x.name.localeCompare(y.name));
  assert.deepEqual(l, [{ name: 'agent-a1-cold-2026-10-24_000000001.tar.gz', sizeBytes: 7 }, { name: 'agent-a1-cold-2026-10-24_000000002.tar.gz.migrating', sizeBytes: 3 }]);
});

// ── Merge and pruning ────────────────────────────────────────────────────────

const E = (name, epoch, location, sizeBytes = 1) => ({ name, epoch, location, sizeBytes });

await test('merge dedups by name and prefers the directory', () => {
  const merged = b.mergeBackupListings(
    [E('agent-a-cold-2026-10-24_000000001.tar.gz', 10, 'dir', 111), E('agent-a-cold-2026-10-24_000000003.tar.gz', 30, 'dir')],
    [E('agent-a-cold-2026-10-24_000000001.tar.gz', 10, 'volume', 222), E('agent-a-cold-2026-10-24_000000002.tar.gz', 20, 'volume')],
  );
  assert.deepEqual(merged.map((x) => x.name), ['agent-a-cold-2026-10-24_000000003.tar.gz', 'agent-a-cold-2026-10-24_000000002.tar.gz', 'agent-a-cold-2026-10-24_000000001.tar.gz']);
  const one = merged.find((x) => x.name === 'agent-a-cold-2026-10-24_000000001.tar.gz');
  assert.equal(one.location, 'dir');
  assert.equal(one.sizeBytes, 111);
});
await test('merge of an empty volume is the directory listing', () => {
  const l = [E('agent-a-cold-2026-10-24_000000001.tar.gz', 10, 'dir')];
  assert.deepEqual(b.mergeBackupListings(l, []), l);
});
await test('staleByKind keeps the newest N of one kind and never touches other kinds', () => {
  const all = [
    E('agent-a-prerecreate-2026-10-24_000000001.tar.gz', 10, 'dir'), E('agent-a-prerecreate-2026-10-24_000000002.tar.gz', 20, 'dir'),
    E('agent-a-prerecreate-2026-10-24_000000003.tar.gz', 30, 'volume'), E('agent-a-preupdate-x-2026-10-24_000000001.tar.gz', 5, 'dir'),
    E('agent-a-cold-2026-10-24_000000001.tar.gz', 1, 'dir'),
  ];
  assert.deepEqual(b.staleByKind(all, 'a', 'prerecreate', 2), ['agent-a-prerecreate-2026-10-24_000000001.tar.gz']);
  assert.deepEqual(b.staleByKind(all, 'a', 'prerecreate', 5), []);
  assert.deepEqual(b.staleByKind(all, 'b', 'prerecreate', 0), []);
});

// ── One parser for backup names: ids that contain '-' ────────────────────────

const TSA = '2026-10-24_101010123';
await test('parseBackupName: every shape, anchored from the right', () => {
  const P = (n) => b.parseBackupName(n);
  assert.deepEqual(P(`agent-foo-cold-${TSA}.tar.gz`), { agentId: 'foo', kind: 'cold', label: null, timestamp: TSA });
  assert.deepEqual(P(`agent-foo-bar-prerecreate-${TSA}.tar.gz`)?.agentId, 'foo-bar');
  assert.deepEqual(P(`agent-foo-preupdate-2026.9.9-beta-${TSA}.tar.gz`), { agentId: 'foo', kind: 'preupdate', label: '2026.9.9-beta', timestamp: TSA });
  assert.equal(P(`agent-x-cold-y-cold-${TSA}.tar.gz`)?.agentId, 'x-cold-y');
  assert.equal(P(`agent-x-preupdate-1.0-cold-${TSA}.tar.gz`)?.agentId, 'x-preupdate-1.0');
  assert.equal(P('agent-x-2026-07-11_2151.tar.gz')?.kind, 'dated');
  assert.equal(P('agent-x-cold-1.tar.gz'), null);
  assert.equal(P('other.tar.gz'), null);
});
await test('an id that extends another id is never taken for it (valid-name check, list, prune, delete)', () => {
  const foo = `agent-foo-cold-${TSA}.tar.gz`;
  const bar = `agent-foo-bar-cold-${TSA}.tar.gz`;
  const cold = `agent-x-cold-y-cold-${TSA}.tar.gz`;
  assert.equal(b.isValidBackupFile('foo', foo), true);
  assert.equal(b.isValidBackupFile('foo', bar), false);
  assert.equal(b.isValidBackupFile('foo-bar', bar), true);
  assert.equal(b.isValidBackupFile('x', cold), false);
  assert.equal(b.isValidBackupFile('x-cold-y', cold), true);
  const d = tmp();
  put(d, foo, 10, 1000); put(d, bar, 10, 2000); put(d, cold, 10, 3000);
  put(d, `agent-foo-bar-cold-${TSA}.tar.gz.partial`, 5);
  assert.deepEqual(b.listDirBackups('foo', d).map((x) => x.name), [foo]);
  assert.deepEqual(b.listDirBackups('foo-bar', d).map((x) => x.name), [bar]);
  assert.deepEqual(b.listDirBackups('x', d).map((x) => x.name), []);
  const E = (name, epoch) => ({ name, sizeBytes: 1, epoch, location: 'dir' });
  const all = [E(foo, 1), E(bar, 2), E(`agent-foo-cold-2026-10-25_101010123.tar.gz`, 3)];
  assert.deepEqual(b.staleByKind(all, 'foo', 'cold', 1), [foo]);
  assert.deepEqual(b.staleByKind(all, 'foo-bar', 'cold', 1), []);
  const r = b.removeAgentDirBackups('foo', d);
  assert.deepEqual(r.removed, [foo]);
  assert.ok(fs.existsSync(path.join(d, bar)) && fs.existsSync(path.join(d, cold)), 'foo-bar and x-cold-y files must survive deleting foo');
  assert.ok(fs.existsSync(path.join(d, `agent-foo-bar-cold-${TSA}.tar.gz.partial`)));
  assert.deepEqual(b.removeAgentDirBackups('foo-bar', d).removed.sort(), [bar, `agent-foo-bar-cold-${TSA}.tar.gz.partial`].sort());
});
await test('agentIdOfBackup (busy check) uses the same parser, including temporary names', () => {
  assert.equal(mig.agentIdOfBackup(`agent-foo-bar-cold-${TSA}.tar.gz`), 'foo-bar');
  assert.equal(mig.agentIdOfBackup(`agent-foo-bar-cold-${TSA}.tar.gz.migrating`), 'foo-bar');
});

// ── Migration: an unreadable archive does not block the larger ones ──────────

await test('runner: a copy that does not verify is skipped, reported, kept in the volume; larger files still move', async () => {
  const h = fakeHost({
    volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-a-cold-2026-10-24_000000002.tar.gz': 6, 'agent-a-cold-2026-10-24_000000003.tar.gz': 7 },
    verifyFail: ['agent-a-cold-2026-10-24_000000002.tar.gz'],
  });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /could not be verified/);
  assert.match(s.reason, /agent-a-cold-2026-10-24_000000002/);
  assert.equal(s.moved, 2);
  assert.equal(s.skipped.length, 1);
  assert.equal(s.skipped[0].name, 'agent-a-cold-2026-10-24_000000002.tar.gz');
  assert.match(s.skipped[0].reason, /read back/);
  assert.deepEqual([...h.volumeFiles.keys()], ['agent-a-cold-2026-10-24_000000002.tar.gz']);
  assert.equal(h.volumeRemoved, false);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'copy').map((c) => c[1]).sort(), [
    'agent-a-cold-2026-10-24_000000001.tar.gz', 'agent-a-cold-2026-10-24_000000002.tar.gz', 'agent-a-cold-2026-10-24_000000003.tar.gz']);
});
await test('runner: a space or Docker failure still stops the run (only verification failures are skipped)', async () => {
  const h = fakeHost({
    volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-a-cold-2026-10-24_000000002.tar.gz': 6 },
    failCopy: ['agent-a-cold-2026-10-24_000000001.tar.gz'],
  });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.equal(s.skipped.length, 0);
  assert.equal(h.calls.filter((c) => c[0] === 'copy').length, 1);
});

// ── Migration planner ────────────────────────────────────────────────────────

const F = (name, sizeBytes) => ({ name, sizeBytes });

await test('agentIdOfBackup reads the id from every name shape', () => {
  assert.equal(mig.agentIdOfBackup('agent-prometheus-cold-2026-10-24_101010123.tar.gz'), 'prometheus');
  assert.equal(mig.agentIdOfBackup('agent-my-agent-preupdate-2026.9.9-2026-10-24_101010123.tar.gz'), 'my-agent');
  assert.equal(mig.agentIdOfBackup('agent-x-prerecreate-2026-10-24_000000001.tar.gz'), 'x');
  assert.equal(mig.agentIdOfBackup('agent-x-2026-07-11_2151.tar.gz'), 'x');
  assert.equal(mig.agentIdOfBackup('other.tar.gz'), null);
});
await test('planner: copy what is only in the volume, smallest first', () => {
  const p = mig.planMigration([F('agent-a-cold-2026-10-24_000000002.tar.gz', 50), F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)], []);
  assert.deepEqual(p.map((s) => [s.name, s.action]), [['agent-a-cold-2026-10-24_000000001.tar.gz', 'copy'], ['agent-a-cold-2026-10-24_000000002.tar.gz', 'copy']]);
});
await test('planner: same name and size in the directory skips the copy and drops the volume copy', () => {
  const p = mig.planMigration([F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)], [F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)]);
  assert.deepEqual(p.map((s) => s.action), ['drop-volume-copy']);
});
await test('planner: same name, other size is a conflict', () => {
  const p = mig.planMigration([F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)], [F('agent-a-cold-2026-10-24_000000001.tar.gz', 6)]);
  assert.deepEqual(p.map((s) => s.action), ['conflict']);
});
await test('planner: a .migrating leftover is redone when its source is in the volume, removed when not', () => {
  const redo = mig.planMigration([F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)], [F('agent-a-cold-2026-10-24_000000001.tar.gz.migrating', 2)]);
  assert.deepEqual(redo.map((s) => s.action), ['copy']);
  const stale = mig.planMigration([], [F('agent-a-cold-2026-10-24_000000001.tar.gz.migrating', 2)]);
  assert.deepEqual(stale.map((s) => [s.name, s.action]), [['agent-a-cold-2026-10-24_000000001.tar.gz.migrating', 'remove-stale']]);
});
await test('planner: nothing to do for an empty volume', () => {
  assert.deepEqual(mig.planMigration([], [F('agent-a-cold-2026-10-24_000000001.tar.gz', 5)]), []);
});

// ── Runner with a fake host ──────────────────────────────────────────────────

function fakeHost(opts = {}) {
  const host = {
    volumeFiles: new Map(Object.entries(opts.volume ?? {})), // name -> size
    dirFiles: new Map(Object.entries(opts.dir ?? {})),
    volumeOther: opts.volumeOther ?? 0,
    volumeTemps: new Set(opts.temps ?? []),
    calls: [],
    logs: [],
    exists: 'exists' in opts ? opts.exists : true,
    free: opts.free ?? null,
    busy: new Set(opts.busy ?? []),
    failCopy: new Set(opts.failCopy ?? []),
    verifyFail: new Set(opts.verifyFail ?? []),
    inUse: opts.inUse ?? false,
    volumeRemoved: false,
    sleeps: 0,
  };
  host.deps = {
    volumeExists: async () => (host.volumeRemoved ? false : host.exists),
    listVolumeArchives: async () => [...host.volumeFiles].map(([name, sizeBytes]) => ({ name, sizeBytes })),
    listDirFiles: () => [...host.dirFiles].map(([name, sizeBytes]) => ({ name, sizeBytes })),
    freeBytes: () => host.free,
    isBusy: async (name) => host.busy.has(name),
    copyVerified: async (name) => {
      host.calls.push(['copy', name]);
      if (host.verifyFail.has(name)) throw new mig.CopyVerificationError('the copy does not read back');
      if (host.failCopy.has(name)) { host.dirFiles.set(`${name}.migrating`, 1); throw new Error('read-back failed'); }
      host.dirFiles.delete(`${name}.migrating`);
      host.dirFiles.set(name, host.volumeFiles.get(name));
    },
    removeFromVolume: async (name) => {
      host.calls.push(['rmvol', name]);
      if (name.endsWith('.partial')) { host.volumeTemps.delete(name); return; }
      // Nothing may leave the volume before a final copy exists in the directory.
      assert.ok(host.dirFiles.has(name), `volume copy of ${name} removed without a copy in the directory`);
      host.volumeFiles.delete(name);
    },
    removeDirFile: (name) => { host.calls.push(['rmdir', name]); host.dirFiles.delete(name); },
    listVolumeTemps: async () => [...host.volumeTemps],
    volumeEmpty: async () => host.volumeFiles.size === 0 && host.volumeTemps.size === 0 && host.volumeOther === 0,
    volumeInUse: async () => host.inUse,
    removeVolume: async () => { host.calls.push(['rmvolume']); host.volumeRemoved = true; },
    sleep: async () => { host.sleeps++; if (host.busy.size) host.busy.clear(); },
    log: (l) => host.logs.push(l),
  };
  return host;
}

await test('runner: moves every file (copy before delete), then removes the empty unused volume', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-b-cold-2026-10-24_000000001.tar.gz': 9 } });
  const states = [];
  const s = await mig.runMigration(h.deps, (x) => states.push(x.status));
  assert.equal(s.status, 'done');
  assert.equal(s.moved, 2);
  assert.deepEqual([...h.dirFiles.keys()].sort(), ['agent-a-cold-2026-10-24_000000001.tar.gz', 'agent-b-cold-2026-10-24_000000001.tar.gz']);
  assert.equal(h.volumeRemoved, true);
  assert.equal(states[0], 'running');
  assert.ok(h.logs.some((l) => /2 moved|1 moved/.test(l)));
});
await test('runner: a second run is a no-op (volume gone)', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 } });
  await mig.runMigration(h.deps);
  h.calls.length = 0;
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.deepEqual(h.calls, []);
});
await test('runner: the volume is kept when it holds other files or a container uses it', async () => {
  const a = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, volumeOther: 1 });
  assert.equal((await mig.runMigration(a.deps)).status, 'done');
  assert.equal(a.volumeRemoved, false);
  const c = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, inUse: true });
  assert.equal((await mig.runMigration(c.deps)).status, 'done');
  assert.equal(c.volumeRemoved, false);
});
await test('runner: no volume means done at once', async () => {
  const h = fakeHost({ exists: false });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.deepEqual(h.calls, []);
});
await test('runner: Docker not answering stops with a reason after the retries', async () => {
  const h = fakeHost({ exists: null });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /Docker/);
  assert.equal(h.sleeps, 2);
});
await test('runner: resumable - a leftover .migrating is redone, already moved files are skipped', async () => {
  const h = fakeHost({
    volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-a-cold-2026-10-24_000000002.tar.gz': 7 },
    dir: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-a-cold-2026-10-24_000000002.tar.gz.migrating': 3 },
  });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.deepEqual(h.calls.filter((c) => c[0] === 'copy'), [['copy', 'agent-a-cold-2026-10-24_000000002.tar.gz']]);
  assert.equal(h.dirFiles.has('agent-a-cold-2026-10-24_000000002.tar.gz.migrating'), false);
  assert.equal(h.dirFiles.get('agent-a-cold-2026-10-24_000000002.tar.gz'), 7);
});
await test('runner: a stale .migrating whose source is gone is removed', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, dir: { 'agent-z-cold-2026-10-24_000000001.tar.gz.migrating': 3 } });
  await mig.runMigration(h.deps);
  assert.equal(h.dirFiles.has('agent-z-cold-2026-10-24_000000001.tar.gz.migrating'), false);
});
await test('runner: not enough free space stops before copying and deletes nothing', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 500 * 1024 * 1024 }, free: 100 * 1024 * 1024 });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /free space/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.volumeFiles.size, 1);
});
await test('runner: a failed copy stops, keeps the volume file and moves nothing further', async () => {
  const h = fakeHost({
    volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-a-cold-2026-10-24_000000002.tar.gz': 6, 'agent-a-cold-2026-10-24_000000003.tar.gz': 7 },
    failCopy: ['agent-a-cold-2026-10-24_000000002.tar.gz'],
  });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /agent-a-cold-2/);
  assert.equal(s.moved, 1);
  assert.deepEqual([...h.volumeFiles.keys()].sort(), ['agent-a-cold-2026-10-24_000000002.tar.gz', 'agent-a-cold-2026-10-24_000000003.tar.gz']);
  assert.equal(h.volumeRemoved, false);
  // Resume: the failure is gone, the rest is moved and the leftover redone.
  h.failCopy.clear();
  const again = await mig.runMigration(h.deps);
  assert.equal(again.status, 'done');
  assert.equal(h.volumeFiles.size, 0);
});
await test('runner: a file of a busy agent waits and is moved on a later pass', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-b-cold-2026-10-24_000000001.tar.gz': 6 }, busy: ['agent-a-cold-2026-10-24_000000001.tar.gz'] });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.equal(h.sleeps, 1);
  assert.equal(h.volumeFiles.size, 0);
  // The free file went first; the busy one waited for the next pass.
  assert.equal(h.calls[0][1], 'agent-b-cold-2026-10-24_000000001.tar.gz');
});
await test('runner: a name in both places with different sizes is left alone and reported', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, dir: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 6 } });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /different sizes/);
  assert.equal(h.volumeFiles.size, 1);
  assert.equal(h.volumeRemoved, false);
});
await test('runner: same name and size in the directory drops the volume copy without copying', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, dir: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 } });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.deepEqual(h.calls.filter((c) => c[0] === 'copy'), []);
});
await test('runner: an exception from the host lands in the state, never thrown', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 } });
  h.deps.listVolumeArchives = async () => { throw new Error('boom'); };
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.equal(s.reason, 'boom');
});

// ── Legacy volume: fail closed, 404 is absent, null is not absent ────────────

await test('resolveLegacyVolume: unset is the default, valid is kept, invalid is disabled (never the default)', () => {
  assert.equal(b.resolveLegacyVolume(undefined), 'rev4a-backups');
  assert.equal(b.resolveLegacyVolume('  '), 'rev4a-backups');
  assert.equal(b.resolveLegacyVolume('r4a-test-x'), 'r4a-test-x');
  for (const bad of ['bad name', '../x', '-lead', 'a;b', 'x'.repeat(200)]) assert.equal(b.resolveLegacyVolume(bad), null, bad);
});
await test('an invalid REV4A_LEGACY_BACKUP_VOLUME disables the volume side (child process)', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, REV4A_TEST_CHILD: 'disabled-legacy', REV4A_LEGACY_BACKUP_VOLUME: 'bad name!' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /child ok/);
  assert.match(r.stderr, /not a valid Docker volume name/);
});

const vol = await import('../lib/backups-volume.ts');

await test('pruning stops after one lookup when Docker does not answer, and deletes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-prune-'));
  const names = [1, 2, 3, 4, 5].map((day) => `agent-atlas-preupdate-2026.10.10-2026-12-0${day}_101112131.tar.gz`);
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'x');
  dockerMode = 500;
  volumeLookups = 0;
  assert.deepEqual(await vol.pruneBackups('atlas', 'preupdate', 2, dir), []);
  assert.equal(volumeLookups, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), names);
  dockerMode = 404;
  assert.equal((await vol.pruneBackups('atlas', 'preupdate', 2, dir)).length, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

await test('legacyVolumeExists: 404 is false, 200 is true, a real failure is null', async () => {
  dockerMode = 404; assert.equal(await vol.legacyVolumeExists(), false);
  dockerMode = 200; assert.equal(await vol.legacyVolumeExists(), true);
  dockerMode = 500; assert.equal(await vol.legacyVolumeExists(), null);
});
await test('isDockerNotFound matches only a 404 from the request helper', () => {
  assert.equal(vol.isDockerNotFound(new Error('Docker error 404: {"message":"no such volume"}')), true);
  assert.equal(vol.isDockerNotFound(new Error('Docker error 500: 404')), false);
  assert.equal(vol.isDockerNotFound(new Error('Docker socket not found')), false);
});
await test('a fresh install (404): the migration is done, locateBackup is null, listing is the directory', async () => {
  dockerMode = 404;
  const dir = tmp();
  put(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  assert.equal(await vol.locateBackup('agent-a1-cold-2026-10-24_000000002.tar.gz', dir), null);
  assert.equal(await vol.locateBackup('agent-a1-cold-2026-10-24_000000001.tar.gz', dir), 'dir');
  assert.deepEqual((await vol.listAgentBackups('a1', dir)).map((x) => x.name), ['agent-a1-cold-2026-10-24_000000001.tar.gz']);
  const h = fakeHost({ exists: await vol.legacyVolumeExists() });
  assert.equal((await mig.runMigration(h.deps)).status, 'done');
});
await test('Docker not answering (null): listing, locate and delete fail loudly and delete nothing', async () => {
  dockerMode = 500;
  const dir = tmp();
  put(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  await assert.rejects(vol.listVolumeBackups('a1'), /did not answer/);
  await assert.rejects(vol.listAgentBackups('a1', dir), /did not answer/);
  await assert.rejects(vol.locateBackup('agent-a1-cold-2026-10-24_000000002.tar.gz', dir), /did not answer/);
  await assert.rejects(vol.deleteBackupFile('agent-a1-cold-2026-10-24_000000001.tar.gz', dir), /did not answer/);
  assert.ok(fs.existsSync(path.join(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'a failed check must not delete the file');
  const failed = await vol.deleteAgentBackups('a1', dir);
  assert.ok(failed.length > 0, 'agent deletion reports the volume side as failed');
});
await test('delete with the volume absent (404) removes the directory file', async () => {
  dockerMode = 404;
  const dir = tmp();
  put(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  await vol.deleteBackupFile('agent-a1-cold-2026-10-24_000000001.tar.gz', dir);
  assert.ok(!fs.existsSync(path.join(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz')));
});
const stateOf = (o) => ({ status: 'pending', reason: null, moved: 0, remaining: 0, current: null, skipped: [], ...o });
await test('delete during a running migration is refused with BackupsMigratingError and deletes nothing', async () => {
  dockerMode = 404;
  const dir = tmp();
  put(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  mig.recordMigrationState(stateOf({ status: 'running' }));
  await assert.rejects(vol.deleteBackupFile('agent-a1-cold-2026-10-24_000000001.tar.gz', dir), (e) => e instanceof vol.BackupsMigratingError && /try again when it ends/.test(e.message));
  assert.ok(fs.existsSync(path.join(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz')));
});
await test('prune during a running migration skips and returns []; after it ends it prunes again', async () => {
  dockerMode = 404;
  const dir = tmp();
  for (const n of ['1', '2', '3']) put(dir, `agent-a1-preupdate-2026.12.3-2026-10-24_00000000${n}.tar.gz`, 7);
  mig.recordMigrationState(stateOf({ status: 'running' }));
  assert.deepEqual(await vol.pruneBackups('a1', 'preupdate', 2, dir), []);
  assert.equal(fs.readdirSync(dir).length, 3);
  mig.recordMigrationState(stateOf({ status: 'done', volumeRemoved: true }));
  assert.deepEqual(await vol.pruneBackups('a1', 'preupdate', 2, dir), ['agent-a1-preupdate-2026.12.3-2026-10-24_000000001.tar.gz']);
});
await test('pre-update pruning keeps the newest two across labels and the latest SQLite row’s oldest archive', async () => {
  const { insertUpdate, updateRow } = await import('../lib/agent-update-state.ts');
  const dir = tmp();
  const rollback = 'agent-foo-preupdate-2026.9.9-2026-10-24_000000001.tar.gz';
  const stale = 'agent-foo-preupdate-2026.9.9-2026-10-24_000000002.tar.gz';
  const newest = ['agent-foo-preupdate-2026.12.3-2026-10-24_000000003.tar.gz', 'agent-foo-preupdate-2026.12.4-2026-10-24_000000004.tar.gz'];
  const other = [
    'agent-foo-bar-preupdate-2026.9.9-2026-10-24_000000001.tar.gz',
    'agent-foo-cold-2026-10-24_000000001.tar.gz',
    'agent-foo-prerecreate-2026-10-24_000000001.tar.gz',
    'agent-foo-2026-10-24_0000.tar.gz',
  ];
  put(dir, rollback, 7, 1);
  for (const name of [stale, ...newest]) put(dir, name, 7, 2); // Same mtime second: use the timestamp, regardless of label.
  for (const name of other) put(dir, name, 7, 1);
  const earlier = insertUpdate('foo', '2026.9.9', '2026.12.3', 'fixture');
  updateRow(earlier, { status: 'done', backup_file: stale });
  const latest = insertUpdate('foo', '2026.9.9', '2026.12.4', 'fixture');
  updateRow(latest, { status: 'rollback_failed', backup_file: rollback });
  assert.deepEqual(await vol.pruneBackups('foo', 'preupdate', 2, dir), [stale]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [rollback, ...newest, ...other].sort());
});
await test('BUG-89: the archive a running rollback restores cannot be deleted; others and later deletes can', async () => {
  dockerMode = 404;
  const { insertUpdate, updateRow } = await import('../lib/agent-update-state.ts');
  const dir = tmp();
  const used = 'agent-bug89-preupdate-2026.9.9-2026-10-24_000000001.tar.gz';
  const other = 'agent-bug89-cold-2026-10-24_000000001.tar.gz';
  put(dir, used, 7);
  put(dir, other, 7);
  const id = insertUpdate('bug89', '2026.9.9', '2026.12.3', 'fixture');
  updateRow(id, { status: 'rolling_back', backup_file: used });
  await assert.rejects(vol.deleteBackupFile(used, dir), (e) => e instanceof vol.BackupInUseError && /restoring this backup/.test(e.message));
  assert.ok(fs.existsSync(path.join(dir, used)), 'a refused delete keeps the file');
  assert.equal(vol.backupDeletionRunning(used), false);
  await vol.deleteBackupFile(other, dir);
  assert.ok(!fs.existsSync(path.join(dir, other)));
  updateRow(id, { status: 'rollback_failed' });
  const pending = vol.deleteBackupFile(used, dir);
  assert.equal(vol.backupDeletionRunning(used), true, 'marked in the same tick as the check');
  await pending;
  assert.equal(vol.backupDeletionRunning(used), false);
  assert.ok(!fs.existsSync(path.join(dir, used)));
});
await test('BUG-89: two overlapping deletes of one archive keep it marked until the last ends', async () => {
  dockerMode = 404;
  const dir = tmp();
  const file = 'agent-bug89b-cold-2026-10-24_000000001.tar.gz';
  put(dir, file, 7);
  const first = vol.deleteBackupFile(file, dir);
  const second = vol.deleteBackupFile(file, dir);
  assert.equal(vol.backupDeletionRunning(file), true);
  assert.equal(globalThis.__rev4aBackupDeletes.get(file), 2, 'each delete is counted, so the first to end leaves the mark');
  await Promise.all([first, second]);
  assert.equal(vol.backupDeletionRunning(file), false);
});
await test('BUG-89: the guard ignores case, and only a running rollback blocks (a stale row never locks the file)', async () => {
  dockerMode = 404;
  const { insertUpdate, updateRow } = await import('../lib/agent-update-state.ts');
  const dir = tmp();
  const file = 'agent-bug89c-preupdate-2026.9.9-2026-10-24_000000001.tar.gz';
  put(dir, file, 7);
  const id = insertUpdate('bug89c', '2026.9.9', '2026.12.3', 'fixture');
  updateRow(id, { status: 'rolling_back', backup_file: file });
  await assert.rejects(vol.deleteBackupFile(file.replace('agent-bug89c', 'agent-BUG89C'), dir), (e) => e instanceof vol.BackupInUseError);
  const pending = vol.deleteBackupFile('agent-other-cold-2026-10-24_000000001.tar.gz', dir);
  assert.equal(vol.backupDeletionRunning('AGENT-OTHER-cold-2026-10-24_000000001.tar.gz'), true);
  await pending;
  updateRow(id, { status: 'rollback_failed', rollback_phase: 'extracting', rollback_helper: 'rev4a-rollback-x' });
  await vol.deleteBackupFile(file, dir);
  assert.ok(!fs.existsSync(path.join(dir, file)), 'a stopped rollback leaves the decision to the route (Docker writers)');
});
await test('done with the volume removed: plain-file operations work with Docker down', async () => {
  dockerMode = 500;
  const dir = tmp();
  put(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz', 7);
  mig.recordMigrationState(stateOf({ status: 'done', volumeRemoved: true }));
  assert.deepEqual((await vol.listAgentBackups('a1', dir)).map((x) => x.name), ['agent-a1-cold-2026-10-24_000000001.tar.gz']);
  assert.equal(await vol.locateBackup('agent-a1-cold-2026-10-24_000000001.tar.gz', dir), 'dir');
  await vol.deleteBackupFile('agent-a1-cold-2026-10-24_000000001.tar.gz', dir);
  assert.equal(fs.readdirSync(dir).length, 0);
});
await test('done but the volume was kept (no volumeRemoved), or stopped: Docker down still fails loudly', async () => {
  dockerMode = 500;
  const dir = tmp();
  for (const st of [stateOf({ status: 'done' }), stateOf({ status: 'stopped', reason: 'x', volumeRemoved: true }), stateOf({ status: 'pending' })]) {
    mig.recordMigrationState(st);
    await assert.rejects(vol.listAgentBackups('a1', dir), /did not answer/);
  }
});
await test('the migration marks volumeRemoved when the volume is gone or removed, not when it is kept', async () => {
  assert.equal((await mig.runMigration(fakeHost({ exists: false }).deps)).volumeRemoved, true);
  assert.equal((await mig.runMigration(fakeHost({ volume: {} }).deps)).volumeRemoved, true);
  assert.notEqual((await mig.runMigration(fakeHost({ volume: {}, inUse: true }).deps)).volumeRemoved, true);
  assert.notEqual((await mig.runMigration(fakeHost({ volume: {}, volumeOther: 1 }).deps)).volumeRemoved, true);
});
await test('the migration headroom is 1 GiB and the stop message names the free space', async () => {
  assert.equal(mig.MIGRATION_HEADROOM_BYTES, 1024 * 1024 * 1024);
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 100 }, free: 500 * 1024 * 1024 });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /not enough free space/);
});
mig.recordMigrationState(stateOf({}));

// ── Migration: busy re-check, temps, space with a leftover, stop reasons ─────

await test('runner: the volume copy is kept when the agent became busy during the copy', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 } });
  const real = h.deps.copyVerified;
  h.deps.copyVerified = async (n) => { await real(n); h.busy.add(n); };
  let first = true;
  const realBusy = h.deps.isBusy;
  h.deps.isBusy = async (n) => { if (first && h.calls.length === 0) { first = false; return false; } return realBusy(n); };
  const removedBeforeClear = [];
  const realRm = h.deps.removeFromVolume;
  h.deps.removeFromVolume = async (n) => { removedBeforeClear.push(h.busy.has(n)); await realRm(n); };
  const s = await mig.runMigration(h.deps);
  assert.ok(!removedBeforeClear.includes(true), 'the volume copy was removed while the agent was busy');
  assert.equal(s.status, 'done');
});
await test('runner: a leftover .migrating counts as free space for its own redo', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 100 }, dir: { 'agent-a-cold-2026-10-24_000000001.tar.gz.migrating': 100 }, free: mig.MIGRATION_HEADROOM_BYTES + 50 });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.equal(s.moved, 1);
});
await test('runner: .partial files of an older release are removed from the volume so it can empty', async () => {
  const h = fakeHost({ volume: {}, temps: ['agent-a-cold-2026-10-24_000000001.tar.gz.partial'] });
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'done');
  assert.deepEqual(h.calls.filter((c) => c[0] === 'rmvol').map((c) => c[1]), ['agent-a-cold-2026-10-24_000000001.tar.gz.partial']);
  assert.equal(h.volumeRemoved, true);
});
await test('runner: a leftover remove-stale has its own stop reason, not "busy"', async () => {
  const h = fakeHost({ volume: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5 }, dir: { 'agent-a-cold-2026-10-24_000000001.tar.gz': 5, 'agent-z-cold-2026-10-24_000000001.tar.gz.migrating': 3 } });
  h.deps.removeDirFile = () => {}; // cannot be removed
  const s = await mig.runMigration(h.deps);
  assert.equal(s.status, 'stopped');
  assert.match(s.reason, /leftover temporary copy/);
  assert.doesNotMatch(s.reason, /busy/);
});

// ── Host backup and restore ──────────────────────────────────────────────────

const backupSh = path.join(root, 'scripts', 'backup.sh');
const restoreSh = path.join(root, 'scripts', 'restore.sh');
const read = (p) => fs.readFileSync(p, 'utf8');

function serviceShim(home, serviceActive = false) {
  const shim = path.join(home, 'shim');
  fs.mkdirSync(shim);
  // The script refuses to run while a real Rev4a is up on the machine: the test must not depend on that.
  fs.writeFileSync(path.join(shim, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const systemctl = serviceActive ? '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/systemctl.log"\nexit 0\n' : '#!/bin/sh\nexit 1\n';
  fs.writeFileSync(path.join(shim, 'systemctl'), systemctl, { mode: 0o755 });
  return shim;
}

function runHostScript(script, args, home, data, shim, { cwd, env } = {}) {
  const logPath = path.join(home, path.basename(script, '.sh') + '.log');
  const log = fs.openSync(logPath, 'w');
  let r;
  try {
    // A descendant can keep a capture pipe open after bash exits. A file lets
    // spawnSync return independently of descendants so we can clean up the group.
    r = spawnSync('bash', [script, ...args], {
      cwd,
      env: { ...process.env, HOME: home, REV4A_DATA_DIR: data, PATH: shim ? shim + ':' + process.env.PATH : process.env.PATH, ...env },
      stdio: ['ignore', log, log],
      detached: true,
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
  } finally {
    fs.closeSync(log);
    if (r?.pid) {
      try { process.kill(-r.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
  const output = read(logPath);
  assert.ok(!r.error, `${r.error}\n${output}`);
  assert.equal(r.signal, null, output);
  return { status: r.status, output };
}

function backupFixture() {
  const home = fs.realpathSync(tmp());
  // Physical path checks must preserve whitespace in directory names.
  const src = path.join(home, 'src\n');
  const moved = path.join(home, 'moved data\n');
  const destination = path.join(home, 'rev4a-backups');
  fs.mkdirSync(src);
  fs.mkdirSync(moved);
  fs.symlinkSync(moved, path.join(src, 'data'));
  fs.writeFileSync(path.join(moved, 'events.db'), 'events database');
  return { home, src, moved, destination };
}

await test('backup.sh and restore.sh: a symlinked data folder round-trips into a fresh directory', () => {
  const { home, src, moved, destination } = backupFixture();
  fs.writeFileSync(path.join(moved, 'metrics.db'), 'metrics database');
  fs.mkdirSync(path.join(moved, 'backups'));
  fs.writeFileSync(path.join(moved, 'backups', 'nested.db'), 'nested backup');
  fs.writeFileSync(path.join(src, '.settings'), 'hidden file');
  const shared = path.join(home, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'rules'), 'shared rules');
  fs.symlinkSync(shared, path.join(src, 'shared'));
  fs.symlinkSync('missing-backups', path.join(src, 'backups'));

  const backup = runHostScript(backupSh, [], home, src);
  assert.equal(backup.status, 0, backup.output);
  assert.match(backup.output, /Backup complete: 5 files/);
  const [name] = fs.readdirSync(destination);
  const archive = path.join(destination, name);
  const listing = execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8' });
  assert.match(listing, / \.\/data\/(?:\.\/)?events\.db$/m);
  assert.match(listing, / \.\/data\/(?:\.\/)?metrics\.db$/m);
  assert.doesNotMatch(listing, /^[lh]| \.\/backups/m);

  const fresh = path.join(home, 'fresh');
  fs.mkdirSync(fresh);
  const restore = runHostScript(restoreSh, [archive], home, fresh, serviceShim(home));
  assert.equal(restore.status, 0, restore.output);
  assert.ok(fs.lstatSync(path.join(fresh, 'data')).isDirectory());
  assert.equal(read(path.join(fresh, 'data', 'events.db')), 'events database');
  assert.equal(read(path.join(fresh, 'data', 'metrics.db')), 'metrics database');
  assert.equal(read(path.join(fresh, 'data', 'backups', 'nested.db')), 'nested backup');
  assert.equal(read(path.join(fresh, 'shared', 'rules')), 'shared rules');
  assert.equal(read(path.join(fresh, '.settings')), 'hidden file');
});

for (const [label, addLink, entry] of [
  ['a nested directory symlink', ({ home, moved }) => fs.symlinkSync(home, path.join(moved, 'outside')), /\.\/data\/(?:\.\/)?outside/],
  ['a top-level file symlink', ({ src, moved }) => fs.symlinkSync(path.join(moved, 'events.db'), path.join(src, 'db link')), /\.\/db link/],
  ['a dangling top-level symlink', ({ src }) => {
    fs.unlinkSync(path.join(src, 'data'));
    fs.symlinkSync('missing-data', path.join(src, 'data'));
  }, /\.\/data ->/],
  ['a hard-linked pair', ({ moved }) => fs.linkSync(path.join(moved, 'events.db'), path.join(moved, 'events-copy.db')), /\.\/data\/(?:\.\/)?events(?:-copy)?\.db link to/],
]) {
  await test(`backup.sh: ${label} is reported and leaves no archive`, () => {
    const fixture = backupFixture();
    addLink(fixture);
    const { home, src, destination } = fixture;
    const { status, output } = runHostScript(backupSh, [], home, src);
    assert.equal(status, 1, output);
    assert.match(output, /Error: .* contains links that restore\.sh refuses:/);
    assert.match(output, entry);
    assert.doesNotMatch(output, /Backup complete/);
    assert.deepEqual(fs.readdirSync(destination), []);
  });
}

await test('backup.sh: a destination under a linked directory leaves no archive', () => {
  const { home, src, moved } = backupFixture();
  const destination = path.join(moved, 'destination');
  const { status, output } = runHostScript(backupSh, [destination], home, src);
  assert.equal(status, 1, output);
  assert.match(output, /destination is inside the archived directory \.\/data/);
  assert.deepEqual(fs.readdirSync(destination), []);
});

await test('backup.sh: CDPATH cannot redirect a relative source or destination', () => {
  const { home, src, moved } = backupFixture();
  const decoy = path.join(home, 'decoy');
  fs.mkdirSync(path.join(decoy, path.basename(src), 'data'), { recursive: true });
  fs.symlinkSync('events.db', path.join(moved, 'nested-link'));
  const invocation = { cwd: home, env: { CDPATH: decoy } };
  const backup = runHostScript(backupSh, ['destination'], home, path.basename(src), undefined, invocation);
  assert.equal(backup.status, 1, backup.output);
  assert.match(backup.output, /contains links that restore\.sh refuses:[\s\S]*nested-link/);
  assert.deepEqual(fs.readdirSync(path.join(home, 'destination')), []);

  fs.mkdirSync(path.join(decoy, 'moved data\n', 'destination'), { recursive: true });
  const inside = path.relative(home, path.join(moved, 'destination'));
  const recursion = runHostScript(backupSh, [inside], home, path.basename(src), undefined, invocation);
  assert.equal(recursion.status, 1, recursion.output);
  assert.match(recursion.output, /destination is inside the archived directory \.\/data/);
  assert.deepEqual(fs.readdirSync(path.join(home, inside)), []);
});

await test('backup.sh: an unlistable source leaves no archive', () => {
  const { home, src, destination } = backupFixture();
  const shim = serviceShim(home);
  // Root can enumerate directories without the read bit. Inject the same find failure there.
  if (process.getuid() === 0) {
    fs.writeFileSync(path.join(shim, 'find'), '#!/bin/sh\necho "find: Permission denied" >&2\nexit 1\n', { mode: 0o755 });
  }
  fs.chmodSync(src, 0o300);
  try {
    const { status, output } = runHostScript(backupSh, [], home, src, shim);
    assert.equal(status, 1, output);
    assert.match(output, /could not enumerate the entries to archive/);
    assert.doesNotMatch(output, /Backup complete/);
    assert.deepEqual(fs.readdirSync(destination), []);
  } finally {
    fs.chmodSync(src, 0o700);
  }
});

function tarWriteFailure(shim, writeArchive = true) {
  const realTar = execFileSync('which', ['tar'], { encoding: 'utf8' }).trim();
  const write = writeArchive ? '"$REAL_TAR" "$@" || exit $?' : '"$REAL_TAR" "$@" | head -c 10';
  fs.writeFileSync(path.join(shim, 'tar'), `#!/bin/bash
if [[ " $* " == *" -czf - " ]]; then
  ${write}
  echo "tar: fixture read error" >&2
  exit 1
fi
exec "$REAL_TAR" "$@"
`, { mode: 0o755 });
  return { REAL_TAR: realTar };
}

for (const [label, writeArchive, link, kept] of [
  ['a readable link-free archive', true, false, true],
  ['an unreadable archive', false, false, false],
  ['a readable archive with a link', true, true, false],
]) {
  await test(`backup.sh: a tar write error ${kept ? 'keeps' : 'removes'} ${label}`, () => {
    const { home, src, moved, destination } = backupFixture();
    if (link) fs.symlinkSync('events.db', path.join(moved, 'nested-link'));
    const shim = serviceShim(home);
    const env = tarWriteFailure(shim, writeArchive);
    const { status, output } = runHostScript(backupSh, [], home, src, shim, { env });
    assert.equal(status, 1, output);
    assert.match(output, /tar: fixture read error/);
    assert.doesNotMatch(output, /Backup complete/);
    const archives = fs.readdirSync(destination);
    if (kept) {
      assert.match(output, /Warning: some files changed or could not be read while archiving/);
      assert.equal(archives.length, 1);
      assert.match(execFileSync('tar', ['-tzf', path.join(destination, archives[0])], { encoding: 'utf8' }), /events\.db/);
    } else {
      if (link) assert.match(output, /contains links that restore\.sh refuses:[\s\S]*nested-link/);
      assert.deepEqual(archives, []);
    }
  });
}

function restoreCase({ archiveBackups = false, failMv = false, failStage = false, symlinkBackups = false, asideTaken = false, movedData = false, nestedLink = false, hardLink = false, serviceActive = false, setup } = {}) {
  const home = fs.realpathSync(tmp());
  const data = path.join(home, 'data-dir');
  const src = path.join(home, 'src');
  const current = movedData ? path.join(home, 'moved-data') : path.join(data, 'data');
  for (const d of [data, current, path.join(src, 'data')]) fs.mkdirSync(d, { recursive: true });
  if (movedData) fs.symlinkSync(current, path.join(data, 'data'));
  fs.writeFileSync(path.join(src, '.env'), 'A=1\n');
  fs.writeFileSync(path.join(src, 'data', 'x.db'), 'new');
  fs.writeFileSync(path.join(data, '.env'), 'A=0\n');
  fs.writeFileSync(path.join(current, 'x.db'), 'previous');
  if (nestedLink) fs.symlinkSync('x.db', path.join(current, 'nested-link'));
  if (hardLink) fs.linkSync(path.join(current, 'x.db'), path.join(current, 'copy.db'));
  const realBackups = symlinkBackups ? path.join(home, 'elsewhere') : path.join(data, 'backups');
  fs.mkdirSync(realBackups);
  if (symlinkBackups) fs.symlinkSync(realBackups, path.join(data, 'backups'));
  fs.writeFileSync(path.join(realBackups, 'agent-a1-cold-2026-10-24_000000001.tar.gz'), 'CURRENT');
  fs.writeFileSync(path.join(realBackups, 'agent-a1-cold-2026-10-24_000000002.tar.gz'), 'CURRENT2');
  if (archiveBackups) {
    fs.mkdirSync(path.join(src, 'backups'));
    fs.writeFileSync(path.join(src, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz'), 'FROM-ARCHIVE');
    fs.writeFileSync(path.join(src, 'backups', 'agent-a1-cold-2026-10-24_000000003.tar.gz'), 'ONLY-IN-ARCHIVE');
    if (asideTaken) fs.writeFileSync(path.join(src, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz.from-restore-archive'), 'TAKEN');
  }
  const archive = path.join(home, 'r.tar.gz');
  execFileSync('tar', ['-C', src, '-czf', archive, '.']);
  const shim = serviceShim(home, serviceActive);
  const realMv = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
  if (failMv) fs.writeFileSync(path.join(shim, 'mv'), `#!/bin/sh\nfor a in "$@"; do case "$a" in *.rev4a-replaced.*) exit 1;; esac; done\nexec ${realMv} "$@"\n`, { mode: 0o755 });
  if (failStage) fs.writeFileSync(path.join(shim, 'mv'), `#!/bin/sh\nfor a in "$@"; do case "$a" in *.rev4a-restore.*) exit 1;; esac; done\nexec ${realMv} "$@"\n`, { mode: 0o755 });
  const invocation = setup?.({ home, data, shim }) ?? {};
  return { ...runHostScript(restoreSh, [invocation.archive ?? archive], home, invocation.data ?? data, shim, invocation), home, data, current, realBackups };
}
const anywhere = (home, content) => execFileSync('grep', ['-rl', content, home, '--include=agent-*'], { encoding: 'utf8' });

await test('restore.sh: a symlinked data folder is refused before stopping the service', () => {
  const { status, output, home, data, current } = restoreCase({ movedData: true, serviceActive: true });
  assert.equal(status, 1, output);
  assert.match(output, /contains links that restore\.sh refuses:\n\.\/data\n/);
  assert.match(output, /Restore into a fresh real directory by setting REV4A_DATA_DIR/);
  assert.equal(fs.readlinkSync(path.join(data, 'data')), current);
  assert.equal(read(path.join(current, 'x.db')), 'previous');
  assert.equal(read(path.join(data, '.env')), 'A=0\n');
  assert.ok(!fs.existsSync(path.join(home, 'systemctl.log')));
  assert.ok(!fs.existsSync(path.join(home, 'rev4a-backups')));
});

await test('restore.sh: a nested symlink is refused before stopping the service', () => {
  const { status, output, home, data, realBackups } = restoreCase({ nestedLink: true, serviceActive: true });
  assert.equal(status, 1, output);
  assert.match(output, /Error: .* contains links that restore\.sh refuses:/);
  assert.match(output, /\.\/data\/nested-link/);
  assert.ok(!fs.existsSync(path.join(home, 'systemctl.log')));
  assert.equal(read(path.join(data, '.env')), 'A=0\n');
  assert.equal(read(path.join(data, 'data', 'x.db')), 'previous');
  assert.equal(fs.readlinkSync(path.join(data, 'data', 'nested-link')), 'x.db');
  assert.equal(read(path.join(realBackups, 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  assert.ok(!fs.existsSync(path.join(home, 'rev4a-backups')));
});

await test('restore.sh: CDPATH cannot redirect a relative restore root', () => {
  const { status, output, home, data } = restoreCase({
    setup: ({ home, data }) => {
      const decoy = path.join(home, 'decoy');
      fs.mkdirSync(path.join(decoy, path.basename(data)), { recursive: true });
      return { cwd: home, data: path.basename(data), archive: 'r.tar.gz', env: { CDPATH: decoy } };
    },
  });
  assert.equal(status, 0, output);
  assert.equal(read(path.join(data, 'data', 'x.db')), 'new');
  assert.deepEqual(fs.readdirSync(path.join(home, 'decoy', path.basename(data))), []);
});

for (const [label, fixture, diagnostic] of [
  ['a hard link', { hardLink: true }, /contains links that restore\.sh refuses:[\s\S]* link to /],
  ['a directory symlink added after preflight', {
    setup: ({ shim }) => {
      fs.writeFileSync(path.join(shim, 'systemctl'), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/systemctl.log"
if [ "$1" = stop ]; then ln -s "$HOME/src/data" "$HOME/data-dir/shared"; fi
`, { mode: 0o755 });
    },
  }, /contains links that restore\.sh refuses:[\s\S]*\.\/shared -> /],
  ['a tar write error', { setup: ({ shim }) => ({ env: tarWriteFailure(shim) }) }, /tar: fixture read error/],
  ['an enumeration failure', {
    setup: ({ shim }) => {
      const realFind = execFileSync('which', ['find'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(shim, 'find'), '#!/bin/sh\nif [ -f "$HOME/systemctl.log" ]; then\n  echo "find: Permission denied" >&2\n  exit 1\nfi\nexec "$REAL_FIND" "$@"\n', { mode: 0o755 });
      return { env: { REAL_FIND: realFind } };
    },
  }, /could not enumerate the entries to archive/],
]) {
  await test(`restore.sh: ${label} in the safety archive aborts the swap and reports the stopped service`, () => {
    const { status, output, home, data } = restoreCase({ ...fixture, serviceActive: true });
    assert.equal(status, 1, output);
    assert.match(output, diagnostic);
    assert.match(output, /rev4a\.service was stopped\. Start it again/);
    assert.equal(read(path.join(home, 'systemctl.log')), 'is-active --quiet rev4a.service\nstop rev4a.service\n');
    assert.equal(read(path.join(data, '.env')), 'A=0\n');
    assert.equal(read(path.join(data, 'data', 'x.db')), 'previous');
    assert.deepEqual(fs.readdirSync(path.join(home, 'rev4a-backups')), []);
  });
}

await test('restore.sh: a normal restore keeps the current backups', () => {
  const { status, output, data } = restoreCase({});
  assert.equal(status, 0, output);
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000002.tar.gz')), 'CURRENT2');
  assert.equal(read(path.join(data, 'data', 'x.db')), 'new');
});
await test('restore.sh: an archive that holds backups/ never overwrites or deletes the current ones', () => {
  const { status, output, data } = restoreCase({ archiveBackups: true });
  assert.equal(status, 0, output);
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000002.tar.gz')), 'CURRENT2');
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000003.tar.gz')), 'ONLY-IN-ARCHIVE');
  const leftovers = fs.readdirSync(path.dirname(data)).filter((n) => n.startsWith('.rev4a-'));
  assert.deepEqual(leftovers, []);
});
await test('restore.sh: when moving the data directory fails, the backups still exist and the message says where', () => {
  const { status, output, home, data } = restoreCase({ failMv: true });
  assert.notEqual(status, 0, output);
  const found = anywhere(home, 'CURRENT');
  assert.match(found, /agent-a1-cold-2026-10-24_000000001\.tar\.gz/);
  assert.match(found, /agent-a1-cold-2026-10-24_000000002\.tar\.gz/);
  // back in place, or reported in a kept folder
  const inPlace = fs.existsSync(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz'));
  assert.ok(inPlace || /NOT deleted: they are in /.test(output), output);
});

await test('restore.sh: a backups folder that is a symbolic link stays a link to the same folder', () => {
  const { status, output, data, realBackups } = restoreCase({ symlinkBackups: true });
  assert.equal(status, 0, output);
  assert.ok(fs.lstatSync(path.join(data, 'backups')).isSymbolicLink());
  assert.equal(fs.realpathSync(path.join(data, 'backups')), fs.realpathSync(realBackups));
  assert.equal(read(path.join(realBackups, 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  assert.equal(read(path.join(realBackups, 'agent-a1-cold-2026-10-24_000000002.tar.gz')), 'CURRENT2');
});
await test('restore.sh: the archive file never takes a current name, and a taken aside name gets a number', () => {
  const { status, output, data } = restoreCase({ archiveBackups: true, asideTaken: true });
  assert.equal(status, 0, output);
  const dir = path.join(data, 'backups');
  assert.equal(read(path.join(dir, 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  const asides = fs.readdirSync(dir).filter((n) => n.includes('.from-restore-archive')).map((n) => read(path.join(dir, n))).sort();
  assert.deepEqual(asides, ['FROM-ARCHIVE', 'TAKEN']);
});
await test('restore.sh: a swap that fails between the two moves restores the old data and keeps the backups', () => {
  const { status, output, home, data } = restoreCase({ failStage: true });
  assert.notEqual(status, 0, output);
  assert.equal(read(path.join(data, '.env')), 'A=0\n', 'the previous data is back in place');
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000001.tar.gz')), 'CURRENT');
  assert.equal(read(path.join(data, 'backups', 'agent-a1-cold-2026-10-24_000000002.tar.gz')), 'CURRENT2');
  assert.match(anywhere(home, 'CURRENT'), /agent-a1-cold/);
  assert.match(output, /previous data directory|data directory is/);
});

await test('restore.sh: an archive whose only env file is .env.backup is refused before anything changes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-restore-refuse-'));
  const data = path.join(home, 'data-dir');
  const src = path.join(home, 'src');
  fs.mkdirSync(data); fs.mkdirSync(src);
  fs.writeFileSync(path.join(data, '.env'), 'A=0\n');
  fs.writeFileSync(path.join(src, '.env.backup'), 'B=1\n');
  const archive = path.join(home, 'r.tar.gz');
  execFileSync('tar', ['-C', src, '-czf', archive, './.env.backup']);
  const r = spawnSync('bash', [restoreSh, archive], {
    env: { ...process.env, HOME: home, REV4A_DATA_DIR: data },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL',
  });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /does not look like a Rev4a data backup/);
  assert.equal(fs.readFileSync(path.join(data, '.env'), 'utf8'), 'A=0\n', 'the current data is untouched');
});

console.log(`\n${passed} passed`);
