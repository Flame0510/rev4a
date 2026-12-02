#!/usr/bin/env node
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const readSource = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const compile = (file) => ts.transpileModule(readSource(file), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function load(code, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, setTimeout, clearTimeout,
    require: (name) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

const versions = load(compile('lib/agent-versions.ts'), {
  './agent-versions.json': require('../lib/agent-versions.json'),
  './image-revision': require('../lib/image-revision.js'),
});
const imagesCode = compile('lib/agent-images.ts');
const version = '2026.10.10';
const versionRef = 'openclaw-agent-base:2026.10.10';
const revisionRef = 'openclaw-agent-base:2026.10.10-rev.062f7d6';
const identityRef = 'openclaw-agent-base:2026.10.10-rev.0123456789ab';
const runningImageId = `sha256:${'0123456789abcdef'.repeat(4)}`;
const container = { Image: runningImageId, Config: { Image: versionRef } };
const runningImage = (tags) => ({
  Id: runningImageId,
  RepoTags: tags,
  Labels: { 'org.opencontainers.image.version': version },
});
const newerImage = { Id: `sha256:${'f'.repeat(64)}`, RepoTags: [versionRef] };
const imagePath = `/images/${encodeURIComponent(runningImageId)}/json`;
const configuredFallback = 'openclaw-agent-base:2026.9.9';
const legacyContainer = { ...container, Config: { Image: configuredFallback } };

function harness(listings, { inspect = 'missing' } = {}) {
  let listReads = 0;
  const inspections = [];
  const commands = [];
  const { resolveEditImage } = load(imagesCode, {
    '@/lib/agent-versions': versions,
    '@/lib/docker-exec': { dockerExecNoFail: () => assert.fail('Unexpected exec') },
    '@/lib/docker-socket': { dockerFetch: async (method, path) => {
      assert.equal(method, 'GET');
      if (path.startsWith('/containers/json?')) return [];
      if (path.startsWith('/images/json?')) {
        assert.ok(listReads < listings.length, 'Unexpected additional image listing');
        assert.match(path, /^\/images\/json\?filters=/);
        const listing = listings[listReads++];
        if (listing instanceof Error) throw listing;
        return listing;
      }
      inspections.push(path);
      assert.equal(path, imagePath);
      if (inspect === 'exists') return { Id: runningImageId, RepoTags: [] };
      if (inspect === 'unknown') throw new Error('Docker request timed out');
      return { message: 'No such image' };
    } },
    child_process: { spawn: (command, args) => {
      assert.equal(command, 'docker');
      assert.equal(args[0], 'tag');
      commands.push(Array.from(args));
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    } },
  });
  return { resolveEditImage, inspections, commands };
}

{
  const h = harness([[runningImage([revisionRef, versionRef])]]);
  assert.equal(await h.resolveEditImage(container), revisionRef);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.inspections, []);
  console.log('ok   Edit prefers the immutable revision tag of the running build over its version tag');
}

{
  const h = harness([[newerImage, runningImage(['openclaw-agent-base:2026.9.9-rev.384bd8e', revisionRef])]]);
  assert.equal(await h.resolveEditImage(container), revisionRef);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.inspections, []);
  console.log('ok   Edit selects the running build revision after a newer build is downloaded');
}

{
  // [versionRef]: the race a download can win between selection and docker run (dr-1381 checkers).
  for (const tags of [[versionRef], null, ['other-repository:2026.10.10'], ['openclaw-agent-base:2026.9.9-rev.384bd8e']]) {
    const h = harness([[newerImage, runningImage(tags)]]);
    assert.equal(await h.resolveEditImage(container), identityRef);
    assert.deepEqual(h.commands, [['tag', runningImageId, identityRef]]);
    assert.deepEqual(h.inspections, []);
  }
  console.log('ok   a build without a revision tag gets its identity revision tag, never the movable version tag');
}

{
  const h = harness([[{ Id: runningImageId, RepoTags: null }]]);
  assert.equal(await h.resolveEditImage(legacyContainer), runningImageId);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.inspections, []);
  console.log('ok   Edit keeps a listed image of unknown version by its id');
}

{
  for (const listing of [[newerImage], null]) {
    const h = harness([listing, listing]);
    assert.equal(await h.resolveEditImage(legacyContainer), configuredFallback);
    assert.deepEqual(h.commands, []);
    assert.equal(h.inspections[0], imagePath);
  }
  console.log('ok   Edit falls back to the existing resolver only when Docker confirms the running image is gone');
}

{
  const h = harness([new Error('Docker request timed out'), [newerImage]]);
  assert.equal(await h.resolveEditImage(legacyContainer), configuredFallback);
  assert.deepEqual(h.commands, []);
  assert.equal(h.inspections[0], imagePath);
  console.log('ok   after a failed listing, a confirmed missing image falls back to the existing resolver');
}

{
  const h = harness([new Error('Docker request timed out'), [newerImage]], { inspect: 'exists' });
  assert.equal(await h.resolveEditImage(container), runningImageId);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.inspections, [imagePath, imagePath]);
  console.log('ok   after a failed listing, an existing running image is kept by id, never the newer build');
}

{
  const h = harness([new Error('Docker request timed out')], { inspect: 'unknown' });
  await assert.rejects(h.resolveEditImage(container), /Docker did not confirm this agent's current image/);
  assert.deepEqual(h.commands, []);
  console.log('ok   when Docker cannot tell, the Edit is refused instead of moving to another build');
}

const editSource = readSource('lib/agent-edit.ts');
assert.match(editSource, /async function runEdit\([^]*?await resolveEditImage\(container\)/);
console.log('ok   runEdit calls resolveEditImage');
