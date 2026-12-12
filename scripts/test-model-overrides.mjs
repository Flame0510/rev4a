import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../lib/model-catalogue.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
});
const models = ['first', 'second', 'third', 'fourth', 'fifth'].map((name) => ({
  id: `deepseek/${name}`, name, provider: 'deepseek', enabled: true,
}));
const [model] = models;

function fixture(t, fsOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-model-overrides-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = 'model-overrides.json';
  const file = path.join(dir, filename);
  fs.writeFileSync(path.join(dir, 'models.config.json'), JSON.stringify({ models }));
  const logs = [];
  const dependencies = {
    fs: { ...fs, ...fsOverrides },
    path,
    '@/lib/rev4a-paths': { REV4A_DATA: dir },
    '@/app/api/gateway/provider/keys': { readProviderKeys: () => ({}) },
  };
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Buffer,
    process: { cwd: () => dir, pid: process.pid },
    console: { ...console, warn: (line) => logs.push(line) },
    __dirname: path.join(dir, 'lib'),
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename: 'lib/model-catalogue.ts' });
  return {
    ...module.exports,
    file, logs,
    write: (raw) => fs.writeFileSync(file, raw),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    backups: () => fs.readdirSync(dir).filter((entry) => entry.startsWith(`${filename}.corrupt-`)),
    temporaryFiles: () => fs.readdirSync(dir).filter((entry) => entry.endsWith('.tmp')),
    readBackup: (entry) => fs.readFileSync(path.join(dir, entry)),
  };
}

for (const [label, raw] of [
  ['truncated JSON', '{"deepseek/first":false,"deepseek/second":'],
  ['an array', '[false]'],
  ['null', 'null'],
  ['a number', '42'],
  ['a string', '"disabled"'],
  ['invalid UTF-8 in a JSON object', Buffer.from('{"deepseek/\xff":false}', 'latin1')],
]) {
  test(`a toggle preserves ${label} and reports the backup`, (t) => {
    const f = fixture(t);
    f.write(raw);
    const result = f.toggleModelOverride(model.id, false);
    const backups = f.backups();
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^model-overrides\.json\.corrupt-\d+$/);
    assert.deepEqual(f.readBackup(backups[0]), Buffer.from(raw));
    assert.deepEqual(f.read(), { [model.id]: false });
    assert.ok(result.warning.includes(backups[0]));
    assert.deepEqual(f.logs, [`[model-catalogue] model-overrides.json was invalid and was set aside as ${backups[0]}`]);
    assert.deepEqual(f.temporaryFiles(), []);
  });
}

test('missing, empty and whitespace-only files accept a toggle without a warning or backup', (t) => {
  for (const raw of [undefined, '', ' \r\n\t']) {
    const f = fixture(t);
    if (raw !== undefined) f.write(raw);
    const result = f.toggleModelOverride(model.id, false);
    assert.notEqual(result, false);
    assert.equal(result.warning, undefined);
    assert.deepEqual(f.read(), { [model.id]: false });
    assert.deepEqual(f.backups(), []);
    assert.deepEqual(f.logs, []);
  }
});

test('a toggle keeps the other saved entries and drops non-boolean values', (t) => {
  const f = fixture(t);
  const overrides = Object.fromEntries(models.map(({ id }) => [id, false]));
  f.write(JSON.stringify({ ...overrides, obsolete: 'false' }));
  const result = f.toggleModelOverride(model.id, true);
  assert.notEqual(result, false);
  assert.equal(result.warning, undefined);
  delete overrides[model.id];
  assert.deepEqual(f.read(), overrides);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(f.backups(), []);
});

test('an unknown model leaves damaged overrides alone', (t) => {
  const f = fixture(t);
  f.write('{');
  assert.equal(f.toggleModelOverride('deepseek/unknown', false), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(f.backups(), []);
});

for (const operation of ['fsyncSync', 'renameSync']) {
  test(`a failed ${operation} preserves the original and cleans up the temporary file`, (t) => {
    const error = Object.assign(new Error('Simulated disk failure'), { code: 'ENOSPC' });
    const f = fixture(t, { [operation]: () => { throw error; } });
    const raw = JSON.stringify({ [model.id]: false });
    f.write(raw);
    assert.throws(() => f.toggleModelOverride(model.id, true), (e) => e === error);
    assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
    assert.deepEqual(f.temporaryFiles(), []);
    assert.deepEqual(f.backups(), []);
  });
}

test('a failed backup copy leaves damaged overrides in place and writes nothing', (t) => {
  const error = Object.assign(new Error('Simulated copy failure'), { code: 'EACCES' });
  const f = fixture(t, {
    copyFileSync: () => { throw error; },
    openSync: () => assert.fail('Unexpected attempt to open a temporary file'),
  });
  f.write('{');
  assert.throws(() => f.toggleModelOverride(model.id, false), (e) => e === error);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(f.backups(), []);
  assert.deepEqual(f.logs, []);
});

test('a failed replacement leaves the corrupt bytes at the active path and can be retried', (t) => {
  const error = Object.assign(new Error('Simulated disk failure'), { code: 'ENOSPC' });
  let failReplacement = true;
  const f = fixture(t, {
    renameSync(from, to) {
      if (failReplacement && from.endsWith('.tmp')) throw error;
      fs.renameSync(from, to);
    },
  });
  f.write(JSON.stringify({ [model.id]: false }));
  assert.equal(f.loadModelsConfig()[0].enabled, false);
  f.write('{');

  assert.throws(() => f.toggleModelOverride(model.id, true), (e) => e === error);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(f.temporaryFiles(), []);
  assert.deepEqual(f.backups(), []);
  assert.equal(f.loadModelsConfig()[0].enabled, false);

  failReplacement = false;
  assert.match(f.toggleModelOverride(model.id, true).warning, /set aside/);
  assert.equal(f.loadModelsConfig()[0].enabled, true);
});

test('the damaged file stays at its path until the replacement is renamed over it', (t) => {
  const seen = [];
  let file;
  const f = fixture(t, {
    openSync(target, ...rest) {
      if (String(target).endsWith('.tmp')) seen.push(fs.readFileSync(file, 'utf8'));
      return fs.openSync(target, ...rest);
    },
  });
  file = f.file;
  f.write('{');
  const result = f.toggleModelOverride(model.id, false);
  assert.deepEqual(seen, ['{']);
  assert.deepEqual(f.read(), { [model.id]: false });
  assert.ok(result.warning);
  assert.equal(f.backups().length, 1);
});

test('a valid file written between the read and the set-aside is not replaced', (t) => {
  let file;
  const repaired = JSON.stringify({ 'deepseek/fifth': false });
  const f = fixture(t, {
    copyFileSync(from, to, mode) {
      fs.writeFileSync(file, repaired);
      return fs.copyFileSync(from, to, mode);
    },
  });
  file = f.file;
  f.write('{');
  assert.throws(() => f.toggleModelOverride(model.id, false), /changed while it was being saved/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), repaired);
  assert.deepEqual(f.backups(), []);
  assert.deepEqual(f.temporaryFiles(), []);
});

test('a read permission error refuses the toggle and preserves the file', {
  skip: process.getuid?.() === 0 || process.platform === 'win32',
}, (t) => {
  const f = fixture(t);
  const raw = JSON.stringify({ [model.id]: false });
  f.write(raw);
  assert.equal(f.loadModelsConfig()[0].enabled, false);
  fs.chmodSync(f.file, 0o000);
  try {
    assert.throws(() => f.toggleModelOverride(model.id, true), { code: 'EACCES' });
    assert.equal(f.loadModelsConfig()[0].enabled, false);
    assert.equal(f.loadModelsConfig()[0].enabled, false);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], /unreadable.*last good copy/);
    assert.equal(fs.statSync(f.file).mode & 0o777, 0);
    assert.deepEqual(f.temporaryFiles(), []);
    assert.deepEqual(f.backups(), []);
  } finally {
    fs.chmodSync(f.file, 0o600);
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
});

test('a corrupt file without a last good copy serves defaults and stays on disk', (t) => {
  const f = fixture(t);
  f.write('{');
  assert.equal(f.loadModelsConfig()[0].enabled, true);
  assert.equal(f.loadModelsConfig()[0].enabled, true);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /invalid.*bundled defaults/);
  assert.deepEqual(f.backups(), []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
});

test('reads fall back to the last good overrides and warn once per invalid period', (t) => {
  const f = fixture(t);
  f.write(JSON.stringify({ [model.id]: false }));
  assert.equal(f.loadModelsConfig()[0].enabled, false);
  f.write('{');
  assert.equal(f.loadModelsConfig()[0].enabled, false);
  assert.equal(f.loadModelsConfig()[0].enabled, false);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /invalid.*last good copy/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(f.backups(), []);

  f.write(JSON.stringify({ [models[1].id]: false }));
  assert.deepEqual(Array.from(f.loadModelsConfig(), (m) => m.enabled), [true, false, true, true, true]);
  assert.equal(f.logs.length, 1);
  f.write('null');
  assert.deepEqual(Array.from(f.loadModelsConfig(), (m) => m.enabled), [true, false, true, true, true]);
  assert.equal(f.logs.length, 2);

  // The toggle continues from the last good copy ({ second: false }), not from defaults.
  f.toggleModelOverride(model.id, false);
  assert.deepEqual(Array.from(f.loadModelsConfig(), (m) => m.enabled), [false, false, true, true, true]);
});

test('a toggle on a corrupt file continues from the last good copy the process read', (t) => {
  const f = fixture(t);
  f.write(JSON.stringify({ 'deepseek/second': false, 'deepseek/third': false }));
  f.loadModelsConfig();
  f.write('{"deepseek/second":fal');
  const result = f.toggleModelOverride(model.id, false);
  assert.deepEqual(f.read(), { [model.id]: false, 'deepseek/second': false, 'deepseek/third': false });
  assert.match(result.warning, /keep the choices Rev4a last read/);
  assert.equal(f.backups().length, 1);
});
