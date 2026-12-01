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
    // Default state read: the Docker CLI, which says the container does not exist.
    'node:child_process': { execFile: (bin, args, _opts, cb) => {
      assert.equal(bin, 'docker');
      assert.deepEqual(Array.from(args).slice(0, 3), ['inspect', '--type', 'container']);
      cb(Object.assign(new Error('exit 1'), { code: 1 }), '', `Error: No such object: ${container}\n`);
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

const host = (cores, busy, idle) => Array.from({ length: cores }, () => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }));
const linux = { platform: 'linux', env: {}, currentContext: () => null };

test('host busy share comes from one os.cpus() interval', async () => {
  const { hostBusyShare } = diagnostics();
  assert.equal(hostBusyShare(host(8, 0, 0), host(8, 80, 20)), 0.8);
  assert.equal(hostBusyShare(host(8, 0, 0), host(8, 0, 0)), null);
  assert.equal(hostBusyShare(host(8, 10, 10), host(8, 5, 20)), null, 'counter going back');
  assert.equal(hostBusyShare(host(8, 0, 0), host(4, 1, 1)), null, 'core count changed');
});

for (const [label, busy, expectSaturated] of [['90% busy', 90, true], ['exactly 80%', 80, true], ['79.9%', 79.9, false]]) {
  test(`host ${label}: saturation ${expectSaturated}, busiest from one docker stats pass, AGENT_NAME shown`, async () => {
    let reads = 0;
    const { measureCreateCpu, createGatewayFailureMessage } = diagnostics({ delay: async (ms) => { assert.equal(ms, 1000); } });
    const cpu = await measureCreateCpu(container, 'id', {
      ...linux,
      cpus: () => (reads++ ? host(8, busy, 100 - busy) : host(8, 0, 0)),
      runStats: async () => `${container}\t95.0%\nagent_11ebdf0b\t612.4%\nbuild\t80.1%\nidle\t0.00%\n`,
      agentNames: async (names) => { assert.deepEqual(Array.from(names), ['agent_11ebdf0b', 'build']); return new Map([['agent_11ebdf0b', 'Giroso']]); },
    });
    assert.equal(reads, 2);
    assert.ok(Math.abs(cpu.busyShare - busy / 100) < 1e-9);
    assert.deepEqual(structuredClone(cpu.busiest), expectSaturated ? ['Giroso', 'build'] : null);
    assert.equal(createGatewayFailureMessage('timeout', 300_000, false, 'Removed.', cpu).includes('host CPU was saturated'), expectSaturated);
  });
}

test('no CPU reading off Linux, with DOCKER_HOST or DOCKER_CONTEXT, or on a non-default CLI context', async () => {
  const { measureCreateCpu } = diagnostics();
  const cpus = () => assert.fail('the host must not be read');
  assert.equal(await measureCreateCpu(container, '', { ...linux, platform: 'darwin', cpus }), null);
  assert.equal(await measureCreateCpu(container, '', { ...linux, env: { DOCKER_HOST: 'tcp://remote:2376' }, cpus }), null);
  assert.equal(await measureCreateCpu(container, '', { ...linux, env: { DOCKER_CONTEXT: 'remote' }, cpus }), null);
  assert.equal(await measureCreateCpu(container, '', { ...linux, currentContext: () => 'desktop-linux', cpus }), null);
});

test('a stalled or failing docker stats costs only the ranking, never the host reading', async () => {
  for (const runStats of [() => new Promise(() => {}), async () => { throw new Error('daemon down'); }]) {
    let reads = 0;
    const { measureCreateCpu } = diagnostics({ delay: async () => {} });
    const started = Date.now();
    const cpu = await measureCreateCpu(container, '', { ...linux, cpus: () => (reads++ ? host(8, 90, 10) : host(8, 0, 0)), runStats, agentNames: async () => new Map() });
    assert.equal(reads, 2);
    assert.ok(Math.abs(cpu.busyShare - 0.9) < 1e-9);
    assert.equal(cpu.busiest, null);
    assert.ok(Date.now() - started < 7000);
  }
});

test('docker stats rows are ranked without the new container and without idle rows', () => {
  const { rankStats } = diagnostics();
  assert.deepEqual(structuredClone(rankStats(`a\t1.5%\n${container}\t300%\nc\t250.00%\nd\t0.00%\n`, container)),
    [{ name: 'c', percent: 250 }, { name: 'a', percent: 1.5 }]);
  assert.equal(rankStats(`a\t1.5%\nb\t--\n`, container), null, 'an unmeasured row drops the ranking');
});

// ── Checker round 3 (2026-12-01) ──────────────────────────────────────────────────────────────

test('a Docker CLI "no such object" ends the wait at once (same engine as docker run)', async (t) => {
  const result = await runWait(t, { probe: async () => 'starting', until: 0 });
  assert.equal(result.outcome, 'crashed');
});

test('any other failed state read is unknown: the wait goes on and a ready Gateway is kept', async (t) => {
  const result = await runWait(t, {
    probe: async () => Date.now() >= 10_000 ? 'ready' : 'error',
    readState: async () => { throw new Error('Docker inspect failed'); },
    until: 10_000,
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
  // Five files of ours are kept; the foreign dangling entry is never touched.
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('agent_')).length, 5);
  assert.ok(fs.readdirSync(dir).includes('aaa-dangling.log'));
});

// ── Final checker (2026-12-01) ────────────────────────────────────────────────────────────────

test('a known secret whose first part sits beyond 64 KiB on a long line is still masked', () => {
  const { gatewayLogTail } = diagnostics();
  const secret = 'long-line-secret-part-one\nlong-line-secret-part-two';
  const lines = gatewayLogTail([record(0, 'x'.repeat(70 * 1024) + 'long-line-secret-part-one'), record(1, 'long-line-secret-part-two end')].join('\n'), '', [secret]);
  assert.ok(!lines.join('\n').includes('part-two'));
  assert.ok(!lines.join('\n').includes('part-one'));
});

test('8 MiB of short continuation lines stays bounded in time', () => {
  const { gatewayLogTail } = diagnostics();
  const big = record(0, 'start') + '\n' + 'ab\n'.repeat(2.8 * 1024 * 1024);
  const started = performance.now();
  const lines = gatewayLogTail(big, '', ['some-secret-value']);
  const ms = performance.now() - started;
  assert.equal(lines.length, 50);
  assert.ok(ms < 300, `took ${ms} ms`);
});

test('a line lengthened by the pattern masks is cut back to 500 characters', () => {
  const { gatewayLogTail } = diagnostics();
  const lines = gatewayLogTail(record(0, 'token=a '.repeat(80)), '', []);
  assert.ok(lines[0].length <= 500, String(lines[0].length));
});

test('a docker logs failure with only its own error is not saved as gateway output', async (t) => {
  const dataDir = tmpData(t);
  const logs = [];
  const log = diagnostics({ logs, runLogs: async () => {
    throw Object.assign(new Error('Command failed'), { code: 1, stdout: '', stderr: 'Error response from daemon: No such container: x\n' });
  } }).logCreateGatewayFailure;
  assert.equal(await log(container, [], () => '', dataDir), null);
  assert.ok(!fs.existsSync(path.join(dataDir, 'create-failures')));
  assert.match(logs.at(-1), /gateway output could not be saved/);
});

// ── Final checker 2 (2026-12-01) ──────────────────────────────────────────────────────────────

test('no CPU reading when DOCKER_CONFIG points the CLI elsewhere', async () => {
  const { measureCreateCpu } = diagnostics();
  assert.equal(await measureCreateCpu(container, '', { ...linux, env: { DOCKER_CONFIG: '/docker-config' }, cpus: () => assert.fail('no read') }), null);
});

test('a stalled name lookup keeps the saturation reading (names dropped)', async () => {
  let reads = 0;
  const { measureCreateCpu } = diagnostics({ delay: async () => {} });
  const cpu = await measureCreateCpu(container, '', { ...linux, cpus: () => (reads++ ? host(8, 90, 10) : host(8, 0, 0)),
    runStats: async () => 'busy\t500%\n', agentNames: () => new Promise(() => {}) });
  assert.ok(Math.abs(cpu.busyShare - 0.9) < 1e-9);
  assert.equal(cpu.busiest, null);
});

test('a create-failures symlink is never followed; nothing is written through it', async (t) => {
  const dataDir = tmpData(t);
  const target = path.join(dataDir, 'elsewhere');
  fs.mkdirSync(target, { mode: 0o755 });
  fs.writeFileSync(path.join(target, 'unrelated.log'), 'keep');
  fs.symlinkSync(target, path.join(dataDir, 'create-failures'));
  const logs = [];
  const log = diagnostics({ logs, runLogs: async () => ({ stdout: record(0, 'x'), stderr: '' }) }).logCreateGatewayFailure;
  assert.equal(await log(container, [], () => '', dataDir), null);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(target), ['unrelated.log']);
});

test('future-dated files never make pruning delete the file just written', async (t) => {
  const dataDir = tmpData(t);
  const dir = path.join(dataDir, 'create-failures');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `agent_0000000${i}-2099-01-0${i + 1}T00-00-00-000Z.log`), 'x');
  const log = diagnostics({ logs: [], runLogs: async () => ({ stdout: record(0, 'new'), stderr: '' }) }).logCreateGatewayFailure;
  const name = await log(container, [], () => '', dataDir);
  assert.ok(fs.existsSync(path.join(dir, name)));
  assert.equal(fs.readdirSync(dir).length, 5);
});

test('masking 480 provider keys over two near-8 MiB streams stays bounded', () => {
  const keys = Object.fromEntries(Array.from({ length: 480 }, (_, i) => [`k${i}`, `shared-prefix-credential-${String(i).padStart(4, '0')}`]));
  const { gatewayLogTail } = diagnostics({ providerKeys: keys });
  const stream = record(0, 'shared-prefix-cred '.repeat(400_000));
  const started = performance.now();
  gatewayLogTail(stream, stream, []);
  const ms = performance.now() - started;
  assert.ok(ms < 2000, `took ${ms} ms`);
});
