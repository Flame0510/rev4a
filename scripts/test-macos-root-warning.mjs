import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { macosRootWarning } from '../lib/macos-root-warning.js';

const dataDir = '/var/root/.config/rev4a';

test('no warning off macOS or when not root', () => {
  assert.deepEqual(macosRootWarning({ platform: 'linux', isRoot: true, dataDir }), []);
  assert.deepEqual(macosRootWarning({ platform: 'win32', isRoot: true, dataDir }), []);
  assert.deepEqual(macosRootWarning({ platform: 'darwin', isRoot: false, sudoUser: 'alice', dataDir }), []);
});

test('root on macOS warns, names the data directory and the fix', () => {
  const lines = macosRootWarning({ platform: 'darwin', isRoot: true, dataDir });
  assert.ok(lines.length > 0);
  const text = lines.join('\n');
  assert.match(text, /without sudo/);
  assert.ok(text.includes(dataDir));
  assert.match(text, /run: rev4a serve$/m);
  assert.doesNotMatch(text, /started with sudo by/);
});

test('names the sudo user, but not when it is root itself', () => {
  assert.match(macosRootWarning({ platform: 'darwin', isRoot: true, sudoUser: 'alice', dataDir })[0], /started with sudo by alice/);
  assert.doesNotMatch(macosRootWarning({ platform: 'darwin', isRoot: true, sudoUser: 'root', dataDir })[0], /started with sudo/);
});

test('rev4a serve prints the warning before it starts the services', () => {
  const cli = fs.readFileSync(fileURLToPath(new URL('../bin/rev4a.js', import.meta.url)), 'utf8');
  const serve = cli.slice(cli.indexOf("if (cmd === 'serve')"));
  const warn = serve.indexOf('macosRootWarning(');
  assert.ok(warn > 0, 'serve calls macosRootWarning');
  assert.ok(warn < serve.indexOf('supervise(port)'), 'the warning comes before supervise');
});
