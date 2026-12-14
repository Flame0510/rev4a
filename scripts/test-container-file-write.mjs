import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ATOMIC_WRITE_SCRIPT, atomicWriteArgv, writeContainerFileAtomicAsync } from '../lib/container-file-write.ts';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'container-file-write-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(target, input, { bytes = Buffer.byteLength(input, 'utf8'), mkdir = false, cwd } = {}) {
  const result = spawnSync('sh', ['-c', ATOMIC_WRITE_SCRIPT, 'sh', target, String(bytes), mkdir ? '1' : '0'], {
    input, encoding: 'utf8', cwd, timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

function assertNoTemp(target) {
  const prefix = `.${path.basename(target)}.`;
  assert.deepEqual(fs.readdirSync(path.dirname(target)).filter((name) => name.startsWith(prefix)), []);
}

function assertFile(target, content, mode) {
  assert.deepEqual(fs.readFileSync(target), Buffer.from(content));
  assert.equal(fs.statSync(target).mode & 0o777, mode);
  assertNoTemp(target);
}

test('a full write replaces the bytes and keeps mode 0640, while a new file gets 0600', () => withTempDir((dir) => {
  const existing = path.join(dir, 'openclaw.json');
  const fresh = path.join(dir, 'fresh.json');
  const payload = '{"model":"é 🚀"}\n';
  fs.writeFileSync(existing, 'previous content');
  fs.chmodSync(existing, 0o640);
  for (const [target, mode] of [[existing, 0o640], [fresh, 0o600]]) {
    const result = write(target, payload);
    assert.equal(result.status, 0, result.stderr);
    assertFile(target, payload, mode);
  }
}));

for (const [kind, received] of [['short', 40], ['long', 120]]) {
  test(`${kind} stdin leaves the original bytes and mode in place`, () => withTempDir((dir) => {
    const target = path.join(dir, 'openclaw.json');
    const original = Buffer.from([0x20, 0x80, 0x0a]);
    fs.writeFileSync(target, original);
    fs.chmodSync(target, 0o640);
    const result = write(target, 'x'.repeat(received), { bytes: 100 });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), `incomplete write: got ${received} of 100 bytes`);
    assertFile(target, original, 0o640);
  }));
}

test('an invalid expected byte count leaves the original file in place', () => withTempDir((dir) => {
  const target = path.join(dir, 'openclaw.json');
  fs.writeFileSync(target, 'previous content');
  fs.chmodSync(target, 0o640);
  const result = write(target, 'replacement', { bytes: 'invalid' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /incomplete write/);
  assertFile(target, 'previous content', 0o640);
}));

test('a symlink and its target survive a refused write', () => withTempDir((dir) => {
  const original = path.join(dir, 'original.json');
  const link = path.join(dir, 'openclaw.json');
  fs.writeFileSync(original, 'previous content');
  fs.chmodSync(original, 0o640);
  fs.symlinkSync(original, link);
  const linkMode = fs.lstatSync(link).mode;
  const result = write(link, 'replacement');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /target is a symlink/);
  assert.equal(fs.lstatSync(link).mode, linkMode);
  assert.equal(fs.readlinkSync(link), original);
  assertFile(original, 'previous content', 0o640);
  assertNoTemp(link);
}));

test('mkdir 0 refuses a missing parent and mkdir 1 creates it', () => withTempDir((dir) => {
  const target = path.join(dir, 'new-directory', 'SKILL.md');
  assert.notEqual(write(target, 'skill').status, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  const result = write(target, 'skill', { mkdir: true });
  assert.equal(result.status, 0, result.stderr);
  assertFile(target, 'skill', 0o600);
}));

test('spaces, quotes and shell metacharacters in a path are literal', () => withTempDir((dir) => {
  for (const target of ["it's a skill.md", 'x;touch PWNED']) {
    const result = write(target, 'skill', { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assertFile(path.join(dir, target), 'skill', 0o600);
  }
  assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
}));

test('argv passes the path, byte count and mkdir flag separately from the script', () => {
  const target = "/dir/it's a skill.md";
  assert.deepEqual(atomicWriteArgv(target, 42), ['sh', '-c', ATOMIC_WRITE_SCRIPT, 'sh', target, '42', '0']);
  assert.deepEqual(atomicWriteArgv(target, 42, { mkdir: true }), ['sh', '-c', ATOMIC_WRITE_SCRIPT, 'sh', target, '42', '1']);
});

test('an invalid container name is refused before Docker is called', async () => {
  await assert.rejects(writeContainerFileAtomicAsync('--help', '/openclaw.json', 'fixture'), /^Error: Invalid container name$/);
});

test('empty content is refused before Docker is called', async () => {
  await assert.rejects(writeContainerFileAtomicAsync('agent_fixture', '/openclaw.json', ''), /^Error: Refusing to write an empty file$/);
});
