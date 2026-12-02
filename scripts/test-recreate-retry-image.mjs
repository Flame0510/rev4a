#!/usr/bin/env node
/** BUG-48: real image inspection and recreate code with mocked Docker reads and writes. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function compile(file) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const script = new vm.Script(outputText, { filename: file });
  return dependencies => {
    const module = { exports: {} };
    script.runInNewContext({
      module, exports: module.exports, AbortSignal, setTimeout, clearTimeout, console: { warn() {} },
      require: name => {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency in ${file}: ${name}`);
        return dependencies[name];
      },
    });
    return module.exports;
  };
}

const loadImages = compile('lib/agent-images.ts');
const loadRecreate = compile('lib/agent-recreate.ts');
const agentId = 'agent_fixture';
const requestedTag = 'openclaw-agent-base:2026.9.9';
const outgoingTag = 'openclaw-agent-base:2026.10.10';
const requestedId = 'sha256:' + 'a'.repeat(64);
const otherId = 'sha256:' + 'b'.repeat(64);
const outgoingId = 'sha256:' + 'c'.repeat(64);
const missing = { stderr: 'Error response from daemon: No such image: x', code: 1 };
const unavailable = { stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock', code: 1 };
const fixture = { Name: '/original', HostConfig: { NetworkMode: 'bridge' } };
const oldRemoval = ['rm', '-f', 'original', 60_000];
const cleanup = ['rm', '-f', agentId, 60_000];
const inspect = ref => ['inspect', ref];
const run = ref => ['run', ref, 120_000];
// The retry never pulls: it starts only a local image.
const runRetry = ref => ['run', ref, 120_000, '--pull=never'];
const tag = ref => ['tag', requestedId, ref, 30_000];

function harness({ lookups, firstRunFails = true, retryError }) {
  const events = [];
  let runs = 0;
  const responses = [...lookups];
  // inspectImageId runs `docker image inspect --format {{.Id}} <ref>` through the CLI.
  const images = loadImages({
    child_process: { spawn: (command, argv) => {
      assert.equal(command, 'docker');
      assert.deepEqual(Array.from(argv.slice(0, 5)), ['image', 'inspect', '--format', '{{.Id}}', '--']);
      events.push(['inspect', argv[5]]);
      assert.ok(responses.length, `Unexpected image inspection: ${argv[5]}`);
      const response = responses.shift();
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        if (typeof response === 'string') child.stdout.emit('data', Buffer.from(response + '\n'));
        else if (response.warnWithId) { child.stderr.emit('data', Buffer.from('WARNING: deprecated storage driver\n')); child.stdout.emit('data', Buffer.from(response.warnWithId + '\n')); }
        else child.stderr.emit('data', Buffer.from(response.stderr + '\n'));
        child.emit('close', typeof response === 'string' || response.warnWithId ? 0 : response.code);
      });
      return child;
    } },
    '@/lib/docker-exec': {},
    '@/lib/agent-versions': {},
    '@/lib/docker-socket': { dockerFetch: async () => assert.fail('the image id is read with the CLI, not the socket') },
  });
  const { recreateAgentContainer } = loadRecreate({
    '@/lib/agent-images': {
      inspectImageId: images.inspectImageId,
      resolveRecreateImage: () => {
        events.push(['resolve outgoing image']);
        return outgoingTag;
      },
      runDocker: async (args, { timeoutMs }) => {
        if (args[0] === 'run') {
          events.push(args.includes('--pull=never') ? ['run', args.at(-1), timeoutMs, '--pull=never'] : ['run', args.at(-1), timeoutMs]);
          if (++runs === 1 && firstRunFails) throw new Error('transient start failure');
          if (runs === 2 && retryError) throw retryError;
        } else {
          events.push([...args, timeoutMs]);
        }
      },
    },
    '@/lib/agent-ports': { hostPortsFromArgs: () => [], portArgsFromBindings: () => [] },
    '@/lib/agent-ports-server': { agentPortsHostIp: () => null, assertPortArgsHostIps: () => {} },
    '@/lib/agent-setup': { getMountFlags: () => [] },
    '@/lib/agent-memory-limit': { rebuildLimitArgs: () => [] },
    '@/lib/docker-socket': {},
    '@/lib/container': {},
    '@/lib/backups-volume': {},
    '@/lib/cold-backup': {},
    '@/lib/agent-readiness': {},
    '@/app/api/gateway/sync': {},
    '@/lib/agent-recreate-state': {},
    '@/lib/agent-busy': {},
    '@/lib/agent-stop': {},
  });
  return {
    recreate: (image, container = fixture) => recreateAgentContainer(agentId, container, image),
    verify: expected => {
      assert.deepEqual(events, expected);
      assert.equal(responses.length, 0, 'Unused image inspection responses');
    },
  };
}

const revisionTag = `${requestedTag}-rev.1`;
const cases = [
  {
    name: 'retry runs the recorded id of the requested tag, never the tag itself (a download can move it)',
    lookups: [requestedId, requestedId],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
  {
    name: 'a vanished revision tag is not re-created: the retry runs the recorded id',
    image: revisionTag,
    lookups: [requestedId, requestedId],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
  {
    name: 'failed initial lookup retries the caller reference unchanged',
    lookups: [unavailable],
    retry: [runRetry(requestedTag)],
  },
  {
    name: 'recorded image confirmed gone: nothing starts and the error names the requested image',
    lookups: [requestedId, missing],
    retry: [inspect(requestedId), cleanup],
    fails: true,
  },
  {
    name: 'inconclusive check of the recorded id still runs that id (docker run fails if it is gone)',
    lookups: [requestedId, unavailable],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
  {
    name: 'a malformed id from Docker is not trusted: the retry keeps the caller reference',
    lookups: ['openclaw-agent-base:2026.10.10'],
    retry: [runRetry(requestedTag)],
  },
  {
    name: 'a Docker warning on stderr does not hide the id printed on stdout',
    lookups: [{ warnWithId: requestedId }, requestedId],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
  {
    name: 'an id printed only on stderr is not trusted',
    lookups: [{ stderr: requestedId, code: 0 }],
    retry: [runRetry(requestedTag)],
  },
  {
    name: 'a daemon error whose text merely contains "No such image" is not proof the image is gone',
    lookups: [{ stderr: 'Cannot connect to the Docker daemon at unix:///tmp/No such image.sock', code: 1 }],
    retry: [runRetry(requestedTag)],
  },
  {
    name: 'nor one whose socket path has "(No such image"',
    lookups: [{ stderr: 'Cannot connect to the Docker daemon at unix:///tmp/(No such image.sock', code: 1 }],
    retry: [runRetry(requestedTag)],
  },
  {
    name: 'bare image id is retried directly',
    image: requestedId,
    lookups: [requestedId, requestedId],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
  {
    name: 'rollback retries the exact 2026.9.9 build and never starts outgoing 2026.10.10',
    container: { ...fixture, Image: outgoingId, Config: { Image: outgoingTag } },
    lookups: [requestedId, requestedId],
    retry: [inspect(requestedId), runRetry(requestedId)],
  },
];

for (const { name, image = requestedTag, container, lookups, retry, fails } of cases) {
  const h = harness({ lookups });
  const result = h.recreate(image, container);
  if (fails) await assert.rejects(result, error => error.message.includes(image));
  else await result;
  h.verify([inspect(image), oldRemoval, run(image), cleanup, ...retry]);
  console.log(`ok   ${name}`);
}

const success = harness({ lookups: [requestedId], firstRunFails: false });
await success.recreate(requestedTag);
success.verify([inspect(requestedTag), oldRemoval, run(requestedTag)]);
console.log('ok   first run succeeds with no retry reads or extra Docker writes');

const retryError = new Error('second start failed');
const failed = harness({ lookups: [requestedId, requestedId], retryError });
await assert.rejects(failed.recreate(requestedTag), error => error === retryError);
failed.verify([inspect(requestedTag), oldRemoval, run(requestedTag), cleanup, inspect(requestedId), runRetry(requestedId), cleanup]);
console.log('ok   second failure is cleaned up and propagated');

console.log(`All ${cases.length + 2} recreate retry image checks passed.`);
