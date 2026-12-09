#!/usr/bin/env node
/** BUG-68: run the login with the Gateway token and keep cancellation working. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as gateway from '../lib/gateway-cli.ts';

const source = readFileSync(new URL('../lib/subscription-login.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source + '\nexport { LOGIN_CMD, KILL_LOGIN_SCRIPT };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exports = {};
vm.runInNewContext(outputText, { exports, require: (name) => name === '@/lib/gateway-cli' ? gateway : {} });
const { LOGIN_CMD, KILL_LOGIN_SCRIPT } = exports;

const login = 'openclaw models auth login --provider openai --device-code';
assert.equal(LOGIN_CMD, `${gateway.GATEWAY_TOKEN_SNIPPET}; timeout 900 script -e -qfc "${login}" /dev/null`);
execFileSync('sh', ['-n', '-c', LOGIN_CMD]);
execFileSync('sh', ['-n', '-c', KILL_LOGIN_SCRIPT]);
console.log('ok   exports the Gateway token before the unchanged device-code command and TTY wrapper');

const pattern = KILL_LOGIN_SCRIPT.match(/case "\$c" in (.+?)\) \[/)?.[1];
assert.ok(pattern, 'the kill script has a case pattern for cmdline');
function matches(argv) {
  // /proc/<pid>/cmdline ends each argument with NUL. The kill script turns each NUL into a space.
  const cmdline = `${argv.join('\0')}\0`.replaceAll('\0', ' ');
  return execFileSync('sh', ['-c', `case "$1" in ${pattern}) echo match;; esac`, 'sh', cmdline], { encoding: 'utf8' }) === 'match\n';
}

const scriptArgv = ['script', '-e', '-qfc', login, '/dev/null'];
for (const [label, argv] of [
  ['OpenClaw process', login.split(' ')],
  ['TTY wrapper', scriptArgv],
  ['timeout wrapper', ['timeout', '900', ...scriptArgv]],
  ['container shell', ['sh', '-c', LOGIN_CMD]],
]) {
  assert.equal(matches(argv), true, `${label} matches`);
}
assert.equal(matches(['sh', '-c', KILL_LOGIN_SCRIPT]), false, 'the quote splitting the phrase keeps the kill shell out of the match');
assert.equal(matches(login.replace('openai', 'anthropic').split(' ')), false, 'another provider is spared');
console.log('ok   the kill pattern matches the login and its wrappers, and spares its own shell');
