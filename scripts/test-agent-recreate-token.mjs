#!/usr/bin/env node
/** BUG-68: read the old container's token file and carry it into the replacement environment. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function compile(file) {
  const source = readFileSync(new URL(`../lib/${file}.ts`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const script = new vm.Script(outputText, { filename: file });
  return (dependencies, globals = {}) => {
    const exports = {};
    script.runInNewContext({
      exports, TextDecoder, setTimeout, clearTimeout, ...globals,
      require: (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    });
    return exports;
  };
}

const loadToken = compile('agent-token');
const loadRecreate = compile('agent-recreate');
const fileValue = 'fixture-file-token';
const oldValue = 'fixture-old-token';
const overrideValue = 'fixture-override-token';
const tokenKey = 'OPENCLAW_GATEWAY_TOKEN'; // secret-ok: the variable name, not a value

function tarEntry(type, contents = '', { name = '.agent-token', badChecksum = false } = {}) {
  const body = Buffer.from(contents);
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write('ustar\0', 257);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  if (badChecksum) sum += 1;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512 + 1024)]);
}

function tokenModule(execFile) {
  return loadToken({ child_process: { execFile }, './docker-exec': {}, './redact-secret': {} });
}

const { readContainerTokenFile, readStoppedTokenEntry } = tokenModule(() => assert.fail('the reader must use the injected copy'));
const read = (tar) => readContainerTokenFile('old-id', async (source) => {
  assert.equal(source, 'old-id:/root/.agent-token');
  return tar;
});
assert.equal(await read(tarEntry('0', `${fileValue}\n`)), fileValue);
assert.equal(await read(null), null);
assert.equal(await read(tarEntry('5')), null, 'directory');
assert.equal(await read(tarEntry('2')), null, 'symlink');
assert.equal(await read(Buffer.alloc(10)), null, 'truncated archive');
const unpadded = tarEntry('0', fileValue).subarray(0, 512 + fileValue.length);
assert.equal(await read(unpadded), null, 'token contents without the complete padding block');
assert.equal((await readStoppedTokenEntry('old-id', async () => unpadded)).token, fileValue, 'the non-strict read still accepts an unpadded body');
function paxRecord(key, value) {
  const entry = ' ' + key + '=' + value + '\n';
  const bytes = Buffer.byteLength(entry);
  let length = bytes + 1;
  while (length !== bytes + String(length).length) length = bytes + String(length).length;
  return String(length) + entry;
}
for (const type of ['x', 'L']) {
  const entry = (pathname, name) => Buffer.concat([
    tarEntry(type, type === 'x'
      ? paxRecord('comment', 'with a newline\ninside') + paxRecord('path', pathname) : pathname + '\0').subarray(0, -1024),
    tarEntry('0', fileValue, { name }),
  ]);
  assert.equal(await read(entry('root/another-file', '.agent-token')), null, type + ' header overrides the short name');
  assert.equal(await read(entry('root/.agent-token', 'short-name')), fileValue, type + ' accepts the effective token name');
}
for (const contents of ['', ' \t\n', 'bad\0token\n', 'token\x1f\n', 'x'.repeat(4097), [0xff]]) {
  assert.equal(await read(tarEntry('0', contents)), null, 'invalid first line');
}
// The entrypoint's rule: `head -1 | tr -d '[:space:]'`.
for (const contents of [` ${fileValue}\n`, `${fileValue} \n`, `${fileValue}\r\n`, `\t${fileValue}`, `fixture-file\vtoken\nsecond line`]) {
  assert.equal(await read(tarEntry('0', contents)), contents.includes('\v') ? 'fixture-filetoken' : fileValue, 'whitespace stripped like the entrypoint');
}
assert.equal(await read(tarEntry('0', `${fileValue}\n`, { badChecksum: true })), null, 'bad header checksum');
assert.equal(await read(tarEntry('0', `${fileValue}\n`, { name: 'unrelated' })), null, 'another file in the archive');
assert.equal(await read(tarEntry('0', `${fileValue}\n`, { name: 'root/.agent-token' })), fileValue, 'a path ending in .agent-token');
assert.equal(await readContainerTokenFile('old-id', async () => { throw new Error('copy failed'); }), null);
{
  const started = Date.now();
  assert.equal(await readContainerTokenFile('old-id', () => new Promise(() => {}), 50), null, 'a copy that never settles');
  assert.ok(Date.now() - started < 1_000, 'the deadline ends the read');
}
console.log('ok   accepts a regular file with a valid token and ignores missing, unreadable or invalid entries');

function recreateHarness(tar, { failRun = false } = {}) {
  const calls = [];
  const warnings = [];
  const token = tokenModule((command, args, opts, callback) => {
    calls.push(['copy', command, ...args, opts.timeout]);
    if (tar) callback(null, { stdout: tar });
    else callback(new Error('Could not find the file'));
  });
  const dependencies = {
    '@/lib/agent-token': token,
    '@/lib/agent-images': {
      inspectImageId: async () => 'sha256:fixture',
      runDocker: async (argv, { env }) => {
        calls.push([argv[0], Array.from(argv), env?.[tokenKey]]);
        if (failRun && argv[0] === 'run') throw new Error(`Docker rejected ${tokenKey}=${env[tokenKey]}`);
      },
    },
    '@/lib/agent-ports': { hostPortsFromArgs: () => [], portArgsFromBindings: () => [] },
    '@/lib/agent-ports-server': { agentPortsHostIp: () => null, assertPortArgsHostIps: () => {} },
    '@/lib/agent-setup': { getMountFlags: () => [] },
    '@/lib/agent-memory-limit': { rebuildLimitArgs: () => [] },
  };
  for (const name of ['docker-socket', 'container', 'backups-volume', 'cold-backup', 'agent-readiness', 'agent-recreate-state', 'agent-busy', 'agent-stop']) {
    dependencies[`@/lib/${name}`] = {};
  }
  dependencies['@/app/api/gateway/sync'] = {};
  const { recreateAgentContainer, redactGatewayToken } = loadRecreate(dependencies, { console: { warn: (...args) => warnings.push(args.join(' ')) } });
  return { calls, warnings, recreateAgentContainer, redactGatewayToken };
}

const validTar = tarEntry('0', `${fileValue}\n`);
const original = {
  Id: 'old-id', Name: '/original', Config: { Env: [`${tokenKey}=${oldValue}`] }, HostConfig: { NetworkMode: 'bridge' },
};
for (const [label, tar, env, container, expected, copyRef] of [
  ['file token replaces stale env', validTar, undefined, original, fileValue, 'old-id'],
  ['missing file keeps old env and name fallback works', null, undefined, { ...original, Id: undefined }, oldValue, 'original'],
  ['caller env overrides file and old env', validTar, { [tokenKey]: overrideValue }, original, overrideValue, 'old-id'],
  ['invalid file keeps old env', tarEntry('0', 'bad\0token\n'), undefined, original, oldValue, 'old-id'],
]) {
  const { calls, recreateAgentContainer } = recreateHarness(tar);
  await recreateAgentContainer('agent_x', container, 'image', { env });
  assert.deepEqual(calls.map(([action]) => action), ['copy', 'rm', 'run']);
  assert.deepEqual(calls[0], ['copy', 'docker', 'cp', `${copyRef}:/root/.agent-token`, '-', 5_000]);
  assert.equal(calls[2][2], expected);
  assert.equal(calls[2][1].some((arg) => arg.includes(expected)), false, 'only the env carries the token');
  console.log(`ok   ${label}`);
}

const failed = recreateHarness(validTar, { failRun: true });
await assert.rejects(failed.recreateAgentContainer('agent_x', original, 'image'), /Docker rejected OPENCLAW_GATEWAY_TOKEN=\*\*\*$/);
assert.equal(failed.calls.filter(([action]) => action === 'run').length, 2);
assert.ok(failed.warnings.every((warning) => !warning.includes(fileValue)));
console.log('ok   Docker run failures redact the token before logging or throwing');

{
  const { redactGatewayToken } = recreateHarness(null);
  const quoted = 'abc"def\\ghi-token';
  const escaped = JSON.stringify(quoted).slice(1, -1);
  const text = `docker: {"env":"${escaped}"} raw ${quoted} OPENCLAW_GATEWAY_TOKEN=whatever`;
  const out = redactGatewayToken(text, quoted);
  assert.equal(out.includes(quoted) || out.includes(escaped) || out.includes('whatever'), false, 'plain, escaped and assignment forms removed');
  assert.equal(redactGatewayToken('Error response from daemon: name already in use', 'a'), 'Error response from daemon: name already in use', 'a short token never garbles text');
  console.log('ok   redaction covers the JSON-escaped token and leaves text alone for a short one');
}
