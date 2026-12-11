#!/usr/bin/env node
/** Tests for the async cron commands, with Docker exec stubbed out. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as agentNames from '../lib/agent-names.ts';
import * as cronIds from '../lib/cron-ids.ts';
import * as gatewayCli from '../lib/gateway-cli.ts';

const source = readFileSync(new URL('../lib/openclaw-cron.ts', import.meta.url), 'utf8');
function compile(source, filename) {
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.compileFunction(code, ['require', 'exports', 'console'], { filename });
}

const evaluateCron = compile(source, 'lib/openclaw-cron.ts');
const writeRoutePath = '../app/api/crons/[id]/route.ts';
const evaluateWriteRoute = compile(readFileSync(new URL(writeRoutePath, import.meta.url), 'utf8'), writeRoutePath);

function load(evaluate, dependencies, logger = console) {
  const exports = {};
  evaluate((id) => {
    assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`);
    return dependencies[id];
  }, exports, logger);
  return exports;
}

function loadCron(exec) {
  const dockerExec = mock.fn(exec);
  const warn = mock.fn();
  const cron = load(evaluateCron, {
    '@/lib/docker-exec': { dockerExec },
    '@/lib/agent-containers': {},
    '@/lib/agent-read-cache': {},
    '@/lib/agent-names': agentNames,
    '@/lib/cron-ids': cronIds,
    '@/lib/gateway-cli': gatewayCli,
  }, { warn });
  return { ...cron, warn, calls: () => dockerExec.mock.calls.map((call) => call.arguments) };
}

const container = 'openclaw-atlas';
const job = 'cron-job-1';
const emptyHistory = { ok: true, entries: [] };
const historyError = { ok: false, entries: [], error: 'Cannot connect to container gateway for runs' };
const toggleError = { ok: false, error: `Failed to toggle cron in ${container}` };
const removeError = { ok: false, error: `Failed to remove cron job in ${container}` };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function command(args, { port = 3000, timeoutMs = 10_000, containerName = container } = {}) {
  return [
    containerName,
    gatewayCli.gatewayCliArgv(['cron', ...args], { port: null }),
    { env: { OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${port}` }, timeoutMs, rejectOnHostTimeout: true },
  ];
}

function historyCommand(port = 3000, limit = 20) {
  return command(['runs', '--id', job, '--limit', String(limit)], { port, timeoutMs: 15_000 });
}

test('cron commands contain no synchronous child process calls', () => {
  assert.doesNotMatch(source, /execFileSync|execSync/);
});

test('history waits for port 3000 to fail before trying port 18789', async () => {
  const firstPort = Promise.withResolvers();
  const entries = [{ jobId: job, status: 'ok' }];
  const { getCronRuns, calls } = loadCron(async (_container, _argv, { env }) =>
    env.OPENCLAW_GATEWAY_URL.endsWith(':3000') ? firstPort.promise : JSON.stringify({ entries }),
  );
  const read = getCronRuns(container, job, 30);
  await flush();
  assert.deepEqual(calls(), [historyCommand(3000, 30)]);
  firstPort.reject(new Error('gateway unavailable'));
  assert.deepEqual(await read, { ok: true, entries });
  assert.deepEqual(calls(), [historyCommand(3000, 30), historyCommand(18789, 30)]);
});

test('a host timeout falls back for history and warns once if both ports time out', async () => {
  let fallbackWorks = true;
  const { getCronRuns, calls, warn } = loadCron(async (_container, _argv, { env }) => {
    if (env.OPENCLAW_GATEWAY_URL.endsWith(':3000')) throw new Error(`docker exec ${container}: timed out — first port`);
    if (!fallbackWorks) throw new Error(`docker exec ${container}: timed out — fallback port`);
    return '{"entries":[]}';
  });
  const expectedCalls = [historyCommand(), historyCommand(18789)];
  assert.deepEqual(await getCronRuns(container, job), emptyHistory);
  assert.deepEqual(calls(), expectedCalls);
  assert.equal(warn.mock.callCount(), 0);

  fallbackWorks = false;
  assert.deepEqual(await getCronRuns(container, job), historyError);
  assert.deepEqual(calls(), [...expectedCalls, ...expectedCalls]);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    [`[cron] ${container}: history failed (3000: timed out; 18789: timed out)`],
  ]);
});

for (const output of ['bad JSON', '[]', '{"entries":{}}']) {
  test(`history falls back after ${output} and accepts an empty entries array`, async () => {
    const { getCronRuns, calls } = loadCron(async (_container, _argv, { env }) =>
      env.OPENCLAW_GATEWAY_URL.endsWith(':3000') ? output : ' {"entries":[]} ',
    );
    assert.deepEqual(await getCronRuns(container, job), emptyHistory);
    assert.deepEqual(calls(), [historyCommand(), historyCommand(18789)]);
  });
}

test('identical pending history reads share one exec and the next read is fresh', async () => {
  const firstOutput = Promise.withResolvers();
  let output = firstOutput.promise;
  const { getCronRuns, calls } = loadCron(async () => output);
  const first = getCronRuns(container, job);
  const second = getCronRuns(container, job, 20);
  await flush();
  assert.deepEqual(calls(), [historyCommand()]);
  firstOutput.resolve('{"entries":[]}');
  assert.deepEqual(await Promise.all([first, second]), [emptyHistory, emptyHistory]);
  assert.equal(calls().length, 1);

  const entries = [{ jobId: job }];
  output = JSON.stringify({ entries });
  assert.deepEqual(await getCronRuns(container, job), { ok: true, entries });
  assert.deepEqual(calls(), [historyCommand(), historyCommand()]);
});

test('history shares failures only while pending and keeps its gateway error text', async () => {
  let reachable = false;
  const { getCronRuns, calls } = loadCron(async () => {
    if (!reachable) throw new Error('gateway unavailable');
    return '{"entries":[]}';
  });
  assert.deepEqual(await Promise.all([getCronRuns(container, job), getCronRuns(container, job)]), [historyError, historyError]);
  assert.deepEqual(calls(), [historyCommand(), historyCommand(18789)]);
  reachable = true;
  assert.deepEqual(await getCronRuns(container, job), emptyHistory);
  assert.deepEqual(calls(), [historyCommand(), historyCommand(18789), historyCommand()]);
});

test('history reads with different limits, jobs, or containers each exec', async () => {
  const output = Promise.withResolvers();
  const { getCronRuns, calls } = loadCron(async () => output.promise);
  const reads = [
    getCronRuns(container, job),
    getCronRuns(container, job, 10),
    getCronRuns(container, 'other-job'),
    getCronRuns('other-container', job),
  ];
  await flush();
  assert.deepEqual(calls(), [
    historyCommand(),
    historyCommand(3000, 10),
    command(['runs', '--id', 'other-job', '--limit', '20'], { timeoutMs: 15_000 }),
    command(['runs', '--id', job, '--limit', '20'], { timeoutMs: 15_000, containerName: 'other-container' }),
  ]);
  output.resolve('{"entries":[]}');
  assert.deepEqual(await Promise.all(reads), Array(4).fill(emptyHistory));
});

for (const firstFails of [false, true]) {
  test(`a queued toggle starts after the previous toggle ${firstFails ? 'fails' : 'succeeds'}`, async () => {
    const firstPort = Promise.withResolvers();
    const fallbackPort = Promise.withResolvers();
    const { patchCronJob, calls } = loadCron(async (_container, argv, { env }) => {
      if (argv[5] === 'disable') return '';
      return env.OPENCLAW_GATEWAY_URL.endsWith(':3000') ? firstPort.promise : fallbackPort.promise;
    });
    const first = patchCronJob(job, { containerName: container, enabled: true });
    const second = patchCronJob(job, { containerName: container, enabled: false });
    const expectedCalls = [command(['enable', job])];
    await flush();
    assert.deepEqual(calls(), expectedCalls);
    if (firstFails) {
      firstPort.reject(new Error('first port unavailable'));
      expectedCalls.push(command(['enable', job], { port: 18789 }));
      await flush();
      assert.deepEqual(calls(), expectedCalls);
      fallbackPort.reject(new Error('fallback port unavailable'));
      assert.deepEqual(await first, toggleError);
    } else {
      firstPort.resolve('');
      assert.deepEqual(await first, { ok: true, job: { id: job, enabled: true } });
    }
    assert.deepEqual(await second, { ok: true, job: { id: job, enabled: false } });
    assert.deepEqual(calls(), [...expectedCalls, command(['disable', job])]);
  });
}

test('a remove queues behind same-job toggles while other jobs and containers can write', async () => {
  const enable = Promise.withResolvers();
  const disable = Promise.withResolvers();
  const { patchCronJob, removeCronJob, calls } = loadCron(async (containerName, argv) => {
    if (containerName !== container || argv[6] !== job) return '';
    if (argv[5] === 'enable') return enable.promise;
    if (argv[5] === 'disable') return disable.promise;
    return '';
  });
  const first = patchCronJob(job, { containerName: container, enabled: true });
  const second = patchCronJob(job, { containerName: container, enabled: false });
  const otherJob = removeCronJob('other-job', container);
  const otherContainer = removeCronJob(job, 'other-container');
  const expectedCalls = [
    command(['enable', job]),
    command(['remove', 'other-job']),
    command(['remove', job], { containerName: 'other-container' }),
  ];
  await flush();
  assert.deepEqual(calls(), expectedCalls);
  assert.deepEqual(await Promise.all([otherJob, otherContainer]), [{ ok: true }, { ok: true }]);

  enable.resolve('');
  await first;
  const remove = removeCronJob(job, container);
  expectedCalls.push(command(['disable', job]));
  await flush();
  assert.deepEqual(calls(), expectedCalls);
  disable.resolve('');
  await second;
  assert.deepEqual(await remove, { ok: true });
  assert.deepEqual(calls(), [...expectedCalls, command(['remove', job])]);
});

test('remove falls back in order and keeps its error text on failure', async () => {
  let fallbackWorks = true;
  const { removeCronJob, calls } = loadCron(async (_container, _argv, { env }) => {
    if (env.OPENCLAW_GATEWAY_URL.endsWith(':3000') || !fallbackWorks) throw new Error('gateway unavailable');
    return '';
  });
  const expectedCalls = [command(['remove', job]), command(['remove', job], { port: 18789 })];
  assert.deepEqual(await removeCronJob(job, container), { ok: true });
  assert.deepEqual(calls(), expectedCalls);
  fallbackWorks = false;
  assert.deepEqual(await removeCronJob(job, container), removeError);
  assert.deepEqual(calls(), [...expectedCalls, ...expectedCalls]);
});

for (const [method, operation, action, failure] of [
  ['PATCH', 'toggle', 'enable', toggleError],
  ['DELETE', 'remove', 'remove', removeError],
]) {
  test(`${method} returns 502 and preserves the list cache when both ports hit the host deadline`, async () => {
    const cron = loadCron(async (_container, _argv, { env }) => {
      const detail = env.OPENCLAW_GATEWAY_URL.endsWith(':3000') ? 'first port' : 'fallback port\nCLI stderr';
      throw new Error(`docker exec ${container}: timed out — ${detail}`);
    });
    const invalidatePrefix = mock.fn();
    const route = load(evaluateWriteRoute, {
      'next/server': { NextResponse: Response },
      '@/lib/openclaw-cron': cron,
      '@/lib/agent-containers': {
        isValidAgentContainer: () => true,
        listAgentContainers: async () => [{ container }],
      },
      '@/lib/agent-read-cache': { invalidatePrefix },
      '@/lib/cron-ids': cronIds,
      '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    });
    const request = new Request(`http://localhost/api/crons/${job}?containerName=${container}`, {
      method,
      body: method === 'PATCH' ? JSON.stringify({ containerName: container, enabled: true }) : undefined,
    });
    const response = await route[method](request, { params: Promise.resolve({ id: job }) });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: failure.error });
    assert.deepEqual(cron.calls(), [command([action, job]), command([action, job], { port: 18789 })]);
    assert.equal(invalidatePrefix.mock.callCount(), 0);
    assert.deepEqual(cron.warn.mock.calls.map((call) => call.arguments), [
      [`[cron] ${container}: ${operation} failed (3000: timed out; 18789: timed out)`],
    ]);
  });
}

test('the failure warning names a category per port and never the CLI output', async () => {
  const secret = 'fixture-secret-42'; // secret-ok
  const { getCronRuns, patchCronJob, warn } = loadCron(async (_container, argv, { env }) => {
    if (env.OPENCLAW_GATEWAY_URL.endsWith(':3000')) {
      if (argv.includes('runs')) return secret; // not JSON: JSON.parse would quote it
      throw new Error(`docker exec ${container}: exit 1 — ${secret} ${'x'.repeat(131072)}`);
    }
    if (argv.includes('runs')) return '{}';
    throw new Error(`docker exec ${container}: timed out — ${secret}`);
  });
  assert.deepEqual(await getCronRuns(container, job), historyError);
  assert.equal((await patchCronJob(job, { containerName: container, enabled: true })).ok, false);
  const lines = warn.mock.calls.map((call) => call.arguments.join(' '));
  assert.deepEqual(lines, [
    `[cron] ${container}: history failed (3000: invalid answer; 18789: invalid answer)`,
    `[cron] ${container}: toggle failed (3000: exit 1; 18789: timed out)`,
  ]);
  assert.ok(lines.every((line) => !line.includes(secret) && line.length < 200));
});

test('invalid input keeps its result shapes and starts no commands', async () => {
  const { getCronRuns, patchCronJob, removeCronJob, calls } = loadCron(async () => '');
  const invalidId = { ok: false, error: 'Invalid job id', badRequest: true };
  const invalidContainer = { ok: false, error: 'A valid containerName is required', badRequest: true };
  assert.deepEqual(await getCronRuns(container, '--invalid'), { ok: false, entries: [], error: 'Invalid job id' });
  assert.deepEqual(await patchCronJob('--invalid', { containerName: container, enabled: true }), invalidId);
  assert.deepEqual(await patchCronJob(job, { containerName: '--invalid', enabled: true }), invalidContainer);
  assert.deepEqual(await patchCronJob(job, { containerName: container }), { ok: false, error: 'Only the enabled field can be patched' });
  assert.deepEqual(await removeCronJob('--invalid', container), invalidId);
  assert.deepEqual(await removeCronJob(job), invalidContainer);
  assert.deepEqual(calls(), []);
});
