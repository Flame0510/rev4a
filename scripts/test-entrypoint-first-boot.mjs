#!/usr/bin/env node
/**
 * Check the image seed and run the entrypoint's migration and defaults steps
 * against temporary volumes with a stubbed OpenClaw CLI. No Docker or network.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const image = new URL('../agent-templates/base-image/', import.meta.url);
const dockerfile = readFileSync(new URL('Dockerfile', image), 'utf8');
const entrypoint = readFileSync(new URL('entrypoint.sh', image), 'utf8');
const version = 'OpenClaw 2026.10.10 (7dc3350)';
const pluginDir = '/opt/openclaw-plugins/node_modules/@openclaw/duckduckgo-plugin';
const provider = { tools: { web: { search: { provider: 'duckduckgo' } } } };
const heartbeat = { every: '0m' };
const compaction = { maxActiveTranscriptBytes: '20mb' };
const contextPruning = { mode: 'cache-ttl', ttl: '1h' };
const agentDefaults = (defaults) => ({ agents: { defaults } });
const merged = { ...provider, ...agentDefaults({ heartbeat, compaction, contextPruning }) };
const pluginPaths = (...paths) => ({ plugins: { load: { paths } } });

test('npm cache is removed after each npm install within its RUN layer', () => {
  const installs = dockerfile.replace(/\\\n\s*/g, ' ').split('\n')
    .filter((line) => line.startsWith('RUN ') && line.includes('npm install '));
  assert.equal(installs.length, 2);
  assert.match(installs[0], /npm install -g .* && rm -rf \/root\/\.npm$/);
  assert.match(installs[1], /npm install .*@openclaw\/duckduckgo-plugin.* && rm -rf \/root\/\.npm$/);
});

test('the image patches all five defaults after installing the plugin, then records the full version', () => {
  const install = dockerfile.indexOf('npm install --no-save --ignore-scripts "@openclaw/duckduckgo-plugin@');
  assert.ok(install >= 0);
  const afterInstall = dockerfile.slice(install).replace(/\\\n\s*/g, ' ');
  const patches = [...afterInstall.matchAll(/echo '([^']+)' +\| openclaw config patch --stdin/g)];
  // The image also persists the explicit agent roster that doctor --fix used to write on a new volume.
  const imageDefaults = { ...merged, agents: { entries: { main: {} }, ...merged.agents } };
  assert.deepEqual(patches.map(([, json]) => JSON.parse(json)), [pluginPaths(pluginDir), imageDefaults]);
  const marker = /OPENCLAW_BUILD_VERSION="\$\(openclaw --version\)" +&& test -n "\$OPENCLAW_BUILD_VERSION" +&& printf '%s' "\$OPENCLAW_BUILD_VERSION" > \/root\/\.openclaw\/\.last-version$/m.exec(afterInstall);
  assert.ok(marker && marker.index > afterInstall.lastIndexOf('openclaw config patch --stdin'));
  // An empty version string must fail the build instead of recording an empty marker.
  assert.match(afterInstall, /OPENCLAW_BUILD_VERSION="\$\(openclaw --version\)" +&& test -n "\$OPENCLAW_BUILD_VERSION" +&& printf/);
  // Nothing after the marker may touch the seeded state or run the OpenClaw CLI.
  const laterRuns = afterInstall.slice(marker.index + marker[0].length).split('\n').filter((line) => /^RUN\b/.test(line));
  for (const run of laterRuns) assert.doesNotMatch(run, /\/root\/\.openclaw|openclaw (config|doctor|plugins|onboard|setup)|\brm\b[^&]*\/root/, run);
});

const start = entrypoint.indexOf('CUR_VER=');
const end = entrypoint.indexOf('# Reinstall what the agent installed');
assert.ok(start >= 0 && end > start);
const boot = 'set -e\n' + entrypoint.slice(start, end)
  .replaceAll('/root/.openclaw/.last-version', '"$TEST_STATE_DIR/.last-version"')
  .replace('mkdir -p /root/.openclaw', 'mkdir -p "$TEST_STATE_DIR"')
  .replace('"/root/.openclaw/openclaw.json"', 'process.env.TEST_STATE_DIR + "/openclaw.json"')
  .replace(`DDG_PLUGIN_DIR=${pluginDir}`, 'DDG_PLUGIN_DIR="$TEST_PLUGIN_DIR"');

function runBoot(context, {
  config = {}, previous = version, refuseCombined = false, refuseProvider = false, doctorFails = false,
} = {}) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rev4a-first-boot-'));
  context.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, '.openclaw');
  const lastVersion = path.join(stateDir, '.last-version');
  const plugin = path.join(tmp, 'duckduckgo-plugin');
  const trace = path.join(tmp, 'calls.jsonl');
  mkdirSync(stateDir);
  mkdirSync(plugin);
  const volumeConfig = typeof config === 'function' ? config(plugin) : config;
  writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify(volumeConfig));
  if (previous !== null) writeFileSync(lastVersion, previous);
  writeFileSync(path.join(plugin, 'openclaw.plugin.json'), '{}');
  writeFileSync(trace, '');
  writeFileSync(path.join(tmp, 'openclaw'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const patch = args.join(' ') === 'config patch --stdin'
  ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined;
fs.appendFileSync(process.env.TEST_TRACE, JSON.stringify({ args, patch }) + '\\n');
if (args[0] === '--version') console.log(process.env.TEST_VERSION);
else if (args.join(' ') === 'doctor --fix --non-interactive') process.exitCode = Number(process.env.TEST_DOCTOR_FAILS);
else if (patch) {
  if (patch.tools && patch.agents && process.env.TEST_REFUSE_COMBINED === '1') process.exitCode = 1;
  if (patch.tools && !patch.agents && process.env.TEST_REFUSE_PROVIDER === '1') process.exitCode = 1;
} else process.exitCode = 2;
`, { mode: 0o755 });

  const output = execFileSync('bash', ['-c', boot], {
    encoding: 'utf8',
    env: {
      PATH: [tmp, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      TEST_STATE_DIR: stateDir,
      TEST_PLUGIN_DIR: plugin,
      TEST_TRACE: trace,
      TEST_VERSION: version,
      TEST_REFUSE_COMBINED: Number(refuseCombined).toString(),
      TEST_REFUSE_PROVIDER: Number(refuseProvider).toString(),
      TEST_DOCTOR_FAILS: Number(doctorFails).toString(),
    },
  });
  return {
    plugin, output,
    calls: readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    recorded: existsSync(lastVersion) ? readFileSync(lastVersion, 'utf8') : null,
  };
}

const versionCall = { args: ['--version'] };
const doctorCall = { args: ['doctor', '--fix', '--non-interactive'] };
const patchCall = (patch) => ({ args: ['config', 'patch', '--stdin'], patch });
const applied = (name) => `[entrypoint] image default applied: ${name}\n`;

test('all missing defaults make two patch calls, with the plugin path first', (context) => {
  const { calls, output, plugin } = runBoot(context, { config: pluginPaths('/custom/plugin') });
  assert.deepEqual(calls, [versionCall, patchCall(pluginPaths('/custom/plugin', plugin)), patchCall(merged)]);
  assert.equal(output, ['paths', 'provider', 'heartbeat', 'compaction', 'contextPruning'].map(applied).join(''));
});

test('a refused batch falls back to one patch per default and keeps individual outcomes', (context) => {
  const { calls, output, plugin } = runBoot(context, { refuseCombined: true, refuseProvider: true });
  assert.deepEqual(calls, [
    versionCall, patchCall(pluginPaths(plugin)), patchCall(merged), patchCall(provider),
    patchCall(agentDefaults({ heartbeat })), patchCall(agentDefaults({ compaction })),
    patchCall(agentDefaults({ contextPruning })),
  ]);
  assert.equal(output, applied('paths')
    + '[entrypoint] image default not applied: provider (config patch refused it)\n'
    + ['heartbeat', 'compaction', 'contextPruning'].map(applied).join(''));
});

test('a seeded volume skips doctor and config patches', (context) => {
  const { calls, output, recorded } = runBoot(context, {
    config: (plugin) => ({ ...merged, ...pluginPaths(plugin) }),
  });
  assert.deepEqual(calls, [versionCall]);
  assert.equal(output, '');
  assert.equal(recorded, version);
});

test('a missing plugin path on its own makes one patch call', (context) => {
  const { calls, output, plugin } = runBoot(context, { config: merged });
  assert.deepEqual(calls, [versionCall, patchCall(pluginPaths(plugin))]);
  assert.equal(output, applied('paths'));
});

test('a single missing default is patched once with explicit choices preserved', (context) => {
  const { calls, output } = runBoot(context, {
    config: (plugin) => ({
      ...pluginPaths(plugin),
      tools: { web: { search: { provider: 'brave' } } },
      ...agentDefaults({ heartbeat: { every: '15m' }, contextPruning: { mode: 'off' } }),
    }),
  });
  assert.deepEqual(calls, [versionCall, patchCall(agentDefaults({ compaction }))]);
  assert.equal(output, applied('compaction'));
});

for (const previous of ['OpenClaw 2026.9.9 (abcdef0)', null]) {
  test(`a ${previous ? 'different' : 'missing'} version runs doctor once and records the new version`, (context) => {
    const { calls, recorded } = runBoot(context, { previous });
    assert.deepEqual(calls.slice(0, 2), [versionCall, doctorCall]);
    assert.equal(calls.filter(({ args }) => args[0] === 'doctor').length, 1);
    assert.equal(recorded, version);
  });
}

test('a failed doctor leaves the old marker and continues to apply defaults', (context) => {
  const previous = 'OpenClaw 2026.9.9 (abcdef0)';
  const { calls, output, plugin, recorded } = runBoot(context, { previous, doctorFails: true });
  assert.deepEqual(calls, [versionCall, doctorCall, patchCall(pluginPaths(plugin)), patchCall(merged)]);
  assert.match(output, /doctor --fix failed; migrations will be retried on the next boot/);
  assert.equal(recorded, previous);
});
