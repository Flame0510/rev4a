#!/usr/bin/env node
/** Automatic pruning cannot silently delete a restore's recovery copy. Disposable local files only. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-recovery-retention-'));
let protectedFiles = []; let unreadable = false;
let latestBackup = null; let updateUnreadable = false;
const forbidden = () => { throw new Error('Unexpected Docker call'); };
const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const module = { exports: {} };
  cache.set(file, module.exports);
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const resolve = (name) => {
    if (name === '@/lib/rev4a-paths') return { BACKUPS_DIR: dir };
    if (name === '@/lib/agent-restore-state') return { retainedRestoreRecoveryFiles: () => { if (unreadable) throw new Error('unavailable'); return protectedFiles; } };
    if (name === '@/lib/agent-update-state') return { latestUpdate: () => { if (updateUnreadable) throw new Error('unavailable'); return latestBackup; }, rollbackUsesBackup: () => false };
    if (name === 'next/server') return { NextResponse: { json: (body, { status = 200 } = {}) => ({ body, status }) } };
    if (name === '@/lib/rev4a-auth') return { requireAuthJWT: async () => null };
    if (name === '@/lib/container') return { isValidAgentId: () => true };
    if (name === '@/lib/agent-update') return { forgetBackupAvailability: forbidden };
    if (name === '@/lib/docker-socket') return { dockerFetch: forbidden };
    if (name === '@/lib/agent-images') return { runDocker: forbidden };
    if (name === '@/lib/backups-migration') return { recordedMigrationState: () => ({ status: 'done', volumeRemoved: true }) };
    if (name.startsWith('@/')) return load(name.slice(2) + '.ts');
    return require(name);
  };
  vm.runInNewContext('(function(require,module,exports){' + code + '\n})', { console, process })(resolve, module, module.exports);
  cache.set(file, module.exports);
  return module.exports;
}
const { pruneBackups } = load('lib/backups-volume.ts');
let passed = 0;
try {
  const names = [1, 2, 3, 4].map((day) => `agent-agent_fixture-cold-2026-11-0${day}_120000001.tar.gz`);
  names.forEach((name, index) => { const file = path.join(dir, name); fs.writeFileSync(file, name); fs.utimesSync(file, index + 1, index + 1); });
  protectedFiles = [names[0]];
  const removed = await pruneBackups('agent_fixture', 'cold', 1, dir);
  assert.deepEqual([...removed].sort(), names.slice(1, 3).sort());
  assert.equal(fs.existsSync(path.join(dir, names[0])), true);
  assert.equal(fs.existsSync(path.join(dir, names[3])), true);
  passed++; console.log('ok   a retained restore recovery file survives automatic cold-backup retention');
  unreadable = true;
  assert.equal((await pruneBackups('agent_fixture', 'cold', 0, dir)).length, 0);
  assert.equal(fs.readdirSync(dir).length, 2);
  passed++; console.log('ok   unreadable restore history prevents automatic archive deletion');
  unreadable = false; protectedFiles = [];
  await pruneBackups('agent_fixture', 'cold', 1, dir);
  assert.equal(fs.existsSync(path.join(dir, names[0])), false);
  passed++; console.log('ok   a recovery file becomes eligible only after its history reference is removed');

  const recreate = [1, 2, 3, 4, 5].map(day => `agent-agent_fixture-prerecreate-2026-11-0${day}_120000001.tar.gz`);
  recreate.forEach((name, index) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    fs.utimesSync(file, index + 1, index + 1);
  });
  latestBackup = { backup_file: recreate[0], status: 'interrupted' };
  updateUnreadable = true;
  assert.equal((await pruneBackups('agent_fixture', 'prerecreate', 2, dir, recreate[1])).length, 0);
  assert.ok(recreate.every(name => fs.existsSync(path.join(dir, name))));
  passed++; console.log('ok   unreadable update history prevents automatic archive deletion');
  updateUnreadable = false;
  assert.deepEqual([...await pruneBackups('agent_fixture', 'prerecreate', 2, dir, recreate[1])], [recreate[2]]);
  assert.ok([recreate[0], recreate[1], recreate[3], recreate[4]].every(name => fs.existsSync(path.join(dir, name))));
  passed++; console.log('ok   the latest update reference and the failed recreate archive survive prerecreate retention regardless of mtime');

  const versioned = 'agent-agent_fixture-preupdate-2026.12.3-2026-11-05_120000001.tar.gz';
  const unknown = 'agent-agent_fixture-preupdate-unknown-2026-11-06_120000001.tar.gz';
  const dated = 'agent-agent_fixture-2026-11-06_1200.tar.gz';
  for (const name of [names[0], versioned, unknown, dated]) fs.writeFileSync(path.join(dir, name), name);
  protectedFiles = [names[0], versioned];
  const { GET } = load('app/api/agents/[id]/backup/route.ts');
  const get = () => GET(new Request('http://localhost/api/agents/agent_fixture/backup'), {
    params: Promise.resolve({ id: 'agent_fixture' }),
  });
  const list = await get();
  assert.equal(list.status, 200);
  const byName = new Map(list.body.backups.map(file => [file.name, file]));
  assert.equal(byName.get(names[0]).kind, 'before-restore');
  assert.equal(byName.get(names[3]).kind, 'manual');
  assert.equal(byName.get(recreate[0]).kind, 'before-recreate');
  assert.equal(byName.get(dated).kind, 'other');
  assert.equal(byName.get(versioned).kind, 'before-update');
  assert.equal(byName.get(versioned).version, '2026.12.3');
  assert.equal(byName.get(unknown).kind, 'before-update');
  assert.equal(byName.get(unknown).version, null);
  assert.deepEqual(Object.keys(byName.get(names[0])).sort(), ['date', 'epoch', 'kind', 'name', 'size', 'sizeBytes']);
  assert.equal(byName.get(names[0]).sizeBytes, Buffer.byteLength(names[0]));
  assert.equal(byName.get(names[0]).size, `${Buffer.byteLength(names[0])} B`);
  unreadable = true;
  const fallback = await get();
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.backups.find(file => file.name === names[0]).kind, 'manual');
  assert.equal(fallback.body.backups.find(file => file.name === versioned).kind, 'before-update');
  passed++; console.log('ok   GET labels all archive kinds and still lists archives when restore history is unreadable');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${passed} passed`);
