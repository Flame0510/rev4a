#!/usr/bin/env node
/** Retired OpenClaw versions (lib/agent-versions.json): never offered, still usable by the agents that have them. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const table = require('../lib/agent-versions.json');
const source = fs.readFileSync(new URL('../lib/agent-versions.ts', import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
  exports, process: { env: {} },
  require: (id) => id === './agent-versions.json' ? table : require('../lib/image-revision.js'),
});
const versions = exports;
const retired = table.retired.map((v) => v.version);

test('two or three versions are supported, newest first, and no version is listed twice', () => {
  const supported = table.supported.map((v) => v.version);
  assert.ok(supported.length >= 2 && supported.length <= 3, `${supported.length} supported versions: CONTRIBUTING.md keeps two or three`);
  assert.deepEqual([...supported].sort((a, b) => versions.compareVersions(b, a)), supported);
  const all = [...supported, ...retired];
  assert.equal(new Set(all).size, all.length);
});

test('a retired version is known, pinned and flagged, but not supported', () => {
  for (const version of retired) {
    assert.equal(versions.isSupportedVersion(version), false);
    assert.equal(versions.isKnownVersion(version), true);
    assert.equal(versions.isRetiredVersion(version), true);
    assert.match(versions.registryImageTag(version), new RegExp(`^${version.replaceAll('.', '\\.')}-[0-9a-f]{7}$`));
  }
});

test('only a readable version older than every supported one is flagged', () => {
  assert.equal(versions.isRetiredVersion('2026.7.1-2'), true);
  for (const version of [...table.supported.map((v) => v.version), '2026.11.2', '2099.1.1', null, undefined, '', 'unknown']) {
    assert.equal(versions.isRetiredVersion(version), false, String(version));
  }
  assert.equal(versions.isKnownVersion('2026.7.1-2'), false);
});
