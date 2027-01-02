#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

// Load the production helpers without rendering the modal or initializing the UI barrel.
const source = readFileSync(new URL('../app/credentials/GithubTokenNotice.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});
const helpers = {};
const require = createRequire(import.meta.url);
new Function('exports', 'require', outputText)(helpers, (id) => id === '@/app/components/ui' ? {} : require(id));
const { mergeGithubTokenEntries, githubTokenRows, githubTokenRestartTarget } = helpers;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`ok   ${name}`); };

test('one notice merges multiple agents and deduplicates a later action', () => {
  const initial = mergeGithubTokenEntries([], ['agent-a', 'agent-b', 'agent-a'], 'profile-1');
  const next = mergeGithubTokenEntries(initial, ['agent-b', 'agent-c'], 'profile-2');
  assert.deepEqual(next.map(({ container, profileId }) => [container, profileId]), [
    ['agent-a', 'profile-1'], ['agent-b', 'profile-2'], ['agent-c', 'profile-2'],
  ]);
  assert.equal(next[0], initial[0]);
  assert.notEqual(next[1], initial[1], 'an in-flight restart must not clear a newer notice entry');
});

test('rows use display names, fall back to IDs, and distinguish stopped from unknown', () => {
  const entries = mergeGithubTokenEntries([], ['agent-a', 'agent-b', 'agent-c'], 'profile-1');
  assert.deepEqual(githubTokenRows(entries, {
    'agent-a': { displayName: 'Writer', running: true },
    'agent-b': { displayName: null, running: false },
  }).map(({ label, stopped }) => [label, stopped]), [['Writer', false], ['agent-b', true], ['agent-c', false]]);
});

test('inventory resolves lifecycle IDs regardless of cached power state', () => {
  const agents = [
    { container: 'agent-a', agentId: 'lifecycle-a', running: true },
    { container: 'agent-b', agentId: 'lifecycle-b', running: false },
  ];
  assert.equal(githubTokenRestartTarget('agent-a', agents), 'lifecycle-a');
  assert.equal(githubTokenRestartTarget('agent-b', agents), 'lifecycle-b');
  assert.equal(githubTokenRestartTarget('agent-c', agents), null);
});
console.log(`\n${passed} passed`);
