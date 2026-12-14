#!/usr/bin/env node
/** FIX-133: evaluate isolated declarations with mocked processes; never run the CLI. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../bin/rev4a.js', import.meta.url), 'utf8');
const ast = ts.createSourceFile('rev4a.js', source, ts.ScriptTarget.Latest, true);
function declaration(name) {
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name.text === name);
  assert.ok(node, name);
  return node.getText(ast);
}
let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok   ${name}`); }

const imageList = ['image', 'ls', 'local/agent', '--format', '{{.Tag}}'];
const dockerfile = '/mock/space path/$(fixture)/Dockerfile';

function runImageCheck({ listing = '', registry, pin = null, failTag, failPull = false } = {}) {
  const calls = [];
  const logs = [];
  const context = vm.createContext({
    AGENT_VERSIONS: {
      supported: [{ version: '2026.9.9' }, { version: '2026.9.3' }, { version: '2026.8.1' }],
      retired: [{ version: '2026.7.1' }],
      localRepository: 'local/agent', registryRepository: 'registry/agent',
    },
    IMAGE_REVISION: {
      pinnedRevision: () => pin,
      registryTag: () => pin ? `2026.9.9-${pin}` : '2026.9.9',
      revisionRef: () => `local/agent:2026.9.9-rev.${pin}`,
    },
    process: { env: { REV4A_AGENT_IMAGE_REGISTRY: registry } },
    hasCmd: () => true, log: (...args) => logs.push(args), DOCKERFILE: dockerfile, join: path.join,
    existsSync: () => true, readFileSync: () => 'ARG OPENCLAW_VERSION=2026.9.9\n',
    execFileSync: (command, args, options) => {
      calls.push({ command, args: [...args], options });
      if (args[0] === 'image') {
        if (listing instanceof Error) throw listing;
        return Buffer.from(listing);
      }
      if (args[0] === 'pull' && failPull) throw new Error('fixture pull failed');
      if (args[0] === 'tag' && args[2] === failTag) throw new Error('fixture tag failed');
    },
  });
  vm.runInContext(`${declaration('ensureAgentImage')}\nensureAgentImage();`, context);
  assert.ok(calls.every((call) => call.command === 'docker' && !call.options.shell));
  assert.equal(calls[0].options.stdio, 'pipe');
  assert.equal(calls[0].options.timeout, 10_000);
  return { calls, argv: calls.map((call) => call.args), logs };
}

test('image listing, pull, tags and untag use literal argv on a fresh install', () => {
  const customRegistry = 'registry.example/space path/$(touch fixture);echo "$VALUE"';
  for (const [registry, pin] of [[customRegistry, null], [undefined, 'abc1234']]) {
    const { calls, argv, logs } = runImageCheck({ registry, pin });
    const remote = pin ? 'registry/agent:2026.9.9-abc1234' : `${customRegistry}:2026.9.9`;
    assert.deepEqual(argv, [imageList, ['pull', remote],
      ...(pin ? [['tag', remote, 'local/agent:2026.9.9-rev.abc1234']] : []),
      ['tag', remote, 'local/agent:2026.9.9'], ['rmi', remote]]);
    assert.equal(calls[1].options.stdio, 'inherit');
    assert.equal(calls[1].options.timeout, 1_800_000);
    assert.equal(calls.at(-1).options.stdio, 'pipe');
    assert.ok(logs.some((line) => line[1].includes('pulled and tagged')));
  }
});

test('the newest supported image is already local', () => {
  const { argv, logs } = runImageCheck({ listing: '2026.9.3\n 2026.9.9 \r\n' });
  assert.deepEqual(argv, [imageList]);
  assert.deepEqual(logs, [['IMAGE', 'Agent base image local/agent:2026.9.9 already exists']]);
});

test('older supported images skip pulling and name the newest local version', () => {
  const { argv, logs } = runImageCheck({ listing: '2026.8.1\n\n2026.9.9-abc123\n2026.9.3\n' });
  assert.deepEqual(argv, [imageList]);
  assert.deepEqual(logs, [['IMAGE', 'OpenClaw 2026.9.9 is available: download it from the Agents page (keeping 2026.9.3 meanwhile)']]);
});

test('a host that only has a retired version starts without waiting for a download', () => {
  const { argv, logs } = runImageCheck({ listing: '2026.7.1\n' });
  assert.deepEqual(argv, [imageList]);
  assert.deepEqual(logs, [['IMAGE', 'OpenClaw 2026.7.1 is no longer supported: download 2026.9.9 from the Agents page, then update your agents']]);
});

test('a failed image listing skips the download', () => {
  const { argv, logs } = runImageCheck({ listing: new Error('fixture image listing timed out') });
  assert.deepEqual(argv, [imageList]);
  assert.deepEqual(logs, [['IMAGE', '⚠ Could not list the local agent images: skipping the image download at start-up (the Agents page or the setup wizard offers it)']]);
});

test('unsupported and revision tags still trigger the pull', () => {
  const { argv } = runImageCheck({ listing: '2026.1.1\n2026.9.9-abc123\n<none>\n2026.9.3-rev.abc123\n' });
  const remote = 'registry/agent:2026.9.9';
  assert.deepEqual(argv, [imageList, ['pull', remote], ['tag', remote, 'local/agent:2026.9.9'], ['rmi', remote]]);
});

test('a failed revision tag or version tag after a successful pull skips the build', () => {
  const remote = 'registry/agent:2026.9.9-abc1234';
  const revision = 'local/agent:2026.9.9-rev.abc1234';
  const local = 'local/agent:2026.9.9';
  for (const failTag of [revision, local]) {
    const { argv, logs } = runImageCheck({ pin: 'abc1234', failTag });
    const expected = [imageList, ['pull', remote], ['tag', remote, revision]];
    if (failTag === local) expected.push(['tag', remote, local]);
    assert.deepEqual(argv, expected);
    assert.deepEqual(logs, [
      ['IMAGE', `Pulling agent base image ${remote}…`],
      ['IMAGE', `⚠ The image was downloaded but could not be tagged as ${local}`],
      ['IMAGE', `  Tag it manually: docker tag ${remote} ${revision} && docker tag ${remote} ${local}`],
    ]);
  }
});

test('a failed pull falls back to a build with literal paths in argv', () => {
  const { argv, logs } = runImageCheck({ failPull: true });
  assert.deepEqual(argv, [imageList, ['pull', 'registry/agent:2026.9.9'],
    ['build', '--build-arg', 'OPENCLAW_VERSION=2026.9.9', '-t', 'local/agent:2026.9.9', '-f', dockerfile, path.dirname(dockerfile)]]);
  assert.ok(logs.some(([, message]) => message === '⚠ Pull from registry failed'));
});

test('git updates run sequential argv commands in the literal checkout path with one deadline', () => {
  const checkout = '/mock/repo with spaces;$(touch fixture)';
  const calls = [];
  let now = 0;
  const context = vm.createContext({ Date: { now: () => now },
    execFileSync: (command, args, options) => { calls.push({ command, args: [...args], options }); now += 1000; },
  });
  vm.runInContext(declaration('updateGitCheckout'), context);
  context.updateGitCheckout(checkout);
  assert.deepEqual(calls.map(({ command, args }) => [command, args]),
    [['git', ['pull']], ['npm', ['install']], ['npm', ['run', 'build']]]);
  calls.forEach(({ options }, index) => {
    assert.equal(options.cwd, checkout);
    assert.equal(options.stdio, 'inherit');
    assert.equal(options.timeout, 1_800_000 - index * 1000);
    assert.ok(!options.shell);
  });
  // Check that the real update branch invokes the tested declaration.
  assert.match(source, /updateGitCheckout\(root\);/);
  assert.doesNotMatch(source, /execSync\(`cd /);
  assert.match(source, /execFileSync\('npm', \['install', '-g',/);
});

test('a failed git update stops before install/build, and a spent deadline stops before the next command', () => {
  for (const failure of ['command', 'timeout']) {
    let calls = 0;
    let now = 0;
    const context = vm.createContext({ Date: { now: () => now }, execFileSync: () => {
      calls++;
      if (failure === 'command') throw new Error('fixture git failure');
      now = 1_800_000;
    } });
    vm.runInContext(declaration('updateGitCheckout'), context);
    assert.throws(() => context.updateGitCheckout('/mock'), failure === 'command' ? /fixture git failure/ : /timed out/);
    assert.equal(calls, 1);
  }
});

console.log(`\n${passed} CLI argv checks passed`);
