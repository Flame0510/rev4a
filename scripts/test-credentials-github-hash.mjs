#!/usr/bin/env node
// Runs the real in-container GitHub digest script (managed.ts) in a child Node against fixture
// hosts.yml files: only the token under the top-level github.com key may produce a digest.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = readFileSync(new URL('../lib/credentials/managed.ts', import.meta.url), 'utf8');
const script = /GITHUB_PROFILE_HASH_SCRIPT = String\.raw`([\s\S]*?)`;/.exec(source)?.[1];
assert.ok(script && script.includes("'/root/.openclaw/credentials/github/agents'"), 'digest script found');
const digest = (t) => createHash('sha256').update(t, 'utf8').digest('hex').slice(0, 12);

const root = mkdtempSync(join(tmpdir(), 'rev4a-gh-hash-'));
let passed = 0;
// OpenClaw's profile id shape; directories 0700 and hosts.yml 0600, as OpenClaw writes them.
const PROFILE = 'ghp_' + '0123456789abcdef'.repeat(2);
function run(files, profileId = PROFILE) {
  const base = join(root, String(passed), 'agents');
  for (const [dir, text] of Object.entries(files)) {
    mkdirSync(join(base, dir, profileId), { recursive: true, mode: 0o700 });
    chmodSync(join(base, dir, profileId), 0o700);
    if (text !== null) writeFileSync(join(base, dir, profileId, 'hosts.yml'), text, { mode: 0o600 });
  }
  const code = script.replace("'/root/.openclaw/credentials/github/agents'", JSON.stringify(base));
  try { return execFileSync(process.execPath, ['-e', code, '--', profileId], { encoding: 'utf8' }); }
  catch { return 'EXIT!=0'; }
}
function check(name, files, expected, profileId) {
  try { assert.equal(run(files, profileId), expected, name); console.log(`ok   ${name}`); passed++; }
  catch (e) { console.log(`FAIL ${name}`); throw e; }
}
try {
  const gh = 'github.com:\n    users:\n        bot: {}\n    oauth_token: ghp_SECRET\n    user: bot\n    git_protocol: https\n';
  check('token under github.com', { a: gh }, digest('ghp_SECRET'));
  check('quoted token and CRLF', { a: 'github.com:\r\n    oauth_token: "ghp_SECRET"\r\n' }, digest('ghp_SECRET'));
  check('same token in two agent dirs', { a: gh, b: gh }, digest('ghp_SECRET'));
  check('different tokens in two dirs', { a: gh, b: gh.replace('SECRET', 'OTHER') }, 'EXIT!=0');
  check('token under another host only', { a: 'github.com:\n    user: bot\nghe.example.com:\n    oauth_token: ghp_SECRET\n' }, 'EXIT!=0');
  check('token inside a metadata block', { a: 'meta:\n    oauth_token: ghp_SECRET\ngithub.com:\n    user: bot\n' }, 'EXIT!=0');
  check('top-level oauth_token (not indented)', { a: 'oauth_token: ghp_SECRET\n' }, 'EXIT!=0');
  // The shape OpenClaw 2026.12.3 really writes: the token at host level and again under users.<login>.
  check('real 12.3 shape: same token twice under github.com', { a: 'github.com:\n  user: bot\n  oauth_token: ghp_SECRET\n  users:\n    bot:\n      oauth_token: ghp_SECRET\n' }, digest('ghp_SECRET'));
  check('two different token lines under github.com', { a: 'github.com:\n    oauth_token: ghp_A\n    oauth_token: ghp_B\n' }, 'EXIT!=0');
  check('profile dir without hosts.yml', { a: null }, 'EXIT!=0');
  check('no agents dir at all (no digest)', {}, 'EXIT!=0');
  check('invalid profile id', { a: gh }, 'EXIT!=0', '../evil');
  // REG (2026-12-28): damaged profiles. Any doubt must print no digest, so the caller delivers.
  check('REG damaged: empty hosts.yml', { a: '' }, 'EXIT!=0');
  check('REG damaged: github.com key with no token', { a: 'github.com:\n    user: bot\n' }, 'EXIT!=0');
  check('REG damaged: empty oauth_token value', { a: 'github.com:\n    oauth_token: ""\n' }, 'EXIT!=0');
  check('REG damaged: binary garbage', { a: '\u0000\u0001\uFFFD' }, 'EXIT!=0');
  {
    const name = 'REG damaged: hosts.yml is a directory';
    const base = join(root, 'dir-case', 'agents');
    mkdirSync(join(base, 'a', PROFILE, 'hosts.yml'), { recursive: true, mode: 0o700 });
    chmodSync(join(base, 'a', PROFILE), 0o700);
    const code = script.replace("'/root/.openclaw/credentials/github/agents'", JSON.stringify(base));
    let out; try { out = execFileSync(process.execPath, ['-e', code, '--', PROFILE], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { out = 'EXIT!=0'; }
    assert.equal(out, 'EXIT!=0', name); console.log(`ok   ${name}`); passed++;
  }
  // A truncated token gives a different digest, so the caller delivers a fresh profile.
  assert.equal(run({ a: gh.replace('ghp_SECRET', 'ghp_SEC') }), digest('ghp_SEC'));
  assert.notEqual(digest('ghp_SEC'), digest('ghp_SECRET'));
  console.log('ok   REG damaged: truncated token never matches the stored token'); passed++;
  // OpenClaw's exec launcher reads only hosts.yml (dist/agents/github-exec-launcher.js), so a
  // profile without config.yml is usable and skipping it is correct. Permission, link and YAML
  // damage is NOT covered here: see test-credentials-github-unusable-profile.mjs.
  check('REG: config.yml is not read; hosts.yml alone gives the digest', { a: gh }, digest('ghp_SECRET'));
  console.log(`${passed} passed`);
} finally { rmSync(root, { recursive: true, force: true }); }
