import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const adapters = require('../lib/claude-context-adapters.json');
const agentVersions = require('../lib/agent-versions.json');
const script = require('../lib/claude-context-cap-script.js');

function load(file, dependencies) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'console', 'fetch', code)((name) => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected dependency ' + name);
    return dependencies[name];
  }, exports, dependencies.console ?? console, dependencies.fetch ?? fetch);
  return exports;
}

const versions = load('lib/agent-versions.ts', {
  './agent-versions.json': agentVersions, './image-revision': require('../lib/image-revision.js'),
});
const { gatewayCliArgv } = load('lib/gateway-cli.ts', {});
const version = '2026.12.3';
const manifestPath = adapters.versions[version].staticCatalogPath;
const defaultCap = adapters.defaultCap;
const auto = { mode: 'auto' };
const explicit = (value) => ({ mode: 'explicit', value });
const fableId = 'claude-fable-5-2';
const staticIds = [
  'haiku-5-5', 'opus-5-5', 'fable-5-1', 'fable-5', 'opus-5', 'sonnet-5-5', 'sonnet-5',
  'mythos-5', 'opus-4-8', 'haiku-4-5',
];
const catalogue = staticIds.map((id) => ({
  id: 'claude-' + id,
  name: 'Claude ' + id.replace(/^[a-z]/, (letter) => letter.toUpperCase()).replace('-', ' ').replace('-', '.'),
  contextWindow: id === 'haiku-4-5' ? 200000 : 1000000,
}));
const fresh = { version, claude: true, mode: null, hasInclude: false, anthropic: null, catalogue };
const withRows = (models) => ({ ...fresh, anthropic: { models } });
const staticRow = (id, contextTokens) => ({ id, name: catalogue.find((row) => row.id === id).name, contextTokens });
const fullRow = (contextTokens) => ({
  id: fableId, name: 'Claude Fable 5.2', reasoning: true, input: ['text', 'image'],
  contextWindow: 1000000, maxTokens: 128000,
  cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  contextTokens,
});
const manualRows = ['opus', 'sonnet', 'haiku'].map((model) => staticRow(`claude-${model}-5-5`, 200000));
manualRows.push(fullRow(300000));

function harness({ reads = [], patchThrows = false, listing = [], busyAgents = [] } = {}) {
  const events = [];
  const patches = [];
  const logs = [];
  const warnings = [];
  let locked = false;
  const mod = load('lib/claude-context-cap.ts', {
    'node:util': { isDeepStrictEqual },
    '@/lib/agent-versions': versions,
    '@/lib/claude-context-adapters.json': adapters,
    '@/lib/claude-context-cap-script': script,
    '@/lib/credentials/native': { OPENCLAW_RELOAD_TIMEOUT_MS: 150_000 },
    '@/lib/gateway-cli': { gatewayCliArgv },
    '@/lib/subscriptions': { listAgentContainers: async () => listing },
    '@/lib/agent-busy': {
      async agentBusyReason(agentId, { lifecycleClaim }) {
        assert.deepEqual([...lifecycleClaim], [agentId]);
        return busyAgents.includes(agentId) ? 'A lifecycle operation is running.' : null;
      },
    },
    '@/lib/agent-config-lock': {
      async withAgentConfigLock(container, fn) {
        assert.equal(locked, false);
        locked = true;
        events.push(`lock ${container}`);
        try { return await fn(); } finally { locked = false; events.push(`unlock ${container}`); }
      },
    },
    '@/lib/docker-exec': {
      async dockerExec(container, argv) {
        assert.equal(locked, true);
        assert.deepEqual(argv.slice(0, 3), ['node', '-e', script.CLAUDE_CONTEXT_CAP_SCRIPT]);
        assert.equal(JSON.parse(argv[3])[version], manifestPath);
        events.push(`read ${container}`);
        const read = reads.shift();
        if (read instanceof Error) throw read;
        return JSON.stringify(read);
      },
      async dockerExecWithInput(container, argv, stdin, opts) {
        assert.equal(locked, true);
        assert.deepEqual(argv, gatewayCliArgv(['config', 'patch', '--stdin']));
        assert.equal(opts.timeoutMs, 150_000);
        events.push(`patch ${container}`);
        patches.push(JSON.parse(stdin));
        if (patchThrows) throw new Error('test timeout');
      },
    },
    console: { log: (msg) => logs.push(msg), warn: (msg) => warnings.push(msg) },
  });
  return { mod, events, patches, logs, warnings };
}

let count = 0;
async function test(name, fn) {
  await fn();
  count++;
  console.log(`ok  ${name}`);
}

const { mod } = harness();
const decide = (read, mode = auto) => mod.decideClaudeContextCap(read, mode);
const patch = (models) => ({ models: { providers: { anthropic: { models } } } });

for (const [reason, read] of [
  ['not-claude', { ...fresh, claude: false }],
  ['unsupported-version', { ...fresh, version: '2026.9.9' }],
  ['unknown-version', { ...fresh, version: '2026.12.11' }],
  ['unknown-version', { ...fresh, version: '2026.12.3-1' }],
  ['replace-mode', { ...fresh, mode: 'replace' }],
  ['invalid-shape', { ...fresh, anthropic: 'invalid-shape' }],
  ['invalid-shape', withRows(null)],
  ['invalid-shape', withRows([{ id: fableId, contextTokens: 300000 }])],
  ['catalogue-missing', { ...fresh, catalogue: null }],
]) {
  await test(`decision skips ${reason} (${read.version})`, () => {
    assert.deepEqual(decide(read), { result: reason });
    assert.equal(mod.claudeContextStatus(read).reason, reason);
  });
}

const freshDecision = decide(fresh);
await test('fresh Claude config gets named static overrides and the complete remote-only row', () => {
  assert.deepEqual(freshDecision, {
    result: 'write', changed: 10,
    models: [...catalogue.slice(0, 9).map(({ id }) => staticRow(id, defaultCap)), fullRow(defaultCap)],
  });
});
const manualDecision = decide(withRows(manualRows));
await test('automatic mode preserves all four manual rows in order and appends the remaining six', () => {
  assert.deepEqual(manualDecision, {
    result: 'write', changed: 6,
    models: [...manualRows, ...catalogue.filter(({ id }) => !manualRows.some((row) => row.id === id))
      .slice(0, 6).map(({ id }) => staticRow(id, defaultCap))],
  });
});

await test('automatic mode adds a missing cap and keeps other fields and non-target rows', () => {
  const large = { id: 'claude-opus-5-5', name: 'Custom Opus', api: 'anthropic-messages', compat: { supportsTools: true } };
  const small = { id: 'claude-haiku-4-5', name: 'Custom Haiku', input: ['text'] };
  const other = { id: 'custom-claude', name: 'Other', contextTokens: 400000, reasoning: false };
  const before = [small, large, other];
  const result = decide(withRows(before));
  assert.deepEqual(result.models.slice(0, 3), [small, { ...large, contextTokens: defaultCap }, other]);
  assert.equal(large.contextTokens, undefined);
});

await test('explicit mode replaces target caps and leaves every other field and non-target row intact', () => {
  const other = { id: 'custom-claude', name: 'Other', contextTokens: 200000 };
  const result = decide(withRows([other, ...manualRows]), explicit(500000));
  assert.equal(result.models[0], other);
  assert.deepEqual(result.models.slice(1, 5), manualRows.map((row) => ({ ...row, contextTokens: 500000 })));
  assert.equal(result.models.length, 11);
  assert.deepEqual(decide(withRows(result.models), explicit(500000)), { result: 'already' });
});

await test('auto 300k then Save 1M updates all targets, GET shows 1M, and a second Save is already', async () => {
  const capped = withRows(freshDecision.models);
  const uncapped = withRows(freshDecision.models.map((row) => ({ ...row, contextTokens: 1000000 })));
  const h = harness({ reads: [fresh, capped, capped, uncapped, uncapped, uncapped] });
  assert.equal(await h.mod.ensureClaudeContextCap('agent-one', auto), 'written');
  const saved = await h.mod.ensureClaudeContextCap('agent-one', explicit(1000000));
  assert.equal(saved.result, 'written');
  assert.equal(saved.status.value, 1000000);
  assert.deepEqual(h.patches, [patch(capped.anthropic.models), patch(uncapped.anthropic.models)]);
  const status = await h.mod.readClaudeContextStatus('agent-one');
  assert.equal(status.value, 1000000);
  assert.equal(status.models.length, 10);
  assert.ok(status.models.every(({ contextTokens }) => contextTokens === 1000000));
  assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(1000000)), {
    ok: true, result: 'already', status,
  });
  assert.equal(h.patches.length, 2);
});

await test('auto uses the default threshold and Save and GET use the smallest preset', () => {
  const middle = { id: 'claude-mid', name: 'Mid', contextWindow: 250000 };
  const atDefault = { id: 'claude-default', name: 'At default', contextWindow: 300000 };
  const before = { ...fresh, catalogue: [...catalogue, middle, atDefault] };
  const autoRows = decide(before).models;
  assert.deepEqual(autoRows, freshDecision.models);
  const saved = decide({ ...before, anthropic: { models: autoRows } }, explicit(500000));
  assert.deepEqual(saved.models.slice(-2), [middle, atDefault].map(({ id, name }) => ({ id, name, contextTokens: 500000 })));
  assert.equal(saved.models.some(({ id }) => id === 'claude-haiku-4-5'), false);
  const status = mod.claudeContextStatus({ ...before, anthropic: { models: saved.models } });
  assert.equal(status.value, 500000);
  assert.deepEqual(status.models.slice(-3, -1).map(({ id }) => id), [middle.id, atDefault.id]);
});

for (const mode of [auto, explicit(500000)]) {
  await test(`${mode.mode} completes an existing Fable row and preserves operator metadata`, async () => {
    const bare = { id: fableId, name: 'Operator Fable', contextTokens: 200000 };
    const before = withRows([bare]);
    const expectedCap = mode.mode === 'auto' ? bare.contextTokens : mode.value;
    const expected = { ...fullRow(expectedCap), name: bare.name };
    const result = decide(before, mode);
    assert.deepEqual(result.models[0], expected);
    const h = harness({ reads: [before, withRows(result.models)] });
    const saved = await h.mod.ensureClaudeContextCap('agent-one', mode);
    assert.equal(typeof saved === 'string' ? saved : saved.result, 'written');
    assert.deepEqual(h.patches[0].models.providers.anthropic.models[0], expected);
    assert.deepEqual(decide(withRows(result.models), mode), { result: 'already' });

    const operator = { ...bare, reasoning: false, input: ['text'], cost: { input: 7 }, api: 'anthropic-messages' };
    const updated = decide(withRows([operator]), mode).models[0];
    assert.deepEqual(updated, { ...fullRow(expectedCap), ...operator, contextTokens: expectedCap });
  });
}

await test('auto repairs missing Fable metadata even when every cap is already present', () => {
  const incomplete = freshDecision.models.map((row) => row.id === fableId ? {
    id: row.id, name: row.name, contextTokens: row.contextTokens,
  } : row);
  assert.deepEqual(decide(withRows(incomplete)), { ...freshDecision, changed: 1 });
});

await test('a second automatic pass writes nothing', () => {
  assert.deepEqual(decide(withRows(freshDecision.models)), { result: 'already' });
  assert.deepEqual(decide(withRows(manualDecision.models)), { result: 'already' });
});

await test('status reports unset, uniform and mixed limits without exposing model metadata', () => {
  assert.equal(mod.claudeContextStatus(fresh).value, null);
  assert.equal(mod.claudeContextStatus(withRows([manualRows[0]])).value, 'mixed');
  const uniform = mod.claudeContextStatus(withRows(freshDecision.models));
  assert.equal(uniform.value, defaultCap);
  assert.equal(uniform.defaultCap, defaultCap);
  assert.equal(uniform.models.length, 10);
  assert.deepEqual(uniform.models.at(-1), { id: fableId, contextTokens: defaultCap, contextWindow: 1000000 });
  assert.equal(mod.claudeContextStatus(withRows(manualDecision.models)).value, 'mixed');
});

await test('adapter coverage and complete remote-only metadata for every supported release', () => {
  const { minVersion, versions: entries } = adapters;
  assert.equal(minVersion, '2026.10.10');
  assert.equal(defaultCap, 300000);
  for (const { version } of agentVersions.supported) {
    if (versions.compareVersions(version, minVersion) >= 0) assert.ok(Object.hasOwn(entries, version), version);
  }
  assert.ok(Object.hasOwn(entries, '2026.12.10'));
  for (const adapter of Object.values(entries)) {
    assert.equal(adapter.staticCatalogPath, '/usr/local/lib/node_modules/openclaw/dist/extensions/anthropic/openclaw.plugin.json');
    const { id, contextTokens, ...metadata } = fullRow(defaultCap);
    assert.deepEqual(adapter.fullRows[id], metadata);
    for (const row of Object.values(adapter.fullRows)) {
      for (const field of ['name', 'reasoning', 'input', 'contextWindow', 'maxTokens', 'cost']) {
        assert.ok(Object.hasOwn(row, field), field);
      }
    }
  }
});

async function withReaderFixtures(check) {
  const dir = mkdtempSync(join(tmpdir(), 'rev4a-context-cap-'));
  try {
    const configPath = join(dir, 'openclaw.json');
    const packagePath = join(dir, 'package.json');
    const manifest = join(dir, 'openclaw.plugin.json');
    const configRows = [
      { ...manualRows[0], api: 'anthropic-messages', compat: { supportsTools: true, maxTokensField: 'max_tokens' } }, // secret-ok
      ...manualRows.slice(1),
    ];
    const cfg = {
      agents: { defaults: { models: { 'anthropic/*': { agentRuntime: { id: 'claude-cli' } } } } },
      models: { mode: 'merge', providers: { anthropic: {
        apiKey: 'fixture-provider-key', headers: { authorization: 'fixture-provider-header' }, // secret-ok
        baseUrl: 'fixture-provider-url', models: configRows,
      } } },
    };
    writeFileSync(packagePath, JSON.stringify({ version, unneeded: 'fixture-package-secret' }));
    writeFileSync(manifest, JSON.stringify({ modelCatalog: { providers: { anthropic: {
      models: catalogue.map((row) => ({ ...row, unused: 'fixture-manifest-secret' })),
    } } } }));
    const run = (config = cfg, paths = { [version]: manifest }) => {
      writeFileSync(configPath, typeof config === 'string' ? config : JSON.stringify(config));
      const out = execFileSync(process.execPath, ['-e', script.CLAUDE_CONTEXT_CAP_SCRIPT, JSON.stringify(paths), configPath, packagePath], { encoding: 'utf8' });
      assert.match(out, /^\{.*\}\n$/);
      assert.doesNotMatch(out, /fixture-/);
      return JSON.parse(out);
    };
    await check({ cfg, configRows, run, missingManifest: join(dir, 'missing') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await test('the actual node -e script returns one line, keeps row metadata and omits provider secrets', () =>
  withReaderFixtures(({ cfg, configRows, run, missingManifest }) => {
    assert.deepEqual(run(), { ...withRows(configRows), mode: 'merge' });
    assert.equal(run(cfg, {}).catalogue, null);
    assert.equal(run(cfg, { [version]: missingManifest }).catalogue, null);

    for (const invalid of [null, [], { models: {} },
      { models: [{ ...manualRows[0], compat: { supportsTools: { bearer: 'fixture-nested-secret' } } }] }]) {
      const read = run({ ...cfg, models: { providers: { anthropic: invalid } } });
      assert.equal(read.anthropic, 'invalid-shape');
    }
    cfg.agents.defaults.models = {};
    assert.equal(run().claude, false);
    assert.equal(run('invalid JSON').claude, null);
  }));

await test('root, Anthropic provider, and unrelated nested $include skip both write modes', () =>
  withReaderFixtures(async ({ cfg, run }) => {
    for (const config of [
      { $include: 'fixture-root-file' },
      { ...cfg, models: { providers: { anthropic: { $include: 'fixture-model-file' } } } },
      { ...cfg, plugins: [{ config: { $include: 'fixture-plugin-file' } }] },
    ]) {
      const read = run(config);
      assert.equal(read.hasInclude, true);
      assert.equal(read.anthropic, null);
      const h = harness({ reads: [read, read] });
      assert.equal(h.mod.claudeContextStatus(read).reason, 'include');
      assert.equal(await h.mod.ensureClaudeContextCap('agent-one', auto), 'include');
      assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), { ok: false, reason: 'include' });
      assert.deepEqual(h.patches, []);
    }
  }));

await test('model headers and nested non-whitelisted fields stay in the container and skip writes', () =>
  withReaderFixtures(async ({ cfg, run }) => {
    for (const fields of [
      { headers: { authorization: 'fixture-model-secret' } },
      { compat: { token: 'fixture-compat-secret' } }, // secret-ok
      { cost: { extra: 'fixture-cost-secret' } },
    ]) {
      cfg.models.providers.anthropic.models = [{ ...manualRows[0], ...fields }];
      const read = run();
      assert.equal(read.anthropic, 'custom-fields');
      const h = harness({ reads: [read, read] });
      assert.equal(h.mod.claudeContextStatus(read).reason, 'custom-fields');
      assert.equal(await h.mod.ensureClaudeContextCap('agent-one', auto), 'custom-fields');
      assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), { ok: false, reason: 'custom-fields' });
      assert.deepEqual(h.patches, []);
    }
  }));

await test('apply holds the same lock through read, patch and read-back even when exec times out', async () => {
  const h = harness({ reads: [fresh, withRows(freshDecision.models)], patchThrows: true });
  assert.equal(await h.mod.ensureClaudeContextCap('agent-one', auto), 'written');
  assert.deepEqual(h.events, ['lock agent-one', 'read agent-one', 'patch agent-one', 'read agent-one', 'unlock agent-one']);
  assert.deepEqual(h.patches, [patch(freshDecision.models)]);
  assert.deepEqual(h.logs, ['[claude] context cap 300000 on 10 models in agent-one']);
  assert.deepEqual(h.warnings, []);
});

await test('apply fails if a cap or a pre-existing non-target row is missing on read-back', async () => {
  const other = { id: 'other-model', name: 'Other' };
  const before = withRows([other]);
  const withoutCap = freshDecision.models.map((row, i) => i === 0 ? { id: row.id, name: row.name } : row);
  for (const after of [withRows(freshDecision.models), withRows([other, ...withoutCap])]) {
    const h = harness({ reads: [before, after] });
    assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), {
      ok: false, reason: 'failed', conflict: 'rows-changed',
    });
    assert.equal(h.logs.length, 0);
    assert.equal(h.warnings.length, 1);
  }
});

await test('startup skips stopped and busy agents, continues after failure, and writes once across two passes', async () => {
  const listing = [
    { container: 'gone', running: true }, { container: 'stopped', running: false },
    { container: 'busy', running: true }, { container: 'ok', running: true },
  ].map((row) => ({ ...row, agentId: row.container }));
  const capped = withRows(freshDecision.models);
  const h = harness({
    reads: [new Error('fixture-error'), fresh, capped, new Error('fixture-error'), capped], listing, busyAgents: ['busy'],
  });
  await h.mod.repairClaudeContextCapAtStartup();
  await h.mod.repairClaudeContextCapAtStartup();
  assert.equal(h.patches.length, 1);
  assert.equal(h.events.some((event) => event.includes('stopped') || event.includes('busy')), false);
  assert.deepEqual(h.logs.slice(-2), [
    '[claude] context cap startup check: 3 running agent(s), 1 updated, 1 busy',
    '[claude] context cap startup check: 3 running agent(s), 0 updated, 1 busy',
  ]);
});

await test('startup logs custom-fields once per pass even when several agents are skipped', async () => {
  const listing = ['one', 'two'].map((agentId) => ({ agentId, container: agentId, running: true }));
  const custom = { ...fresh, anthropic: 'custom-fields' };
  const h = harness({ reads: [custom, custom, custom, custom], listing });
  const warning = '[claude] context cap startup skipped 2 agent(s): custom-fields';
  await h.mod.repairClaudeContextCapAtStartup();
  assert.deepEqual(h.warnings, [warning]);
  await h.mod.repairClaudeContextCapAtStartup();
  assert.deepEqual(h.warnings, [warning, warning]);
  assert.deepEqual(h.patches, []);
});

function contextRoute(capModule) {
  class SubscriptionError extends Error {
    constructor(status, text) { super(text); this.status = status; }
  }
  const state = { locked: false, touches: 0, login: false, busy: false, claim: null };
  const route = load('app/api/subscriptions/anthropic/context/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/claude-context-messages': load('lib/claude-context-messages.ts', {}),
    '@/lib/agent-busy': {
      async agentBusyReason(id, { lifecycleClaim }) {
        assert.deepEqual([...lifecycleClaim], [id]);
        state.claim = lifecycleClaim;
        return state.busy ? 'A lifecycle operation is running.' : null;
      },
    },
    '@/lib/subscription-claude': { isClaudeLoginActive: () => state.login },
    '@/lib/subscriptions': {
      SubscriptionError,
      findAgentContainer: async (id) => {
        if (id !== 'atlas') throw new SubscriptionError(400, 'Invalid agent id');
        state.touches++;
        return { agentId: id, container: 'agent-one', running: true };
      },
      withAgentLock: async (id, fn) => {
        assert.equal(id, 'atlas');
        state.locked = true;
        try { return await fn(); } finally { state.locked = false; }
      },
    },
    '@/lib/claude-context-cap': {
      ...mod,
      ensureClaudeContextCap: async (container, mode) => {
        assert.equal(state.locked, true);
        return capModule.ensureClaudeContextCap(container, mode);
      },
    },
  });
  const put = (body) => route.PUT(new Request('http://localhost/api/subscriptions/anthropic/context', {
    method: 'PUT', body: JSON.stringify(body),
  }));
  return { put, state };
}

await test('PUT accepts only the five numeric values and rejects invalid bodies before touching an agent', async () => {
  const caps = [200000, 300000, 400000, 500000, 1000000];
  const { put, state } = contextRoute({
    async ensureClaudeContextCap(container, mode) {
      assert.equal(container, 'agent-one');
      assert.equal(mode.mode, 'explicit');
      assert.ok(caps.includes(mode.value));
      return { ok: true, result: 'written', status: { value: mode.value } };
    },
  });
  for (const value of ['300000', true, null, {}, 199999, 300000.1, 600000]) {
    const response = await put({ agent: 'atlas', value });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  assert.equal((await put(null)).status, 400);
  assert.equal((await put({ agent: '../atlas', value: defaultCap })).status, 400);
  assert.equal(state.touches, 0);
  for (const value of caps) {
    const response = await put({ agent: 'atlas', value });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { value });
    assert.equal(state.claim.size, 0);
  }
  state.busy = true;
  assert.equal((await put({ agent: 'atlas', value: defaultCap })).status, 409);
  assert.equal(state.claim.size, 0);
  state.busy = false;
  state.login = true;
  assert.equal((await put({ agent: 'atlas', value: defaultCap })).status, 409);
});

const capped = withRows(freshDecision.models);
for (const [reason, after, error] of [
  ['not-claude', { ...capped, claude: false }, 'This agent is not connected to Claude.'],
  ['replace-mode', { ...capped, mode: 'replace' }, 'The model list of this agent is managed by hand (models.mode replace).'],
  ['include', { ...capped, hasInclude: true }, 'The configuration of this agent uses $include; set the limit by hand.'],
  ['version-changed', { ...capped, version: '2026.12.10' }, 'OpenClaw changed version during Save.'],
  ['invalid-shape', { ...capped, anthropic: 'invalid-shape' }, 'The agent’s Anthropic model configuration could not be read safely.'],
  ['rows-changed', { ...capped, catalogue: [...catalogue, { id: 'new', name: 'New', contextWindow: 1000000 }] },
    'The Anthropic model settings did not match the saved context limit.'],
]) {
  await test(`read-back rejects ${reason} after patch and PUT reports 409 with the reason`, async () => {
    const h = harness({ reads: [fresh, after, fresh, after, fresh, after] });
    assert.equal(await h.mod.ensureClaudeContextCap('agent-one', auto), 'failed');
    assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), {
      ok: false, reason: 'failed', conflict: reason,
    });
    const { put } = contextRoute(h.mod);
    const response = await put({ agent: 'atlas', value: defaultCap });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error, reason });
    assert.deepEqual(h.patches, Array(3).fill(patch(freshDecision.models)));
    assert.deepEqual(h.logs, []);
  });
}

await test('a refused patch that leaves the configuration unchanged is a failed write, not a conflict', async () => {
  const h = harness({ reads: [fresh, fresh], patchThrows: true });
  assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), { ok: false, reason: 'failed' });
  const g = harness({ reads: [fresh, fresh], patchThrows: true });
  assert.equal(await g.mod.ensureClaudeContextCap('agent-one', auto), 'failed');
});

await test('a $include in a JSON5 config that does not parse as JSON still reads as include', () =>
  withReaderFixtures(async ({ run }) => {
    const read = run('// JSON5\n{ models: { providers: { anthropic: { "$include": "fixture-json5-file" } } } }');
    assert.equal(read.hasInclude, true);
    const h = harness({ reads: [read] });
    assert.deepEqual(await h.mod.ensureClaudeContextCap('agent-one', explicit(defaultCap)), { ok: false, reason: 'include' });
    assert.deepEqual(h.patches, []);
  }));

function panelHarness() {
  const states = [];
  const refs = [];
  const requests = [];
  let stateIndex;
  let refIndex;
  let effect;
  let saving = false;
  const { default: Panel } = load('app/agents/ClaudeContextCap.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    '@/app/components/ui': { Select: 'Select', Button: 'Button' },
    '@/lib/claude-context-messages': load('lib/claude-context-messages.ts', {}),
    react: {
      useState(initial) {
        const index = stateIndex++;
        if (!(index in states)) states[index] = initial;
        return [states[index], (value) => { states[index] = value; }];
      },
      useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
      useEffect(callback) { effect = callback; },
      useId: () => 'help-id',
    },
    fetch(url, options) {
      const { promise, resolve } = Promise.withResolvers();
      requests.push({ url, options, reply: (status) => resolve(Response.json(status)), replyRaw: (response) => resolve(response) });
      return promise;
    },
  });
  const render = () => {
    stateIndex = 0;
    refIndex = 0;
    return Panel({ agentId: 'atlas', disabled: false, saving, onSavingChange: (value) => { saving = value; } });
  };
  return { render, startRead: () => effect(), requests, setSaving: (value) => { saving = value; } };
}

function findElement(node, predicate) {
  if (node == null || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  const children = node.props?.children;
  return (Array.isArray(children) ? children : [children])
    .map((child) => findElement(child, predicate)).find(Boolean);
}

const settleFetch = () => new Promise((resolve) => setImmediate(resolve));

await test('Save aborts a pending GET and the PUT status survives a late response and effect replay', async () => {
  const panel = panelHarness();
  const previous = mod.claudeContextStatus(capped);
  const saved = mod.claudeContextStatus(withRows(freshDecision.models.map((row) => ({ ...row, contextTokens: 400000 }))));
  const select = () => findElement(panel.render(), (node) => node.type === 'Select').props;
  const button = () => findElement(panel.render(), (node) => node.type === 'Button').props;
  panel.render();
  const cleanup = panel.startRead();
  panel.requests[0].reply(previous);
  await settleFetch();
  select().onChange({ target: { value: '400000' } });
  const save = button().onClick;
  cleanup();
  panel.startRead();
  assert.equal(panel.requests[1].options.signal.aborted, false);

  const saving = save();
  assert.equal(panel.requests[1].options.signal.aborted, true);
  assert.equal(panel.requests[2].options.method, 'PUT');
  assert.deepEqual(JSON.parse(panel.requests[2].options.body), { agent: 'atlas', value: 400000 });
  panel.startRead();
  assert.equal(panel.requests.length, 3);

  panel.requests[2].reply(saved);
  await saving;
  panel.requests[1].reply(previous);
  await settleFetch();
  assert.equal(select().value, '400000');
  assert.equal(button().disabled, true);
  assert.ok(findElement(panel.render(), (node) => node.props?.children === 'Context limit saved.'));
});

for (const [reason, message] of [
  ['include', 'The configuration of this agent uses $include; set the limit by hand.'],
  ['custom-fields', 'This agent has hand-written model settings Rev4a cannot rewrite safely; set the limit by hand.'],
]) {
  await test(`panel explains ${reason} and hides Save`, async () => {
    const panel = panelHarness();
    panel.render();
    panel.startRead();
    panel.requests[0].reply({ supported: false, reason });
    await settleFetch();
    const tree = panel.render();
    assert.deepEqual(tree.props.children, ['Context limit · ', message]);
    assert.equal(findElement(tree, (node) => node.type === 'Button'), undefined);
  });
}

await test('assistant Agents Model guidance mentions Context limit for a connected Claude plan', () => {
  const source = readFileSync(new URL('../app/api/assistant/route.ts', import.meta.url), 'utf8');
  const agents = source.match(/  '\/agents': \{([\s\S]*?)\n  \},/)[1];
  assert.match(agents, /Open Model.*connected Claude plan.*Context limit on the Claude line/);
});

await test('a failed Save shows a readable error for an HTML body and lets the next read run', async () => {
  const panel = panelHarness();
  const previous = mod.claudeContextStatus(capped);
  const select = () => findElement(panel.render(), (node) => node.type === 'Select').props;
  const button = () => findElement(panel.render(), (node) => node.type === 'Button').props;
  panel.render();
  panel.startRead();
  panel.requests[0].reply(previous);
  await settleFetch();
  select().onChange({ target: { value: '400000' } });
  const saving = button().onClick();
  panel.requests[1].replyRaw(new Response('<html>Gateway Timeout</html>', { status: 504 }));
  await saving;
  assert.ok(findElement(panel.render(), (node) => node.props?.children === 'Could not reach the Claude context limit (HTTP 504).'));
  panel.startRead();
  assert.equal(panel.requests.length, 3, 'the read after a failed Save must run');
  assert.equal(panel.requests[2].options.method, undefined);
  panel.requests[2].reply(previous);
  await settleFetch();
  assert.ok(findElement(panel.render(), (node) => node.props?.children === 'Could not reach the Claude context limit (HTTP 504).'), 'the error survives the read');
  assert.equal(select().value, '400000', 'the unsaved choice survives the read');
});

await test('a control remounted during a Save reads only after the Save ends', async () => {
  const panel = panelHarness();
  panel.setSaving(true);
  panel.render();
  panel.startRead();
  assert.equal(panel.requests.length, 0, 'no read while the parent says a Save is running');
  panel.setSaving(false);
  panel.render();
  panel.startRead();
  assert.equal(panel.requests.length, 1);
  assert.equal(panel.requests[0].options.method, undefined);
});

console.log(`\n${count} passed`);
console.log('Fresh 2026.12.3 patch:', JSON.stringify(patch(freshDecision.models)));
console.log('Existing 2026.12.3 patch:', JSON.stringify(patch(manualDecision.models)));

