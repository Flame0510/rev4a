#!/usr/bin/env node
/** Cloudflare OAuth parsing, configuration ownership, and lifecycle behavior. No network or Docker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { test, after } from 'node:test';

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-cloudflare-'));
process.env.REV4A_DATA_DIR = box;
process.env.REV4A_CREDENTIALS_DB = path.join(box, 'credentials.db');
after(() => fs.rmSync(box, { recursive: true, force: true }));

const mock = {
  'next/server': 'export const NextResponse = { json: (...args) => Response.json(...args) };',
  '@/lib/rev4a-auth': 'export async function requireAuthJWT() { return globalThis.cloudflareTest?.denied ? new Response(null, { status: 401 }) : null; }',
  '@/lib/docker-exec': `
    export function dockerExec(container, argv, opts) { return globalThis.cloudflareTest.exec(container, argv, opts); }
    export function dockerExecWithInput(container, argv, input, opts) { return globalThis.cloudflareTest.input(container, argv, input, opts); }
    export function dockerExecNoFail() { throw new Error('Tests must not probe unrelated agent config'); }
    export function dockerExecShellNoFail() { throw new Error('Tests must not probe Docker'); }
    export function mapWithConcurrency(rows, _limit, work) { return Promise.all(rows.map(work)); }
  `,
  '@/lib/subscriptions': 'export async function listAgentContainers() { return [{ container: "agent_cloudflare", agentId: "cloudflare_agent", running: true }]; }',
  '@/lib/agent-busy': 'export async function agentBusyReason() { return null; } export function currentBusyReason() { return null; }',
  '@/lib/agent-readiness': 'export async function waitForGatewayReady() { return false; }',
  '@/lib/rev4a-skills': 'export async function ensureRev4aSkill() { globalThis.cloudflareTest.skill++; }',
  '../domain-urls': 'export async function agentPublicUrl() { return globalThis.cloudflareTest.origin; }',
};
const root = pathToFileURL(path.resolve(import.meta.dirname, '..') + '/').href;
register('data:text/javascript,' + encodeURIComponent(`
  import { existsSync } from 'node:fs';
  import { fileURLToPath, pathToFileURL } from 'node:url';
  const mocks = ${JSON.stringify(mock)};
  export async function resolve(specifier, context, next) {
    if (mocks[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true };
    if (specifier === '@/lib/docker-socket') throw new Error('Tests must not access Docker');
    const base = specifier.startsWith('@/') ? new URL(specifier.slice(2), ${JSON.stringify(root)})
      : specifier.startsWith('.') && context.parentURL?.startsWith('file:') ? new URL(specifier, context.parentURL) : null;
    if (base && !/\\.\\w+$/.test(base.pathname)) {
      for (const ext of ['.ts', '.js']) {
        const filename = fileURLToPath(base) + ext;
        if (existsSync(filename)) return next(pathToFileURL(filename).href, context);
      }
    }
    return next(specifier, context);
  }
  export async function load(url, context, next) {
    if (url.endsWith('.json')) {
      const { readFileSync } = await import('node:fs');
      return { format: 'json', source: readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    }
    return next(url, context);
  }
`), import.meta.url);

const c = await import('../lib/credentials/cloudflare.ts');
const { cloudflareProfile } = await import('../lib/credentials/cloudflare-profile.ts');
const { gatewayCliArgv } = await import('../lib/gateway-cli.ts');
const { OPENCLAW_RELOAD_TIMEOUT_MS, UnsupportedNativeVersionError } = await import('../lib/credentials/native.ts');
const { getProvider } = await import('../lib/credentials/providers.ts');
const vault = await import('../lib/credentials/vault.ts');
const assignments = await import('../lib/credentials/assignments.ts');
const detection = await import('../lib/credentials/detect.ts');
const delivery = await import('../lib/credentials/delivery.ts');
const profileRoute = await import('../app/api/credentials/route.ts');
const profileIdRoute = await import('../app/api/credentials/[id]/route.ts');
const assignmentRoute = await import('../app/api/credentials/[id]/assignments/route.ts');
const callbackRoute = await import('../app/api/credentials/[id]/assignments/oauth-callback/route.ts');
const statusRoute = await import('../app/api/credentials/[id]/assignments/oauth-status/route.ts');
const revealRoute = await import('../app/api/credentials/[id]/reveal/route.ts');

const loopback = 'http://127.0.0.1:3000';
const domain = 'https://agent.example.test';
const manual = 'https://manual.example.test';
const callbackUrl = (origin) => `${origin}/oauth/mcp/callback?code=fixture-code&state=fixture-state`;
const authorizeUrl = (origin) => `https://mcp.cloudflare.com/authorize?response_type=code&redirect_uri=${encodeURIComponent(`${origin}/oauth/mcp/callback`)}&state=fixture-state`;
const status = (state) => `- cloudflare: streamable-http oauth\n  oauth: ${state}\n`;
const profile = cloudflareProfile('Read');
const entry = {
  url: c.CLOUDFLARE_MCP_URL, transport: 'streamable-http', auth: 'oauth', oauth: { scope: profile.scope },
};
const foreignEntry = { ...entry, url: 'https://foreign.example.test/mcp' };
const unset = (key) => ({ status: 1, stdout: JSON.stringify({
  ok: false, error: {
    type: 'cli_error',
    message: `Config path is valid but unset: ${key}. The runtime default applies until you set an authored value with openclaw config set ${key} <value>.`,
  },
}) });
const value = (data) => ({ status: 0, stdout: JSON.stringify(data) });

function runConfigReader(argv, response, oauthState = 'unauthenticated') {
  const [runner, flag, script, ...args] = argv;
  assert.deepEqual([runner, flag], ['node', '-e']);
  const [key] = args;
  let output;
  const proc = { argv: ['node', ...args], stdout: { write: (line) => { output = line; } } };
  const require = (name) => {
    if (name !== 'node:child_process') return createRequire(import.meta.url)(name);
    return { spawnSync: (command, cliArgs, opts) => {
      assert.equal(opts.env.NO_COLOR, '1');
      if (cliArgs.includes('status')) {
        assert.deepEqual([command, ...cliArgs], c.cloudflareStatusArgv());
        return { status: 0, stdout: status(oauthState) };
      }
      assert.deepEqual([command, ...cliArgs], gatewayCliArgv(['config', 'get', key, '--json']));
      return response;
    } };
  };
  runInNewContext(script, { require, process: proc, URL });
  if (proc.exitCode) throw new Error('docker exec: exit 1');
  return output;
}

const request = (method, body, suffix = '') => new Request(`http://rev4a.local/api/credentials${suffix}`, {
  method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
});
const params = (id) => ({ params: Promise.resolve({ id }) });

test('provider metadata and preset scope lists', () => {
  const provider = getProvider('cloudflare');
  assert.equal(provider.category, 'cloud');
  assert.equal(provider.authType, 'oauth-mcp');
  assert.deepEqual(provider.fields, []);
  const base = 'offline_access user:read account:read';
  const read = `${base} zone.read dns.read workers-scripts.read workers-routes.read page.read workers-r2.read d1.read workers-kv-storage.read analytics.read`;
  assert.equal(profile.scope, read);
  assert.equal(cloudflareProfile('Edit').scope, `${read} dns.write workers-scripts.write workers-routes.write page.write workers-r2.write d1.write workers-kv-storage.write cache.purge`);
  assert.deepEqual(cloudflareProfile('Custom', 'dns.read, account:read\ndns.read read_1:foo-bar'), {
    preset: 'Custom', scope: `${base} dns.read read_1:foo-bar`,
  });
  assert.equal(cloudflareProfile('Custom', '').scope, base);
  for (const scope of ['DNS.READ', 'dns/read', 'dns;read', 'dns=read', 'dns💡', {}, null]) {
    assert.throws(() => cloudflareProfile('Custom', scope));
  }
  assert.throws(() => cloudflareProfile('Other'));
});

test('Custom profile POST validates the final scope limit at the field boundary', async (t) => {
  const results = [];
  for (const [length, expected] of [[16_345, 201], [16_346, 201], [16_347, 400], [16_384, 400], [16_385, 400]]) {
    const response = await profileRoute.POST(request('POST', {
      providerId: 'cloudflare', label: 'Custom boundary', oauth: { preset: 'Custom', customScopes: 'a'.repeat(length) },
    }));
    results.push(`${length} → ${response.status}`);
    const result = await response.json();
    assert.equal(response.status, expected);
    if (expected === 201) assert.equal(vault.getProfile(result.id).oauth.scope.length, length + 38);
    else assert.match(result.error, /16,384 characters/);
  }
  t.diagnostic(results.join('; '));
});

test('Gateway argv and stdin plans', () => {
  assert.deepEqual(c.cloudflareSetArgv(profile.scope), gatewayCliArgv(['mcp', 'set', 'cloudflare', JSON.stringify({
    url: 'https://mcp.cloudflare.com/mcp', transport: 'streamable-http', auth: 'oauth', oauth: { scope: profile.scope },
  })]));
  assert.deepEqual(c.cloudflareLoginArgv(), gatewayCliArgv(['mcp', 'login', 'cloudflare']));
  assert.deepEqual(c.cloudflareLogoutArgv(), gatewayCliArgv(['mcp', 'logout', 'cloudflare']));
  assert.deepEqual(c.cloudflareUnsetArgv(), gatewayCliArgv(['mcp', 'unset', 'cloudflare']));
  assert.deepEqual(c.cloudflareStatusArgv(), gatewayCliArgv(['mcp', 'status', '--verbose']));
  assert.deepEqual(c.cloudflareCallbackArgv().slice(4), gatewayCliArgv(['mcp', 'login', 'cloudflare', '--callback-url']));
  const patch = c.cloudflareOriginPatch(domain);
  assert.deepEqual(patch.argv, gatewayCliArgv(['config', 'patch', '--stdin']));
  assert.deepEqual(JSON.parse(patch.input), { gateway: { publicOrigin: domain } });
  assert.doesNotMatch(c.cloudflareCallbackArgv().join(' '), /fixture-code|\/oauth\/mcp\/callback/);
});

test('login output accepts only a standalone official authorization link', () => {
  const link = authorizeUrl(loopback);
  assert.equal(c.parseCloudflareAuthorizeUrl(`[state/sqlite] opened\nOpen this URL to authorize "cloudflare":\r\n  ${link}\r\nInstructions\n`), link);
  for (const invalid of ['', 'Open this URL:', link.replace('mcp.cloudflare.com/', 'mcp.cloudflare.com.evil.test/'),
    link.replace('/authorize?', '/login?'), `[state/sqlite] ${link}`, `${link}&access_token=invalid`, `${link}&code=unexpected`]) {
    assert.equal(c.parseCloudflareAuthorizeUrl(invalid), null);
  }
});

test('status ignores neighboring servers and SQLite lines and keeps the requested state', () => {
  for (const state of ['authorized', 'pending-authorization', 'unauthenticated']) {
    assert.equal(c.parseCloudflareStatus(`- other: stdio oauth\n  oauth: authorized\n${status(state)}- later: stdio oauth\n  oauth: authorized\n`), state);
  }
  assert.equal(c.parseCloudflareStatus('- cloudflare: streamable-http oauth\n[state/sqlite] opened\n  oauth: authorized\n'), 'authorized');
  assert.equal(c.parseCloudflareStatus('- cloudflare: streamable-http oauth\n- other: streamable-http oauth\n  oauth: authorized\n'), null);
  assert.equal(c.parseCloudflareStatus('- cloudflare: disabled oauth\n  oauth: per-requester, connected principals: 2\n'), 'unauthenticated');
  assert.equal(c.parseCloudflareStatus('- another: streamable-http oauth\n  oauth: authorized\n', 'another'), 'authorized');
  assert.equal(c.parseCloudflareStatus('  oauth: authorized\n'), null);
});

test('callback validates the exact origin and path, unique code and state, protocol and byte limit', (t) => {
  assert.equal(c.validateCloudflareCallback(callbackUrl(loopback), null), callbackUrl(loopback));
  assert.equal(c.validateCloudflareCallback(callbackUrl(domain), domain), callbackUrl(domain));
  assert.equal(c.validateCloudflareCallback(callbackUrl('https://AGENT.example.test'), domain), callbackUrl('https://AGENT.example.test'));
  const valid = callbackUrl(domain);
  for (const url of [
    valid.replace('agent.example', 'wrong.example'), valid.replace('.test/', '.test:8443/'), valid.replace('https:', 'http:'),
    valid.replace('/oauth/', '/other/'), valid.replace('/oauth/', '/a/../oauth/'), valid.replace('://', '://user@'),
    valid.replace('?code=fixture-code&', '?'), valid.replace('&state=fixture-state', ''), `${valid}&state=duplicate`,
    `${valid}&code=duplicate`, valid.replace('fixture-code', ''), `${valid}&error=denied`, `${valid}&access_token=unexpected`, `${valid}#`, `${valid}\n`, `${valid}${'a'.repeat(4096)}`,
    `${valid}&x=${'é'.repeat(2050)}`, 'javascript:alert(1)', 'file:///oauth/mcp/callback?code=c&state=s',
    callbackUrl('http://localhost:3000'), callbackUrl('http://127.0.0.1:3001'), null,
  ]) assert.equal(c.validateCloudflareCallback(url, domain), null);
  for (const [bytes, allowed] of [[4095, true], [4096, true], [4097, false]]) {
    const url = valid + 'a'.repeat(bytes - valid.length);
    assert.equal(c.validateCloudflareCallback(url, domain) !== null, allowed);
  }
  t.diagnostic('callback sizes: 4095 and 4096 accepted, 4097 refused; wrong port, duplicate state and empty code refused');
});

test('ready Domain mode sets a missing origin and leaves an existing one alone', () => {
  assert.deepEqual(c.chooseCloudflareOrigin(domain, null), { patch: domain, redirectOrigin: domain, pasteBack: false });
  assert.deepEqual(c.chooseCloudflareOrigin(domain, domain), { patch: null, redirectOrigin: domain, pasteBack: false });
  assert.deepEqual(c.chooseCloudflareOrigin(domain, manual), { patch: null, redirectOrigin: manual, pasteBack: true });
  assert.deepEqual(c.chooseCloudflareOrigin(null, domain), { patch: null, redirectOrigin: domain, pasteBack: true });
  assert.deepEqual(c.chooseCloudflareOrigin(null, null), { patch: null, redirectOrigin: loopback, pasteBack: true });
  assert.deepEqual(c.chooseCloudflareOrigin(`${domain}/not-an-origin`, null), { patch: null, redirectOrigin: loopback, pasteBack: true });
});

test('old or unknown OpenClaw is refused before delivery', async () => {
  for (const version of ['OpenClaw 2026.10.10', 'Unknown version', 'OpenClaw 2026.12.2', 'unknown (runtime compatibility 2027.1.1)', '2026.12.3']) {
    await assert.rejects(c.assertCloudflareVersion({ run: async () => version }), (e) =>
      e instanceof UnsupportedNativeVersionError && e.message === 'Cloudflare needs OpenClaw 2026.12.3 or later: update this agent first.');
  }
  await c.assertCloudflareVersion({ run: async () => 'OpenClaw 2026.12.3 (fixture)' });
});

test('effective config refuses foreign and unreadable values and recognizes an exact unset envelope', async (t) => {
  const read = (response) => ({ run: async (argv) => runConfigReader(argv, response) });
  const official = await c.readCloudflareServer(read(value(entry)));
  const missing = await c.readCloudflareServer(read(unset('mcp.servers.cloudflare')));
  assert.equal(official.server, 'official');
  assert.match(official.hash, /^[0-9a-f]{64}$/);
  assert.equal(missing.server, 'missing');

  for (const edited of [
    { ...entry, enabled: false },
    { ...entry, toolFilter: { include: ['example'] } },
    { ...entry, oauth: { ...entry.oauth, identity: 'per-requester', scope: 'different.scope' } },
  ]) {
    const config = await c.readCloudflareServer(read(value(edited)), { withStatus: true });
    assert.equal(config.state, 'unauthenticated');
    c.assertCloudflareServerOwnership(config, true);
    assert.throws(() => c.assertCloudflareServerOwnership(config, false), /Rev4a did not create/);
  }
  for (const server of [foreignEntry, { ...entry, auth: 'other' }, null]) {
    const config = await c.readCloudflareServer(read(value(server)));
    assert.equal(config.server, 'foreign');
    assert.throws(() => c.assertCloudflareServerOwnership(config, true), /Rev4a did not create/);
  }
  assert.throws(() => c.assertCloudflareServerOwnership(official, false), /Rev4a did not create/);
  c.assertCloudflareServerOwnership(missing, false);
  assert.equal(await c.readCloudflarePublicOrigin(read(unset('gateway.publicOrigin'))), null);
  assert.equal(await c.readCloudflarePublicOrigin(read(value('https://MANUAL.example.test'))), manual);
  assert.equal(await c.readCloudflarePublicOrigin(read(value(null))), '');
  for (const failure of [
    { status: 1, stdout: '{}' },
    { status: 1, stdout: JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Invalid config' } }) },
    { ...unset('gateway.publicOrigin'), status: 124 },
    unset('some.other.path'), unset('gateway.publicOrigin'), { status: 0, stdout: 'malformed' },
  ]) await assert.rejects(c.readCloudflareServer(read(failure)), /Could not read/);

  assert.equal(detection.detectCloudflareCredential('official', ['ref']).profileId, 'ref');
  assert.equal(detection.detectCloudflareCredential('official', []).present, true);
  assert.equal(detection.detectCloudflareCredential('official', []).profileId, null);
  assert.equal(detection.detectCloudflareCredential('foreign', ['ref']).present, false);
  assert.equal(detection.detectCloudflareCredential(null, ['ref']).present, null);
  t.diagnostic('effective config: official, foreign, exact unset accepted; unrelated failures refused; disabled, filtered and extra OAuth fields preserve ownership');
});

test('detached login compares redirect host case-insensitively and reports a safe mismatch', async (t) => {
  const calls = [];
  const file = '/root/.openclaw/.rev4a-cloudflare-login.a1a2a3a4a5';
  const exec = { run: async (argv) => {
    calls.push(argv);
    if (argv[0] === 'cat') return `${authorizeUrl('https://AGENT.example.test')}\n`;
    return argv[0] === 'sh' ? file : '';
  } };
  assert.deepEqual(await c.startCloudflareLogin(exec, c.chooseCloudflareOrigin(domain, domain)), {
    authorizeUrl: authorizeUrl('https://AGENT.example.test'), pasteBack: false,
  });
  assert.match(calls[0][2], /umask 077;.*mktemp.*&/);
  assert.deepEqual(calls[0].slice(5), c.cloudflareLoginArgv());
  assert.deepEqual(calls[1], ['cat', file]);
  assert.deepEqual(calls[2], ['rm', '-f', file]);
  await assert.rejects(c.startCloudflareLogin(exec, c.chooseCloudflareOrigin(domain, manual)), (error) => {
    assert.equal(error.message, "Cloudflare sign-in uses gateway.publicOrigin https://manual.example.test, which does not match this agent's address.");
    t.diagnostic(error.message);
    return true;
  });
  assert.deepEqual(calls.at(-1), ['rm', '-f', file]);

  let partialReads = 0;
  const partialExec = { run: async (argv) => {
    calls.push(argv);
    if (argv[0] === 'sh') return file;
    if (argv[0] === 'rm') return '';
    if (++partialReads === 1) return authorizeUrl(domain);
    throw new Error('injected read failure');
  } };
  await assert.rejects(c.startCloudflareLogin(partialExec, c.chooseCloudflareOrigin(domain, domain)), /Could not start/);
  assert.equal(partialReads, 2);
  assert.deepEqual(calls.at(-1), ['rm', '-f', file]);
  t.diagnostic('partial login output withheld; temporary file removed after read failure');

  const prefix = path.join(box, '.rev4a-cloudflare-login');
  const stale = prefix + '.aaaaaaaaaa';
  const fresh = prefix + '.bbbbbbbbbb';
  const unrelated = path.join(box, '.another-login.cccccccccc');
  for (const name of [stale, fresh, unrelated]) fs.writeFileSync(name, '');
  const old = new Date(Date.now() - 11 * 60_000);
  for (const name of [stale, unrelated]) fs.utimesSync(name, old, old);
  const run = spawnSync('sh', ['-c', calls[0][2], 'sh', prefix, 'true'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(fs.statSync(run.stdout.trim()).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(fresh) && fs.existsSync(unrelated));
  t.diagnostic('uppercase redirect accepted; private login file mode 0600; stale login file removed, fresh and unrelated files kept');
});

test('callback errors and even unstructured CLI error output never disclose the callback', async () => {
  const callback = callbackUrl(loopback);
  const exec = {
    run: async () => status('pending-authorization'),
    runWithInput: async (argv, input) => {
      assert.deepEqual(argv, c.cloudflareCallbackArgv());
      assert.equal(input, `${callback}\n`);
      throw new Error(`CLI echoed ${callback} then ${new URL(callback).searchParams.get('code')}`);
    },
  };
  await assert.rejects(c.finishCloudflareLogin(exec, callback), (e) => {
    assert.doesNotMatch(e.message, /fixture-code|oauth\/mcp\/callback/);
    return /could not be completed/.test(e.message);
  });
});

test('callback shell passes one complete argument through private stdin', (t) => {
  const callback = callbackUrl(loopback);
  const [sh, flag, script] = c.cloudflareCallbackArgv();
  const check = ['-e', 'process.exitCode = Number(process.argv.length !== 2 || process.argv[1] !== process.env.EXPECTED)'];
  for (const [input, expected] of [[callback + '\n', 0], ['', 1], [callback, 1]]) {
    const result = spawnSync(sh, [flag, script, 'sh', process.execPath, ...check], {
      input, encoding: 'utf8', env: { ...process.env, EXPECTED: callback },
    });
    assert.equal(result.status, expected);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
  t.diagnostic('callback stdin: full line → 0, empty → 1, missing newline → 1; stdout and stderr empty');
});

test('unconfirmed logout blocks unset, while unset works for operator changes that forbid logout', async (t) => {
  let current = entry;
  const calls = [];
  const exec = { run: async (argv) => {
    if (argv[0] === 'node') return runConfigReader(argv, current === undefined ? unset('mcp.servers.cloudflare') : value(current));
    if (argv.includes('logout')) {
      calls.push('logout');
      return 'partial output';
    }
    if (argv.includes('unset')) {
      calls.push('unset');
      current = undefined;
      return '';
    }
    assert.fail('Unexpected exec');
  } };
  await assert.rejects(c.removeCloudflareServer(exec), /Could not clear/);
  assert.deepEqual(calls, ['logout']);
  for (const edited of [
    { ...entry, enabled: false },
    { ...entry, oauth: { ...entry.oauth, identity: 'per-requester' } },
    { ...entry, oauth: { ...entry.oauth, authProfileId: 'fixture' } },
  ]) {
    calls.length = 0;
    current = edited;
    assert.equal(await c.removeCloudflareServer(exec), 'removed');
    assert.deepEqual(calls, ['unset']);
  }
  t.diagnostic('unconfirmed shared logout → no unset; disabled, per-requester and auth-profile entries → unset and verified absence');
});

test('assignment flow protects effective config, honors removal and skips automatic delivery', async (t) => {
  const agentId = 'agent_cloudflare';
  const id = vault.createProfile('cloudflare', 'Test profile', { ...profile, ignored: 'unexpected-field' });
  const sibling = vault.createProfile('cloudflare', 'Other', cloudflareProfile('Edit'));
  assert.deepEqual(vault.getProfile(id).oauth, profile);
  assert.equal(vault.getProfile(id).secretMasked, 'Read');
  assert.deepEqual(vault.getSecret(id), profile);

  const file = '/root/.openclaw/.rev4a-cloudflare-login.a1a2a3a4a5';
  const names = [];
  let config = {};
  let version = 'OpenClaw 2026.10.10 (fixture)';
  let state = 'unauthenticated';
  const fixture = {
    origin: domain,
    skill: 0,
    reads: 0,
    failReadback: false,
    exec: async (container, argv, opts) => {
      assert.equal(container, agentId);
      if (argv[0] === 'node') {
        fixture.reads++;
        const key = argv[3];
        const data = key === 'mcp.servers.cloudflare' ? config.server : config.publicOrigin;
        const response = data === undefined ? unset(key) : value(data);
        return runConfigReader(argv, response, state);
      }
      if (argv[0] === 'cat') return authorizeUrl(config.publicOrigin ?? loopback) + '\n';
      if (argv[0] === 'rm') return '';
      if (argv.includes('--version')) return version;
      if (argv.includes('set')) {
        names.push('set');
        assert.equal(opts.timeoutMs, OPENCLAW_RELOAD_TIMEOUT_MS);
        config.server = JSON.parse(argv.at(-1));
        if (fixture.failReadback) throw new Error('simulated reload timeout');
        return '';
      }
      if (argv.includes('status')) return status(state);
      if (argv.includes('login')) {
        names.push('login');
        state = 'pending-authorization';
        return file;
      }
      if (argv.includes('logout')) {
        names.push('logout');
        state = 'unauthenticated';
        return 'MCP OAuth credentials cleared for "cloudflare".';
      }
      if (argv.includes('unset')) {
        names.push('unset');
        assert.equal(opts.timeoutMs, OPENCLAW_RELOAD_TIMEOUT_MS);
        delete config.server;
        return '';
      }
      assert.fail('Unexpected exec');
    },
    input: async (container, argv, input, opts) => {
      assert.equal(container, agentId);
      if (argv.includes('patch') && JSON.parse(input).skills) {
        const entry = JSON.parse(input).skills.entries[c.CLOUDFLARE_SKILL];
        names.push(entry ? 'skill-on' : 'skill-off');
        assert.deepEqual(entry, entry ? { enabled: true } : null);
        return '';
      }
      if (argv.includes('patch')) {
        names.push('patch');
        assert.equal(opts.timeoutMs, OPENCLAW_RELOAD_TIMEOUT_MS);
        config.publicOrigin = JSON.parse(input).gateway.publicOrigin;
        if (fixture.failReadback) throw new Error('simulated reload timeout');
        return '';
      }
      assert.deepEqual(argv, c.cloudflareCallbackArgv());
      assert.equal(input, callbackUrl(domain) + '\n');
      names.push('callback');
      state = 'authorized';
      return '';
    },
  };
  globalThis.cloudflareTest = fixture;
  try {
    assert.match((await delivery.enableAssignment(id, agentId)).error, /update this agent first/);
    version = 'OpenClaw 2026.12.3 (fixture)';
    for (const existing of [entry, foreignEntry]) {
      // Only the effective snapshot discloses these values when the root uses $include.
      config = { server: existing, publicOrigin: manual };
      assert.match((await delivery.enableAssignment(id, agentId)).error, /Rev4a did not create/);
      assert.equal(assignments.getAssignment(id, agentId), null);
    }
    assert.deepEqual(names, []);
    assert.equal(fixture.skill, 0);
    t.diagnostic('included foreign entry: Connect refused, writes=0, assignment absent, manual Gateway origin preserved');

    config = {};
    fixture.failReadback = true;
    const result = await delivery.enableAssignment(id, agentId);
    fixture.failReadback = false;
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(names, ['set', 'patch', 'skill-on', 'login']);
    assert.equal(result.pasteBack, false);
    assert.equal(result.oauthState, 'pending-authorization');
    assert.equal(result.authorizeUrl, authorizeUrl(domain));
    const statusRequest = () => statusRoute.GET(request('GET', undefined, `?agentId=${agentId}`), params(id));
    const callbackRequest = (url, profileId = id) => callbackRoute.POST(request('POST', { agentId, url }), params(profileId));
    fixture.denied = true;
    assert.equal((await statusRequest()).status, 401);
    assert.equal((await callbackRequest(callbackUrl(domain))).status, 401);
    fixture.denied = false;
    const reads = fixture.reads;
    assert.deepEqual(await (await statusRequest()).json(), { state: 'pending-authorization' });
    assert.equal(fixture.reads - reads, 1);
    assert.equal((await callbackRequest(callbackUrl(domain), sibling)).status, 400);
    assert.equal((await callbackRequest(callbackUrl(manual))).status, 400);
    const callback = await callbackRequest(callbackUrl(domain));
    assert.equal(callback.status, 200);
    assert.equal(callback.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await callback.json(), { state: 'authorized' });
    assert.equal((await revealRoute.POST(request('POST'), params(id))).status, 404);
    assert.equal(await delivery.cloudflareAssignmentStatus(id, agentId), 'authorized');
    assert.match((await delivery.enableAssignment(sibling, agentId)).error, /other Cloudflare profile/);
    t.diagnostic('matching read-back recovered set and origin patch timeouts; status used 1 container exec; OAuth routes returned 401, 400 and 200 authorized/no-store as expected');

    assignments.setAssignmentError(id, agentId, 'docker exec timed out or was killed');
    const before = assignments.getAssignment(id, agentId);
    await delivery.reapplyAssignments(agentId);
    await delivery.reapplyWhenReady(agentId, 1);
    assert.deepEqual(assignments.getAssignment(id, agentId), before);
    const pending = { ...before, enabled: false, pendingRemoval: true, lastError: 'gateway token mismatch' };
    assert.equal(delivery.selectCredentialStartupRepairs([before, pending], () => 'cloudflare').size, 0);
    assert.deepEqual(names, ['set', 'patch', 'skill-on', 'login', 'callback']);

    config.server = { ...entry, toolFilter: { include: ['example'] }, oauth: { ...entry.oauth, identity: 'shared' } };
    assert.equal(await delivery.cloudflareAssignmentStatus(id, agentId), 'authorized');
    const off = await delivery.disableAssignment(id, agentId);
    assert.equal(off.status, 'ok', off.error);
    assert.match(off.warning, /revoke the grant/);
    assert.deepEqual(names, ['set', 'patch', 'skill-on', 'login', 'callback', 'logout', 'unset', 'skill-off']);
    assert.equal(assignments.getAssignment(id, agentId).enabled, false);
    assert.equal(config.publicOrigin, domain);

    config = { publicOrigin: 'https://MANUAL.example.test' };
    const manualResult = await delivery.enableAssignment(id, agentId);
    assert.equal(manualResult.status, 'ok', manualResult.error);
    assert.equal(manualResult.pasteBack, true);
    assert.deepEqual(names.slice(-3), ['set', 'skill-on', 'login']);
    assert.equal(config.publicOrigin, 'https://MANUAL.example.test');

    // intentOnly while Rev4a's own entry is still on the agent removes it for real (no live leftover).
    const realIntent = await assignmentRoute.PUT(request('PUT', { agent: agentId, enabled: false, intentOnly: true }), params(id));
    assert.equal(realIntent.status, 200);
    assert.equal((await realIntent.json()).results[0].status, 'ok');
    assert.ok(names.slice(-3).includes('unset'), names.join(','));
    assert.equal(names.at(-1), 'skill-off');
    assert.equal(assignments.getAssignment(id, agentId).enabled, false);
    const again = await delivery.enableAssignment(id, agentId);
    assert.equal(again.status, 'ok', again.error);

    config.server = foreignEntry;
    const mutations = names.length;
    const beforeIntent = fixture.reads;
    const intent = await assignmentRoute.PUT(request('PUT', { agent: agentId, enabled: false, intentOnly: true }), params(id));
    const { results } = await intent.json();
    assert.equal(intent.status, 200);
    assert.equal(results[0].status, 'ok');
    assert.equal(results[0].warning, c.CLOUDFLARE_CHANGED_NOTICE);
    // One effective-config read proves the entry is no longer Rev4a's before only the intent is cleared.
    assert.equal(fixture.reads, beforeIntent + 1);
    assert.equal(names.length, mutations);
    assert.equal(assignments.getAssignment(id, agentId).pendingRemoval, false);

    // Both an enabled assignment and a row left pending by an earlier release use this path.
    assignments.recordAssignment(id, agentId, { enabled: true, ok: true });
    const replaced = await delivery.disableAssignment(id, agentId);
    assert.equal(replaced.warning, c.CLOUDFLARE_CHANGED_NOTICE);
    assert.equal(assignments.getAssignment(id, agentId).enabled, false);
    assignments.recordAssignment(id, agentId, { enabled: false, ok: false, pendingRemoval: true });
    const deleted = await profileIdRoute.DELETE(request('DELETE'), params(id));
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).warning, c.CLOUDFLARE_CHANGED_NOTICE);
    assert.equal(assignments.getAssignment(id, agentId), null);
    assert.equal(vault.getProfile(id), null);
    assert.equal(config.server, foreignEntry);
    assert.equal(names.length, mutations);
    t.diagnostic('intentOnly: ok, pendingRemoval=false, container execs=0; switch-off: ok; DELETE: 200; replacement preserved, container writes=0');
  } finally {
    delete globalThis.cloudflareTest;
  }
});
