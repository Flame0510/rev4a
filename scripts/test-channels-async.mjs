import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const configPath = '/root/.openclaw/openclaw.json';
const fixtureContainer = 'fixture-container';
const gatewayCli = load('lib/gateway-cli.ts', {});
const listArgv = plain(gatewayCli.gatewayCliArgv(['pairing', 'list', '--channel', 'telegram', '--json']));
const storeModule = require('../lib/channel-pairing-store.js');
const storeArgv = ['node', '-e', storeModule.PAIRING_STORE_SCRIPT, 'read', 'telegram'];

function load(path, imports, globals) {
  const { outputText } = ts.transpileModule(source(path), {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, console, Buffer, AbortSignal,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected module ${name}`);
      return imports[name];
    },
    ...globals,
  }, { filename: path });
  return exports;
}

function manager({ dockerFetch, dockerExec, withAgentConfigLock, writeContainerFileAtomicAsync, openclawDefaults } = {}) {
  // A fresh globalThis per manager keeps the shared in-flight pairing reads out of other tests.
  return load('lib/channelManager.ts', {
    '@/lib/docker-socket': { dockerFetch: dockerFetch ?? (async () => [{ Names: ['/' + fixtureContainer] }]) },
    '@/lib/docker-exec': { dockerExec: dockerExec ?? (() => assert.fail('Unexpected exec')) },
    '@/lib/gateway-cli': gatewayCli,
    '@/lib/agent-config-lock': { withAgentConfigLock },
    '@/lib/container-file-write': { writeContainerFileAtomicAsync },
    '@/lib/agent-read-cache': { invalidatePrefix() {} },
    '@/lib/channel-pairing-store': storeModule,
    ...(openclawDefaults ? { '@/lib/openclaw-defaults': openclawDefaults } : {}),
  });
}

test('container lookup uses the sanitized ID and running filter and returns the Docker name', async () => {
  const lookups = [];
  const reads = [];
  let answer = [{ Names: ['/' + fixtureContainer] }];
  const api = manager({
    async dockerFetch(method, path, timeout) {
      lookups.push({ method, path, timeout });
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async dockerExec(container, argv, options) {
      reads.push(plain({ container, argv, options }));
      return '{}';
    },
  });
  const agentId = 'agent_1-2';
  const disconnected = { agentId, telegram: null };
  assert.deepEqual(plain(await api.getChannels(agentId)), disconnected);
  const { method, path, timeout } = lookups[0];
  const url = new URL(path, 'http://fixture');
  assert.equal(method, 'GET');
  assert.equal(url.pathname, '/containers/json');
  assert.deepEqual(JSON.parse(url.searchParams.get('filters')), { label: ['AGENT_ID=agent_1-2'], status: ['running'] });
  assert.equal(timeout, 3_000);
  assert.deepEqual(reads.map(read => read.container), [fixtureContainer]);
  assert.equal(reads[0].options.timeoutMs, 15_000);
  for (const unavailable of [[], new Error('Docker unavailable')]) {
    answer = unavailable;
    assert.deepEqual(plain(await api.getChannels(agentId)), disconnected);
    assert.deepEqual(plain(await api.getPairings(agentId)), { pending: [], approved: [] });
  }
  const count = lookups.length;
  assert.deepEqual(plain(await api.getChannels('invalid id')), { agentId: 'invalid id', telegram: null });
  assert.equal(lookups.length, count);
  assert.equal(reads.length, 1);
});

test('pairing reads start together and preserve successful rows and exact errors', async () => {
  const pendingRows = [{ code: 'ABCD', senderId: '101' }, { code: 'EFGH', senderId: null }];
  const approvedRows = [{ senderId: '222' }];
  const pendingError = 'The pending pairing requests could not be read';
  const approvedError = 'Pairing store command failed or timed out';
  for (const [failPending, failApproved] of [[false, false], [true, false], [false, true], [true, true]]) {
    const calls = [];
    const api = manager({
      dockerExec(container, argv, options) {
        return new Promise((resolve, reject) => calls.push({ container, argv, options, resolve, reject }));
      },
    });
    const request = api.getPairings('agent');
    await settle();
    assert.deepEqual(calls.map(call => plain(call.argv)), [listArgv, storeArgv]);
    for (const call of calls) {
      assert.equal(call.container, fixtureContainer);
      assert.equal(call.options.timeoutMs, 20_000);
    }
    const [pending, approved] = calls;
    if (failApproved) approved.reject(new Error('Native stderr must stay private'));
    else approved.resolve('pair:list ["222"]');
    if (failPending) pending.reject(new Error('Native stderr must stay private'));
    else pending.resolve('{"requests":[{"code":"ABCD","senderId":"101"},{"id":"EFGH"}]}');

    assert.deepEqual(plain(await request), {
      pending: failPending ? [] : pendingRows,
      approved: failApproved ? [] : approvedRows,
      error: [failPending && pendingError, failApproved && approvedError].filter(Boolean).join('; ') || null,
    });
  }
});

for (const operation of ['setTelegramConfig', 'removeTelegram']) {
  test(`${operation} awaits the read and write inside the config lock and reports write errors`, async () => {
    for (const failure of [null, new Error('Docker file write timed out')]) {
      const events = [];
      let held = false;
      let finishWrite;
      const api = manager({
        async withAgentConfigLock(container, fn) {
          assert.equal(container, fixtureContainer);
          held = true;
          events.push('lock');
          try { return await fn(); }
          finally { held = false; events.push('unlock'); }
        },
        async dockerExec(container, argv) {
          assert.equal(container, fixtureContainer);
          assert.equal(held, true);
          if (argv[0] === 'node') {
            events.push('clear');
            assert.deepEqual(plain(argv.slice(-2)), ['clear', 'telegram']);
            return 'pair:ok';
          }
          events.push('read');
          assert.deepEqual(plain(argv), ['sh', '-c', `cat ${configPath} 2>/dev/null`]);
          return '{"unrelated":true,"channels":{"telegram":{"enabled":true,"allowFrom":["101"]}}}';
        },
        async writeContainerFileAtomicAsync(container, path, content) {
          assert.equal(held, true);
          assert.equal(container, fixtureContainer);
          assert.equal(path, configPath);
          events.push('write');
          const config = JSON.parse(content);
          assert.equal(config.unrelated, true);
          assert.equal(config.channels.telegram.enabled, operation === 'setTelegramConfig');
          await new Promise(resolve => { finishWrite = resolve; });
          if (failure) throw failure;
        },
      });
      const result = api[operation]('agent', { botToken: 'offline-fixture' }); // secret-ok: synthetic offline fixture
      await settle();
      const expected = operation === 'removeTelegram' ? ['lock', 'read', 'clear', 'write'] : ['lock', 'read', 'write'];
      assert.deepEqual(events, expected);
      assert.equal(held, true);
      finishWrite();
      assert.deepEqual(plain(await result), failure ? { success: false, error: failure.message } : { success: true });
      assert.deepEqual(events, [...expected, 'unlock']);
    }
  });
}

test('connecting Telegram queues an OpenClaw defaults check after the lock is released; failures and disconnect do not', async () => {
  for (const [operation, failure] of [['setTelegramConfig', null], ['setTelegramConfig', new Error('write failed')],
    ['setTelegramConfig', 'unreadable'], ['removeTelegram', null]]) {
    const events = [];
    let held = false;
    const api = manager({
      async withAgentConfigLock(container, fn) {
        held = true;
        events.push('lock');
        try { return await fn(); } finally { held = false; events.push('unlock'); }
      },
      async dockerExec(container, argv) {
        if (argv[0] === 'node') return 'pair:ok';
        // An unreadable config is a failed save that returns { success: false } without throwing.
        return failure === 'unreadable' ? '' : '{"channels":{"telegram":{"enabled":true}}}';
      },
      async writeContainerFileAtomicAsync() {
        events.push('write');
        if (failure instanceof Error) throw failure;
      },
      openclawDefaults: {
        ensureOpenClawDefaultsWhenReady(container, agentId) {
          assert.equal(held, false, 'the defaults check must not run inside the channel save lock');
          events.push(['defaults', container, agentId]);
          return Promise.resolve('written');
        },
      },
    });
    const result = await api[operation]('agent', { botToken: 'offline-fixture' }); // secret-ok: synthetic offline fixture
    for (let i = 0; i < 4; i++) await settle();
    const queued = events.filter(event => Array.isArray(event));
    if (operation === 'setTelegramConfig' && !failure) {
      assert.deepEqual(plain(result), { success: true });
      assert.deepEqual(plain(queued), [['defaults', fixtureContainer, 'agent']]);
      assert.ok(events.indexOf('unlock') < events.findIndex(event => Array.isArray(event)));
    } else {
      if (failure === 'unreadable') assert.equal(plain(result).success, false);
      assert.deepEqual(queued, [], operation + (failure ? ' with a failed save (' + failure + ')' : ''));
    }
  }
});

test('a defaults module that cannot load never fails the Telegram save', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    const api = manager({
      async withAgentConfigLock(container, fn) { return fn(); },
      async dockerExec() { return '{}'; },
      async writeContainerFileAtomicAsync() {},
    });
    assert.deepEqual(plain(await api.setTelegramConfig('agent', { botToken: 'offline-fixture' })), { success: true }); // secret-ok: synthetic offline fixture
    for (let i = 0; i < 4; i++) await settle();
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some(line => /could not queue defaults after connecting Telegram/.test(line)));
});

test('atomic async writer validates, pipes stdin, and reports exit failures and host timeouts', async () => {
  const calls = [];
  let outcome = {};
  function execFile() { assert.fail('Use the promise with access to the child'); }
  execFile[promisify.custom] = (program, argv, options) => {
    const call = { program, argv, options };
    calls.push(call);
    const stdin = Object.assign(new EventEmitter(), { end(input) { call.input = input; } });
    const done = outcome.error ? Promise.reject(outcome.error) : Promise.resolve({ stdout: '', stderr: '' });
    return Object.assign(done, { child: { stdin, killed: outcome.killed ?? false, signalCode: null } });
  };
  const timers = new Set();
  const { writeContainerFileAtomicAsync: write, atomicWriteArgv } = load('lib/container-file-write.ts', {
    child_process: { execFile }, util: { promisify },
  }, {
    setTimeout: () => { const id = {}; timers.add(id); return id; },
    clearTimeout: id => { timers.delete(id); },
  });
  const payload = '{"label":"é"}';
  await assert.rejects(write(fixtureContainer, configPath, ''), { message: 'Refusing to write an empty file' });
  await assert.rejects(write('-invalid', configPath, payload), { message: 'Invalid container name' });
  assert.deepEqual(calls, []);
  await write(fixtureContainer, configPath, payload, { mkdir: true });
  assert.deepEqual(plain(calls[0]), {
    program: 'docker',
    argv: ['exec', '-i', fixtureContainer, ...atomicWriteArgv(configPath, Buffer.byteLength(payload), { mkdir: true })],
    options: { timeout: 15_000, maxBuffer: 1024 * 1024 },
    input: payload,
  });
  outcome = { error: { code: 1, signal: null, stderr: ' target is a symlink\n' } };
  await assert.rejects(write(fixtureContainer, configPath, payload), { message: 'target is a symlink', status: 1, signal: null });
  outcome = { error: { code: 'ENOENT', stderr: '' } };
  await assert.rejects(write(fixtureContainer, configPath, payload), { message: 'Docker file write failed', code: 'ENOENT' });
  outcome = { error: { killed: true, code: null, signal: 'SIGTERM' } };
  await assert.rejects(write(fixtureContainer, configPath, payload, { timeoutMs: 100 }), {
    message: 'Docker file write timed out', status: null, code: 'ETIMEDOUT', signal: 'SIGTERM',
  });
  assert.equal(calls.at(-1).options.timeout, 100);
  outcome = { killed: true };
  await assert.rejects(write(fixtureContainer, configPath, payload), {
    message: 'Docker file write timed out', status: 0, code: 'ETIMEDOUT', signal: null,
  });
  // Every settled write clears its SIGKILL backstop.
  assert.equal(timers.size, 0);
});

test('a Docker client that ignores the deadline SIGTERM is killed with SIGKILL', async () => {
  const timers = [];
  const kills = [];
  let finish;
  function execFile() { assert.fail('Use the promise with access to the child'); }
  execFile[promisify.custom] = () => {
    const child = {
      stdin: Object.assign(new EventEmitter(), { end() {} }),
      killed: false, exitCode: null, signalCode: null,
      kill(signal) {
        kills.push(signal);
        child.killed = true;
        child.signalCode = signal;
        finish(Object.assign(new Error('killed'), { killed: true, code: null, signal }));
      },
    };
    const done = new Promise((_resolve, reject) => { finish = reject; });
    return Object.assign(done, { child });
  };
  const { writeContainerFileAtomicAsync: write } = load('lib/container-file-write.ts', {
    child_process: { execFile }, util: { promisify },
  }, {
    setTimeout: (callback, delay) => { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeout: timer => { timer.cleared = true; },
  });
  const result = write(fixtureContainer, configPath, '{}', { timeoutMs: 100 });
  await settle();
  // The client stayed up past its own SIGTERM deadline: only the backstop can end the wait.
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 5_100);
  timers[0].callback();
  assert.deepEqual(kills, ['SIGKILL']);
  await assert.rejects(result, { message: 'Docker file write timed out', code: 'ETIMEDOUT', signal: 'SIGKILL' });
  assert.equal(timers[0].cleared, true);

  // A client that already exited is never signalled.
  const exited = write(fixtureContainer, configPath, '{}', { timeoutMs: 100 });
  await settle();
  const backstop = timers.at(-1);
  finish({ code: 1, signal: null, stderr: 'refused' });
  await assert.rejects(exited, { message: 'refused' });
  assert.equal(backstop.cleared, true);
  assert.deepEqual(kills, ['SIGKILL']);
});

test('concurrent pairing reads share one pair of commands until it settles or a mutation lands', async () => {
  const calls = [];
  const api = manager({
    dockerExec(container, argv) {
      if (argv[0] === 'node' && argv.includes('remove')) return Promise.resolve('pair:ok');
      return new Promise(resolve => calls.push({ argv, resolve }));
    },
  });
  const answer = () => {
    for (const call of calls.splice(0)) {
      call.resolve(call.argv[0] === 'node' ? 'pair:list ["222"]' : '{"requests":[{"code":"ABCD","senderId":"101"}]}');
    }
  };
  // Four hide/show cycles of the panel: one server-side read, not four.
  const joined = [api.getPairings('agent'), api.getPairings('agent'), api.getPairings('agent'), api.getPairings('agent')];
  await settle();
  assert.equal(calls.length, 2);
  answer();
  const results = await Promise.all(joined);
  for (const result of results) assert.deepEqual(plain(result), plain(results[0]));
  assert.deepEqual(plain(results[0].approved), [{ senderId: '222' }]);

  // A settled read is not reused.
  const next = api.getPairings('agent');
  await settle();
  assert.equal(calls.length, 2);
  // A revoke while that read runs: the next request starts its own read, so it sees the change.
  assert.deepEqual(plain(await api.revokePairing('agent', '222')), { success: true });
  const afterRevoke = api.getPairings('agent');
  await settle();
  assert.equal(calls.length, 4);
  answer();
  await Promise.all([next, afterRevoke]);
});

function channelPanel() {
  let now = 0;
  let slot = 0;
  let dirty = true;
  const hooks = [];
  const effects = [];
  const listeners = new Set();
  const timers = new Map();
  const reads = [];
  const mutations = [];
  const props = { agentId: 'fixture', displayName: 'Fixture', active: true, open: false };
  const document = {
    hidden: false,
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
  };
  function memo(callback, deps) {
    const i = slot++;
    const previous = hooks[i];
    if (previous && deps.every((item, index) => Object.is(item, previous.deps[index]))) return previous.value;
    const value = callback(previous?.value);
    hooks[i] = { deps, value };
    return value;
  }
  const react = {
    useRef(initial) { return hooks[slot++] ??= { current: initial }; },
    useCallback(callback, deps) { return memo(() => callback, deps); },
    useEffect(effect, deps) {
      memo(previous => {
        const state = {};
        effects.push(() => { previous?.cleanup?.(); state.cleanup = effect(); });
        return state;
      }, deps);
    },
    useState(initial) {
      const i = slot++;
      hooks[i] ??= initial;
      return [hooks[i], (value) => {
        if (!Object.is(value, hooks[i])) dirty = true;
        hooks[i] = value;
      }];
    },
  };
  const globals = {
    AbortController, document, Date: { now: () => now }, performance: { now: () => now },
    setTimeout(callback, delay) {
      const id = Symbol();
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async fetch(url, { method, signal } = {}) {
      if (method) {
        mutations.push(method);
        return { ok: true, json: async () => ({ success: true }) };
      }
      if (!url.includes('/channels/pairing')) {
        return { ok: true, json: async () => ({ agentId: props.agentId, telegram: { connected: true } }) };
      }
      return new Promise(resolve => {
        const finish = () => resolve({
          ok: true,
          json: async () => ({ pending: [{ code: 'ABCD' }], approved: [{ senderId: '101' }] }),
        });
        // Let an aborted fetch settle late so a visibility change can exercise replacement.
        reads.push({ at: now, signal, finish });
      });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const { default: render } = load('app/agents/ChannelManager.tsx', {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../components/ui': { Button: 'button', Modal: 'modal', Input: 'input', Badge: 'badge' },
    '../components/Skeleton': { SkeletonLines: 'skeleton' },
    '@/lib/hooks/useVisiblePolling': load('lib/hooks/useVisiblePolling.ts', { react }, globals),
  }, globals);
  let tree;
  async function flush() {
    await settle();
    while (dirty) {
      dirty = false;
      slot = 0;
      tree = render(props);
      effects.splice(0).forEach(effect => effect());
      await settle();
    }
  }
  return {
    reads, mutations, flush,
    telegramProps: () => tree.props.children.at(-1).props,
    confirm() {
      const modal = tree.props.children.find(child => child?.type === 'modal');
      modal.props.children[1].props.children[0].props.onClick();
    },
    async setPanel(next) { Object.assign(props, next); dirty = true; await flush(); },
    setHidden(hidden) {
      document.hidden = hidden;
      [...listeners].forEach(listener => listener());
    },
    async advance(ms) {
      const end = now + ms;
      let next;
      while ((next = [...timers.entries()].sort(([, a], [, b]) => a.at - b.at)[0]) && next[1].at <= end) {
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        timer.callback();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

test('pairing poll uses the full fast or slow gap, pauses when hidden, and refreshes after mutations', async () => {
  const panel = channelPanel();
  const { reads } = panel;
  const starts = () => reads.map(read => read.at);
  await panel.flush();
  assert.deepEqual(starts(), []);
  await panel.setPanel({ open: true });
  assert.deepEqual(starts(), [0]);
  await panel.advance(1_000);
  reads[0].finish();
  await panel.flush();
  await panel.advance(4_999);
  assert.deepEqual(starts(), [0]);
  await panel.advance(1);
  assert.deepEqual(starts(), [0, 6_000]);
  await panel.advance(5_001);
  reads[1].finish();
  await panel.flush();
  await panel.advance(14_999);
  assert.deepEqual(starts(), [0, 6_000]);
  await panel.advance(1);
  assert.deepEqual(starts(), [0, 6_000, 26_001]);
  await panel.advance(5_000);
  reads[2].finish();
  await panel.flush();
  await panel.advance(4_999);
  assert.equal(reads.length, 3);
  await panel.advance(1);
  assert.equal(reads[3].at, 36_001, 'A response at the threshold restores the fast gap');

  panel.setHidden(true);
  assert.equal(reads[3].signal.aborted, true);
  await panel.advance(20_000);
  assert.equal(reads.length, 4);
  panel.setHidden(false);
  assert.equal(reads.length, 5);
  assert.equal(reads[4].at, 56_001);
  reads[3].finish();
  await panel.flush();

  const approval = panel.telegramProps().onApprove('ABCD');
  await panel.flush();
  assert.equal(reads[4].signal.aborted, true);
  assert.equal(reads[5].at, 56_001);
  assert.equal(panel.telegramProps().approvingCode, 'ABCD');
  reads[4].finish();
  reads[5].finish();
  await approval;
  await panel.flush();
  assert.equal(panel.telegramProps().approvingCode, null);

  await panel.advance(5_000);
  assert.equal(reads[6].at, 61_001);
  await panel.telegramProps().onRevoke('101');
  await panel.flush();
  panel.confirm();
  await panel.flush();
  assert.deepEqual(panel.mutations, ['POST', 'DELETE']);
  assert.equal(reads[6].signal.aborted, true);
  assert.equal(reads[7].at, 61_001);
  assert.equal(panel.telegramProps().revokingId, '101');
  reads[6].finish();
  reads[7].finish();
  await panel.flush();
  assert.equal(panel.telegramProps().revokingId, null);

  await panel.setPanel({ active: false });
  await panel.advance(60_000);
  assert.equal(reads.length, 8);

  await panel.setPanel({ open: false, active: true });
  panel.setHidden(true);
  await panel.setPanel({ open: true });
  await panel.advance(60_000);
  assert.equal(reads.length, 8, 'Opening while hidden does not read pairings');
  panel.setHidden(false);
  await panel.flush();
  assert.equal(reads.length, 9, 'Returning to an idle poll starts exactly one read');
  await panel.setPanel({ open: false });
  assert.equal(reads[8].signal.aborted, true);
  await panel.setPanel({ open: true });
  assert.equal(reads.length, 10, 'Reopening starts one fresh pairing read');
});

test('Channel Manager uses no synchronous child processes', () => {
  assert.doesNotMatch(source('lib/channelManager.ts'), /\b(?:execSync|execFileSync|spawnSync)\b/);
});
