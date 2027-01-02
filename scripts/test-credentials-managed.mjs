#!/usr/bin/env node
/**
 * Tests for lib/credentials/managed.ts: the two providers the OpenClaw secret store
 * cannot carry. Checks stdin RPCs, the legacy fallback, handoff cleanup and base64 file
 * delivery. GitHub PATs never reach exec argv, env or script text; the legacy fallback
 * alone expands params into a container child's argv.
 *
 *   node scripts/test-credentials-managed.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

// managed.ts imports native.ts without an extension, as Next resolves it; a small resolve
// hook gives plain Node the same view.
const hooks = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\\.\\w+$/.test(specifier)) {
    const p = new URL(specifier, context.parentURL).pathname + '.ts';
    if (existsSync(p)) return next(pathToFileURL(p).href, context);
  }
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(import.meta.dirname + '/'));
const m = await import('../lib/credentials/managed.ts');
const n = await import('../lib/credentials/native.ts');
const gw = await import('../lib/gateway-cli.ts');
const { hashToken } = await import('../lib/credentials/hash.ts');

let passed = 0;
const pending = [];
function test(name, fn) {
  const r = fn();
  if (r && typeof r.then === 'function') {
    pending.push(r.then(() => { passed++; console.log(`ok   ${name}`); }, (e) => { console.error(`FAIL ${name}\n${e?.stack || e}`); process.exit(1); }));
  } else { passed++; console.log(`ok   ${name}`); }
}

const TOKEN = 'ghp_SECRETVALUE1234567890';
const AGENT = 'agent-test';
const CONFIG_ARGV = ['cat', '/root/.openclaw/openclaw.json'];
const enableGithub = (exec, token = TOKEN) => m.githubEnable(exec, token, AGENT);
const configReads = (exec) => exec.calls.filter(({ argv }) => argv[0] === 'cat');
const rpcCalls = (exec) => exec.calls.filter(({ input }) => input !== undefined);

function fakeExec(onCall = () => '') {
  const calls = [];
  return {
    calls,
    run: async (argv, env, opts) => { const call = { argv, env: env ?? {}, opts }; calls.push(call); return onCall(call, calls.length); },
    runWithInput: async (argv, input, opts) => { const call = { argv, env: {}, input, opts }; calls.push(call); return onCall(call, calls.length); },
  };
}

function assertNoTokenInExec(calls, token = TOKEN) {
  for (const { argv, env } of calls) {
    for (const value of [...argv, ...Object.keys(env), ...Object.values(env)]) {
      assert.ok(!value.includes(token), 'token in argv, env or script text');
    }
  }
}

// Execute the actual inline Node script offline. A loader supplies a fake public SDK
// (or import error); OpenClaw and Docker are never invoked.
function runRpcScript(script, input, sdkSource, childSource) {
  const loader = `export async function resolve(specifier, context, next) {
    if (specifier === 'openclaw/plugin-sdk/gateway-runtime') {
      return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(sdkSource))}, shortCircuit: true };
    }
    if (specifier === 'node:child_process' && ${childSource !== undefined}) {
      return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(childSource ?? ''))}, shortCircuit: true };
    }
    return next(specifier, context);
  }`;
  const preload = `import { register } from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))});`;
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), '--input-type=module', '-e', script, 'openclaw'], {
    input, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, OPENCLAW_GATEWAY_URL: 'ws://127.0.0.1:3000', OPENCLAW_GATEWAY_TOKEN: 'test-gateway-token' },
  });
}

test('handoff name matches the OpenClaw schema', () => {
  for (let i = 0; i < 20; i++) assert.match(m.githubHandoffName(), /^github-setup-[a-f0-9]{32}$/);
});

test('GitHub continues to managed RPCs after a timed-out skill patch is confirmed on disk', async () => {
  let clock = 0;
  let file = '{}';
  const raw = fakeExec(({ argv, input, opts }) => {
    if (argv[1] === '--version') return 'OpenClaw 2026.10.10';
    if (argv.includes('patch')) {
      assert.equal(opts.timeoutMs, 150000);
      file = input;
      clock += 150000;
      throw new Error('docker exec timed out or was killed (exit 137) after 150000ms');
    }
    if (argv[0] === 'cat') return file;
    clock += 5000;
    return '';
  });
  const exec = raw;
  await n.runEnable(exec, 'github-pat', { token: TOKEN });
  await m.removeStoreEntries(exec, ['GH_TOKEN', 'GITHUB_TOKEN']);
  await enableGithub(exec);
  const methods = raw.calls.filter((c) => c.input?.includes('"method"'));
  assert.deepEqual(methods.map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
  assert.ok(methods.every((c) => c.opts?.timeoutMs === 90000), 'both managed RPCs have the longer deadline');
  assertNoTokenInExec(raw.calls);
  assert.equal(clock, 175000);
});

test('an unconfirmed skill patch stops before the GitHub handoff is written', async () => {
  const raw = fakeExec(({ argv }) => {
    if (argv[1] === '--version') return 'OpenClaw 2026.10.10';
    if (argv.includes('patch')) throw new Error('docker exec timed out after 150000ms');
    if (argv[0] === 'cat') return '{}';
    return '';
  });
  await assert.rejects((async () => {
    await n.runEnable(raw, 'github-pat', { token: TOKEN });
    await enableGithub(raw);
  })(), { message: n.CONFIG_PATCH_PENDING_ERROR });
  assert.ok(!raw.calls.some((c) => c.input?.includes('"method"')));
});

test('github enable: no argv/env carries the token; RPC payloads travel only on stdin', async () => {
  const exec = fakeExec();
  await enableGithub(exec);
  assert.equal(exec.calls.length, 3);
  assert.deepEqual(exec.calls[0].argv, CONFIG_ARGV);
  assert.equal(exec.calls[0].opts.timeoutMs, 5000);
  assertNoTokenInExec(exec.calls);
  const [storeCall, configureCall] = rpcCalls(exec);
  const { argv, input } = storeCall;
  assert.deepEqual(argv.slice(0, 2), ['sh', '-c']);
  assert.ok(argv[2].startsWith(gw.GATEWAY_TOKEN_SNIPPET + '; '), 'token resolved before the RPCs');
  assert.match(argv[2], /export OPENCLAW_GATEWAY_URL=ws:\/\/127\.0\.0\.1:3000/);
  assert.ok(argv[2].includes('cd "$(dirname "$(readlink -f "$(command -v openclaw)")")"'), 'resolve global package cwd');
  assert.match(argv[2], /exec node --input-type=module -e "\$1" openclaw$/);
  assert.deepEqual(configureCall.argv, argv, 'both RPCs share the stdin helper');
  assert.match(argv[4], /timeout: '60000'/);
  const store = JSON.parse(input);
  assert.match(store.params.name, /^github-setup-[a-f0-9]{32}$/);
  assert.match(store.marker, /^REV4A_GITHUB_SDK_UNAVAILABLE_[a-f0-9]{32}$/);
  assert.deepEqual(store, { method: 'secrets.store.set', marker: store.marker, params: {
    name: store.params.name, value: TOKEN, kind: 'secret', allowedHosts: [],
  } });
  const conf = JSON.parse(configureCall.input);
  assert.notEqual(conf.marker, store.marker, 'a fresh marker per call');
  assert.deepEqual(conf, { method: 'tools.github.configure', marker: conf.marker, params: {
    scope: 'agent', agentId: 'main', mode: 'managed', secretName: store.params.name,
  } });
  const result = runRpcScript(argv[4], input, `export async function callGatewayFromCli(method, opts, params) {
    process.stdout.write(JSON.stringify({ method, opts, params }));
  }`);
  assert.equal(result.status, 0, result.stderr);
  const { marker: _m, ...sent } = store;
  assert.deepEqual(JSON.parse(result.stdout), { ...sent, opts: {
    url: 'ws://127.0.0.1:3000', token: 'test-gateway-token', timeout: '60000', json: true,
  } });
});

test('github disable asks OpenClaw to inherit again', async () => {
  const exec = fakeExec();
  await m.githubDisable(exec);
  const { argv, env } = exec.calls[1];
  assert.ok(!JSON.stringify(argv).includes('managed'));
  assert.equal(JSON.parse(env.REV4A_CONF_PARAMS).mode, 'inherit');
});

test('vercel enable writes base64 files; the token is only in the env', async () => {
  const exec = fakeExec();
  await m.vercelEnable(exec, TOKEN, 'team_ABC');
  const { argv, env } = exec.calls[0];
  assert.ok(!JSON.stringify(argv).includes(TOKEN), 'token in argv or script text');
  assert.equal(JSON.parse(Buffer.from(env.REV4A_VERCEL_AUTH, 'base64').toString()).token, TOKEN);
  assert.equal(JSON.parse(Buffer.from(env.REV4A_VERCEL_CONF, 'base64').toString()).currentTeam, 'team_ABC');
  assert.match(env.REV4A_VERCEL_AUTH, /^[A-Za-z0-9+/=]+$/); // base64 only
});

test('vercel enable without a team still writes config.json, without currentTeam', async () => {
  const exec = fakeExec();
  await m.vercelEnable(exec, TOKEN, null);
  const { argv, env } = exec.calls[0];
  // A currentTeam left by an earlier delivery must not survive into this one.
  assert.ok(argv[2].includes('config.json'), 'config.json is always written');
  const conf = JSON.parse(Buffer.from(env.REV4A_VERCEL_CONF, 'base64').toString());
  assert.ok(!('currentTeam' in conf), 'no stale currentTeam');
  assert.ok(!JSON.stringify(argv).includes(TOKEN), 'token in argv or script text');
  assert.ok(argv[2].startsWith('umask 077 &&'), 'auth.json is private from creation');
});

test('vercelConfig carries currentTeam only when a team was found', () => {
  assert.deepEqual(m.vercelConfig('team_ABC'), { currentTeam: 'team_ABC' });
  assert.deepEqual(m.vercelConfig(null), {});
});

test('store and configure failures remove the handoff and redact even JSON-escaped tokens', async () => {
  const token = TOKEN + '"\\\n';
  for (const failedMethod of ['secrets.store.set', 'tools.github.configure']) {
    const exec = fakeExec(({ argv, input }) => {
      if (argv[0] === 'cat') return '{}'; // readable config, no identity: the re-check runs
      if (input && JSON.parse(input).method === failedMethod) throw new Error(`RPC refused ${token} ${JSON.stringify(token)}`);
      return '';
    });
    await assert.rejects(enableGithub(exec, token), (e) => {
      assert.match(e.message, /RPC refused/);
      assert.ok(!e.message.includes(TOKEN), 'token leaked in the error');
      return true;
    });
    assertNoTokenInExec(exec.calls, TOKEN);
    assert.equal(configReads(exec).length, failedMethod === 'secrets.store.set' ? 1 : 4);
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
  }
});

test('a failing handoff cleanup does not hide or unredact the enable error', async () => {
  const exec = fakeExec((call) => {
    if (call.argv[0] === 'cat') return '{}';
    throw new Error(`${call.input ? 'gateway refused' : 'cleanup failed'} ${TOKEN}`);
  });
  await assert.rejects(enableGithub(exec), (e) => {
    assert.match(e.message, /gateway refused/);
    assert.ok(!e.message.includes(TOKEN));
    assert.ok(!e.message.includes('cleanup failed'));
    return true;
  });
  assert.equal(exec.calls.length, 3);
  assertNoTokenInExec(exec.calls);
});

const profileConfig = (profileId) => JSON.stringify({
  agents: { entries: { main: { tools: { github: { profileId } } } } },
});
const OLD_PROFILE = 'ghp_' + 'a'.repeat(32);
const NEW_PROFILE = 'ghp_' + 'b'.repeat(32);

const hosts = (token) => `github.com:\n    oauth_token: "${token}"\n    user: fixture\n`;
const fileError = (code) => Object.assign(new Error('Fixture file read failed'), { code });

function runProfileHash({ argv, env }, files) {
  const [node, flag, script, separator, profileId] = argv;
  assert.deepEqual([node, flag, separator, profileId, env], ['node', '-e', '--', NEW_PROFILE, {}]);
  const base = '/root/.openclaw/credentials/github/agents';
  const fs = {
    readdirSync(path) {
      assert.equal(path, base);
      return [...files, undefined].map((_, index) => ({ name: `agent-${index}`, isDirectory: () => true }));
    },
    lstatSync(path) {
      // A healthy private profile, as OpenClaw writes it: 0700 directory, 0600 hosts.yml, one link.
      const index = files.findIndex((_, i) => path === `${base}/agent-${i}/${profileId}`
        || path === `${base}/agent-${i}/${profileId}/hosts.yml`);
      if (index < 0) throw fileError('ENOENT');
      const isDir = !path.endsWith('/hosts.yml');
      return { isDirectory: () => isDir, isFile: () => !isDir, isSymbolicLink: () => false,
        mode: isDir ? 0o40700 : 0o100600, uid: 0, nlink: 1, dev: 1, ino: index * 2 + (isDir ? 1 : 2), mtimeMs: 1, ctimeMs: 1,
        // The name and the descriptor describe the same file: same size as the bytes read.
        size: isDir ? 4096 : typeof files[index] === 'string' ? Buffer.byteLength(files[index]) : 100 };
    },
    // hosts.yml is read through one open descriptor; the fake fd is the agent index.
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0o400000, O_NONBLOCK: 0o4000 },
    openSync(path) {
      const index = files.findIndex((_, i) => path === `${base}/agent-${i}/${profileId}/hosts.yml`);
      if (index < 0) throw fileError('ENOENT');
      if (files[index] instanceof Error) throw files[index];
      return index;
    },
    fstatSync(fd) {
      return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
        mode: 0o100600, uid: 0, nlink: 1, size: Buffer.byteLength(files[fd]), dev: 1, ino: fd * 2 + 2, mtimeMs: 1, ctimeMs: 1 };
    },
    readSync(fd, buffer, offset, length, position) {
      const bytes = Buffer.from(files[fd]).subarray(position, position + length);
      bytes.copy(buffer, offset);
      return bytes.length;
    },
    closeSync() {},
  };
  let stdout = '';
  const process = { argv: ['node', profileId], getuid: () => 0, stdout: { write: (value) => { stdout += value; } },
    exit: () => { throw new Error('Rejected profile'); } };
  runInNewContext(script, {
    process,
    Buffer,
    require(id) {
      if (id === 'node:fs') return fs;
      assert.equal(id, 'node:crypto');
      return { createHash };
    },
  });
  assert.ok(stdout === '' || /^[a-f0-9]{12}$/.test(stdout), 'only a short digest may leave the container');
  if (process.exitCode) throw new Error('Credential profile inspection failed');
  return stdout;
}

function failedConfigure(reads, readHash = (call) => runProfileHash(call, [hosts(` ${TOKEN} `), hosts(TOKEN)])) {
  let index = 0;
  return fakeExec((call) => {
    const { argv, input } = call;
    if (argv[0] === 'cat') {
      const read = reads[index++];
      if (read instanceof Error) throw read;
      return read;
    }
    if (input && JSON.parse(input).method === 'tools.github.configure') {
      throw new Error(`Configure client failed: ${TOKEN}`);
    }
    // The pre-check of the previous profile finds nothing there, so the delivery goes ahead.
    if (argv[0] === 'node') return argv[4] === OLD_PROFILE ? '' : readHash(call);
    return '';
  });
}
const profileHashReads = (exec, profileId) => exec.calls.filter(({ argv }) => argv[0] === 'node'
  && (profileId === undefined || argv[4] === profileId));

test('configure client failure recovers a changed profile, including when there was no previous profile', async () => {
  const log = console.log;
  const lines = [];
  console.log = (line, ...args) => {
    if (String(line).startsWith('[credentials] GitHub identity applied')) lines.push([line, ...args]);
    else log(line, ...args);
  };
  try {
    const existing = failedConfigure([profileConfig(OLD_PROFILE), profileConfig(OLD_PROFILE), '{}', profileConfig(NEW_PROFILE)]);
    const missing = failedConfigure([profileConfig(undefined), profileConfig(NEW_PROFILE)], (call) => {
      const digest = runProfileHash(call, [hosts(` ${TOKEN} `)]);
      assert.equal(digest, hashToken(TOKEN));
      return digest;
    });
    await Promise.all([enableGithub(existing), enableGithub(missing)]);
    for (const [exec, count, preChecks] of [[existing, 4, 1], [missing, 2, 0]]) {
      assert.equal(configReads(exec).length, count);
      assert.equal(profileHashReads(exec, OLD_PROFILE).length, preChecks, 'pre-check only with a previous profile');
      assert.equal(exec.calls.length, count + preChecks + 3, 'one digest read and no handoff removal after a confirmed write');
      assertNoTokenInExec(exec.calls);
    }
    const expected = `[credentials] GitHub identity applied on ${AGENT} after a slow Gateway answer`;
    assert.deepEqual(lines, [[expected], [expected]]);
    assert.ok(!JSON.stringify(lines).includes(TOKEN));
  } finally { console.log = log; }
});

for (const [label, files] of [
  ['different PAT', [hosts('different-fixture-token')]],
  ['missing profile directory', []],
  ['missing hosts.yml', [fileError('ENOENT')]],
  ['unreadable hosts.yml', [hosts(TOKEN), fileError('EACCES')]],
  ['two profile directories with different PATs', [hosts(TOKEN), hosts('different-fixture-token')]],
  ['different PATs in the same file', [hosts(TOKEN) + hosts('different-fixture-token')]],
]) {
  test(`a changed profile does not confirm success with ${label}`, async () => {
    const exec = failedConfigure([profileConfig(OLD_PROFILE), ...Array(3).fill(profileConfig(NEW_PROFILE))],
      (call) => runProfileHash(call, files));
    await assert.rejects(enableGithub(exec), { message: 'Configure client failed: ***' });
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
    assert.equal(profileHashReads(exec, NEW_PROFILE).length, 3);
    assert.equal(profileHashReads(exec, OLD_PROFILE).length, 1);
    assertNoTokenInExec(exec.calls);
  });
}

test('a profile id OpenClaw could not have written never confirms success', async () => {
  for (const bad of [' ', '../invalid', 'x'.repeat(81)]) {
    const exec = failedConfigure([profileConfig(OLD_PROFILE), profileConfig(bad), profileConfig(bad), profileConfig(bad)]);
    await assert.rejects(enableGithub(exec), { message: 'Configure client failed: ***' });
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
  }
});

test('configure client failure is never recovered when the config was unreadable before the call', async () => {
  // An existing identity would look new without a baseline: the failure must stand.
  const exec = failedConfigure([new Error(`Read failed: ${TOKEN}`), profileConfig(NEW_PROFILE)]);
  await assert.rejects(enableGithub(exec), { message: 'Configure client failed: ***' });
  assert.equal(configReads(exec).length, 1, 'no re-check without a baseline');
  const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
  assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
  assertNoTokenInExec(exec.calls);
});

for (const [reason, after] of [
  ['the profile is unchanged', profileConfig(OLD_PROFILE)],
  ['the config is unreadable', new Error(`Read failed: ${TOKEN}`)],
]) {
  test(`configure client failure removes the handoff when ${reason}`, async () => {
    const exec = failedConfigure([profileConfig(OLD_PROFILE), after, after, after]);
    await assert.rejects(enableGithub(exec), { message: 'Configure client failed: ***' });
    const reads = configReads(exec);
    assert.equal(reads.length, 4);
    for (const { argv, opts } of reads) {
      assert.deepEqual(argv, CONFIG_ARGV);
      assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 5000);
    }
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
    assertNoTokenInExec(exec.calls);
  });
}

// BUG-107: every configure call writes a new profile directory, so a token the active
// profile already holds is not delivered again.
// These capture console.log, so they run one by one after the concurrent tests above.
const serial = [];
const later = (name, fn) => serial.push([name, fn]);

function preCheckExec(config, onHash) {
  return fakeExec((call) => {
    if (call.argv[0] === 'cat') {
      if (config instanceof Error) throw config;
      return config;
    }
    if (call.argv[0] === 'node') return onHash(call);
    return '';
  });
}

function assertPreCheckCarriesProfileIdOnly(exec, profileId) {
  const reads = profileHashReads(exec);
  assert.equal(reads.length, 1);
  const [{ argv, env, input, opts }] = reads;
  assert.deepEqual(argv.slice(0, 2), ['node', '-e']);
  assert.deepEqual(argv.slice(3), ['--', profileId]);
  assert.deepEqual(env, {});
  assert.equal(input, undefined);
  assert.equal(opts.timeoutMs, 5000);
  assert.equal(opts.maxBuffer, 1024);
  for (const secret of [TOKEN, hashToken(TOKEN)]) {
    for (const value of [...argv, ...Object.keys(env), ...Object.values(env)]) {
      assert.ok(!value.includes(secret), 'token or its digest passed into the container');
    }
  }
}

async function captureLogs(fn) {
  const log = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try { return [await fn(), lines]; } finally { console.log = log; }
}

later('BUG-107: the active profile already holding the token makes no RPC call at all', async () => {
  for (const padding of ['', '\n']) {
    const exec = preCheckExec(profileConfig(NEW_PROFILE), (call) => runProfileHash(call, [hosts(TOKEN)]) + padding);
    const [result, lines] = await captureLogs(() => enableGithub(exec));
    assert.deepEqual(result, { result: 'unchanged', previousTokenRemains: false });
    assert.equal(rpcCalls(exec).length, 0, 'no handoff, no configure');
    assert.equal(exec.calls.length, 2, 'one config read and one digest read, no handoff removal');
    assertPreCheckCarriesProfileIdOnly(exec, NEW_PROFILE);
    assert.deepEqual(lines, [`[credentials] GitHub identity on ${AGENT} already holds this token; nothing delivered`]);
    for (const secret of [TOKEN, hashToken(TOKEN), NEW_PROFILE]) assert.ok(!lines[0].includes(secret));
  }
});

later('BUG-107: force (Switch, Redeliver) delivers even when the active profile holds the token', async () => {
  const exec = preCheckExec(profileConfig(NEW_PROFILE), (call) => runProfileHash(call, [hosts(TOKEN)]));
  const [result, lines] = await captureLogs(() => m.githubEnable(exec, TOKEN, AGENT, { force: true }));
  assert.deepEqual(result, { result: 'applied', previousTokenRemains: false });
  assert.deepEqual(rpcCalls(exec).map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
  assert.ok(!lines.some((l) => l.includes('already holds')), 'no skip line');
  assertNoTokenInExec(exec.calls);
});

later('BUG-107: a different token in the active profile is delivered as before', async () => {
  const exec = preCheckExec(profileConfig(NEW_PROFILE), (call) => runProfileHash(call, [hosts('different-fixture-token')]));
  const [result, lines] = await captureLogs(() => enableGithub(exec));
  assert.deepEqual(result, { result: 'applied', previousTokenRemains: true });
  assert.deepEqual(rpcCalls(exec).map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
  assertPreCheckCarriesProfileIdOnly(exec, NEW_PROFILE);
  assertNoTokenInExec(exec.calls);
  assert.deepEqual(lines, []);
});

later('BUG-107: no managed identity or an unreadable config delivers without a digest read', async () => {
  for (const config of ['{}', profileConfig(undefined), profileConfig('../invalid'), new Error('Read failed'), 'not json']) {
    const exec = preCheckExec(config, () => { throw new Error('digest read must not run'); });
    assert.deepEqual(await enableGithub(exec), {
      result: 'applied', previousTokenRemains: config instanceof Error || config === 'not json',
    });
    assert.equal(profileHashReads(exec).length, 0);
    assert.deepEqual(rpcCalls(exec).map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
    assertNoTokenInExec(exec.calls);
  }
});

later('BUG-107: a failed, empty, malformed or hung digest read delivers as before', async () => {
  const failures = [
    () => Promise.reject(new Error(`exit 1 ${TOKEN}`)),
    () => { throw new Error('synchronous failure'); },
    () => '',
    () => '   ',
    () => hashToken(TOKEN).slice(0, 11),
    () => undefined,
    () => new Promise(() => {}), // the transport ignores its timeout: the 5-second bound applies
  ];
  await Promise.all(failures.map(async (onHash) => {
    const exec = preCheckExec(profileConfig(OLD_PROFILE), onHash);
    assert.deepEqual(await enableGithub(exec), { result: 'applied', previousTokenRemains: true });
    assertPreCheckCarriesProfileIdOnly(exec, OLD_PROFILE);
    assert.deepEqual(rpcCalls(exec).map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
    assertNoTokenInExec(exec.calls);
  }));
  const hung = preCheckExec(profileConfig(OLD_PROFILE), () => new Promise(() => {}));
  const failed = preCheckExec(profileConfig(OLD_PROFILE), () => { throw new Error('read failed'); });
  await Promise.all([hung, failed].map(async (exec) => {
    assert.deepEqual(await m.githubEnable(exec, TOKEN, AGENT, { force: true }), { result: 'applied', previousTokenRemains: true });
    assert.equal(rpcCalls(exec).length, 2);
  }));
  assert.equal(profileHashReads(hung)[0].opts.signal.aborted, true, 'the hung read is aborted');
});

test('SDK import unavailability selects legacy fallback with one token-free warning per enable', async () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    for (const sdk of [
      `throw Object.assign(new Error('no SDK module'), { code: 'ERR_MODULE_NOT_FOUND' });`,
      `throw Object.assign(new Error('SDK path not exported'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });`,
      'export const unrelated = true;',
    ]) {
      const children = [];
      const before = warnings.length;
      const exec = fakeExec((call) => {
        if (call.argv[0] === 'cat') return '{}';
        assert.ok(call.input, 'no cleanup on successful fallback');
        const legacy = call.argv[4].includes('spawnSync');
        const result = runRpcScript(call.argv[4], call.input, sdk, legacy ? `
          export function spawnSync(command, args, opts) {
            process.stdout.write(JSON.stringify({ command, args, opts, env: process.env }));
            return { status: 0 };
          }` : undefined);
        assert.equal(result.status, 0, result.stderr);
        if (legacy) children.push(JSON.parse(result.stdout));
        return result.stdout;
      });
      await enableGithub(exec);
      const calls = rpcCalls(exec);
      assert.equal(calls.length, 3, 'probe once, then two legacy calls');
      assert.ok(calls.every((c) => c.opts?.timeoutMs === 90000), 'SDK probe and both legacy RPCs have the longer deadline');
      assert.equal(warnings.length, before + 1);
      assert.match(warnings.at(-1), /legacy argv fallback/);
      assert.ok(!warnings.at(-1).includes(TOKEN));
      assertNoTokenInExec(exec.calls);
      assert.equal(calls[0].input, calls[1].input, 'same store payload retried');
      assert.equal(children.length, 2);
      for (const [i, child] of children.entries()) {
        const payload = JSON.parse(calls[i + 1].input);
        assert.deepEqual(child.args, ['gateway', 'call', payload.method, '--params', JSON.stringify(payload.params), '--timeout', '60000']);
        assert.equal(child.command, 'openclaw');
        assert.deepEqual(child.opts.stdio, ['ignore', 'ignore', 'inherit']);
        assert.ok(!JSON.stringify(child.env).includes(TOKEN), 'fallback never puts PAT in env');
      }
    }
    const exec = fakeExec((call, n) => {
      if (call.argv[0] === 'cat') return '{}'; // readable config, no identity
      if (n === 2) return JSON.parse(call.input).marker;
      if (n === 4) throw new Error(`legacy configure failed ${TOKEN}`);
      return '';
    });
    const before = warnings.length;
    await assert.rejects(enableGithub(exec), (e) => {
      assert.match(e.message, /legacy configure failed/);
      assert.ok(!e.message.includes(TOKEN));
      return true;
    });
    assert.equal(warnings.length, before + 1);
    assert.equal(exec.calls.length, 8);
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
    assertNoTokenInExec(exec.calls);
  } finally {
    console.warn = originalWarn;
  }
});

test('output that is not this call\'s marker never selects the fallback', async () => {
  const exec = fakeExec(() => 'noise REV4A_GITHUB_GATEWAY_SDK_UNAVAILABLE REV4A_GITHUB_SDK_UNAVAILABLE_' + '0'.repeat(32));
  await enableGithub(exec);
  assert.equal(rpcCalls(exec).length, 2, 'no legacy calls');
  assert.ok(rpcCalls(exec).every((c) => !c.argv[4].includes('spawnSync')));
});

test('an SDK error is masked inside the container, whole, with exit code 1', async () => {
  const exec = fakeExec();
  await enableGithub(exec);
  const { argv, input } = rpcCalls(exec)[0];
  const result = runRpcScript(argv[4], input, `export async function callGatewayFromCli(method, opts, params) {
    throw new Error('bad credential ' + params.value + ' ' + 'x'.repeat(200000) + ' end');
  }`);
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes(TOKEN), 'token left the container');
  assert.match(result.stderr, /^Gateway call failed: bad credential \*\*\* x+ end$/);
});

test('SDK runtime failures and unrelated import errors never select the argv fallback', async () => {
  for (const sdk of [
    `export async function callGatewayFromCli(method, opts, params) {
      throw Object.assign(new Error('RPC failed ' + (params.value ?? '')), { code: 'ERR_MODULE_NOT_FOUND' });
    }`,
    `throw new Error('module initialization failed');`,
    'invalid javascript source !',
  ]) {
    const exec = fakeExec((call) => {
      if (!call.input) return '';
      assert.ok(!call.argv[4].includes('spawnSync'), 'unexpected legacy fallback');
      const result = runRpcScript(call.argv[4], call.input, sdk);
      assert.notEqual(result.status, 0);
      throw new Error(result.stderr);
    });
    await assert.rejects(enableGithub(exec), (e) => { assert.ok(!e.message.includes(TOKEN)); return true; });
    assert.equal(exec.calls.length, 3, 'initial read, failed SDK call and handoff cleanup');
    assertNoTokenInExec(exec.calls);
  }
});

test('github disable sweeps leftover handoffs on Gateway port 3000, keeping only exact github-setup-<hex> names', async () => {
  const exec = fakeExec();
  await m.githubDisable(exec);
  assert.equal(exec.calls.length, 3);
  const sweep = exec.calls[2].argv[2];
  assert.ok(sweep.startsWith(`${gw.GATEWAY_TOKEN_SNIPPET}; export OPENCLAW_GATEWAY_PORT=3000; `));
  assert.match(sweep, /secrets store list/);
  assert.match(sweep, /github-setup-\[a-f0-9\]\\\{32\\\}/);
  assert.match(sweep, /secrets store rm --yes "\$n"/);
  assert.ok(sweep.endsWith('exit 0'), 'the sweep never fails the disable');
});

test('BUG-110: switch-off reports a managed or unreadable previous identity, not a known absence', async () => {
  for (const [config, expected] of [['{}', false], [profileConfig(OLD_PROFILE), true], ['invalid JSON', true]]) {
    const exec = fakeExec(({ argv }) => argv[0] === 'cat' ? config : '');
    assert.deepEqual(await m.githubDisable(exec), { previousTokenRemains: expected });
  }
});
test('a failing sweep does not fail the disable', async () => {
  let n = 0;
  const exec = { run: async () => { if (n++ === 2) throw new Error('list failed'); return ''; }, runWithInput: async () => '' };
  await m.githubDisable(exec);
});

test('github disable sweeps handoffs even when configure fails', async () => {
  const calls = [];
  const exec = { run: async (argv) => { calls.push(argv); if (calls.length === 2) throw new Error('configure failed'); return ''; }, runWithInput: async () => '' };
  await assert.rejects(m.githubDisable(exec), /configure failed/);
  assert.equal(calls.length, 3);
  assert.match(calls[2][2], /secrets store list/);
});

test('removeStoreEntries runs one rm per name with --yes', async () => {
  const exec = fakeExec();
  await m.removeStoreEntries(exec, ['GH_TOKEN', 'GITHUB_TOKEN']);
  assert.deepEqual(exec.calls.map((c) => c.argv), [
    gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', 'GH_TOKEN']),
    gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', 'GITHUB_TOKEN']),
  ]);
});

// The detect probe parser has its own file; run it with this suite (package.json lists three files).
await import('./test-credentials-detect.mjs');
// So does the intent-only switch-off (its own throw-away data directory).
await import('./test-credentials-intent.mjs');

await Promise.all(pending);
for (const [name, fn] of serial) {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
}

await (async function testConfirmationDeadline() {
  const { performance, setTimeout, clearTimeout } = globalThis;
  let now = 0;
  const timers = new Map();
  globalThis.performance = { now: () => now };
  globalThis.setTimeout = (fn, delay) => {
    const id = Symbol();
    timers.set(id, { at: now + delay, fn });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  try {
    const readStarts = [];
    let hashCall;
    const exec = fakeExec((call) => {
      const { argv, input, opts } = call;
      if (argv[0] === 'cat') {
        readStarts.push(now);
        const index = readStarts.length;
        if (index === 2) return new Promise(() => {}); // The exec transport ignores its first read timeout.
        if (index === 4) return new Promise((resolve) => globalThis.setTimeout(() => resolve(profileConfig(NEW_PROFILE)), 4000));
        return profileConfig(OLD_PROFILE);
      }
      if (input && JSON.parse(input).method === 'tools.github.configure') throw new Error('Configure client failed');
      if (argv[0] === 'node' && argv[4] === OLD_PROFILE) return ''; // pre-check: no match, deliver
      if (argv[0] === 'node') {
        hashCall = { started: now, ...opts };
        // Even a matching digest that arrives too late cannot confirm this write.
        return new Promise((resolve) => globalThis.setTimeout(() => resolve(hashToken(TOKEN)), 3000));
      }
      return '';
    });
    let finished = false;
    const outcome = assert.rejects(enableGithub(exec), { message: 'Configure client failed' })
      .then(() => { finished = true; });
    while (!finished) {
      await new Promise(setImmediate);
      if (finished) break;
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      timers.delete(id);
      now = timer.at;
      timer.fn();
    }
    await outcome;
    assert.deepEqual(readStarts, [0, 0, 5000, 10000]);
    assert.equal(exec.calls[4].opts.signal.aborted, true);
    assert.equal(hashCall.started, 14000);
    assert.equal(hashCall.timeoutMs, 1000);
    assert.equal(hashCall.signal.aborted, true);
    assert.equal(now, 15000);
    const name = JSON.parse(rpcCalls(exec)[0].input).params.name;
    assert.deepEqual(exec.calls.at(-1).argv, gw.gatewayCliArgv(['secrets', 'store', 'rm', '--yes', name]));
    assertNoTokenInExec(exec.calls);
    passed++;
    console.log('ok   late GitHub confirmation aborts slow reads and ends after 15 seconds');
  } finally {
    Object.assign(globalThis, { performance, setTimeout, clearTimeout });
  }
})();
console.log(`\n${passed} passed`);

test('a local hash failure never stops a forced GitHub delivery', async () => {
  const crypto = (await import('node:crypto')).default;
  const original = crypto.createHash;
  const { syncBuiltinESMExports } = await import('node:module');
  crypto.createHash = () => { throw new Error('local hash failure'); };
  syncBuiltinESMExports();
  try {
    const exec = preCheckExec(profileConfig(OLD_PROFILE), () => '');
    assert.deepEqual(await m.githubEnable(exec, TOKEN, AGENT, { force: true }), { result: 'applied', previousTokenRemains: true });
    assert.deepEqual(rpcCalls(exec).map((c) => JSON.parse(c.input).method), ['secrets.store.set', 'tools.github.configure']);
  } finally {
    crypto.createHash = original;
    syncBuiltinESMExports();
  }
});
