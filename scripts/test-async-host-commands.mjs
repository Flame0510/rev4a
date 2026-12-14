#!/usr/bin/env node
/** PERF-3e: request paths that used to block the server on a child process. Docker, npm and sudo are stubbed. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import npmRelease from '../lib/npm-release.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function load(file, dependencies, globals = {}) {
  const { outputText } = ts.transpileModule(read(file), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Buffer, URL, console, process, setTimeout, clearTimeout, __dirname: '/fixture', ...globals,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename: file });
  return module.exports;
}

const next = { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } };
const auth = { requireAuthJWT: async () => null };

test('no synchronous child process is left in the pages and API routes', () => {
  const visit = (dir) => fs.readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? visit(`${dir}/${entry.name}`) : /\.(?:[jt]sx?)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []);
  const files = [...visit('app'), 'lib/env-edit.ts', 'lib/container-file-write.ts', 'lib/docker-cli.ts'];
  assert.ok(files.length > 100);
  for (const file of files) assert.doesNotMatch(read(file), /\b(?:execSync|execFileSync|spawnSync)\(/, file);
});

// ── lib/docker-cli.ts, with a real process standing in for docker ───────────

const { execFile } = await import('node:child_process');
const dockerCli = (script) => load('lib/docker-cli.ts', {
  child_process: { execFile: (_command, args, options, done) => execFile(process.execPath, ['-e', script, ...args], options, done) },
});

test('docker reads keep text and raw bytes, and name the too-large failure', async () => {
  const echo = dockerCli('process.stdout.write(process.argv[1] === "bytes" ? Buffer.from([0xff, 0, 0xe9]) : "é" + process.argv[1])');
  assert.equal(await echo.dockerRead(['a b; $(x)'], { timeoutMs: 10_000 }), 'éa b; $(x)');
  assert.deepEqual([...await echo.dockerReadBytes(['bytes'], { timeoutMs: 10_000 })], [0xff, 0, 0xe9]);
  const large = dockerCli('process.stdout.write("x".repeat(101))');
  assert.equal((await large.dockerRead([], { timeoutMs: 10_000, maxBuffer: 101 })).length, 101);
  await assert.rejects(large.dockerRead([], { timeoutMs: 10_000, maxBuffer: 100 }), (e) => large.isOutputTooLarge(e));
  const failed = dockerCli('process.exit(3)');
  await assert.rejects(failed.dockerRead([], { timeoutMs: 10_000 }), (e) => e.code === 3 && !failed.isOutputTooLarge(e));
  const missing = dockerCli('process.stderr.write("Error: No such object: x\\n"); process.exit(1)');
  await assert.rejects(missing.dockerRead([], { timeoutMs: 10_000 }), (e) => e.code === 1 && /No such object/.test(e.stderr), 'stderr stays on the error');
});

test('a client that answers the deadline with exit 0 is still a failure', async () => {
  const slow = dockerCli('process.on("SIGTERM", () => process.exit(0)); process.stdout.write("half"); setTimeout(() => {}, 20000)');
  await assert.rejects(slow.dockerRead([], { timeoutMs: 700 }), (e) => e.killed === true);
});

// ── /api/update-check ───────────────────────────────────────────────────────

function updateCheck({ installed = '1.0.0', tarballs = async () => 'ready' } = {}) {
  const state = { now: 1_000_000, installed, calls: [], answer: (done) => done(null, '1.1.0\n') };
  class FakeDate extends Date { static now() { return state.now; } }
  const route = load('app/api/update-check/route.ts', {
    'next/server': next,
    child_process: {
      execFile(command, args, options, done) { state.calls.push([command, ...args]); state.options = options; state.answer(done); },
      spawn: () => assert.fail('Unexpected update'),
    },
    crypto: {}, path,
    fs: { readFileSync: () => JSON.stringify({ name: 'rev4a', version: state.installed }) },
    '@/lib/rev4a-auth': auth, '@/lib/rev4a-paths': { REV4A_DATA: '/fixture' }, '@/lib/update-state': {},
    '@/lib/npm-release': { ...npmRelease, checkTarball: tarballs },
  }, { Date: FakeDate });
  return { state, get: async (query = '?check=1') => (await route.GET({ url: `http://fixture.test/api/update-check${query}` })).body };
}
const fail = (done) => done(new Error('npm error network'), '');
const MIN = 60_000;

test('the registry is asked with argv and a deadline, once for requests that arrive together', async () => {
  const { state, get } = updateCheck();
  let finish;
  state.answer = (done) => { finish = () => done(null, '1.1.0\n'); };
  const pending = [get(), get()];
  await new Promise(setImmediate);
  finish();
  for (const body of await Promise.all(pending)) {
    assert.equal(body.latest, '1.1.0');
    assert.equal(body.updateAvailable, true);
  }
  assert.deepEqual(state.calls, [['npm', 'view', 'rev4a', 'version', '--registry', npmRelease.REGISTRY]]);
  assert.equal(state.options.timeout, 10_000);
  await get();
  assert.equal(state.calls.length, 1, 'a fresh answer is cached');
  assert.equal((await get('')).latest, null, 'without check=1 nothing is read');
});

test('failures wait 1, 2, 4, 8, then 15 minutes; a success starts over', async () => {
  const { state, get } = updateCheck();
  state.answer = fail;
  let calls = 0;
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    assert.equal((await get()).latest, null);
    assert.equal(state.calls.length, ++calls);
    state.now += minutes * MIN - 1;
    await get();
    assert.equal(state.calls.length, calls, `no new try before ${minutes} min`);
    state.now += 1;
  }
  state.answer = (done) => done(null, '1.1.0');
  assert.equal((await get()).latest, '1.1.0');
  state.now += 15 * MIN;
  state.answer = fail;
  calls = state.calls.length;
  await get();
  state.now += MIN;
  await get();
  assert.equal(state.calls.length, calls + 2, 'the wait is back to 1 minute after a success');
});

test('while npm fails the last known version is served, and a stale "publishing" answer does not hide it', async () => {
  const { state, get } = updateCheck({ tarballs: async () => 'missing' });
  assert.equal((await get()).publishing, true);
  state.now += MIN;
  state.answer = fail;
  for (let i = 0; i < 2; i++) {
    const body = await get();
    assert.equal(body.latest, '1.1.0');
    assert.equal(body.publishing, false);
    assert.equal(body.updateAvailable, true);
  }
  assert.equal(state.calls.length, 2);
  state.installed = '1.1.0';
  assert.equal((await get()).updateAvailable, false, 'compared with the version installed now');
});

test('an empty answer from npm is a failure, not a version', async () => {
  const { state, get } = updateCheck();
  state.answer = (done) => done(null, '\n');
  assert.equal((await get()).latest, null);
  await get();
  assert.equal(state.calls.length, 1);
});

// ── Skills ──────────────────────────────────────────────────────────────────

const promoteClaims = load('lib/skill-promote-claims.ts', {});

function skills(file, { exec = async () => '', inspect = async () => 'id' } = {}) {
  const calls = [];
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'perf3e-'));
  const route = load(file, {
    'next/server': next, fs, path,
    '@/lib/rev4a-auth': auth,
    '@/lib/rev4a-paths': { SHARED_SKILLS_DIR: shared },
    '@/lib/rev4a-skills': { isRev4aOwnedSkill: () => false },
    '@/lib/skill-files': { CONTAINER_NAME_RE: /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, containerSkillWriteArgv: () => [] },
    '@/lib/agent-names': { describeAgent: (name) => name },
    '@/lib/skill-promote-claims': promoteClaims,
    '@/lib/docker-cli': { dockerRead: async (args) => { calls.push(args[0]); return inspect(); } },
    '@/lib/docker-exec': {
      dockerExec: async (container, argv, options) => {
        assert.equal(options.rejectOnHostTimeout, true);
        calls.push(argv.join(' '));
        return exec(argv);
      },
    },
  });
  fs.rmSync(shared, { recursive: true });
  return { route, calls, shared };
}

test('skill delete checks the container, then the folder, and only then removes it', async () => {
  const file = 'app/api/skills/delete/route.js';
  const dir = '/root/.openclaw/workspace/skills/demo';
  const remove = (route, body = {}) => route.DELETE({ json: async () => ({ skillName: 'demo', containerName: 'agent_x', ...body }) });
  const ok = skills(file);
  assert.equal((await remove(ok.route)).body.deleted, true);
  assert.deepEqual(ok.calls, ['inspect', `test -d ${dir}`, `rm -rf ${dir}`]);

  const gone = skills(file, { inspect: async () => { throw new Error('no such container'); } });
  assert.equal((await remove(gone.route)).status, 404);
  assert.deepEqual(gone.calls, ['inspect']);

  const missing = skills(file, { exec: async () => { throw new Error('exit 1'); } });
  assert.equal((await remove(missing.route)).status, 404);
  assert.deepEqual(missing.calls, ['inspect', `test -d ${dir}`]);

  const stuck = skills(file, { exec: async (argv) => { if (argv[0] === 'rm') throw new Error('timed out'); return ''; } });
  assert.equal((await remove(stuck.route)).status, 500);

  const bad = skills(file);
  for (const body of [{ skillName: '../x' }, { containerName: '--help' }]) assert.equal((await remove(bad.route, body)).status, 400);
  assert.deepEqual(bad.calls, []);
});

test('a container skill is read asynchronously; a failed read is 404', async () => {
  const request = { url: `http://fixture.test/api/skills/save?containerName=agent_x&path=${encodeURIComponent('/a b/SKILL.md')}` };
  const ok = skills('app/api/skills/save/route.js', { exec: async () => '# Demo\n' });
  assert.equal((await ok.route.GET(request)).body.content, '# Demo\n');
  assert.deepEqual(ok.calls, ['cat /a b/SKILL.md']);
  const failed = skills('app/api/skills/save/route.js', { exec: async () => { throw new Error('exit 1'); } });
  assert.equal((await failed.route.GET(request)).status, 404);
});

test('a delete holds its claim: a promotion cannot start between its checks and its rm', async () => {
  let resume;
  const paused = new Promise((resolve) => { resume = resolve; });
  const del = skills('app/api/skills/delete/route.js', { exec: async (argv) => { if (argv[0] === 'test') await paused; return ''; } });
  const pending = del.route.DELETE({ json: async () => ({ skillName: 'held', containerName: 'agent_x' }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(promoteClaims.claimSkillPromotion('held'), null, 'the promotion is refused while the delete runs');
  assert.match(promoteClaims.skillPromotionBusy('held'), /being deleted/);
  resume();
  assert.equal((await pending).body.deleted, true);
  const release = promoteClaims.claimSkillPromotion('held');
  assert.ok(release, 'released when the delete ends');
  release();
});

test('nested names conflict both ways: a parent delete waits for a nested promotion', async () => {
  const release = promoteClaims.claimSkillPromotion('team/tool');
  try {
    for (const skillName of ['team', 'team/tool', 'team/tool/x']) {
      const res = await skills('app/api/skills/delete/route.js').route.DELETE({ json: async () => ({ skillName }) });
      assert.equal(res.status, 409, skillName);
    }
    const sibling = await skills('app/api/skills/delete/route.js').route.DELETE({ json: async () => ({ skillName: 'team/other', containerName: 'agent_x' }) });
    assert.equal(sibling.body.deleted, true, 'a sibling is free');
    assert.equal(promoteClaims.skillPromotionBusy('tea'), null, 'no prefix match without a slash');
    assert.equal(promoteClaims.skillPromotionBusy('team-x'), null);
  } finally { release(); }
});

test('a skill name that is not a string is refused before any claim', async () => {
  const del = skills('app/api/skills/delete/route.js');
  const res = await del.route.DELETE({ json: async () => ({ skillName: ['demo'], containerName: 'agent_x' }) });
  assert.equal(res.status, 400);
  assert.equal(promoteClaims.skillPromotionBusy('demo'), null, 'no claim left behind');
});

test('a shared save through a symlinked folder that does not exist yet still meets the claim', async () => {
  const save = skills('app/api/skills/save/route.js');
  fs.mkdirSync(path.join(save.shared, 'real'), { recursive: true });
  fs.symlinkSync(path.join(save.shared, 'real'), path.join(save.shared, 'alias'));
  const release = promoteClaims.claimSkillPromotion('real/child');
  try {
    const res = await save.route.POST({ json: async () => ({ skillPath: path.join(save.shared, 'alias', 'child', 'SKILL.md'), content: '# x\n' }) });
    assert.equal(res.status, 409);
    assert.equal(fs.existsSync(path.join(save.shared, 'real', 'child')), false, 'nothing was written');
  } finally { release(); fs.rmSync(save.shared, { recursive: true, force: true }); }
});

test('while a skill is promoted, deleting it (agent or shared copy) or saving its shared copy answers 409', async () => {
  const release = promoteClaims.claimSkillPromotion('demo');
  assert.ok(release);
  try {
    const del = skills('app/api/skills/delete/route.js');
    for (const body of [{ skillName: 'demo', containerName: 'agent_x' }, { skillName: 'demo' }]) {
      const res = await del.route.DELETE({ json: async () => body });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /being promoted/);
    }
    assert.deepEqual(del.calls, [], 'nothing reaches Docker');
    const save = skills('app/api/skills/save/route.js');
    const res = await save.route.POST({ json: async () => ({ skillPath: path.join(save.shared, 'demo', 'SKILL.md'), content: '# x\n' }) });
    assert.equal(res.status, 409);
    const other = await skills('app/api/skills/delete/route.js').route.DELETE({ json: async () => ({ skillName: 'other', containerName: 'agent_x' }) });
    assert.equal(other.body.deleted, true, 'another skill is not held');
  } finally { release(); }
  const after = await skills('app/api/skills/delete/route.js').route.DELETE({ json: async () => ({ skillName: 'demo', containerName: 'agent_x' }) });
  assert.equal(after.body.deleted, true, 'released with the promotion');
});

// ── The create page ─────────────────────────────────────────────────────────

function createPage({ dockerRead, images = async () => [] }) {
  const inspected = [];
  const jsx = (type, props) => ({ type, props });
  const page = load('app/agents/create/page.tsx', {
    'react/jsx-runtime': { jsx, jsxs: jsx }, fs: { readdirSync: () => [] }, path,
    '@/lib/rev4a-paths': { templatesDir: () => '/fixture' },
    '@/lib/agent-ports': { REV4A_PORT: 3740 },
    '@/lib/agent-ports-server': { getUsedHostPorts: async () => new Set([4500]), PortAllocationPausedError: class extends Error {} },
    '@/lib/model-catalogue': { loadOfferedModels: () => [] },
    '@/lib/agent-defaults': { readAgentDefaults: () => ({ memoryLimitMb: 4096 }) },
    '@/lib/agent-images': { listLocalAgentImages: images, newestLocalSupportedVersion: () => '2026.12.3' },
    '@/lib/agent-names': { getAgentDisplayNames: async (names, options) => {
      inspected.push(names.filter(Boolean));
      assert.equal(options.fresh, true);
      return new Map([['agent_a', 'Alpha'], ['agent_b', 'Beta']]);
    } },
    '@/lib/docker-cli': { dockerRead },
    '../../components/ui': {}, './PageClient': { default: 'Form' },
  }, { setTimeout: (fn, ms) => { assert.equal(ms, 5000); return setTimeout(fn, 30); } });
  return { inspected, render: async () => (await page.default()).props };
}

test('the create page asks Docker once for the list and once for all names', async () => {
  const commands = [];
  const { render, inspected } = createPage({ dockerRead: async (args) => { commands.push(args); return 'agent_a\nagent_b\n'; } });
  const props = await render();
  assert.deepEqual(Array.from(props.usedNames), ['Alpha', 'Beta']);
  assert.equal(commands.length, 1);
  assert.equal(inspected.length, 1);
  assert.equal(props.openclawVersion, '2026.12.3');
});

test('the create page opens without names when Docker fails or does not answer', async () => {
  for (const dockerRead of [async () => { throw new Error('down'); }, () => new Promise(() => {})]) {
    const props = await createPage({ dockerRead, images: dockerRead }).render();
    assert.deepEqual(Array.from(props.usedNames), []);
    assert.equal(props.openclawVersion, null);
    assert.deepEqual(Array.from(props.usedPorts), [4500, 3740]);
  }
});
