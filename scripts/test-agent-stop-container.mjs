#!/usr/bin/env node
// BUG-80: a `docker stop` that outlives its CLI timeout can still finish. The kill fallback then
// finds the container already stopped ("is not running"): that is a successful stop, not an
// error that aborts the pre-update cold backup or a rollback.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const file = new URL('../lib/agent-images.ts', import.meta.url);
const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
});
const warnings = [];
const images = {};
vm.runInNewContext(outputText, {
  exports: images, module: { exports: images }, process, setTimeout, clearTimeout, Buffer,
  console: { warn: (...a) => warnings.push(a.join(' ')), log() {}, error() {} },
  // Only stopContainer runs here, with an injected runner: other dependencies are never called.
  require: (id) => (id.startsWith('node:') || ['child_process', 'fs', 'path', 'os', 'util'].includes(id) ? require(id) : new Proxy({}, { get: () => () => { throw new Error(`unexpected call into ${id}`); } })),
}, { filename: file.pathname });

function runner(script) {
  const calls = [];
  const run = async (args, opts) => {
    calls.push(`${args[0]}:${opts.timeoutMs}`);
    const step = script[args[0]];
    if (step instanceof Error) throw step;
  };
  return { run, calls };
}

test('a stop that answers in time is a graceful stop', async () => {
  const { run, calls } = runner({});
  assert.equal((await images.stopContainer('agent_x', run)).killed, false);
  assert.deepEqual(calls, ['stop:45000']);
});

test('a stop that times out falls back to kill', async () => {
  const { run, calls } = runner({ stop: new Error('docker stop timed out') });
  assert.equal((await images.stopContainer('agent_x', run)).killed, true);
  assert.deepEqual(calls, ['stop:45000', 'kill:15000']);
});

test('BUG-80: the kill finding the container already stopped counts as stopped', async () => {
  warnings.length = 0;
  const { run } = runner({
    stop: new Error('docker stop timed out'),
    kill: new Error('Error response from daemon: cannot kill container: agent_11ebdf0b: container cf08e7213f5a is not running'),
  });
  assert.equal((await images.stopContainer('agent_x', run)).killed, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /agent_x outlived its timeout; the container is already stopped/);
});

test('any other kill failure still rejects', async () => {
  for (const message of [
    'Error response from daemon: No such container: agent_x',
    'docker kill timed out',
    'permission denied',
    // An authorization plugin or a daemon diagnostic that happens to say "is not running".
    'Error response from daemon: authorization denied by plugin authz: policy service is not running',
    'Error response from daemon: No such container: agent_x (cannot kill container: the policy service is not running)',
  ]) {
    const kill = new Error(message);
    const { run } = runner({ stop: new Error('docker stop timed out'), kill });
    await assert.rejects(images.stopContainer('agent_x', run), (e) => e === kill);
  }
});

test('a timed-out kill can be confirmed stopped with a 10 s inspect', async () => {
  warnings.length = 0;
  const { run } = runner({ stop: new Error('docker stop timed out'), kill: new Error('docker kill timed out') });
  const result = await images.stopContainer('agent_x', run, async (name, timeoutMs) => {
    assert.equal(name, 'agent_x');
    assert.equal(timeoutMs, 10_000);
    return { State: { Running: false } };
  });
  assert.equal(result.killed, false);
  assert.equal(warnings.length, 1);
});

test('a container that is restarting does not confirm a timed-out Kill', async () => {
  const kill = new Error('docker kill timed out');
  const { run } = runner({ stop: new Error('docker stop timed out'), kill });
  await assert.rejects(images.stopContainer('agent_x', run, async () => ({
    State: { Running: false, Restarting: true },
  })), error => error === kill);
});

test('the cold backup and the rollback stop through the shared fallback', () => {
  for (const [path, target] of [['lib/cold-backup.ts', 'containerId'], ['lib/agent-update.ts', 'container.Id']]) {
    const source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.ok(source.includes(`await stopAgentContainer(agentId, ${target})`), path);
    assert.doesNotMatch(source, /\['kill', name\]/, path);
  }
});

test('older engines capitalise the reply and are still recognised', () => {
  assert.equal(images.isKillOfStoppedContainer('Error response from daemon: Cannot kill container agent_x: Container 0123abcd is not running'), true);
});

test('the manual Stop route uses the shared matcher for the same reply', () => {
  const pattern = (source) => source.match(/\/cannot kill container[^\n]*?is not running\/i/)?.[0];
  const images = fs.readFileSync(new URL('../lib/agent-images.ts', import.meta.url), 'utf8');
  const route = fs.readFileSync(new URL('../app/api/agents/[id]/lifecycle/route.ts', import.meta.url), 'utf8');
  const power = fs.readFileSync(new URL('../lib/agent-power.ts', import.meta.url), 'utf8');
  const lifecycleMock = fs.readFileSync(new URL('./test-cold-backup-lifecycle.mjs', import.meta.url), 'utf8');
  assert.ok(pattern(images));
  assert.match(route, /await stopAgentContainer\(id, containerId\)/);
  assert.match(power, /return stopContainer\(containerId,/);
  assert.equal(pattern(lifecycleMock), pattern(images), 'the cold backup lifecycle mock keeps the real pattern');
});

test('lifecycle queues agent defaults from the non-Stop branch using name and AGENT_ID', () => {
  const route = fs.readFileSync(new URL('../app/api/agents/[id]/lifecycle/route.ts', import.meta.url), 'utf8');
  const hook = route.slice(route.indexOf('const afterPower ='), route.indexOf('if (action === \'stop\') await stopAgentContainer'));
  assert.match(hook, /if \(action !== 'stop'\) \{[^]*?void import\('@\/lib\/openclaw-defaults'\)[^]*?ensureOpenClawDefaultsWhenReady\(containerName, id\)/);
});
