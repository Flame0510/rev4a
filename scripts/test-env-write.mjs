#!/usr/bin/env node
/** BUG-91: .env is replaced atomically. Real files in a temp dir; failures and owners are injected (root ignores modes). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const envFile = require('../lib/env-file.js');
const { writeEnvFile } = require('../lib/env-write.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-env-write-'));
const posix = process.platform !== 'win32';
const OLD = '# keep\r\nREV4A_TOKEN=old-token-marker\r\nPROVIDER_KEY=é🙂'; // secret-ok: synthetic fixture
const NEW = 'REV4A_TOKEN=new-token-marker\n'; // secret-ok: synthetic fixture
let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
}

const fail = (code, what = code) => { throw Object.assign(new Error(`${code}: injected ${what}`), { code }); };
const mode = (file) => fs.statSync(file).mode & 0o777;
const bytes = (file) => fs.readFileSync(file);

/** A fresh folder holding `.env` (mode 0644) unless content is null. */
function fixture(content = OLD) {
  const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
  const file = path.join(dir, '.env');
  if (content !== null) { fs.writeFileSync(file, content); fs.chmodSync(file, 0o644); }
  return { dir, file };
}

/** The old file is exactly as before and no temporary file is left. */
function assertUntouched({ dir, file }, content = OLD) {
  assert.deepEqual(bytes(file), Buffer.from(content));
  if (posix) assert.equal(mode(file), 0o644);
  assert.deepEqual(fs.readdirSync(dir), ['.env']);
}

/** Half of the content reaches the disk, then it is full. */
const cutWrite = (target, content, encoding) => {
  const data = Buffer.from(content);
  if (typeof target === 'number') fs.writeSync(target, data.subarray(0, data.length >> 1));
  else fs.writeFileSync(target, data.subarray(0, data.length >> 1), encoding);
  fail('ENOSPC', 'partial write');
};

try {
  await test('a new file is created 0600 with the exact content and no temporary file stays', () => {
    const f = fixture(null);
    writeEnvFile(f.file, NEW);
    assert.equal(fs.readFileSync(f.file, 'utf8'), NEW);
    if (posix) assert.equal(mode(f.file), 0o600);
    assert.deepEqual(fs.readdirSync(f.dir), ['.env']);
  });

  await test('an existing 0644 file is replaced by a 0600 one with the exact bytes', () => {
    for (const content of ['A=1\r\nB=2\r\n', 'A=1\n# no final newline', 'PROVIDER_NOTE=àè€🙂\n', '', 'x'.repeat(3 * 1024 * 1024)]) {
      const f = fixture();
      writeEnvFile(f.file, content);
      assert.deepEqual(bytes(f.file), Buffer.from(content));
      if (posix) assert.equal(mode(f.file), 0o600);
      assert.deepEqual(fs.readdirSync(f.dir), ['.env']);
    }
  });

  await test('a failed write, fsync, close or rename keeps the old bytes and mode and leaves no temporary file', () => {
    const failures = {
      ENOSPC: { writeFileSync: cutWrite },
      EIO: { fsyncSync: () => fail('EIO') },
      EDQUOT: { closeSync: (fd) => { fs.closeSync(fd); fail('EDQUOT'); } },
      EXDEV: { renameSync: () => fail('EXDEV') },
    };
    for (const [code, override] of Object.entries(failures)) {
      const f = fixture();
      let closes = 0;
      const io = { ...fs, ...override };
      const close = io.closeSync;
      io.closeSync = (fd) => { closes++; close(fd); };
      assert.throws(() => writeEnvFile(f.file, NEW, { io }), { code });
      assert.equal(closes, 1, `${code}: the descriptor is closed exactly once`);
      assertUntouched(f);
    }
  });

  await test('a mount that refuses fchmod does not block the save: the file is created 0600', () => {
    const f = fixture();
    writeEnvFile(f.file, NEW, { io: { ...fs, fchmodSync: () => fail('EPERM') } });
    assert.equal(fs.readFileSync(f.file, 'utf8'), NEW);
    if (posix) assert.equal(mode(f.file) & 0o077, 0);
    assert.deepEqual(fs.readdirSync(f.dir), ['.env']);
  });

  await test('a failed cleanup or close never hides the original error', () => {
    const f = fixture();
    const io = { ...fs, writeFileSync: cutWrite,
      closeSync: (fd) => { fs.closeSync(fd); fail('EBADF'); }, unlinkSync: () => fail('EACCES') };
    assert.throws(() => writeEnvFile(f.file, NEW, { io }), { code: 'ENOSPC' });
    assert.deepEqual(bytes(f.file), Buffer.from(OLD));
  });

  await test('the temporary file is 0600, unpredictable and in the target folder before any byte is written', () => {
    const names = [];
    for (const umask of [0, 0o277]) {
      const f = fixture(); // before the umask: a 0500 folder would refuse the file to a user other than root
      const previous = process.umask(umask);
      try {
        const io = { ...fs,
          openSync: (file, flags, createMode) => {
            const fd = fs.openSync(file, flags, createMode);
            if (flags !== 'r') {
              assert.equal(flags, 'wx');
              assert.equal(createMode, 0o600);
              assert.equal(path.dirname(file), f.dir);
              if (posix) assert.equal(fs.fstatSync(fd).mode & 0o077, 0, 'never open to group or others');
              names.push(path.basename(file));
            }
            return fd;
          },
          writeFileSync: (fd, content, encoding) => {
            const stats = fs.fstatSync(fd);
            assert.equal(stats.size, 0);
            if (posix) assert.equal(stats.mode & 0o777, 0o600);
            fs.writeFileSync(fd, content, encoding);
          } };
        writeEnvFile(f.file, NEW, { io });
        if (posix) assert.equal(mode(f.file), 0o600);
      } finally {
        process.umask(previous);
      }
    }
    assert.equal(new Set(names).size, 2);
    for (const name of names) assert.match(name, /^\.env\.tmp-[0-9a-f]{24}$/);
  });

  await test('an existing path at the temporary name is neither followed, overwritten nor removed', () => {
    for (const kind of ['file', 'symlink']) {
      if (kind === 'symlink' && !posix) continue;
      const f = fixture();
      const victim = path.join(fixture(null).dir, 'victim');
      fs.writeFileSync(victim, 'victim');
      let taken;
      const io = { ...fs, openSync: (file, flags, createMode) => {
        taken = file;
        if (kind === 'file') fs.writeFileSync(file, 'victim');
        else fs.symlinkSync(victim, file);
        return fs.openSync(file, flags, createMode);
      } };
      assert.throws(() => writeEnvFile(f.file, NEW, { io }), { code: 'EEXIST' });
      assert.equal(fs.readFileSync(taken, 'utf8'), 'victim');
      assert.equal(fs.readFileSync(victim, 'utf8'), 'victim');
      assert.deepEqual(bytes(f.file), Buffer.from(OLD));
    }
  });

  await test('a symlinked .env stays a link and its target is replaced, from a temporary file beside the target', () => {
    if (!posix) return;
    for (const relative of [false, true]) {
      const target = fixture();
      const link = fixture(null);
      fs.symlinkSync(relative ? path.relative(link.dir, target.file) : target.file, link.file);
      const written = fs.readlinkSync(link.file);
      let temporary;
      writeEnvFile(link.file, NEW, { io: { ...fs, renameSync: (from, to) => { temporary = from; fs.renameSync(from, to); } } });
      assert.equal(path.dirname(temporary), fs.realpathSync(target.dir));
      assert.equal(fs.lstatSync(link.file).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(link.file), written);
      assert.equal(fs.readFileSync(target.file, 'utf8'), NEW);
      assert.equal(mode(target.file), 0o600);
      assert.deepEqual(fs.readdirSync(target.dir), ['.env']);
      assert.deepEqual(fs.readdirSync(link.dir), ['.env']);
    }
  });

  await test('a link whose text has .. after a linked folder: the file the system reads is replaced, no other', () => {
    if (!posix) return;
    const { dir } = fixture(null);
    for (const folder of ['releases/5', 'releases/shared', 'data/shared']) fs.mkdirSync(path.join(dir, folder), { recursive: true });
    const real = path.join(dir, 'releases/shared/env');
    const unrelated = path.join(dir, 'data/shared/env');
    const link = path.join(dir, 'data/.env');
    fs.symlinkSync('../releases/5', path.join(dir, 'data/current'));
    fs.symlinkSync('current/../shared/env', link);
    for (const other of [true, false]) {
      fs.writeFileSync(real, OLD);
      if (other) fs.writeFileSync(unrelated, 'unrelated'); else fs.unlinkSync(unrelated);
      assert.equal(fs.readFileSync(link, 'utf8'), OLD);
      writeEnvFile(link, NEW);
      assert.equal(fs.readFileSync(link, 'utf8'), NEW);
      assert.equal(fs.readFileSync(real, 'utf8'), NEW);
      if (other) assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated');
      else assert.equal(fs.existsSync(unrelated), false);
    }
  });

  await test('a dangling link, a link loop and a target that is not a regular file are refused with nothing changed', () => {
    const cases = [
      ['ENOENT', /symbolic link that cannot be followed/, (f) => fs.symlinkSync('missing', f.file)],
      ['ELOOP', /symbolic link that cannot be followed/, (f) => {
        fs.symlinkSync('other', f.file);
        fs.symlinkSync('.env', path.join(f.dir, 'other'));
      }],
      ['EINVAL', /not a regular file/, (f) => fs.mkdirSync(f.file)],
      ['EINVAL', /not a regular file/, (f) => { fs.mkdirSync(path.join(f.dir, 'folder')); fs.symlinkSync('folder', f.file); }],
    ];
    for (const [code, message, arrange] of cases) {
      if (!posix) continue;
      const f = fixture(null);
      arrange(f);
      const before = fs.readdirSync(f.dir).sort();
      const kind = fs.lstatSync(f.file);
      assert.throws(() => writeEnvFile(f.file, NEW), (error) => error.code === code && message.test(error.message));
      assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
      assert.equal(fs.lstatSync(f.file).ino, kind.ino);
    }
    // A link that cannot even be inspected is an error too, never "a new file".
    const f = fixture();
    assert.throws(() => writeEnvFile(f.file, NEW, { io: { ...fs, lstatSync: () => fail('EACCES') } }), { code: 'EACCES' });
    assertUntouched(f);
  });

  await test('the file is synced before the rename and the folder after it', () => {
    const f = fixture();
    const steps = [];
    writeEnvFile(f.file, NEW, { io: { ...fs,
      fsyncSync: (fd) => { steps.push(fs.fstatSync(fd).isDirectory() ? 'sync folder' : 'sync file'); fs.fsyncSync(fd); },
      renameSync: (from, to) => { steps.push('rename'); fs.renameSync(from, to); } } });
    assert.deepEqual(steps, ['sync file', 'rename', 'sync folder']);
  });

  /** An injected owner: the temporary file reports `current`, the old file keeps its real one. */
  function owned({ sameOwner = false, refuse = () => false, euid }) {
    const f = fixture();
    const previous = fs.statSync(f.file);
    const current = sameOwner ? { uid: previous.uid, gid: previous.gid } : { uid: previous.uid + 1, gid: previous.gid + 1 };
    const events = [];
    const io = { ...fs,
      fstatSync: () => current,
      fchownSync: (_fd, uid, gid) => {
        events.push(['chown', uid, gid]);
        if (refuse(uid)) fail('EPERM', 'chown');
      },
      renameSync: (from, to) => { events.push(['rename']); fs.renameSync(from, to); } };
    return { f, previous, events, save: () => writeEnvFile(f.file, NEW, { io, euid }) };
  }

  await test('owner: unchanged needs no chown; a different one is restored before the rename', () => {
    for (const euid of [0, 1000]) {
      const same = owned({ sameOwner: true, refuse: () => true, euid });
      same.save();
      assert.deepEqual(same.events, [['rename']]);
      const other = owned({ euid });
      other.save();
      assert.deepEqual(other.events, [['chown', other.previous.uid, other.previous.gid], ['rename']]);
    }
  });

  await test('owner: when chown fails, root keeps the old file; another user goes on and tries the group alone', () => {
    const asRoot = owned({ refuse: () => true, euid: 0 });
    assert.throws(asRoot.save, (error) => error.code === 'EPERM' && error.message.includes(`the owner of ${asRoot.f.file}`));
    assert.equal(asRoot.events.length, 1);
    assertUntouched(asRoot.f);
    for (const refuse of [(uid) => uid !== -1, () => true]) {
      const user = owned({ refuse, euid: 1000 });
      user.save();
      assert.deepEqual(user.events, [['chown', user.previous.uid, user.previous.gid], ['chown', -1, user.previous.gid], ['rename']]);
      assert.equal(fs.readFileSync(user.f.file, 'utf8'), NEW);
    }
  });

  await test('owner: as root, the real uid and gid of the previous file are kept', () => {
    if (process.geteuid?.() !== 0) return;
    const f = fixture();
    try { fs.chownSync(f.file, 1, 1); } catch { return; } // a user namespace without that id
    writeEnvFile(f.file, NEW);
    const stats = fs.statSync(f.file);
    assert.deepEqual([stats.uid, stats.gid], [1, 1]);
  });

  await test('a folder that cannot be synced after the rename is still a successful save', () => {
    for (const override of [
      { openSync: (file, flags, createMode) => (flags === 'r' ? fail('EISDIR') : fs.openSync(file, flags, createMode)) },
      { fsyncSync: (fd) => (fs.fstatSync(fd).isDirectory() ? fail('EINVAL') : fs.fsyncSync(fd)) },
    ]) {
      const f = fixture();
      writeEnvFile(f.file, NEW, { io: { ...fs, ...override } });
      assert.equal(fs.readFileSync(f.file, 'utf8'), NEW);
      assert.deepEqual(fs.readdirSync(f.dir), ['.env']);
    }
  });

  await test('an unwritable folder or a refused rename fails, naming the folder and keeping the code; no in-place write', () => {
    for (const [step, code] of [['openSync', 'EACCES'], ['openSync', 'EPERM'], ['openSync', 'EROFS'],
      ['renameSync', 'EACCES'], ['renameSync', 'EPERM'], ['renameSync', 'EBUSY']]) {
      const f = fixture();
      assert.throws(() => writeEnvFile(f.file, NEW, { io: { ...fs, [step]: () => fail(code) } }), (error) => {
        assert.equal(error.code, code);
        assert.ok(error.message.includes(`the folder ${f.dir} must be writable`), error.message);
        assert.match(error.message, /separate mount.*immutable \(chattr \+i\)/);
        assert.ok(error.stack.includes(error.message), 'the logged stack carries the same message');
        assert.doesNotMatch(error.message + error.stack, /token-marker/);
        return true;
      });
      assertUntouched(f);
    }
  });

  // ── The real writers on a real file, with the disk filling up mid-write ──────

  function load(file, dependencies, globals) {
    const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(code, { module, exports: module.exports, ...globals, require: (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    } }, { filename: file });
    return module.exports;
  }

  /** `diskFull` cuts every write, in place or not, so an in-place writer would truncate the live file. */
  function writers(diskFull) {
    const secrets = `${'# padding\n'.repeat(300)}REV4A_TEST=old\nREV4A_TOKEN=last-secret-marker\n`; // secret-ok: synthetic fixture
    const f = fixture(secrets);
    const disk = diskFull ? { ...fs, writeFileSync: cutWrite } : fs;
    const reloads = [];
    const env = {};
    // The host Error, as in the real process: the routes test `instanceof Error` on what the writer throws.
    const globals = { Error, process: { env, platform: 'darwin' }, console: { warn: () => {}, error: () => {} } };
    const shared = {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
      fs: disk, path, crypto,
      child_process: { execFile: (...args) => { reloads.push(args[0]); args.at(-1)(null); } },
      '@/lib/rev4a-paths': { ENV_FILE: f.file }, '@/lib/env-file': envFile,
      '@/lib/env-write': { writeEnvFile: (file, content) => writeEnvFile(file, content, { io: disk }) },
      '@/lib/file-lock': require('../lib/file-lock.js'),
      '@/lib/listen-addresses': require('../lib/listen-addresses.js'),
      '@/lib/rev4a-auth': { isConfigured: () => false, requireAuthIfConfigured: async () => null },
    };
    return { f, secrets, env, reloads,
      save: () => load('lib/env-edit.ts', shared, globals).saveEnvironment({ env: { REV4A_TEST: 'changed' } }),
      setup: () => load('app/api/setup/password/route.ts', shared, globals)
        .POST({ json: async () => ({ password: 'fixture-password' }) }) }; // secret-ok: synthetic fixture
  }

  await test('saveEnvironment: a write cut by ENOSPC answers 500, keeps .env byte for byte and reloads nothing', async () => {
    const full = writers(true);
    const response = await full.save();
    assert.equal(response.status, 500);
    assert.match(response.body.error, /ENOSPC/);
    assert.doesNotMatch(response.body.error, /secret-marker/);
    assertUntouched(full.f, full.secrets);
    assert.deepEqual(full.reloads, []);
    const free = writers(false);
    assert.equal((await free.save()).status, 200);
    assert.equal(fs.readFileSync(free.f.file, 'utf8'), free.secrets.replace('REV4A_TEST=old', 'REV4A_TEST=changed'));
    assert.deepEqual(free.reloads, ['sudo']);
  });

  await test('password setup: a write cut by ENOSPC answers the generic 500, keeps .env and leaves the password unset', async () => {
    const full = writers(true);
    const response = await full.setup();
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'Failed to write password');
    assert.equal(full.env.REV4A_PASSWORD, undefined);
    assertUntouched(full.f, full.secrets);
    assert.deepEqual(full.reloads, []);
    const free = writers(false);
    assert.equal((await free.setup()).status, 200);
    assert.equal(free.env.REV4A_PASSWORD, 'fixture-password'); // secret-ok: synthetic fixture
    assert.ok(fs.readFileSync(free.f.file, 'utf8').startsWith(free.secrets));
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} atomic .env write checks passed`);
