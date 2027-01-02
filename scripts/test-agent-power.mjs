#!/usr/bin/env node
/** BUG-76 and BUG-80 power claims, using the real registry with a fake clock and Docker. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const agentId = 'agent_fixture';
const name = 'fixture';
const containerId = '6'.repeat(64);
const hard = 600_000;
const soft = 30_000;
const busyOptions = { includePreparing: true };
const compiled = new Map();
const flush = () => new Promise(resolve => setImmediate(resolve));
const childProcess = () => Object.assign(new EventEmitter(), {
  stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => assert.fail('Unexpected SIGKILL'),
});

function fixture({ spawn = () => assert.fail('Unexpected Docker CLI call'), dockerFetch = async () => assert.fail('Unexpected Docker socket call') } = {}) {
  let now = 0;
  const timers = new Map();
  const warnings = [];
  const globals = {};
  const clock = {
    now: () => now,
    setTimeout(callback, delay) {
      const handle = Symbol();
      timers.set(handle, { at: now + delay, callback });
      return handle;
    },
    clearTimeout(handle) { timers.delete(handle); },
  };
  async function advance(to) {
    for (;;) {
      await flush();
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > to) break;
      const [handle, { at, callback }] = next;
      now = at;
      timers.delete(handle);
      callback();
    }
    now = to;
    await flush();
  }
  const load = (file, deps = {}, env = {}) => {
    if (!compiled.has(file)) {
      const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      compiled.set(file, ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const exports = {};
    vm.runInNewContext(compiled.get(file), {
      exports, globalThis: globals, Error, Buffer, performance: { now: clock.now },
      Date: class extends Date { static now() { return 1_800_000_000_000 + clock.now(); } },
      AbortSignal: { timeout(ms) {
        const controller = new AbortController();
        clock.setTimeout(() => controller.abort(new Error('Docker read timed out')), ms);
        return controller.signal;
      } },
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, process: { env },
      console: { warn: line => warnings.push(line) },
      require: id => {
        assert.ok(id in deps, `Unexpected dependency ${id}`);
        return deps[id];
      },
    }, { filename: file });
    return exports;
  };
  let backup;
  const busy = load('lib/agent-busy.ts', {
    '@/lib/cold-backup': {
      isColdBackupClaimed: id => backup?.isColdBackupClaimed(id) ?? false,
      isColdBackupRunning: async id => backup?.isColdBackupRunning(id) ?? false,
    },
    '@/lib/agent-update-state': { isUpdateActive: () => false },
    '@/lib/agent-recreate-state': { isRecreateActive: () => false },
    '@/lib/agent-restore-state': { isRestoreActive: () => false },
    '@/lib/agent-edit-state': { isEditActive: () => false },
    '@/lib/subscription-login': { isLoginActive: () => false },
    '@/lib/subscription-actions': { actionBusyReason: () => null },
  });
  const images = load('lib/agent-images.ts', {
    child_process: { spawn },
    '@/lib/docker-socket': { dockerFetch },
    '@/lib/docker-exec': {},
    '@/lib/agent-versions': { LOCAL_IMAGE_REPOSITORY: 'fixture' },
  });
  const loadPower = () => load('lib/agent-power.ts', {
    '@/lib/agent-busy': busy, '@/lib/agent-images': images, '@/lib/docker-socket': { dockerFetch },
  });
  const power = loadPower();
  return { power, load, loadPower, busy, clock, advance, warnings, attachBackup: value => { backup = value; } };
}

test('a CLI that answers early releases its claim before resolving or rejecting', async () => {
  const h = fixture();
  const error = new Error('daemon refused the start');
  for (const failure of [undefined, error]) {
    const start = h.power.runPowerCommand(agentId, ['start', name], {
      softTimeoutMs: soft,
      run: async (_args, options) => {
        assert.equal(options.timeoutMs, hard);
        assert.match(h.busy.currentBusyReason(agentId, busyOptions), /lifecycle operation/);
        assert.equal(h.power.hasPendingPowerCommand(agentId), true);
        if (failure) throw failure;
      },
    });
    if (failure) await assert.rejects(start, actual => actual === failure);
    else await start;
    assert.equal(h.busy.currentBusyReason(agentId, busyOptions), null);
    assert.equal(h.power.hasPendingPowerCommand(agentId), false);
  }
});

for (const lateBy of [1, 60_001, 9 * 60_000]) {
  test(`Finding 1: a Start that exits ${lateBy} ms after the soft timeout blocks cold-backup admission until exit`, async () => {
    const h = fixture();
    const otherBundle = h.loadPower();
    let answered = false;
    const start = h.power.runPowerCommand(agentId, ['start', name], {
      softTimeoutMs: soft,
      run: () => new Promise(resolve => h.clock.setTimeout(resolve, soft + lateBy)),
    });
    start.catch(() => { answered = true; });
    await h.advance(soft - 1);
    assert.equal(answered, false);
    const rejected = assert.rejects(start, { message: 'docker start timed out' });
    await h.advance(soft);
    assert.equal(answered, true);
    await rejected;
    await h.advance(soft + lateBy - 1);
    assert.match(h.busy.currentBusyReason(agentId, busyOptions), /lifecycle operation/);
    assert.equal(otherBundle.hasPendingPowerCommand(agentId), true);
    assert.equal(await h.power.powerCommandsSettled('another_agent', { maxWaitMs: 1 }), true);
    await h.advance(soft + lateBy);
    assert.equal(h.busy.currentBusyReason(agentId, busyOptions), null);
    assert.equal(otherBundle.hasPendingPowerCommand(agentId), false);
  });
}

test('Finding 2: fallback Kill succeeds, but a subsequent Start waits for the original Stop', async () => {
  const h = fixture();
  const events = [];
  const stop = h.power.stopAgentContainer(agentId, name, {
    run: async ([cmd]) => {
      events.push(cmd);
      if (cmd === 'stop') {
        await new Promise(resolve => h.clock.setTimeout(resolve, 150_000));
        events.push('stop finished');
      }
    },
  });
  await h.advance(44_999);
  assert.deepEqual(events, ['stop']);
  await h.advance(45_000);
  assert.equal((await stop).killed, true);
  assert.equal(h.power.hasPendingPowerCommand(agentId), true);
  const resume = (async () => {
    if (await h.power.powerCommandsSettled(agentId, { maxWaitMs: hard })) {
      await h.power.runPowerCommand(agentId, ['start', name], {
        softTimeoutMs: soft, run: async ([cmd]) => { events.push(cmd); },
      });
    }
  })();
  const observer = h.power.powerCommandsSettled(agentId, { maxWaitMs: hard });
  await h.advance(149_999);
  assert.deepEqual(events, ['stop', 'kill']);
  await h.advance(150_000);
  await resume;
  assert.equal(await observer, true);
  assert.deepEqual(events, ['stop', 'kill', 'stop finished', 'start']);
});

for (const outcome of ['stopped', 'running', 'restarting', 'missing', 'error', 'not running reply']) {
  test(`BUG-80: a Kill fallback with ${outcome}`, async () => {
    const h = fixture();
    const alreadyStopped = outcome === 'not running reply';
    const killError = new Error(alreadyStopped
      ? 'Error response from daemon: Cannot kill container fixture: Container abc0123 is not running'
      : 'docker kill timed out');
    let inspections = 0;
    const stop = h.power.stopAgentContainer(agentId, name, {
      run: ([cmd]) => new Promise((resolve, reject) => {
        if (cmd === 'stop') h.clock.setTimeout(resolve, 50_000);
        else if (alreadyStopped) reject(killError);
        else h.clock.setTimeout(() => reject(new Error('late CLI error')), 30_000);
      }),
      inspect: async (target, timeoutMs) => {
        inspections++;
        assert.equal(target, name);
        assert.equal(timeoutMs, 10_000);
        if (outcome === 'error') throw new Error('Docker unavailable');
        return outcome === 'missing' ? {} : {
          State: { Running: !['stopped', 'restarting'].includes(outcome), Restarting: outcome === 'restarting' },
        };
      },
    });
    const success = outcome === 'stopped' || alreadyStopped;
    const result = success ? stop : assert.rejects(stop, error => error.message === killError.message);
    await h.advance(59_999);
    assert.equal(inspections, 0);
    await h.advance(60_000);
    if (success) assert.equal((await result).killed, false);
    else await result;
    assert.equal(inspections, alreadyStopped ? 0 : 1);
    assert.equal(h.warnings.length, success ? 1 : 0);
    assert.equal(h.power.hasPendingPowerCommand(agentId), !alreadyStopped);
    await h.advance(75_000);
    assert.equal(h.power.hasPendingPowerCommand(agentId), false);
    if (outcome === 'restarting') console.log('BUG-80 Restarting=true, Running=false -> docker kill timed out');
  });
}

for (const change of ['none', 'flip', 'unavailable']) {
  test(`a hard-killed CLI holds the claim until 60 seconds of stable inspection (${change})`, async () => {
    const signals = [];
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    child.kill = signal => { signals.push(signal); queueMicrotask(() => child.emit('close', null)); };
    const h = fixture({ spawn: () => child });
    const inspections = [];
    const start = h.power.runPowerCommand(agentId, ['start', name], {
      softTimeoutMs: soft, hardTimeoutMs: hard,
      inspect: async target => {
        assert.equal(target, name);
        const time = h.clock.now();
        inspections.push(time);
        if (change === 'unavailable' && time === hard + 30_000) throw new Error('Docker unavailable');
        return { State: { Running: change === 'flip' && time >= hard + 30_000 } };
      },
    });
    const rejected = assert.rejects(start, { message: 'docker start timed out' });
    await h.advance(soft);
    await rejected;
    await h.advance(hard - 1);
    assert.deepEqual(signals, []);
    assert.deepEqual(inspections, []);
    const settledAt = hard + 60_000 + ({ none: 0, flip: 30_000, unavailable: 35_000 })[change];
    await h.advance(settledAt - 1);
    assert.deepEqual(signals, ['SIGKILL']);
    assert.equal(inspections[0], hard);
    assert.equal(inspections[1] - inspections[0], 5_000);
    assert.match(h.busy.currentBusyReason(agentId, busyOptions), /lifecycle operation/);
    assert.equal(h.warnings.length, 0);
    await h.advance(settledAt);
    assert.equal(h.busy.currentBusyReason(agentId, busyOptions), null);
    assert.equal(h.warnings.length, 1);
  });
}

test('a bounded wait returns false and starts nothing, and hard-limit observations are capped', async () => {
  const h = fixture();
  const calls = [];
  const start = h.power.runPowerCommand(agentId, ['start', name], {
    softTimeoutMs: soft,
    run: ([cmd], { timeoutMs }) => {
      calls.push(cmd);
      return new Promise((_resolve, reject) => h.clock.setTimeout(() => reject(Object.assign(new Error('docker start timed out'), { dockerCliTimeout: true })), timeoutMs));
    },
    inspect: async () => ({}),
  });
  const rejected = assert.rejects(start, { message: 'docker start timed out' });
  assert.equal(await h.power.powerCommandsSettled(agentId, { maxWaitMs: 0 }), false);
  assert.equal(await h.power.powerCommandsSettled(agentId, { maxWaitMs: -5 }), false);
  const tryStart = (async () => {
    const allowed = await h.power.powerCommandsSettled(agentId, { maxWaitMs: 60_000 });
    if (allowed) calls.push('unexpected second start');
    return allowed;
  })();
  await h.advance(60_000);
  await rejected;
  assert.equal(await tryStart, false);
  assert.deepEqual(calls, ['start']);
  const background = h.power.powerCommandsSettled(agentId, { maxWaitMs: h.power.POWER_HOLD_MAX_MS });
  await h.advance(2 * hard - 1);
  assert.equal(h.power.hasPendingPowerCommand(agentId), true);
  await h.advance(2 * hard);
  assert.equal(h.power.hasPendingPowerCommand(agentId), false);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /observation limit expired/);
  assert.equal(await background, true);
  console.log(`Hard limit with unavailable inspect -> released at ${h.clock.now()} ms, background waiter=true`);
});

for (const killResult of ['delayed close', 'false']) {
  test(`hard-limit observation starts when SIGKILL is sent: ${killResult}`, async () => {
    const child = childProcess();
    const signals = [];
    let closed = false;
    child.kill = signal => {
      signals.push(signal);
      if (killResult === 'false') return false;
      h.clock.setTimeout(() => { closed = true; child.emit('close', null); }, 60_001);
      return true;
    };
    const h = fixture({ spawn: () => child });
    const start = h.power.runPowerCommand(agentId, ['start', containerId], {
      softTimeoutMs: soft, inspect: async () => ({ State: { Running: false } }),
    });
    const timedOut = assert.rejects(start, { message: 'docker start timed out' });
    await h.advance(50_000);
    await timedOut;
    const previousWindow = h.power.powerCommandsSettled(agentId, { maxWaitMs: hard });
    const fullWindow = h.power.powerCommandsSettled(agentId, { maxWaitMs: h.power.POWER_HOLD_MAX_MS });
    await h.advance(650_000);
    assert.equal(await previousWindow, false);
    assert.equal(h.power.hasPendingPowerCommand(agentId), true);
    await h.advance(660_000);
    assert.equal(await fullWindow, true);
    assert.deepEqual(signals, ['SIGKILL']);
    assert.equal(closed, false);
    console.log(JSON.stringify({ case: killResult, oldWaitExpiredAt: 650_000, claimReleasedAt: 660_000, closed }));
    await h.advance(660_001);
    assert.equal(closed, killResult === 'delayed close');
  });
}

test('a late CLI refusal is logged once even when nobody reads completion', async () => {
  const h = fixture();
  const start = h.power.runPowerCommand(agentId, ['start', containerId], {
    softTimeoutMs: soft,
    run: () => new Promise((_resolve, reject) => {
      h.clock.setTimeout(() => reject(new Error('daemon refused the start')), 200_000);
    }),
  });
  const timedOut = assert.rejects(start, { message: 'docker start timed out' });
  await h.advance(soft);
  await timedOut;
  await h.advance(200_000);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /failed after the soft timeout: daemon refused the start/);
  assert.equal(h.power.hasPendingPowerCommand(agentId), false);
  console.log(h.warnings[0]);
});

function routeFixture(endpoint, action, options) {
  let running = action !== 'start' && !options.stopped;
  let startedAt = running ? 'old process' : 'never started';
  let reapplies = 0;
  let syncs = 0;
  let unrelatedRunning = true;
  const commands = [];
  let inspections = 0;
  const spawn = (_bin, args) => {
    const [cmd] = args;
    const target = args.at(-1);
    commands.push({ cmd, target, at: h.clock.now() });
    const child = childProcess();
    if (options.otherEngine) {
      // The CLI's engine has a same-name workload but no container with the socket's ID.
      if (target === name) unrelatedRunning = false;
      h.clock.setTimeout(() => {
        child.stderr.emit('data', Buffer.from('No such container\n'));
        child.emit('close', 1);
      }, 1);
    } else {
      const replyAt = options.replyAt[cmd];
      h.clock.setTimeout(() => {
        if (options.error) {
          child.stderr.emit('data', Buffer.from(options.error));
          child.emit('close', 1);
          return;
        }
        running = action !== 'stop';
        if (running && !options.sameProcess) startedAt = 'new process';
        child.emit('close', 0);
      }, replyAt - h.clock.now());
    }
    return child;
  };
  const dockerFetch = async (_method, url, timeout, signal) => {
    if (url.startsWith('/containers/json?')) return [{ Id: containerId, Names: [`/${name}`] }];
    assert.equal(url, `/containers/${containerId}/json`);
    inspections++;
    if (options.stopAtGuard && inspections === 2) {
      assert.match(h.busy.currentBusyReason(agentId, busyOptions), /lifecycle operation/);
      running = false;
    }
    if (options.failFinalInspect && inspections > 1) throw new Error('Docker read timed out');
    if (options.stalledInspect) {
      assert.equal(timeout, 5_000);
      assert.ok(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return {
      State: { Running: running, Status: options.paused && running ? 'paused' : running ? 'running' : 'exited', Paused: !!options.paused && running, StartedAt: startedAt, Restarting: running && !!options.crashLoop },
      HostConfig: { PortBindings: options.portsDiffer ? { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '3000' }] } : {} },
    };
  };
  const h = fixture({ spawn, dockerFetch });
  class AgentOperationBusyError extends Error {}
  const { POST } = h.load(`app/api/agents/[id]/${endpoint}/route.ts`, {
    'next/server': { NextResponse: { json: (body, { status = 200 } = {}) => ({ body, status }) } },
    '@/lib/agent-power': h.power, '@/lib/agent-busy': h.busy,
    '@/lib/agent-operation': {
      AgentOperationBusyError,
      runAgentOperation: async (id, mutate) => {
        const reason = await h.busy.agentBusyReason(id);
        if (reason) throw new AgentOperationBusyError(reason);
        const release = h.busy.holdAgentOperation(id);
        try { return await mutate(); }
        finally { release(); }
      },
    },
    '@/lib/container': { isValidAgentId: () => true, isLifecycleCoolingDown: () => false, markLifecycleCooldown() {} },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/agent-ports': h.load('lib/agent-ports.ts'),
    '@/lib/agent-ports-server': { currentAgentPortsListen: () => ({ hostIp: options.portsDiffer ? '127.0.0.1' : null }) },
    '@/lib/agent-read-cache': { invalidateAgentReads() {} },
    '@/lib/credentials/delivery': { reapplyWhenReady: async () => { reapplies++; } },
    '@/lib/domain-sync': { syncDomainRoutes: async () => { syncs++; } },
    '@/lib/agent-update': {
      rollbackHoldReason: async (_id, inspect) => {
        if (!options.rollbackHold) return null;
        const info = typeof inspect === 'function' ? await inspect() : inspect;
        return info.State.Running ? null : options.rollbackHold;
      },
    },
    '@/lib/agent-recreate': {
      startAgentRecreate: () => { throw new Error(options.rollbackHold); },
      recreateErrorBody: error => ({ error: error.message, code: 'rollback_hold' }),
      recreateErrorStatus: () => 409,
    },
  }, { REV4A_DOMAIN: 'fixture.invalid' });
  const body = { action, ports: options.ports, ...options.extraBody };
  const post = () => POST({ json: async () => body, text: async () => JSON.stringify(body) }, {
    params: Promise.resolve({ id: agentId }),
  });
  return { ...h, post, commands, effects: () => ({ reapplies, syncs }), unrelatedRunning: () => unrelatedRunning };
}

test('guarded restart skips an agent stopped after the initial inspect', async () => {
  const h = routeFixture('lifecycle', 'restart_if_running', { stopAtGuard: true, portsDiffer: true });
  const result = await h.post();
  assert.equal(result.status, 200);
  assert.equal(result.body.skipped, 'not_running');
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.effects(), { reapplies: 0, syncs: 0 });
});

test('guarded restart skips a paused agent', async () => {
  const h = routeFixture('lifecycle', 'restart_if_running', { paused: true });
  const result = await h.post();
  assert.equal(result.status, 200);
  assert.equal(result.body.skipped, 'paused');
  assert.deepEqual(h.commands, []);
});

test('guarded restart still restarts a running agent', async () => {
  const h = routeFixture('lifecycle', 'restart_if_running', { replyAt: { restart: 1 } });
  const pending = h.post();
  await h.advance(1);
  assert.equal((await pending).body.status, 'running');
  assert.deepEqual(h.commands.map(({ cmd }) => cmd), ['restart']);
});

test('guarded restart rejects ports without issuing a command', async () => {
  for (const ports of ['as_is', 'move']) {
    const h = routeFixture('lifecycle', 'restart_if_running', { ports });
    assert.equal((await h.post()).status, 400);
    assert.deepEqual(h.commands, []);
  }
});

test('lifecycle ignores the obsolete guarded restart flag like any unknown key', async () => {
  const obsoleteFlag = ['onlyIf', 'Running'].join('');
  const h = routeFixture('lifecycle', 'stop', { stopped: true, extraBody: { [obsoleteFlag]: 'not a boolean' } });
  assert.equal((await h.post()).status, 200);
  assert.deepEqual(h.commands, []);
});

const restartCases = [
  { label: 'CLI succeeds before timeout', at: 29_999, replyAt: { restart: 29_999 }, status: 200 },
  { label: 'CLI succeeds at soft timeout', at: 30_000, replyAt: { restart: 30_000 }, status: 200 },
  { label: 'CLI hangs while the old process runs', at: 45_000, replyAt: { restart: 200_000 }, status: 504, pending: true },
  { label: 'CLI fails just after soft timeout', at: 30_001, replyAt: { restart: 30_001 }, status: 500, error: 'daemon refused the restart' },
  { label: 'CLI succeeds with the original start time', at: 40_000, replyAt: { restart: 40_000 }, status: 504, sameProcess: true },
  { label: 'CLI succeeds with a new start time', at: 40_000, replyAt: { restart: 40_000 }, status: 200 },
  { label: 'initial inspect stalls', at: 5_000, status: 404, stalledInspect: true },
];

for (const [endpoint, action] of [['lifecycle', 'start'], ['lifecycle', 'restart'], ['restart', 'restart']]) {
  for (const ports of [undefined, 'as_is', 'move']) {
    test(`${endpoint} ${action}: rollback hold refuses ${ports ?? 'the port prompt'} without a power command`, async () => {
      const rollbackHold = 'Use Roll back to restore the pre-update backup';
      const h = routeFixture(endpoint, action, { rollbackHold, ports, portsDiffer: true, stopped: true });
      const { status, body } = await h.post();
      assert.equal(status, 409);
      assert.deepEqual({ ...body }, { error: rollbackHold, code: 'rollback_hold' });
      assert.deepEqual(h.commands, []);
      assert.deepEqual(h.effects(), { reapplies: 0, syncs: 0 });
    });
  }
}

const routeCases = [
  ...restartCases.flatMap(options => ['lifecycle', 'restart'].map(endpoint => [endpoint, 'restart', options])),
  ['lifecycle', 'start', { label: 'CLI hangs', at: 45_000, replyAt: { start: 200_000 }, status: 504, pending: true }],
  ['lifecycle', 'start', { label: 'CLI fails just after soft timeout', at: 30_001, replyAt: { start: 30_001 }, status: 500, error: 'daemon refused the start' }],
  ['lifecycle', 'start', { label: 'CLI fails ten seconds after soft timeout', at: 40_000, replyAt: { start: 40_000 }, status: 500, error: 'daemon refused the start' }],
  ['lifecycle', 'start', { label: 'CLI succeeds just before reply deadline', at: 44_999, replyAt: { start: 44_999 }, status: 200 }],
  ['lifecycle', 'start', { label: 'CLI succeeds at reply deadline', at: 45_000, replyAt: { start: 45_000 }, status: 200 }],
  ['lifecycle', 'stop', { label: 'fallback Kill succeeds with the Stop still pending', at: 45_200, replyAt: { stop: 200_000, kill: 45_200 }, status: 200, pending: true }],
  ['lifecycle', 'stop', { label: 'Stop and fallback Kill hang', at: 75_000, replyAt: { stop: 200_000, kill: 200_000 }, status: 504, pending: true }],
  ['lifecycle', 'stop', { label: 'Kill succeeds during the reply wait', at: 70_000, replyAt: { stop: 200_000, kill: 70_000 }, status: 200, pending: true }],
  ['lifecycle', 'stop', { label: 'CLI engine contains an unrelated container with the same name', at: 2, status: 500, otherEngine: true }],
];

for (const [endpoint, action, options] of routeCases) {
  test(`${endpoint} ${action}: ${options.label}`, async () => {
    const h = routeFixture(endpoint, action, options);
    let response;
    const request = h.post().then(result => { response = result; });
    await h.advance(options.at - 1);
    assert.equal(response, undefined);
    await h.advance(options.at);
    assert.ok(response, 'the request must finish by the expected fake time');
    await request;
    assert.equal(response.status, options.status);
    const success = response.status === 200;
    // Side effects follow a CLI that exited 0, even when the confirming read shows no new start.
    const ran = success || !!options.sameProcess;
    assert.deepEqual(h.effects(), { reapplies: ran && action !== 'stop' ? 1 : 0, syncs: ran ? 1 : 0 });
    assert.equal(h.power.hasPendingPowerCommand(agentId), !!options.pending);
    assert.equal(h.commands.every(({ target }) => target === containerId), true);
    if (options.stalledInspect) assert.deepEqual(h.commands, []);
    if (options.error) {
      assert.equal(response.body.error, options.error);
      assert.equal(h.warnings.length, 1);
      assert.match(h.warnings[0], /failed after the soft timeout/);
    }
    if (options.otherEngine) {
      assert.equal(response.body.error, 'No such container');
      assert.equal(h.unrelatedRunning(), true);
    }
    if (response.status === 504) assert.equal(response.body.error.includes('stay locked'), !!options.pending);
    if (options.pending) {
      assert.equal((await h.post()).status, 409);
      await h.advance(200_000);
      assert.equal(h.busy.currentBusyReason(agentId, busyOptions), null);
    }
    if (success) {
      assert.equal(response.body.success ?? response.body.status, endpoint === 'restart' ? true : action === 'stop' ? 'exited' : 'running');
    }
    console.log(JSON.stringify({ endpoint, action, case: options.label, at: options.at, ...response,
      pending: !!options.pending, effects: h.effects(), warnings: h.warnings.length, commands: h.commands,
      ...(options.otherEngine ? { unrelatedRunning: h.unrelatedRunning() } : {}) }));
  });
}

function coldBackupFixture({ stopReplyAt = 300_000, killReplyAt = 45_200, startReplyAt = 0 } = {}) {
  const helperId = 'backup-id';
  const helperName = `rev4a-backup-${agentId}`;
  const events = [];
  const records = new Map();
  let helper;
  let running = startReplyAt === 0;
  let log = '';
  const dockerFetch = async (_method, url) => {
    if (url.startsWith('/volumes/')) return { Name: `agent-${agentId}-data` };
    if (url.startsWith('/containers/json?')) return [{ Id: containerId, Names: [`/${name}`] }];
    if ([`/containers/${containerId}/json`, `/containers/${name}/json`].includes(url)) {
      return { Id: containerId, Name: `/${name}`, Image: 'fixture-image', State: { Running: running } };
    }
    assert.ok([`/containers/${helperId}/json`, `/containers/${helperName}/json`].includes(url), url);
    if (!helper) throw new Error('Docker error 404: no helper');
    return structuredClone(helper);
  };
  const h = fixture({ dockerFetch, spawn: (_bin, args) => {
    const [cmd, target] = [args[0], args.at(-1)];
    assert.equal(target, containerId);
    events.push({ cmd, target, at: h.clock.now() });
    const child = childProcess();
    const replyAt = { stop: stopReplyAt, kill: killReplyAt, start: startReplyAt || h.clock.now() }[cmd];
    if (replyAt === Infinity) {
      child.kill = signal => {
        events.push({ cmd: signal, at: h.clock.now() });
        queueMicrotask(() => child.emit('close', null));
        return true;
      };
      return child;
    }
    h.clock.setTimeout(() => {
      running = cmd === 'start';
      if (cmd === 'stop') events.push({ cmd: 'stop finished', at: h.clock.now() });
      child.emit('close', 0);
    }, Math.max(0, replyAt - h.clock.now()));
    return child;
  } });
  const backup = h.load('lib/cold-backup.ts', {
    child_process: {},
    'node:crypto': { randomUUID: () => 'launch-id' },
    'node:path': path,
    'node:fs': {
      readFileSync(file) {
        if (!records.has(file)) throw Object.assign(new Error('missing record'), { code: 'ENOENT' });
        return records.get(file);
      },
      writeFileSync: (file, value) => records.set(file, value),
      renameSync(from, to) { records.set(to, records.get(from)); records.delete(from); },
      unlinkSync: file => records.delete(file),
    },
    util: { promisify: () => async () => ({ stdout: log, stderr: '' }) },
    '@/lib/docker-socket': { dockerFetch },
    '@/lib/container': { isValidAgentId: id => id === agentId },
    '@/lib/agent-images': {
      runDocker: async (args, opts) => {
        const [cmd, target] = args;
        events.push({ cmd: `helper ${cmd}`, at: h.clock.now() });
        if (cmd === 'create') {
          const labels = Object.fromEntries(args.flatMap((arg, i) => {
            if (arg !== '--label') return [];
            const label = args[i + 1];
            const split = label.indexOf('=');
            return [[label.slice(0, split), label.slice(split + 1)]];
          }));
          helper = { Id: helperId, State: { Running: false, Status: 'created' }, Config: { Labels: labels } };
          opts.onStdout(helperId);
        } else if (cmd === 'start') {
          assert.equal(target, helperId);
          assert.equal(running, false, 'the archive may only read a stopped agent');
          helper.State = { Running: true, Status: 'running' };
        } else if (cmd === 'rm') {
          assert.equal(args.at(-1), helperId);
          helper = undefined;
        } else {
          assert.fail(`unexpected helper command ${cmd}`);
        }
      },
    },
    '@/lib/agent-power': h.power, '@/lib/agent-busy': h.busy,
    '@/lib/agent-update': { rollbackHoldReason: async () => null, runningRollbackMark: async () => null },
    '@/lib/rev4a-paths': { BACKUPS_DIR: '/backups', ensureBackupsDir() {} },
    '@/lib/backups': { dirHasBackup: () => false, removeDirFile: () => 'removed' },
    '@/lib/backups-volume': { helperOwnerEnv: () => [], isDockerNotFound: error => /^Docker error 404/.test(error.message) },
    '@/lib/backup-helper': { HELPER_PREFIX: 'rev4a-backup-', LABEL_AGENT: 'rev4a.backup.agent', LABEL_KIND: 'rev4a.backup.kind' },
  });
  h.attachBackup(backup);
  class NextResponse {
    static json(body, { status = 200 } = {}) { return { body, status }; }
  }
  const route = h.load('app/api/agents/[id]/cold-backup/route.ts', {
    'next/server': { NextResponse },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/container': { isValidAgentId: id => id === agentId },
    '@/lib/cold-backup': backup,
  });
  const ctx = { params: Promise.resolve({ id: agentId }) };
  return {
    ...h, backup, helperId, events,
    post: () => route.POST({}, ctx),
    status: () => route.GET({}, ctx),
    cancel: () => route.DELETE({ nextUrl: { searchParams: new URLSearchParams({ helperId }) } }, ctx),
    restartRecord: () => records.size ? JSON.parse([...records.values()][0]) : null,
    finishArchive() {
      log = 'REV4A verifying\nREV4A done 42';
      helper.State = { Running: false, Status: 'exited', ExitCode: 0 };
    },
  };
}

test('the real cold backup refuses admission while a timed-out Start is pending', async () => {
  const h = coldBackupFixture({ startReplyAt: 90_001 });
  const start = h.power.runPowerCommand(agentId, ['start', containerId], { softTimeoutMs: soft });
  const timeout = assert.rejects(start, { message: 'docker start timed out' });
  await h.advance(90_000);
  await timeout;
  const denied = await h.post();
  assert.equal(denied.status, 409);
  assert.match(denied.body.error, /lifecycle operation/);
  assert.deepEqual(h.events.map(({ cmd }) => cmd), ['start']);
  await h.advance(90_001);
  assert.equal(h.busy.currentBusyReason(agentId, busyOptions), null);
  console.log('Cold backup admission -> HTTP 409 at 90000 ms, released at 90001 ms');
});

test('the real backup POST bounds pending Stop recovery to one minute and keeps its restart record', async () => {
  const h = coldBackupFixture({ killReplyAt: 310_000 });
  let response;
  const launch = h.post().then(result => { response = result; });
  await h.advance(119_999);
  assert.equal(response, undefined);
  assert.equal(h.restartRecord().helperId, h.helperId);
  await h.advance(120_000);
  assert.equal(response?.status, 500);
  await launch;
  assert.match(response.body.error, /Docker has not finished an earlier start or stop of this agent/);
  assert.equal(h.restartRecord().helperId, h.helperId);
  assert.equal(h.events.some(({ cmd }) => cmd === 'start'), false);
  console.log(JSON.stringify({ case: 'cold backup POST: Stop and Kill both pending', at: h.clock.now(),
    ...response, recordKept: !!h.restartRecord() }));
});

for (const stopReplyAt of [300_000, Infinity]) test(`real backup status and Cancel are bounded before watcher recovery (Stop ${stopReplyAt === Infinity ? 'hard limit' : 'late reply'})`, async () => {
  const h = coldBackupFixture({ stopReplyAt });
  const launch = h.post();
  await h.advance(60_000);
  assert.equal((await launch).body.helperId, h.helperId);
  h.finishArchive();
  let statusResponse, cancelResponse;
  const status = h.status().then(result => { statusResponse = result; });
  await h.advance(70_000);
  const cancel = h.cancel().then(result => { cancelResponse = result; });
  await h.advance(119_999);
  assert.equal(statusResponse, undefined);
  assert.equal(cancelResponse, undefined);
  await h.advance(120_000);
  assert.equal(statusResponse?.status, 502);
  assert.equal(cancelResponse?.status, 502);
  await Promise.all([status, cancel]);
  for (const result of [statusResponse, cancelResponse]) {
    assert.match(result.body.error, /Docker has not finished an earlier start or stop/);
  }
  assert.equal(h.restartRecord().result.state.status, 'succeeded');
  assert.equal(h.events.some(({ cmd }) => cmd === 'start'), false);
  console.log(JSON.stringify({ case: 'cold backup status and Cancel', at: h.clock.now(), statusHttp: statusResponse.status,
    cancelHttp: cancelResponse.status, savedResult: h.restartRecord().result.state.status }));
  const settledAt = stopReplyAt === Infinity ? 660_000 : stopReplyAt;
  await h.advance(settledAt - 1);
  assert.equal(h.events.some(({ cmd }) => cmd === 'start'), false);
  await h.advance(settledAt + 30_000);
  const starts = h.events.filter(({ cmd }) => cmd === 'start');
  assert.equal(starts.length, 1);
  assert.ok(starts[0].at >= settledAt);
  assert.equal(starts[0].target, containerId);
  assert.equal(h.restartRecord(), null);
  assert.equal((await h.backup.coldBackupStatus(agentId)).status, 'succeeded');
  console.log(JSON.stringify({ case: 'cold backup watcher recovery', settledAt, startAt: starts[0].at, status: 'succeeded' }));
});

for (const killReply of ['success', 'timed out']) {
  test(`Rollback waits for the late Stop before reusing the container name after Kill ${killReply}`, async () => {
    const h = fixture();
    const events = [];
    const rows = [];
    let currentId = containerId;
    let running = true;
    const original = {
      Id: containerId, Name: `/${name}`, State: { Running: true }, HostConfig: { NetworkMode: 'bridge' },
    };
    const stopDeps = {
      run: async args => {
        const cmd = args[0];
        const target = args.at(-1);
        events.push({ cmd, target, at: h.clock.now() });
        if (cmd === 'stop') {
          await new Promise(resolve => h.clock.setTimeout(resolve, 140_000));
          if (target === currentId || target === name) running = false;
          events.push({ cmd: 'stop finished', target, at: h.clock.now() });
        } else {
          running = false;
          if (killReply === 'timed out') await new Promise(resolve => h.clock.setTimeout(resolve, 95_000));
        }
      },
      inspect: async target => {
        assert.equal(target, containerId);
        return { State: { Running: running } };
      },
    };
    const worker = h.load('lib/agent-recreate.ts', {
      '@/lib/docker-socket': {},
      '@/lib/agent-images': {
        inspectImageId: async () => 'fixture-image',
        runDocker: async args => {
          const cmd = args[0];
          if (cmd === 'network') return;
          events.push({ cmd, at: h.clock.now() });
          if (cmd === 'rm') currentId = null;
          if (cmd === 'run') { currentId = 'replacement-id'; running = true; }
        },
      },
      '@/lib/agent-ports': h.load('lib/agent-ports.ts'),
      '@/lib/agent-ports-server': { agentPortsHostIp: () => null, assertPortArgsHostIps() {} },
      '@/lib/agent-setup': { getMountFlags: () => [] },
      '@/lib/container': {},
      '@/lib/backups-volume': {},
      '@/lib/cold-backup': {},
      '@/lib/agent-readiness': {},
      '@/app/api/gateway/sync': {},
      '@/lib/agent-recreate-state': {},
      '@/lib/agent-busy': h.busy,
      '@/lib/agent-memory-limit': { rebuildLimitArgs: () => [] },
      '@/lib/agent-stop': {},
    });
    const version = 'fixture-version';
    let helper = null;
    const update = h.load('lib/agent-update.ts', {
      '@/lib/docker-exec': { dockerExecNoFail: async () => version },
      '@/lib/container': { isValidAgentId: () => true },
      '@/lib/gateway-cli': {},
      '@/lib/agent-versions': { isSupportedVersion: () => true, isKnownVersion: () => true, localImageRef: () => 'fixture-image', parseOpenClawVersion: text => text },
      '@/lib/agent-images': {
        localVersionExists: async () => true,
        runDocker: async (args, opts) => {
          if (args[0] === 'ps') {
            if (helper) opts.onStdout(`${'a'.repeat(64)} ${helper} exited`);
          } else if (args[0] === 'run') {
            assert.equal(running, true, 'the archive is read before the stop');
            opts.onStdout('readable');
          } else if (args[0] === 'create') {
            helper = args[2];
          } else if (args[0] === 'start') {
            assert.deepEqual(Array.from(args), ['start', '--attach', helper]);
            assert.equal(running, false);
            events.push({ cmd: 'restore volume', at: h.clock.now() });
          } else if (args[0] === 'inspect') {
            opts.onStdout('{"Running":false,"ExitCode":0}');
          } else if (args[0] === 'rm') {
            assert.deepEqual(Array.from(args), ['rm', '-f', 'a'.repeat(64)]);
            helper = null;
          } else assert.fail(`Unexpected Docker command: ${args[0]}`);
        },
      },
      '@/lib/agent-power': { stopAgentContainer: (id, target) => h.power.stopAgentContainer(id, target, stopDeps) },
      '@/lib/backups-volume': { locateBackup: async () => 'dir', backupMountSource: async () => '/backups', backupDeletionRunning: () => false },
      '@/lib/backups': {},
      '@/lib/cold-backup': {},
      '@/lib/agent-recreate': { ...worker, inspectAgentContainer: async () => original },
      '@/lib/agent-setup': {},
      '@/lib/agent-readiness': { waitForGatewayReady: async () => running },
      '@/app/api/gateway/sync': {},
      '@/lib/agent-update-state': {
        latestUpdate: () => ({ id: 1, agent_id: agentId, status: 'done', from_version: version, backup_file: 'fixture.tar.gz' }),
        claimRollbackUpdate: () => rows.push('rolling_back'),
        updateRow: (_id, row) => { if (row.status) rows.push(row.status); },
      },
      '@/lib/agent-update-cron': {},
      '@/lib/agent-busy': h.busy,
      '@/lib/agent-recreate-state': {},
      '@/lib/agent-restore-state': {},
      '@/lib/agent-update-later-job': {},
      '@/lib/credentials/delivery': { reapplyWhenReady: async () => {} },
      '@/lib/agent-update-resolution': {},
      '@/lib/agent-update-cron-account': {},
      '@/lib/backup-cron-evidence': {},
      '@/lib/redact-secret': {},
      '@/lib/rev4a-paths': {},
      'node:fs': {},
      'node:path': {},
      'node:crypto': { randomUUID: () => 'fixture-uuid' },
      '@/lib/agent-resource-preflight': {},
    });
    assert.equal(await update.startAgentRollback(agentId), 1);
    await h.advance(139_999);
    assert.deepEqual(events.map(({ cmd }) => cmd), ['stop', 'kill', 'restore volume']);
    assert.equal(events.at(-1).at, killReply === 'success' ? 45_000 : 60_000);
    assert.deepEqual(rows, ['rolling_back']);
    await h.advance(140_000);
    assert.deepEqual(events.map(({ cmd }) => cmd), ['stop', 'kill', 'restore volume', 'stop finished', 'rm', 'run']);
    assert.equal(events.filter(({ target }) => target).every(({ target }) => target === containerId), true);
    assert.equal(events.at(-1).at, 140_000);
    assert.equal(running, true);
    assert.deepEqual(rows, ['rolling_back', 'rolled_back']);
    console.log(JSON.stringify({ case: `late Stop before Rollback rebuild, Kill ${killReply}`, replacementAt: events.at(-1).at,
      stopTarget: events[0].target, currentId, running, status: rows.at(-1) }));
  });
}

for (const [endpoint, action] of [['lifecycle', 'start'], ['lifecycle', 'restart'], ['restart', 'restart']]) {
  test(`${endpoint} ${action}: a CLI that succeeds after the 504 still brings credentials and routes in line`, async () => {
    const h = routeFixture(endpoint, action, { replyAt: { [action]: 120_000 } });
    let response;
    void h.post().then(result => { response = result; });
    await h.advance(45_000);
    assert.equal(response?.status, 504);
    assert.deepEqual(h.effects(), { reapplies: 0, syncs: 0 });
    await h.advance(120_000);
    assert.deepEqual(h.effects(), { reapplies: 1, syncs: 1 });
  });
}

for (const endpoint of ['lifecycle', 'restart']) {
  test(`${endpoint} restart: a crash-looping container with a new start time is not a confirmed restart`, async () => {
    const h = routeFixture(endpoint, 'restart', { replyAt: { restart: 40_000 }, crashLoop: true });
    let response;
    void h.post().then(result => { response = result; });
    await h.advance(40_000);
    assert.equal(response?.status, 504);
    // Not confirmed as restarted, but the CLI exited 0: credentials and routes still follow it.
    assert.deepEqual(h.effects(), { reapplies: 1, syncs: 1 });
  });
}

for (const action of ['start', 'restart']) {
  test(`lifecycle ${action}: a CLI that succeeds brings credentials and routes in line even when the final read fails`, async () => {
    const h = routeFixture('lifecycle', action, { replyAt: { [action]: 1_000 }, failFinalInspect: true });
    let response;
    void h.post().then(result => { response = result; });
    await h.advance(1_000);
    assert.equal(response?.status, 500);
    assert.deepEqual(h.effects(), { reapplies: 1, syncs: 1 });
  });
}
