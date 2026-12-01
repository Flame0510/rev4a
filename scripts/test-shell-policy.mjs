#!/usr/bin/env node
import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getShellPolicy, shellPolicies } from '../lib/shell-policy.js';

const app = fileURLToPath(new URL('../app/', import.meta.url));
const pages = new Set(globSync('**/page.tsx', { cwd: app }).map((file) =>
  '/' + file.split(/[/\\]/).slice(0, -1).filter((part) => !part.startsWith('(') && !part.startsWith('@')).join('/'),
));

for (const pathname of pages) {
  assert.ok(Object.hasOwn(shellPolicies, pathname), `Add an explicit shell policy for ${pathname} in lib/shell-policy.js`);
}
assert.deepEqual(Object.keys(shellPolicies).sort(), [...pages].sort(), 'Remove policies for pages that no longer exist');
console.log(`ok   explicit shell policies for all ${pages.size} pages`);

const flow = { layout: 'flow', chrome: 'dashboard', guarded: true, wizard: true, pulse: true };
const legacy = { ...flow, layout: 'legacy' };
const bare = { layout: 'legacy', chrome: 'none', guarded: false, wizard: false, pulse: false };

const migrated = {
  '/': flow,
  '/agents/create': flow,
  '/config': flow,
  '/containers': flow,
  '/costs': flow,
  '/credentials': flow,
  '/gateway': flow,
  '/login': bare,
  '/remote-access': flow,
  '/setup': bare,
  '/subscriptions': flow,
  '/system': flow,
  '/wizard': bare,
};
for (const pathname of pages) {
  assert.deepEqual(getShellPolicy(pathname), migrated[pathname] ?? legacy, `Shell policy for ${pathname}`);
}

assert.deepEqual(getShellPolicy('/containers/terminal/agent_test'), legacy);
for (const pathname of ['/future-route', '/containers/terminal', '/containers/terminal/agent_test/extra']) {
  assert.deepEqual(getShellPolicy(pathname), flow, `${pathname} defaults to guarded flow with both launchers`);
}
console.log('ok   layout defaults, terminal matcher, guard, chrome and launcher flags');
