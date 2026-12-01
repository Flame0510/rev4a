#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';
import dockerStats from '../lib/docker-stats.js';

const compiled = new Map();
function load(file, mocks, logs = []) {
  if (!compiled.has(file)) {
    const source = readFileSync(new URL(`../lib/${file}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    compiled.set(file, new vm.Script(outputText, { filename: file }));
  }
  const exports = {};
  compiled.get(file).runInNewContext({
    exports, Error, AbortController, AbortSignal, setTimeout, clearTimeout,
    console: { error: (line) => logs.push(line) },
    require(id) {
      assert.ok(Object.hasOwn(mocks, id), `Unexpected dependency: ${id}`);
      return mocks[id];
    },
  });
  return exports;
}

const container = 'agent_01234567';
const flush = () => new Promise(setImmediate);
const healthy = () => ({ State: { Running: true }, RestartCount: 0 });
const never = () => new Promise(() => {});

async function runWait(t, { probe = async () => 'starting', readState, timeoutMs = 300_000, until }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const { waitForCreatedGateway } = load('agent-readiness', {
    '@/lib/docker-exec': {},
    '@/lib/docker-socket-path': { dockerRequestJson: (_method, path, _timeout, signal) => {
      assert.equal(path, `/containers/${container}/json`);
      assert.ok(signal instanceof AbortSignal);
      throw new Error('Docker error 404: No such container');
    } },
  });
  let answer;
  const wait = waitForCreatedGateway(container, timeoutMs, {
    probe, readState, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  void wait.then((value) => { answer = value; });
  await flush();
  while (Date.now() < until && !answer) {
    t.mock.timers.tick(Math.min(2000, until - Date.now()));
    await flush();
  }
  assert.ok(answer, 'The wait must have settled at the simulated time');
  return structuredClone(answer);
}

test('ready after a simulated 200 s', async (t) => {
  const result = await runWait(t, {
    probe: async () => Date.now() >= 200_000 ? 'ready' : 'starting',
    readState: async () => healthy(), until: 200_000,
  });
  assert.deepEqual(result, { outcome: 'ready', lastProbe: 'ready', elapsedMs: 200_000, restartCount: 0 });
});

test('crashed on the third state poll even if the probe is still pending', async (t) => {
  let polls = 0;
  const result = await runWait(t, {
    probe: never,
    readState: async () => ++polls === 3 ? { State: { Running: false } } : healthy(),
    until: 4000,
  });
  assert.equal(polls, 3);
  assert.equal(result.outcome, 'crashed');
  assert.equal(result.elapsedMs, 4000);
});

test('ready wins with Running:true and RestartCount:1', async (t) => {
  const result = await runWait(t, {
    probe: async () => 'ready',
    readState: async () => ({ ...healthy(), RestartCount: 1 }),
    until: 0,
  });
  assert.deepEqual(result, { outcome: 'ready', lastProbe: 'ready', elapsedMs: 0, restartCount: 1 });
});

test('crashed on Restarting:true even if the probe reports ready', async (t) => {
  const result = await runWait(t, {
    probe: async () => 'ready',
    readState: async () => ({ State: { Running: true, Restarting: true } }),
    until: 0,
  });
  assert.equal(result.outcome, 'crashed');
});

test('probe error and Docker 404 confirm a crash immediately', async (t) => {
  const result = await runWait(t, { probe: async () => 'error', until: 0 });
  assert.deepEqual(result, { outcome: 'crashed', lastProbe: 'error', elapsedMs: 0, restartCount: 0 });
});

test('Docker 500 is unknown and the wait times out at the deadline', async (t) => {
  const result = await runWait(t, {
    probe: async () => 'error',
    readState: async () => { throw new Error('Docker error 500: Unavailable'); }, until: 6500, timeoutMs: 6500,
  });
  assert.deepEqual(result, { outcome: 'timeout', lastProbe: 'error', elapsedMs: 6500, restartCount: 0 });
});

test('pending Docker calls cannot extend the readiness window', async (t) => {
  const result = await runWait(t, { probe: never, readState: never, until: 6500, timeoutMs: 6500 });
  assert.deepEqual(result, { outcome: 'timeout', lastProbe: 'no_answer', elapsedMs: 6500, restartCount: 0 });
});

test('a ready probe inside the window survives a pending Docker state read', async (t) => {
  const result = await runWait(t, {
    probe: async () => Date.now() === 6000 ? 'ready' : 'starting',
    readState: never, until: 6500, timeoutMs: 6500,
  });
  assert.deepEqual(result, { outcome: 'ready', lastProbe: 'ready', elapsedMs: 6500, restartCount: 0 });
});

for (const readyMs of [119999, 120000, 120001, 299999, 300000, 300001]) {
  const expected = readyMs < 300_000 ? 'ready' : 'timeout';
  test(`readiness at ${readyMs} ms returns ${expected}`, async (t) => {
    const result = await runWait(t, {
      probe: () => new Promise((resolve) => setTimeout(() => resolve('ready'), readyMs)),
      readState: async () => healthy(), until: readyMs,
    });
    assert.equal(result.outcome, expected);
    assert.equal(result.elapsedMs, Math.min(readyMs, 300_000));
  });
}

for (const timeoutMs of [0, -1]) {
  test(`a ${timeoutMs} ms budget times out without probing`, async (t) => {
    let probes = 0;
    const result = await runWait(t, { probe: async () => { probes++; return 'ready'; }, timeoutMs, until: 0 });
    assert.equal(result.outcome, 'timeout');
    assert.equal(probes, 0);
  });
}

const redactor = load('redact-secret', { './update-state.js': {} });
function diagnostics({ runLogs, request, logs, delay, providerKeys = {} } = {}) {
  return load('agent-create-wait', {
    'node:child_process': { execFile: Object.assign(() => {}, {
      [promisify.custom]: runLogs ?? (() => assert.fail('Unexpected log call')),
    }) },
    'node:fs': fs,
    'node:os': { cpus: () => assert.fail('cpus must be injected') },
    'node:path': path,
    'node:timers/promises': { setTimeout: delay ?? (() => assert.fail('Unexpected sampling delay')) },
    'node:util': { promisify },
    '@/app/api/gateway/provider/keys': { loadProviderKeys: ({ migrateMissing }) => {
      assert.equal(migrateMissing, false);
      return { keys: providerKeys };
    } },
    '@/lib/docker-socket-path': { dockerRequestJson: request ?? (() => assert.fail('Unexpected Docker call')) },
    '@/lib/docker-stats': dockerStats,
    '@/lib/redact-secret': redactor,
    '@/lib/rev4a-paths': { REV4A_DATA: '/nonexistent-rev4a-data' },
  }, logs);
}

const tmpData = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug47-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('timeout and crash messages: saturation only from the host share, file pointer when saved', () => {
  const { createGatewayFailureMessage: message } = diagnostics();
  const removed = 'The agent and its data were removed.';
  const cpu = { hostCores: 8, busyShare: 0.9, busiest: ['Giroso', 'redazio', 'db', 'web'] };
  const timeout = `Container started but its gateway did not finish starting within 300s. ${removed} Try again.`;
  assert.equal(message('timeout', 300_000, false, removed, null), timeout);
  for (const busyShare of [0.7999, 0, -1, NaN]) {
    assert.equal(message('timeout', 300_000, false, removed, { ...cpu, busyShare }), timeout);
  }
  assert.equal(message('timeout', 300_000, false, removed, cpu),
    `Container started but its gateway did not finish starting within 300s: the host CPU was saturated (7.2 of 8 cores busy; busiest: Giroso, redazio, db). ${removed} Try again when the busy agents have finished, or stop them.`);
  assert.match(message('timeout', 300_000, false, removed, { ...cpu, hostCores: 6, busyShare: 0.8 }), /4\.8 of 6 cores busy/);
  assert.match(message('timeout', 300_000, false, removed, { ...cpu, busiest: null }), /\(7\.2 of 8 cores busy\)/);
  assert.match(message('timeout', 300_000, true, removed, cpu), /emulation.*host CPU was saturated/);
  assert.equal(message('crashed', 300_000, false, removed, cpu, 'agent_x-1.log'),
    `The agent's gateway stopped while starting (the container exited or restarted). ${removed} The gateway's last output was saved as create-failures/agent_x-1.log in the Rev4a data directory.`);
  assert.match(message('timeout', 300_000, false, removed, null, 'f.log'), /Try again\. The gateway's last output was saved as create-failures\/f\.log/);
});

const record = (n, line) => `2026-12-01T00:00:00.${String(n).padStart(9, '0')}Z ${line}`;

test('log tail masks known secrets (raw, escaped, split by newlines or the cap) and credential shapes', () => {
  const { gatewayLogTail } = diagnostics({ providerKeys: { provider: 'fixture-free-text-provider-value', short: 'abc' } });
  const token = 'fixture-"quoted"-token'; // secret-ok: fixture
  const escaped = JSON.stringify(token).slice(1, -1);
  const multiline = 'multi-line-secret\npart-two';
  const lines = gatewayLogTail([
    record(0, `raw ${token} escaped ${escaped} provider fixture-free-text-provider-value`),
    record(1, '{"apiKey":"provider-secret","private-key":"other key","access":"oauth-a","refresh":"oauth-r","mode":"ok"}'),
    record(2, '{\\"apiKey\\":\\"escaped-name-secret\\"}'),
    record(3, 'Bearer fixture-header sk-abc123456789012345 r4a1.fixture.signature'), // secret-ok: fixture
    record(4, 'password="unterminated rest of the line'),
    record(5, `split ${multiline}`),
    record(6, 'c'.repeat(497) + 'rotated-gateway-secret'),
  ].join('\n'), '', [token, multiline, 'rotated-gateway-secret']);
  assert.deepEqual(structuredClone(lines), [
    'raw *** escaped *** provider ***',
    '{"apiKey":"***","private-key":"***","access":"***","refresh":"***","mode":"ok"}',
    '{\\"apiKey\\":"***"', // the escaped form also masks the closing brace: harmless
    'Bearer *** *** ***',
    'password=***',
    'split ***',
    '', // the masked value spanned two lines: the line count is kept
    'c'.repeat(497) + '***',
  ]);
  for (const leaked of ['provider-secret', 'oauth-a', 'oauth-r', 'escaped-name-secret', 'unterminated', 'part-two', 'rotated']) {
    assert.ok(!lines.join('\n').includes(leaked), leaked);
  }
});

test('log tail keeps continuations and equal timestamps in stream and line order', () => {
  const { gatewayLogTail } = diagnostics();
  const lines = gatewayLogTail(
    [record(1, 'zzz original first'), ...Array.from({ length: 46 }, (_, i) => record(1, `line ${i}`)),
      record(1, 'fatal error'), 'stack line', record(1, 'stdout last')].join('\n'),
    record(1, 'aaa original last'), []);
  assert.equal(lines.length, 50);
  assert.equal(lines[0], 'line 0');
  assert.deepEqual(structuredClone(lines.slice(-4)), ['fatal error', 'stack line', 'stdout last', 'aaa original last']);
});

test('a hostile 180 kB line is capped before any pattern runs (no event-loop stall)', () => {
  const { gatewayLogTail } = diagnostics();
  const started = performance.now();
  const lines = gatewayLogTail(record(0, '"a":"' + '\\"'.repeat(90_000)), '', []);
  const ms = performance.now() - started;
  assert.equal(lines[0].length, 500);
  assert.ok(ms < 200, `took ${ms} ms`);
});

test('the tail goes to a private file (0700 dir, 0600 file), the server log gets only the path, 5 files kept', async (t) => {
  const dataDir = tmpData(t);
  const logs = [];
  const log = diagnostics({ logs, runLogs: async (bin, args, { timeout, maxBuffer }) => {
    assert.equal(bin, 'docker');
    assert.deepEqual(Array.from(args), ['logs', '--tail', '50', '--timestamps', container]);
    assert.equal(timeout, 10_000);
    assert.equal(maxBuffer, 8 * 1024 * 1024);
    return { stdout: record(0, 'boot secret-value-123 fatal'), stderr: '' };
  } }).logCreateGatewayFailure;
  const names = [];
  for (let i = 0; i < 7; i++) {
    names.push(await log(container, ['secret-value-123'], () => '', dataDir));
    await new Promise((r) => setTimeout(r, 5));
  }
  const dir = path.join(dataDir, 'create-failures');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const kept = fs.readdirSync(dir).sort();
  assert.equal(kept.length, 5);
  assert.deepEqual(kept, names.slice(2).sort());
  const file = path.join(dir, names.at(-1));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), 'boot *** fatal\n');
  assert.equal(logs.length, 7);
  assert.equal(logs.at(-1), `[agent:create] ${container}: gateway output (1 lines) saved to ${file}`);
  assert.ok(!logs.join('\n').includes('boot'), 'no gateway output in the server log');
});

test('an 8 MiB overflow still saves the captured tail; a failed read logs one safe line', async (t) => {
  const dataDir = tmpData(t);
  const logs = [];
  let overflow;
  const log = diagnostics({ logs, runLogs: async (_bin, _args, options) => {
    try {
      return await promisify(execFile)(process.execPath, ['-e',
        'process.stdout.write(process.argv[1] + "x".repeat(Number(process.argv[2])))', record(0, 'first'), String(8 * 1024 * 1024 + 1)], options);
    } catch (error) {
      overflow = error.code;
      throw error;
    }
  } }).logCreateGatewayFailure;
  const name = await log(container, [], () => '', dataDir);
  assert.equal(overflow, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  assert.ok(name);
  const failing = diagnostics({ logs, runLogs: async () => { throw new Error('private command output'); } }).logCreateGatewayFailure;
  assert.equal(await failing(container, [], () => '', dataDir), null);
  assert.equal(logs.at(-1), `[agent:create] ${container}: gateway output could not be saved: Error`);
});

function counters(total, system, cores = 8) {
  return { cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system, online_cpus: cores } };
}
const host = (cores, busy, idle) => Array.from({ length: cores }, () => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }));

test('host busy share comes from one os.cpus() interval; containers only rank', async () => {
  const { hostBusyShare } = diagnostics();
  assert.equal(hostBusyShare(host(8, 0, 0), host(8, 80, 20)), 0.8);
  assert.equal(hostBusyShare(host(8, 0, 0), host(8, 0, 0)), null);
  assert.equal(hostBusyShare(host(8, 10, 10), host(8, 5, 20)), null, 'counter going back');
  assert.equal(hostBusyShare(host(8, 0, 0), host(4, 1, 1)), null, 'core count changed');
});

for (const [label, busy, incomplete, expectSaturated, expectBusiest] of [
  ['saturated host with complete samples names the busiest agents', 90, false, true, ['Giroso', 'build']],
  ['79.9% busy host is not saturated', 79.9, false, false, null],
  ['exactly 80% is saturated', 80, false, true, ['Giroso', 'build']],
  ['an unmeasured container drops the ranking but not the saturation', 90, true, true, null],
]) {
  test(label, async () => {
    let phase = 0;
    let cpuCalls = 0;
    const entries = [
      { Id: 'subject', Names: [`/${container}`] },
      { Id: 'giroso', Names: ['/agent_11ebdf0b'], Labels: { AGENT_ID: 'agent_11ebdf0b' } },
      { Id: 'build', Names: ['/build'] },
    ];
    const { measureCreateCpu, createGatewayFailureMessage } = diagnostics({
      delay: async (ms) => { assert.equal(ms, 1000); phase++; },
      request: async (_m, p) => {
        if (p === '/info') return { OperatingSystem: 'Ubuntu 24.04' };
        if (p === '/containers/json') return entries;
        if (p === '/containers/giroso/json') return { Config: { Env: ['AGENT_NAME=Giroso'] } };
        const id = /^\/containers\/([^/]+)\/stats\?stream=false&one-shot=true$/.exec(p)?.[1];
        assert.ok(id && id !== 'subject', `unexpected ${p}`);
        if (incomplete && phase && id === 'build') throw new Error('gone');
        return counters(100 + phase * (id === 'giroso' ? 600 : 100), 1000 + phase * 800);
      },
    });
    const cpu = await measureCreateCpu(container, 'subject', {
      platform: 'linux',
      cpus: () => (cpuCalls++ === 0 ? host(8, 0, 0) : host(8, busy, 100 - busy)),
    });
    assert.equal(cpu.hostCores, 8);
    assert.ok(Math.abs(cpu.busyShare - busy / 100) < 1e-9);
    assert.deepEqual(structuredClone(cpu.busiest), expectBusiest);
    const text = createGatewayFailureMessage('timeout', 300_000, false, 'Removed.', cpu);
    assert.equal(text.includes('host CPU was saturated'), expectSaturated);
  });
}

test('no CPU reading off Linux or on Docker Desktop', async () => {
  const { measureCreateCpu } = diagnostics({ request: async (_m, p) => (p === '/info' ? { OperatingSystem: 'Docker Desktop' } : []) });
  assert.equal(await measureCreateCpu(container, '', { platform: 'darwin', cpus: () => assert.fail('no read') }), null);
  assert.equal(await measureCreateCpu(container, '', { platform: 'linux', cpus: () => host(8, 0, 0) }), null);
});

test('CPU lookup cancels pending requests at one shared six-second deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const { measureCreateCpu } = diagnostics({ request: async (_method, p, _timeout, abortSignal) => {
    signal = abortSignal;
    return new Promise((_resolve, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason)));
  } });
  const result = measureCreateCpu(container, '', { platform: 'linux', cpus: () => host(8, 0, 0) });
  await flush();
  t.mock.timers.tick(5999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(await result, null);
  assert.equal(signal.aborted, true);
});

// ── Checker round 3 (2026-12-01) ──────────────────────────────────────────────────────────────

test('a Docker API 404 while the CLI still reaches the container is not a crash (two engines)', async (t) => {
  const result = await runWait(t, {
    probe: async () => Date.now() >= 10_000 ? 'ready' : 'starting',
    readState: async () => { throw new Error('Docker error 404: No such container'); },
    until: 10_000,
  });
  assert.equal(result.outcome, 'ready');
});

test('a 404 with a ready probe keeps the agent', async (t) => {
  const result = await runWait(t, {
    probe: async () => 'ready',
    readState: async () => { throw new Error('Docker error 404: No such container'); },
    until: 0,
  });
  assert.equal(result.outcome, 'ready');
});

test('a known secret printed across timestamped lines is masked and the line count is kept', () => {
  const { gatewayLogTail } = diagnostics();
  const lines = gatewayLogTail([record(0, 'before'), record(1, 'known-part-alpha'), record(2, 'known-part-omega'), record(3, 'after')].join('\n'),
    '', ['known-part-alpha\nknown-part-omega']);
  assert.deepEqual(structuredClone(lines), ['before', '***', '', 'after']);
});

test('an 8 MiB control-character line is cut before any work (bounded time)', () => {
  const { gatewayLogTail } = diagnostics();
  const started = performance.now();
  const lines = gatewayLogTail(record(0, '\u0001'.repeat(8 * 1024 * 1024)), '', ['some-secret-value']);
  const ms = performance.now() - started;
  assert.equal(lines[0], ' '.repeat(500));
  assert.ok(ms < 300, `took ${ms} ms`);
});

test('an unreadable entry does not stop pruning', async (t) => {
  const dataDir = tmpData(t);
  const dir = path.join(dataDir, 'create-failures');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync('/nonexistent/target', path.join(dir, 'aaa-dangling.log'));
  const log = diagnostics({ logs: [], runLogs: async () => ({ stdout: record(0, 'x'), stderr: '' }) }).logCreateGatewayFailure;
  for (let i = 0; i < 7; i++) {
    await log(container, [], () => '', dataDir);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(fs.readdirSync(dir).length, 5);
});

test('a stalled container stat costs only the ranking, not the host reading', async () => {
  let phase = 0;
  let reads = 0;
  const { measureCreateCpu } = diagnostics({
    delay: async () => { phase++; },
    request: async (_m, p, _t, signal) => {
      if (p === '/info') return { OperatingSystem: 'Ubuntu' };
      if (p === '/containers/json') return [{ Id: 'slow', Names: ['/slow'] }];
      if (phase === 0) return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      return counters(100, 1000);
    },
  });
  const cpu = await measureCreateCpu(container, '', { platform: 'linux', cpus: () => (reads++ ? host(8, 90, 10) : host(8, 0, 0)) });
  assert.equal(reads, 2);
  assert.ok(Math.abs(cpu.busyShare - 0.9) < 1e-9);
  assert.equal(cpu.busiest, null);
});
