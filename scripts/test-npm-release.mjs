import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { REGISTRY, checkTarball, waitForTarball, updateOffer } = require('../lib/npm-release.js');

const NAME = 'rev4a';
const VERSION = '1.44.0';
const TARBALL = 'https://registry.npmjs.org/downloads/package.tgz';

const status = (code) => new Response(null, { status: code });
const manifest = (tarball = TARBALL) => Response.json({ dist: { tarball } });

function mockFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url, { method, signal }) => {
    calls.push({ url, method, signal });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  };
  return { fetchImpl, calls };
}

test('a manifest 404 is missing and skips HEAD', async () => {
  const { fetchImpl, calls } = mockFetch(status(404));
  assert.equal(await checkTarball(NAME, VERSION, { fetchImpl }), 'missing');
  assert.deepEqual(calls.map(({ method }) => method), ['GET']);
});

for (const [code, expected] of [[404, 'missing'], [403, 'missing'], [200, 'ready'], [500, 'unknown']]) {
  test(`tarball HEAD ${code} is ${expected}`, async () => {
    const { fetchImpl, calls } = mockFetch(manifest(), status(code));
    assert.equal(await checkTarball(NAME, VERSION, { fetchImpl }), expected);
    assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
      [`${REGISTRY}/${NAME}/${VERSION}`, 'GET'], [TARBALL, 'HEAD'],
    ]);
    assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal));
    assert.notEqual(calls[0].signal, calls[1].signal);
  });
}

for (const [label, response] of [
  ['fetch error', new Error('registry is unreachable')],
  ['manifest 403', status(403)],
  ['invalid JSON', new Response('invalid JSON')],
  ['missing tarball URL', Response.json({ dist: {} })],
  ['invalid tarball URL', manifest('/file.tgz')],
  ['non-HTTPS tarball URL', manifest('http://registry.npmjs.org/file.tgz')],
]) {
  test(`${label} is unknown and skips HEAD`, async () => {
    const { fetchImpl, calls } = mockFetch(response);
    assert.equal(await checkTarball(NAME, VERSION, { fetchImpl }), 'unknown');
    assert.equal(calls.length, 1);
  });
}

test('invalid names and versions return unknown without fetching', async () => {
  const { fetchImpl, calls } = mockFetch();
  for (const [name, version] of [
    [NAME, '1.2'], [NAME, '1.2.3; rm -rf'], ['bad/name', VERSION], ['@scope/..', VERSION],
  ]) {
    assert.equal(await checkTarball(name, version, { fetchImpl }), 'unknown');
  }
  assert.equal(calls.length, 0);
});

test('scoped names use the npm manifest URL encoding', async () => {
  const { fetchImpl, calls } = mockFetch(manifest(), status(200));
  const version = `${VERSION}-beta.1`;
  assert.equal(await checkTarball('@scope/rev4a', version, { fetchImpl }), 'ready');
  assert.equal(calls[0].url, `${REGISTRY}/@scope%2frev4a/${version}`);
});

test('waiting for 404, 404, 200 sleeps twice and reports both waits', async () => {
  const { fetchImpl, calls } = mockFetch(manifest(), status(404), manifest(), status(404), manifest(), status(200));
  const sleeps = [];
  const waits = [];
  const intervalMs = 50;
  assert.equal(await waitForTarball(NAME, VERSION, {
    fetchImpl, intervalMs,
    sleep: (ms) => sleeps.push(ms),
    onWait: (wait) => waits.push(wait),
  }), 'ready');
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, [intervalMs, intervalMs]);
  assert.deepEqual(waits, [
    { attempt: 1, attempts: 13, intervalMs }, { attempt: 2, attempts: 13, intervalMs },
  ]);
});

test('waiting for a persistently missing manifest skips the final sleep', async () => {
  const { fetchImpl, calls } = mockFetch(status(404), status(404), status(404));
  const sleeps = [];
  assert.equal(await waitForTarball(NAME, VERSION, {
    fetchImpl, attempts: 3, sleep: (ms) => sleeps.push(ms),
  }), 'missing');
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [30_000, 30_000]);
});

test('waiting stops on the first unknown without sleeping', async () => {
  const { fetchImpl, calls } = mockFetch(status(500));
  const sleeps = [];
  assert.equal(await waitForTarball(NAME, VERSION, {
    fetchImpl, sleep: (ms) => sleeps.push(ms),
  }), 'unknown');
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test('a throwing wait callback does not interrupt the wait', async () => {
  const { fetchImpl } = mockFetch(status(404), manifest(), status(200));
  const sleeps = [];
  assert.equal(await waitForTarball(NAME, VERSION, {
    fetchImpl,
    sleep: (ms) => sleeps.push(ms),
    onWait: () => { throw new Error('logging failed'); },
  }), 'ready');
  assert.deepEqual(sleeps, [30_000]);
});

test('a rejected sleep returns unknown', async () => {
  const { fetchImpl } = mockFetch(status(404));
  assert.equal(await waitForTarball(NAME, VERSION, {
    fetchImpl, sleep: async () => { throw new Error('sleep failed'); },
  }), 'unknown');
});

test('update offers require two different versions and hide only a missing tarball', () => {
  for (const [installed, latest, tarball, updateAvailable, publishing] of [
    [VERSION, VERSION, 'ready', false, false],
    [VERSION, VERSION, 'missing', false, false],
    [VERSION, '', 'unknown', false, false],
    [null, VERSION, 'missing', false, false],
    ['1.43.1', VERSION, 'missing', false, true],
    ['1.43.1', VERSION, 'unknown', true, false],
    ['1.43.1', VERSION, 'ready', true, false],
  ]) {
    assert.deepEqual(updateOffer({ installed, latest, tarball }), { updateAvailable, publishing });
  }
});
