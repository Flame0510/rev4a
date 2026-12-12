#!/usr/bin/env node
/**
 * Tests for how the agent image hands the token to the gateway (SEC-13) and for the
 * multi-arch publishing workflow (IMG-2). No Docker, no network. Run
 *
 *   node scripts/test-gateway-auth-entrypoint.mjs
 *
 * agent-templates/base-image/rev4a-gateway-auth decides between the environment (no
 * gateway.auth in openclaw.json) and --token (a config that sets its own auth, or one
 * that cannot be read). The entrypoint wiring and the workflow are checked as text.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const helper = path.join(root, 'agent-templates/base-image/rev4a-gateway-auth');
const reader = path.join(root, 'agent-templates/base-image/rev4a-openclaw-config.js');
const tmp = mkdtempSync(path.join(tmpdir(), 'rev4a-gwauth-'));
const bin = path.join(tmp, 'bin');
const pkg = path.join(tmp, 'openclaw-package');
const json5 = path.join(pkg, 'node_modules', 'json5');
mkdirSync(bin);
mkdirSync(json5, { recursive: true });
writeFileSync(path.join(pkg, 'package.json'), '{}');
writeFileSync(path.join(pkg, 'openclaw.cjs'), '', { mode: 0o755 });
symlinkSync(path.join(pkg, 'openclaw.cjs'), path.join(bin, 'openclaw'));
// Only the JSON5 syntax used by the fixtures is needed here.
writeFileSync(path.join(json5, 'index.js'), String.raw`
exports.parse = (text) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')
  .replace(/([{,]\s*)(\w+)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, '$1'));
`);
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
function decide(content, configReader = reader) {
  const file = path.join(tmp, 'openclaw.json');
  if (content === null) rmSync(file, { force: true }); else writeFileSync(file, content);
  return execFileSync(process.execPath, [helper], {
    env: { PATH: bin, REV4A_OPENCLAW_CONFIG: file, REV4A_OPENCLAW_CONFIG_READER: configReader },
    encoding: 'utf8',
  }).trim();
}

test('no config file: environment', () => assert.equal(decide(null), 'env'));
test('config without gateway.auth: environment', () => assert.equal(decide('{"gateway":{"mode":"local"}}'), 'env'));
test('empty gateway.auth object: environment', () => assert.equal(decide('{"gateway":{"auth":{}}}'), 'env'));
test('auth.mode "token" alone: environment', () => assert.equal(decide('{"gateway":{"auth":{"mode":"token"}}}'), 'env'));
test('gateway.auth.token set: --token', () => assert.equal(decide('{"gateway":{"auth":{"token":"x"}}}'), 'token configured'));
test('gateway.auth.password set: --token', () => assert.equal(decide('{"gateway":{"auth":{"password":"x"}}}'), 'token configured'));
test('non-token auth mode: --token', () => assert.equal(decide('{"gateway":{"auth":{"mode":"password"}}}'), 'token configured'));
test('JSON5 config without gateway.auth: environment', () => {
  assert.equal(decide('// local gateway\n{gateway: {mode: "local",},}'), 'env');
});
test('JSON5 config with gateway.auth.token: --token', () => {
  assert.equal(decide('// explicit auth\n{gateway: {auth: {token: "x",},},}'), 'token configured');
});
test('unreadable config: --token', () => assert.equal(decide('{ not json'), 'token unreadable'));
test('config that is not an object: --token', () => {
  for (const text of ['null', '[]', '1']) assert.equal(decide(text), 'token unreadable');
});
test('missing reader retains strict JSON behavior', () => {
  const missing = path.join(tmp, 'missing-reader.js');
  assert.equal(decide('{"gateway":{"mode":"local"}}', missing), 'env');
  assert.equal(decide('{gateway: {mode: "local",},}', missing), 'token unreadable');
});
test('the helper never prints a token', () => {
  assert.ok(!decide('{"gateway":{"auth":{"token":"SECRET-VALUE"}}}').includes('SECRET'));
});
test('unavailable JSON5 parser leaves JSON5 unreadable and strict JSON working', () => {
  writeFileSync(path.join(json5, 'index.js'), "require('./missing.js');\n");
  assert.equal(decide('{gateway: {mode: "local",},}'), 'token unreadable');
  assert.equal(decide('{"gateway":{"mode":"local"}}'), 'env');
});

const entry = readFileSync(path.join(root, 'agent-templates/base-image/entrypoint.sh'), 'utf8');
test('entrypoint: env path exports the token and execs without --token', () => {
  const envBranch = entry.slice(entry.indexOf('  env)'), entry.indexOf('"token configured")'));
  assert.match(envBranch, /export OPENCLAW_GATEWAY_TOKEN="\$AGENT_TOKEN"/);
  assert.match(envBranch, /exec openclaw gateway [^\n]*--allow-unconfigured/);
  assert.ok(!envBranch.includes('--token'));
});
test('entrypoint: fallback keeps --token', () => assert.match(entry, /\nexec openclaw gateway [^\n]*--token "\$\{AGENT_TOKEN\}"/));
test('entrypoint: logs never contain the token variable', () => {
  for (const line of entry.split('\n')) if (/^\s*echo "\[entrypoint\]/.test(line)) assert.ok(!line.includes('AGENT_TOKEN'), line);
});
test('Dockerfile installs the auth helper and the shared config reader', () => {
  const d = readFileSync(path.join(root, 'agent-templates/base-image/Dockerfile'), 'utf8');
  assert.match(d, /COPY rev4a-gateway-auth \/usr\/local\/sbin\/rev4a-gateway-auth/);
  assert.match(d, /COPY rev4a-openclaw-config\.js \/usr\/local\/lib\/rev4a\/openclaw-config\.js/);
  assert.match(d, /chmod 0644 \/usr\/local\/lib\/rev4a\/openclaw-config\.js/);
});

const wf = readFileSync(path.join(root, '.github/workflows/build-agent-image.yml'), 'utf8');
test('workflow builds both platforms natively', () => {
  assert.match(wf, /platform: linux\/amd64\s+runner: ubuntu-latest/);
  assert.match(wf, /platform: linux\/arm64\s+runner: ubuntu-24\.04-arm/);
  assert.ok(!/setup-qemu/.test(wf));
});
test('workflow pushes by digest and merges after the build', () => {
  assert.match(wf, /push-by-digest=true,name-canonical=true,push=true/);
  assert.match(wf, /merge:\s+needs: \[prepare, build\]/);
  assert.match(wf, /docker buildx imagetools create \$TAGARGS \$SOURCES/);
  assert.match(wf, /imagetools inspect/);
});
test('workflow keeps the revision label on both platforms and the tag rules', () => {
  assert.match(wf, /IMAGE_REVISION=\$\{\{ needs\.prepare\.outputs\.revision \}\}/);
  assert.match(wf, /\$\{VERSION\}-\$\{GITHUB_SHA::7\}/);
  assert.match(wf, /promote_latest/);
});
test('workflow retag is multi-arch safe', () => {
  assert.match(wf, /imagetools create -t "\$\{BASE\}:\$\{V\}" "\$\{BASE\}:latest"/);
  assert.ok(!/docker pull/.test(wf));
});

test('workflow validates the whole version string and keeps step outputs out of script text', () => {
  // grep -E matches line by line: a second line would pass. Bash [[ =~ ]] checks the whole string.
  assert.ok(!/grep -Eq/.test(wf));
  assert.equal((wf.match(/\[\[ ! "\$(VERSION|V)" =~ \^\[0-9\]\+/g) ?? []).length, 2);
  assert.equal((wf.match(/== \*"\$NL"\*/g) ?? []).length, 2);
  // No ${{ }} expression inside a run: script (only env:, with: and similar keys carry them).
  const scripts = wf.split(/\n(?=\s*- name:)/).flatMap((step) => {
    const m = step.match(/\n\s+run: \|?\n?([\s\S]*?)(?=\n\s{6,8}[a-z-]+:|$)/);
    return m ? [m[1]] : [];
  });
  for (const body of scripts) assert.ok(!/\$\{\{/.test(body), `expression in a run script: ${body.slice(0, 80)}`);
});

rmSync(tmp, { recursive: true, force: true });
if (failed) { console.log(`${failed} failed`); process.exit(1); }
