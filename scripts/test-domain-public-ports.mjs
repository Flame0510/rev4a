import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import caddy from '../lib/caddy.js';
import domain from '../lib/domain.js';
import storage from '../lib/domain-public-ports.js';

const { atomicWrite, updateDomainPortSignIn, removeAgentDomainPublicPorts } = caddy;
const { PUBLIC_PORTS_FILE, readDomainPublicPorts, setDomainPortSignIn } = storage;
const env = { REV4A_DOMAIN: 'rev4a.example.test', REV4A_CADDY_FILE: '/fixture/rev4a.caddy' };
const config = domain.domainConfig(env);
const noRoutes = domain.renderCaddyfile(config, domain.buildNameTable([]));

async function fixture(t) {
  const dataDir = await fs.mkdtemp(join(tmpdir(), 'rev4a-public-ports-'));
  const file = join(dataDir, PUBLIC_PORTS_FILE);
  t.after(async () => {
    for (const name of await fs.readdir(dataDir)) await fs.unlink(join(dataDir, name));
    await fs.rmdir(dataDir);
  });
  let locked = false;
  let allowUnlockedRead = false;
  let tail = Promise.resolve();
  const lockCalls = [];
  const io = { ...fs, async readFile(...args) {
    if (args[0] === config.file) return noRoutes;
    assert.ok(locked || allowUnlockedRead, 'settings mutation reads under the Caddy lock');
    return fs.readFile(...args);
  }, async rename(...args) {
    assert.ok(locked, 'settings mutation writes under the Caddy lock');
    await fs.rename(...args);
  } };
  const withLock = (path, operation, options) => {
    assert.equal(path, config.file);
    assert.equal(options.io, io);
    lockCalls.push(path);
    const job = tail.then(async () => {
      locked = true;
      try { return await operation(); } finally { locked = false; }
    });
    tail = job.catch(() => {});
    return job;
  };
  const deps = { io, withLock, atomicWrite };
  return {
    file, dataDir, deps, lockCalls, isLocked: () => locked,
    allowUnlockedRead: () => { allowUnlockedRead = true; },
    set: (agentId, containerPort, requireSignIn) =>
      setDomainPortSignIn(dataDir, config.file, agentId, containerPort, requireSignIn, deps),
    read: () => readDomainPublicPorts(dataDir),
  };
}

test('public port preferences fail closed and filter values to integer dev ports', async t => {
  const f = await fixture(t);
  const warnings = [];
  const read = () => readDomainPublicPorts(f.dataDir, fs, warning => warnings.push(warning));
  assert.deepEqual(await read(), new Map());
  for (const malformed of ['{', '{"version":2,"public":{"atlas":[3001]}}', '{"version":1,"public":[]}',
    '{"version":1,"public":{"atlas":[3001],"other":"3002"}}']) {
    await fs.writeFile(f.file, malformed, { mode: 0o600 });
    assert.deepEqual(await read(), new Map());
  }
  assert.deepEqual(warnings, ['Ignoring malformed domain-public-ports.json. Dev ports require sign-in by default.']);
  const unreadable = { lstat: fs.lstat, readFile: async () => { throw Object.assign(new Error('Unreadable'), { code: 'EACCES' }); } };
  assert.deepEqual(await readDomainPublicPorts(f.dataDir, unreadable), new Map());
  await fs.writeFile(f.file, JSON.stringify({
    version: 1, public: { atlas: [3000, 3001, 3009, 3009, 3010, '3002', 3002.5, null], other: [99] },
  }));
  assert.deepEqual(await read(), new Map([['atlas', new Set([3001, 3009])]]));
  await assert.rejects(f.set('atlas', 3000, false), /Invalid dev port sign-in setting/);
});

test('public port preferences reject unsafe file types and modes before reading', async t => {
  for (const kind of ['FIFO', 'group-writable file', 'other-writable file', 'symlink']) {
    const f = await fixture(t);
    if (kind === 'FIFO') {
      execFileSync('mkfifo', [f.file]);
    } else if (kind === 'symlink') {
      const target = join(f.dataDir, 'target');
      await fs.writeFile(target, '{"version":1,"public":{"atlas":[3001]}}', { mode: 0o600 });
      await fs.symlink(target, f.file);
    } else {
      await fs.writeFile(f.file, '{"version":1,"public":{"atlas":[3001]}}');
      await fs.chmod(f.file, kind === 'group-writable file' ? 0o620 : 0o602);
    }
    let reads = 0;
    const { io } = f.deps;
    io.readFile = () => { reads++; throw new Error('Rejected read'); };
    const warnings = [];
    const warn = warning => warnings.push(warning);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await readDomainPublicPorts(f.dataDir, io, warn), new Map(), kind);
    }
    for (const requireSignIn of [true, false]) {
      await assert.rejects(updateDomainPortSignIn({
        env, dataDir: f.dataDir, agentId: 'atlas', containerPort: 3001, requireSignIn,
      }, { ...f.deps, warn, sync: () => assert.fail('Unsafe settings must not be synced') }), {
        message: `${f.file} is not a regular file writable only by its owner. Run chmod 600 on it (or move it away), then try again.`,
      });
    }
    assert.equal(reads, 0, kind);
    assert.deepEqual(warnings, [
      `Ignoring ${f.file}: it must be a regular file writable only by its owner (chmod 600). Dev ports require sign-in until then.`,
    ], kind);
  }
});

test('settings use stable agent IDs, atomic mode 0600 writes and the Caddy lock', async t => {
  const f = await fixture(t);
  assert.equal(await f.set('atlas-id', 3001, true), true);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all([
    f.set('atlas-id', 3001, false), f.set('atlas-id', 3005, false), f.set('beacon-id', 3002, false),
  ]), [true, true, true]);
  assert.equal(f.lockCalls.length, 4);
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(f.dataDir), [PUBLIC_PORTS_FILE]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.file, 'utf8')), {
    version: 1, public: { 'atlas-id': [3001, 3005], 'beacon-id': [3002] },
  });
  const publicPorts = await f.read();
  function routes(...agents) {
    return domain.buildNameTable(agents, undefined, config.port, undefined, publicPorts).routes;
  }
  const agent = (agentId, containerName, HostPort) => ({
    agentId, containerName, running: true, activeBindings: { '3001/tcp': [{ HostPort }] },
  });
  assert.equal(routes(agent('atlas-id', 'old-atlas', '4701'))[0].public, true);
  assert.deepEqual(routes(), []);
  assert.deepEqual(routes(agent('atlas-id', 'renamed-atlas', '5701'), agent('other-id', 'old-atlas', '4701')), [
    { name: 'old-atlas-3001', dev: true, hostPort: 4701 },
    { name: 'renamed-atlas-3001', dev: true, hostPort: 5701, public: true },
  ]);
  assert.equal(await f.set('atlas-id', 3005, true), false);
  // Deletion also cleans preferences when Domain mode has been turned off.
  f.allowUnlockedRead();
  await removeAgentDomainPublicPorts({ env: { ...env, REV4A_DOMAIN: '' }, dataDir: f.dataDir, agentId: 'atlas-id' }, f.deps);
  await removeAgentDomainPublicPorts({ env, dataDir: f.dataDir, agentId: 'atlas-id' }, f.deps);
  assert.deepEqual(await f.read(), new Map([['beacon-id', new Set([3002])]]));
});

const OPEN_FAILED = 'Could not make this port public: Caddy could not apply the change. Sign-in stays on.';
const OPEN_UNCONFIRMED = 'Could not make this port public, and Caddy could not confirm that sign-in is back on. The port may be public: use Retry sign-in in the Ports section, or check Caddy.';

test('failed and paused sync keep sign-in saved for both closing and opening requests', async t => {
  for (const result of [{ ok: false, error: 'Reload failed' }, { ok: true, paused: true }]) {
    for (const requireSignIn of [true, false]) {
      const f = await fixture(t);
      if (requireSignIn) await f.set('atlas-id', 3001, false);
      await f.set('atlas-id', 3003, false);
      const observed = [];
      const response = await updateDomainPortSignIn({
        env, dataDir: f.dataDir, agentId: 'atlas-id', containerPort: 3001, requireSignIn,
      }, { ...f.deps, sync: async () => {
        assert.equal(f.isLocked(), false);
        observed.push((await f.read()).get('atlas-id').has(3001));
        return observed.length === 1 ? result : { ok: true };
      } });
      assert.deepEqual(response, requireSignIn && !result.paused ? { ok: true } : result.paused ? result : { ...result, error: OPEN_FAILED });
      assert.deepEqual(await f.read(), new Map([['atlas-id', new Set([3003])]]));
      assert.deepEqual(observed, result.paused ? [!requireSignIn] : [!requireSignIn, false]);
    }
  }
});

test('a failed open retries the restoring write and reports a repeated failure once', async t => {
  for (const failedWrites of [1, 2]) {
    const f = await fixture(t);
    const { rename } = f.deps.io;
    const errors = [];
    let writes = 0;
    f.deps.io.rename = async (...args) => {
      if (++writes > 1 && writes <= 1 + failedWrites) throw new Error('Rejected settings write');
      return rename(...args);
    };
    const result = await updateDomainPortSignIn({
      env, dataDir: f.dataDir, agentId: 'atlas-id', containerPort: 3001, requireSignIn: false,
    }, { ...f.deps,
      sync: async () => ({ ok: false, error: 'Reload failed' }),
      log: { error: message => errors.push(message), warn() {} },
    });
    assert.equal(writes, 3);
    assert.equal(result.ok, false);
    if (failedWrites === 1) {
      assert.equal(result.error, OPEN_UNCONFIRMED);
      assert.deepEqual(await f.read(), new Map());
      assert.deepEqual(errors, []);
    } else {
      assert.equal(result.restoreFailed, true);
      assert.match(result.error, /port may become public on the next sync\. Turn the Requires sign-in switch on again/);
      assert.deepEqual(errors, [`[domain] ${result.error}`]);
      assert.deepEqual(await f.read(), new Map([['atlas-id', new Set([3001])]]));
    }
  }
});

test('a failed reconciliation sync warns after restoring sign-in', async t => {
  for (const throws of [false, true]) {
    const f = await fixture(t);
    const warnings = [];
    let syncs = 0;
    const result = await updateDomainPortSignIn({
      env, dataDir: f.dataDir, agentId: 'atlas-id', containerPort: 3001, requireSignIn: false,
    }, { ...f.deps,
      sync: async () => {
        if (++syncs === 1) return { ok: false, error: 'Reload failed' };
        assert.deepEqual(await f.read(), new Map());
        if (throws) throw new Error('Reconciliation failed');
        return { ok: false, error: 'Reconciliation failed' };
      },
      log: { warn: message => warnings.push(message) },
    });
    assert.equal(result.error, OPEN_UNCONFIRMED);
    assert.equal(syncs, 2);
    assert.deepEqual(warnings, [
      '[domain] Could not reapply sign-in for agent atlas-id port 3001: Reconciliation failed.',
      // Caddy output stays in the server log, never in the response.
      '[domain] Could not make agent atlas-id port 3001 public: Reload failed',
    ]);
  }
});

test('overlapping dashboard changes settle in order across sync and rollback', async t => {
  const f = await fixture(t);
  const settings = { env, dataDir: f.dataDir, agentId: 'atlas-id', containerPort: 3001, requireSignIn: false };
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let firstSyncs = 0;
  const first = updateDomainPortSignIn(settings, { ...f.deps, sync: async () => {
    if (++firstSyncs === 1) {
      started.resolve();
      await complete.promise;
      return { ok: false };
    }
    return { ok: true };
  } });
  await started.promise;
  let secondSynced = false;
  const second = updateDomainPortSignIn(settings, { ...f.deps, sync: async () => {
    secondSynced = true;
    return { ok: true };
  } });
  assert.equal(secondSynced, false);
  complete.resolve();
  assert.deepEqual(await Promise.all([first, second]), [{ ok: false, error: OPEN_FAILED }, { ok: true }]);
  assert.deepEqual(await f.read(), new Map([['atlas-id', new Set([3001])]]));
});
