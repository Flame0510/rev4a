#!/usr/bin/env node
/**
 * Check the image seed and run the entrypoint through gateway launch
 * against temporary volumes with a stubbed OpenClaw CLI. No Docker or network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const image = new URL('../agent-templates/base-image/', import.meta.url);
const dockerfile = readFileSync(new URL('Dockerfile', image), 'utf8');
const entrypoint = readFileSync(new URL('entrypoint.sh', image), 'utf8');
const version = 'OpenClaw 2026.10.10 (7dc3350)';
const olderVersion = 'OpenClaw 2026.9.9 (abcdef0)';
const pluginDir = '/opt/openclaw-plugins/node_modules/@openclaw/duckduckgo-plugin';
const provider = { tools: { web: { search: { provider: 'duckduckgo' } } } };
const heartbeat = { every: '0m' };
const compaction = { maxActiveTranscriptBytes: '20mb' };
const contextPruning = { mode: 'cache-ttl', ttl: '1h' };
const agentDefaults = (defaults) => ({ agents: { defaults } });
const merged = { ...provider, ...agentDefaults({ heartbeat, compaction, contextPruning }) };
const imageDefaults = { ...merged, agents: { entries: { main: {} }, ...merged.agents } };
const pluginPaths = (...paths) => ({ plugins: { load: { paths } } });
const seededConfig = (plugin) => ({ ...imageDefaults, ...pluginPaths(plugin) });

test('npm cache is removed after each npm install within its RUN layer', () => {
  const installs = dockerfile.replace(/\\\n\s*/g, ' ').split('\n')
    .filter((line) => line.startsWith('RUN ') && line.includes('npm install '));
  assert.equal(installs.length, 2);
  assert.match(installs[0], /npm install -g .* && rm -rf \/root\/\.npm$/);
  assert.match(installs[1], /npm install .*@openclaw\/duckduckgo-plugin.* && rm -rf \/root\/\.npm$/);
});

test('the image seeds all five defaults and the agent roster after installing the plugin', () => {
  const install = dockerfile.indexOf('npm install --no-save --ignore-scripts "@openclaw/duckduckgo-plugin@');
  assert.ok(install >= 0);
  const afterInstall = dockerfile.slice(install).replace(/\\\n\s*/g, ' ');
  const patches = [...afterInstall.matchAll(/echo '([^']+)' +\| openclaw config patch --stdin/g)];
  assert.deepEqual(patches.map(([, json]) => JSON.parse(json)), [pluginPaths(pluginDir), imageDefaults]);
  // Later build steps leave the seeded state alone.
  const laterRuns = afterInstall.slice(afterInstall.lastIndexOf('openclaw config patch --stdin'))
    .split('\n').filter((line) => /^RUN\b/.test(line));
  for (const run of laterRuns) assert.doesNotMatch(run, /\/root\/\.openclaw|openclaw (config|doctor|plugins|onboard|setup)|\brm\b[^&]*\/root/, run);
});

test('the image leaves doctor and both version markers to the entrypoint', () => {
  const buildSteps = dockerfile.split('\n').filter((line) => !line.startsWith('#')).join('\n');
  assert.doesNotMatch(buildSteps, /\.(?:last-version|rev4a-doctor-version)\b/);
  assert.doesNotMatch(buildSteps.replace(/\\\n\s*/g, ' '), /\bopenclaw\s+doctor\b/);
});

// Keep all container paths and helper calls inside the temporary test volume.
const boot = entrypoint
  .replace('"/root/.openclaw/openclaw.json"', 'process.env.TEST_STATE_DIR + "/openclaw.json"')
  .replaceAll('/root/', '"$TEST_ROOT"/')
  .replaceAll('/usr/local/sbin/rev4a-', '"$TEST_ROOT"/rev4a-')
  .replace(`DDG_PLUGIN_DIR=${pluginDir}`, 'DDG_PLUGIN_DIR="$TEST_PLUGIN_DIR"');

function prepareVolume(context, {
  config = {}, previous = version, previousDoctor = version, blockedMarker,
} = {}) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rev4a-first-boot-'));
  context.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, '.openclaw');
  const lastVersion = path.join(stateDir, '.last-version');
  const doctorVersion = path.join(stateDir, '.rev4a-doctor-version');
  const plugin = path.join(tmp, 'duckduckgo-plugin');
  const trace = path.join(tmp, 'calls.jsonl');
  mkdirSync(stateDir);
  mkdirSync(plugin);
  const volumeConfig = typeof config === 'function' ? config(plugin) : config;
  writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify(volumeConfig));
  if (previous !== null) writeFileSync(lastVersion, previous);
  if (previousDoctor !== null) writeFileSync(doctorVersion, previousDoctor);
  if (blockedMarker) mkdirSync(path.join(stateDir, blockedMarker));
  writeFileSync(path.join(plugin, 'openclaw.plugin.json'), '{}');
  writeFileSync(path.join(tmp, 'rev4a-gateway-auth'), '#!/bin/sh\nprintf "env\\n"\n', { mode: 0o755 });
  writeFileSync(path.join(tmp, 'openclaw'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const patch = args.join(' ') === 'config patch --stdin'
  ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined;
fs.appendFileSync(process.env.TEST_TRACE, JSON.stringify({ args, patch }) + '\\n');
if (args[0] === '--version') {
  if (process.env.TEST_VERSION) console.log(process.env.TEST_VERSION);
  else process.exitCode = 1;
}
else if (args.join(' ') === 'doctor --fix --non-interactive') process.exitCode = Number(process.env.TEST_DOCTOR_FAILS);
else if (patch) {
  if (patch.tools && patch.agents && process.env.TEST_REFUSE_COMBINED === '1') process.exitCode = 1;
  if (patch.tools && !patch.agents && process.env.TEST_REFUSE_PROVIDER === '1') process.exitCode = 1;
} else if (args[0] !== 'gateway') process.exitCode = 2;
`, { mode: 0o755 });

  const readMarker = (file) => statSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, 'utf8') : null;

  return ({ current = version, refuseCombined = false, refuseProvider = false, doctorFails = false } = {}) => {
    writeFileSync(trace, '');
    const result = spawnSync('bash', ['-c', boot], {
      encoding: 'utf8',
      env: {
        PATH: [tmp, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        OPENCLAW_GATEWAY_TOKEN: 'test-token',
        TEST_ROOT: tmp,
        TEST_STATE_DIR: stateDir,
        TEST_PLUGIN_DIR: plugin,
        TEST_TRACE: trace,
        TEST_VERSION: current,
        TEST_REFUSE_COMBINED: Number(refuseCombined).toString(),
        TEST_REFUSE_PROVIDER: Number(refuseProvider).toString(),
        TEST_DOCTOR_FAILS: Number(doctorFails).toString(),
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return {
      plugin, output: result.stdout,
      calls: readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
      markers: { last: readMarker(lastVersion), doctor: readMarker(doctorVersion) },
    };
  };
}

const versionCall = { args: ['--version'] };
const doctorCall = { args: ['doctor', '--fix', '--non-interactive'] };
const gatewayCall = { args: ['gateway', '--bind', 'lan', '--port', '3000', '--auth', 'token', '--allow-unconfigured'] };
const gatewayLog = '[entrypoint] Starting gateway with auth token (from the environment)\n';
const patchCall = (patch) => ({ args: ['config', 'patch', '--stdin'], patch });
const applied = (name) => `[entrypoint] image default applied: ${name}\n`;

test('all missing defaults make two patch calls, with the plugin path first', (context) => {
  const bootVolume = prepareVolume(context, { config: pluginPaths('/custom/plugin') });
  const { calls, output, plugin } = bootVolume();
  assert.deepEqual(calls, [versionCall, patchCall(pluginPaths('/custom/plugin', plugin)), patchCall(merged), gatewayCall]);
  assert.equal(output, ['paths', 'provider', 'heartbeat', 'compaction', 'contextPruning'].map(applied).join('') + gatewayLog);
});

test('a refused batch falls back to one patch per default and keeps individual outcomes', (context) => {
  const bootVolume = prepareVolume(context);
  const { calls, output, plugin } = bootVolume({ refuseCombined: true, refuseProvider: true });
  assert.deepEqual(calls, [
    versionCall, patchCall(pluginPaths(plugin)), patchCall(merged), patchCall(provider),
    patchCall(agentDefaults({ heartbeat })), patchCall(agentDefaults({ compaction })),
    patchCall(agentDefaults({ contextPruning })), gatewayCall,
  ]);
  assert.equal(output, applied('paths')
    + '[entrypoint] image default not applied: provider (config patch refused it)\n'
    + ['heartbeat', 'compaction', 'contextPruning'].map(applied).join('') + gatewayLog);
});

test('a seeded volume with both markers current skips doctor and config patches', (context) => {
  const bootVolume = prepareVolume(context, { config: seededConfig });
  const { calls, output, markers } = bootVolume();
  assert.deepEqual(calls, [versionCall, gatewayCall]);
  assert.equal(output, gatewayLog);
  assert.deepEqual(markers, { last: version, doctor: version });
});

test('a missing plugin path on its own makes one patch call', (context) => {
  const bootVolume = prepareVolume(context, { config: merged });
  const { calls, output, plugin } = bootVolume();
  assert.deepEqual(calls, [versionCall, patchCall(pluginPaths(plugin)), gatewayCall]);
  assert.equal(output, applied('paths') + gatewayLog);
});

test('a single missing default is patched once with explicit choices preserved', (context) => {
  const bootVolume = prepareVolume(context, {
    config: (plugin) => ({
      ...pluginPaths(plugin),
      tools: { web: { search: { provider: 'brave' } } },
      ...agentDefaults({ heartbeat: { every: '15m' }, contextPruning: { mode: 'off' } }),
    }),
  });
  const { calls, output } = bootVolume();
  assert.deepEqual(calls, [versionCall, patchCall(agentDefaults({ compaction })), gatewayCall]);
  assert.equal(output, applied('compaction') + gatewayLog);
});

for (const [label, previous, previousDoctor] of [
  ['a brand-new volume without markers', null, null],
  ['a 1.38.0 volume with a matching build-stamped .last-version', version, null],
  ['a pre-IMG-4 volume with a matching .last-version from doctor', version, null],
  ['a volume after an OpenClaw version change', olderVersion, olderVersion],
]) {
  test(`${label} runs doctor once and records both markers`, (context) => {
    const bootVolume = prepareVolume(context, { config: seededConfig, previous, previousDoctor });
    const first = bootVolume();
    assert.deepEqual(first.calls, [versionCall, doctorCall, gatewayCall]);
    assert.deepEqual(first.markers, { last: version, doctor: version });

    const second = bootVolume();
    assert.deepEqual(second.calls, [versionCall, gatewayCall]);
    assert.deepEqual(second.markers, first.markers);
  });
}

test('a failed doctor creates no marker, starts the gateway, and retries on the next boot', (context) => {
  const bootVolume = prepareVolume(context, { config: seededConfig, previous: null, previousDoctor: null });
  const { calls, output, markers } = bootVolume({ doctorFails: true });
  assert.deepEqual(calls, [versionCall, doctorCall, gatewayCall]);
  assert.match(output, /doctor --fix failed; migrations will be retried on the next boot/);
  assert.deepEqual(markers, { last: null, doctor: null });

  const retry = bootVolume();
  assert.deepEqual(retry.calls, [versionCall, doctorCall, gatewayCall]);
  assert.deepEqual(retry.markers, { last: version, doctor: version });
});

test('a failed doctor preserves both existing markers and still applies missing defaults', (context) => {
  const bootVolume = prepareVolume(context, { previous: olderVersion, previousDoctor: olderVersion });
  const { calls, plugin, markers } = bootVolume({ doctorFails: true });
  assert.deepEqual(calls, [versionCall, doctorCall, patchCall(pluginPaths(plugin)), patchCall(merged), gatewayCall]);
  assert.deepEqual(markers, { last: olderVersion, doctor: olderVersion });
});

for (const blockedMarker of ['.last-version', '.rev4a-doctor-version']) {
  test(`an unwritable ${blockedMarker} logs the failure and lets the gateway start`, (context) => {
    // A directory at the marker path prevents writing even when tests run as root.
    const bootVolume = prepareVolume(context, { config: seededConfig, previous: null, previousDoctor: null, blockedMarker });
    const { calls, output, markers } = bootVolume();
    assert.deepEqual(calls, [versionCall, doctorCall, gatewayCall]);
    assert.match(output, /Could not record the doctor version/);
    assert.deepEqual(markers, { last: blockedMarker === '.last-version' ? null : version, doctor: null });
    assert.deepEqual(bootVolume().calls, [versionCall, doctorCall, gatewayCall]);
  });
}

test('an empty CLI version skips doctor and starts the gateway', (context) => {
  const bootVolume = prepareVolume(context, { config: seededConfig, previous: null, previousDoctor: null });
  const { calls, markers } = bootVolume({ current: '' });
  assert.deepEqual(calls, [versionCall, gatewayCall]);
  assert.deepEqual(markers, { last: null, doctor: null });
});
