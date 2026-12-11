'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const REGISTRY = 'https://registry.npmjs.org';
const PACKAGE_NAME = /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

async function checkTarball(name, version, opts = {}) {
  try {
    if (typeof name !== 'string' || name.length > 214 || !PACKAGE_NAME.test(name) ||
        name === 'node_modules' || name === 'favicon.ico' ||
        typeof version !== 'string' || !VERSION.test(version)) return 'unknown';

    const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = opts;
    const manifest = await fetchImpl(`${REGISTRY}/${name.replace('/', '%2f')}/${version}`, {
      method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
    });
    if (manifest.status === 404) return 'missing';
    if (!manifest.ok) return 'unknown';

    const tarball = (await manifest.json())?.dist?.tarball;
    if (typeof tarball !== 'string' || new URL(tarball).protocol !== 'https:') return 'unknown';

    const response = await fetchImpl(tarball, {
      method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return 'ready';
    if (response.status === 404 || response.status === 403) return 'missing';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

async function waitForTarball(name, version, opts = {}) {
  try {
    const { attempts = 13, intervalMs = 30_000, sleep = delay, onWait } = opts;
    if (!Number.isSafeInteger(attempts) || attempts < 1) return 'unknown';

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const result = await checkTarball(name, version, opts);
      if (result !== 'missing') return result;
      if (attempt === attempts) break;

      try {
        await onWait?.({ attempt, attempts, intervalMs });
      } catch {
        // Progress logging must not interrupt the wait.
      }
      await sleep(intervalMs);
    }
    return 'missing';
  } catch {
    return 'unknown';
  }
}

function updateOffer({ installed, latest, tarball }) {
  const differs = Boolean(installed && latest && installed !== latest);
  return {
    updateAvailable: differs && tarball !== 'missing',
    publishing: differs && tarball === 'missing',
  };
}

module.exports = { REGISTRY, checkTarball, waitForTarball, updateOffer };
