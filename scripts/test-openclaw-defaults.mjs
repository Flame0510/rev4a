/** FEAT-37b: compiled production logic with Docker, agent claims and marker I/O stubbed. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { configHasValues, mergeConfigValues } from '../lib/config-values.ts';
import { gatewayCliArgv } from '../lib/gateway-cli.ts';

const source = (file) => readFileSync(new URL('../lib/' + file, import.meta.url), 'utf8');
const compile = (text) => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const json = (value) => JSON.parse(JSON.stringify(value));
function load(text, deps, globals = {}) {
  const exports = {};
  vm.runInNewContext(text, { exports, Object, JSON, ...globals, require: (id) => {
    assert.ok(Object.hasOwn(deps, id), 'Unexpected dependency: ' + id);
    return deps[id];
  } });
  return exports;
}
const versions = load(compile(source('agent-versions.ts')), {
  './agent-versions.json': JSON.parse(source('agent-versions.json')), './image-revision': {},
});
const defaults = source('openclaw-defaults.ts');
const list = 'const OPENCLAW_DEFAULTS: readonly OpenClawDefault[] = [';
assert.ok(defaults.includes(list));
const productionCode = compile(defaults);
// The mechanism tests below were written against the single browser row: they run on the list with only that row,
// so every exact patch, marker and log stays meaningful. The production rows have their own tests (FEAT-38).
const attachmentsId = 'attachments-max-mb';
const telegramId = 'telegram-attachments-max-mb';
function withoutRows(text, ids) {
  for (const id of ids) {
    const row = new RegExp("\\n  \\{\\n    id: '" + id + "',[\\s\\S]*?\\n  \\},");
    assert.match(text, row, 'row ' + id + ' not found');
    text = text.replace(row, '');
  }
  return text;
}
const browserOnly = withoutRows(defaults, [attachmentsId, telegramId]);
const browserOnlyCode = compile(browserOnly);
const multipleRowsCode = compile(browserOnly.replace(list, list + [
  "{ id: 'tool-mode', path: ['tools', 'test', 'mode'], value: 'quiet', openclaw: { since: '2026.10.1', until: '2026.12.1' }, why: 'test only' },",
  "{ id: 'tool-list', path: ['tools', 'test', 'items'], value: ['one', 'two'], openclaw: { since: '2026.10.10' }, when: (config) => config.enabled === true, why: 'test only' },",
].join('\n')));
const configPath = '/root/.openclaw/openclaw.json';
const markerPath = '/root/.rev4a/openclaw-defaults.json';
const versionLabel = 'org.opencontainers.image.version';
const version = '2026.10.10';
const reloadTimeoutMs = 150_000;
const browserId = 'browser-no-sandbox';
const browserPatch = { browser: { noSandbox: true } };
const whenDisabled = { plugins: { entries: { browser: { enabled: false } } } };
const now = '2026-12-23T00:00:00.000Z';
const markerFor = (...ids) => JSON.stringify({ applied: Object.fromEntries(ids.map((id) => [id, now])) });
const flush = () => new Promise(setImmediate);
const ops = (f) => f.calls.map(([op]) => op);
const callsFor = (f, op) => f.calls.filter(([name]) => name === op);
const namesFor = (f, op) => callsFor(f, op).map(([, name]) => name).sort();
const marked = (f, name) => Object.keys(JSON.parse(f.markers[name]).applied).sort();

function fixture({ configs = {}, markers = {}, listing = [], busy = {}, claimed = {}, ready = true, onLock = null,
  apply = true, patchFails = false, writeFails = {}, multi = false, full = false, afterList, special = {}, listFails = false } = {}) {
  const calls = [];
  const logs = { log: [], warn: [] };
  const timers = [];
  const locked = new Set();
  let peak = 0;
  const rawConfig = (container) => {
    const config = configs[container];
    if (config instanceof Error) throw config;
    return typeof config === 'string' ? config : JSON.stringify(config);
  };
  // A marker that is an Error models an unreadable file; undefined models a missing one (ENOENT).
  const markerFile = (container) => {
    const marker = markers[container];
    if (marker instanceof Error) throw marker;
    if (typeof marker !== 'string') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return marker;
  };
  function inside(container, script, input) {
    let output;
    const temps = new Map();
    const process = { argv: ['node', input], stdout: { write: (text) => { output = text; } } };
    // The helpers open, fstat and read a bounded number of bytes: model the files as byte buffers.
    const open = new Map();
    const fs = {
      constants: { O_RDONLY: 0, O_NONBLOCK: 0o4000 },
      openSync(name, flags) {
        assert.equal(flags, 0o4000);
        if (name !== configPath) assert.equal(name, markerPath);
        const file = typeof special[container]?.[name] === 'object' ? special[container][name] : null;
        const bytes = Buffer.from(name === configPath ? rawConfig(container) : markerFile(container));
        const fd = open.size + 3;
        open.set(fd, { bytes, at: 0, isFile: file?.isFile ?? true });
        return fd;
      },
      fstatSync: (fd) => ({ isFile: () => open.get(fd).isFile }),
      readSync(fd, buffer, offset, length, position) {
        assert.equal(position, null);
        const file = open.get(fd);
        const n = file.bytes.copy(buffer, offset, file.at, Math.min(file.bytes.length, file.at + length));
        file.at += n;
        return n;
      },
      closeSync: (fd) => { assert.ok(open.delete(fd)); },
      mkdirSync: (dir, opts) => { assert.equal(dir, path.dirname(markerPath)); assert.deepEqual(json(opts), { recursive: true }); },
      writeFileSync: (name, data, opts) => {
        assert.match(name, /^\/root\/\.rev4a\/openclaw-defaults-.+\.tmp$/);
        assert.deepEqual(json(opts), { flag: 'wx', mode: 0o600 });
        temps.set(name, data);
      },
      renameSync: (temp, target) => {
        assert.ok(temps.has(temp));
        assert.equal(target, markerPath);
        if (writeFails[container]) throw new Error('fixture marker rename error');
        markers[container] = temps.get(temp);
        temps.delete(temp);
      },
      unlinkSync: (temp) => { temps.delete(temp); },
    };
    vm.runInNewContext(script, { process, Buffer, require: (name) => {
      const dep = { 'node:fs': fs, 'node:path': path, 'node:crypto': { randomUUID: () => 'fixture' } }[name];
      assert.ok(dep, 'Unexpected dependency in file helper: ' + name);
      return dep;
    } });
    assert.equal(temps.size, 0, 'marker temp files must not leak');
    assert.equal(open.size, 0, 'file descriptors must be closed');
    if (process.exitCode) throw new Error('fixture marker error');
    return output;
  }
  const mod = load(multi ? multipleRowsCode : full ? productionCode : browserOnlyCode, {
    fs: {}, path,
    '@/lib/rev4a-paths': {}, '@/lib/agent-memory-limit': {}, '@/lib/agent-cpu-limit': {},
    '@/lib/config-values': { configHasValues, mergeConfigValues },
    '@/lib/agent-versions': versions,
    '@/lib/gateway-cli': { gatewayCliArgv },
    '@/lib/credentials/native': { OPENCLAW_RELOAD_TIMEOUT_MS: reloadTimeoutMs },
    '@/lib/agent-images': {
      async runDocker(argv, opts) {
        assert.equal(opts.timeoutMs, 5000);
        if (argv[0] === 'inspect') {
          const container = argv.at(-1);
          calls.push(['inspect', container]);
          assert.deepEqual(Array.from(argv), ['inspect', '--type', 'container', '--format',
            '{{.Id}}|{{index .Config.Labels "AGENT_ID"}}|{{index .Config.Labels "' + versionLabel + '"}}', '--', container]);
          const row = listing.find((item) => item.container === container);
          if (row?.version instanceof Error) throw row.version;
          opts.onStdout((row?.id ?? container) + '|' + (row?.agentId ?? '') + '|' + (row ? row.version ?? '' : version));
        } else {
          calls.push(['ps']);
          if (listFails) throw new Error('Cannot connect to the Docker daemon');
          assert.deepEqual(Array.from(argv), ['ps', '--filter', 'label=AGENT_ID', '--filter', 'status=running', '--format',
            '{{.Names}}|{{.Label "AGENT_ID"}}']);
          for (const { container, agentId, running } of listing) {
            if (running) opts.onStdout(container + '|' + (agentId ?? container));
          }
          afterList?.();
        }
      },
    },
    '@/lib/docker-exec': {
      async dockerExec(target, argv, options) {
        // Commands target the immutable id; an id of a container replaced since the inspect no longer exists.
        if (target.startsWith('gone:')) { calls.push(['gone', target]); throw new Error('No such container'); }
        const container = target;
        assert.ok(locked.has(container));
        assert.deepEqual(Array.from(argv.slice(0, 2)), ['node', '-e']);
        const isReadBack = argv.length === 3 && !argv[2].includes(markerPath);
        const isStateRead = argv.length === 3 && !isReadBack;
        assert.deepEqual(json(options), isStateRead
          ? { timeoutMs: 15_000, rejectOnHostTimeout: true, maxBuffer: 1024 * 1024 + 32 * 1024 + 64 }
          : isReadBack
            ? { timeoutMs: 15_000, rejectOnHostTimeout: true, maxBuffer: 1024 * 1024 + 64 * 1024 }
            : { timeoutMs: 15_000, rejectOnHostTimeout: true });
        if (isReadBack) {
          calls.push(['read-back', container]);
          return inside(container, argv[2]);
        }
        calls.push([argv.length === 4 ? 'marker' : 'read', container]);
        return inside(container, argv[2], argv[3]);
      },
      async dockerExecWithInput(container, argv, input, options) {
        assert.ok(locked.has(container));
        assert.deepEqual(Array.from(argv), gatewayCliArgv(['config', 'patch', '--stdin']));
        assert.deepEqual(json(options), { timeoutMs: reloadTimeoutMs });
        assert.equal(calls.at(-1)[0], 'claimed');
        const patch = JSON.parse(input);
        calls.push(['patch', container, patch]);
        if (apply) configs[container] = mergeConfigValues(configs[container], typeof apply === 'function' ? apply(patch) : patch);
        if (patchFails) throw new Error('fixture patch timeout with sensitive stderr');
      },
    },
    '@/lib/agent-config-lock': {
      async withAgentConfigLock(container, callback) {
        assert.ok(!locked.has(container), 'lock must not be reentered');
        calls.push(['lock', container]);
        onLock?.(container);
        locked.add(container);
        peak = Math.max(peak, locked.size);
        await flush();
        try { return await callback(); } finally { locked.delete(container); }
      },
    },
    '@/lib/agent-busy': {
      async agentBusyReason(id) {
        calls.push(['busy', id]);
        if (busy[id] instanceof Error) throw busy[id];
        return busy[id] ?? null;
      },
      currentBusyReason(id, options) {
        assert.equal(options?.includePreparing, true);
        calls.push(['claimed', id, Array.from(locked)]);
        return claimed[id] ?? null;
      },
    },
    '@/lib/agent-readiness': {
      async waitForGatewayReady(container, timeoutMs) {
        calls.push(['ready', container, timeoutMs]);
        await flush();
        return typeof ready === 'function' ? ready() : ready;
      },
    },
  }, {
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return {}; },
    console: { log: (msg) => logs.log.push(msg), warn: (msg) => logs.warn.push(msg) }, Buffer,
    Date: class extends Date { constructor() { super(now); } },
  });
  return { mod, calls, logs, timers, markers, peak: () => peak };
}

const { decideOpenClawDefaults: decide, withOpenClawDefaults: withDefaults } = fixture().mod;
const decision = (config, marker = null, tag = version) => json(decide(JSON.stringify(config), marker, tag));

test('pure: only missing keys, input unchanged, sibling keys kept', () => {
  for (const config of [{}, { browser: {} }, { browser: { headless: true }, agents: {} }]) {
    const before = json(config);
    assert.deepEqual(decision(config), { patch: browserPatch, write: [browserId], present: [], skipped: [] });
    assert.deepEqual(json(withDefaults(config, version)), { ...before, browser: { ...before.browser, noSandbox: true } });
    assert.deepEqual(config, before);
  }
});

test('pure: explicit values count as present; non-object parents and includes are opaque: no write, no record', () => {
  for (const config of [{ noSandbox: true }, { noSandbox: false }, { noSandbox: null }, { noSandbox: 'x' }].map((browser) => ({ browser }))) {
    assert.deepEqual(decision(config).present, [browserId]);
    assert.equal(withDefaults(config, version), config);
  }
  for (const config of [null, [], 'x', { $include: './browser.json5' }].map((browser) => ({ browser }))
    .concat({ $include: './settings.json5' })) {
    assert.deepEqual(decision(config), { patch: {}, write: [], present: [], skipped: [{ id: browserId, reason: 'opaque' }] });
    assert.equal(withDefaults(config, version), config);
  }
  const config = { browser: { noSandbox: undefined } };
  assert.equal(withDefaults(config, version), config);
  assert.deepEqual(decision({ agents: { $include: './agents.json5' } }).write, [browserId]);
});

test('pure: invalid JSON and non-object roots never produce a patch', () => {
  for (const text of ['{', '', 'null', '[]', '1', 'true', '"x"']) {
    assert.deepEqual(json(decide(text, null, version)), {
      patch: {}, write: [], present: [], skipped: [{ id: browserId, reason: 'invalid-config' }],
    });
  }
});

test('disabled Browser plugin suppresses writes and rows stay eligible if it is re-enabled', async () => {
  for (const config of [whenDisabled, { ...whenDisabled, browser: { headless: true } }]) {
    const configs = { a: config };
    const f = fixture({ configs });
    assert.deepEqual(decision(config).skipped, [{ id: browserId, reason: 'condition' }]);
    assert.equal(withDefaults(config, version), config);
    assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
    assert.deepEqual(ops(f), ['lock', 'inspect', 'read']);
    assert.deepEqual(f.logs, { warn: [], log: [] });
    configs.a = { plugins: { entries: { browser: { enabled: true } } } };
    assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'written');
  }
});

test('a plugin policy that keeps the Browser plugin from loading suppresses writes; one behind an include is opaque', async () => {
  for (const plugins of [{ enabled: false }, { deny: ['browser'] }, { allow: ['memory-core'] }]) {
    assert.deepEqual(decision({ plugins }).skipped, [{ id: browserId, reason: 'condition' }]);
  }
  for (const plugins of [{ allow: [] }, { allow: ['browser'] }, { deny: ['other'] }, { entries: { other: { enabled: false } } }]) {
    assert.deepEqual(decision({ plugins }).write, [browserId]);
  }
  for (const config of [{ plugins: { $include: './plugins.json5' } }, { plugins: { entries: { $include: './e.json5' } } },
    { plugins: { entries: { browser: { $include: './b.json5' } } } }, { plugins: 'x' }, { plugins: { entries: { browser: 1 } } }]) {
    assert.deepEqual(decision(config).skipped, [{ id: browserId, reason: 'opaque' }]);
    const f = fixture({ configs: { a: config } });
    assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
    assert.deepEqual(namesFor(f, 'patch'), []);
    assert.deepEqual(callsFor(f, 'marker'), [], 'an opaque row is not recorded');
  }
});

test('the image label must be a whole OpenClaw version (DEBT-14)', async () => {
  const configs = { vendor: {}, beta: {}, plain: {} };
  const f = fixture({ configs, listing: [{ container: 'vendor', version: 'ThirdParty/2026.12.3' },
    { container: 'beta', version: '2026.9.3-beta.1' }, { container: 'plain', version: '2026.12.3' }] });
  for (const [label, want] of [['2026.12.3', '2026.12.3'], ['2026.10.10', '2026.10.10'], [' 2026.9.3 ', '2026.9.3'],
    ['2026.9.3-2', '2026.9.3-2'], ['2026.09.03', '2026.9.3']]) assert.equal(f.mod.labelVersion(label), want, label);
  for (const label of ['ThirdParty/2026.12.3', '2026.9.3-beta.1', 'v2026.12.3', '2026.12.3 custom', 'OpenClaw 2026.12.3 (abc)',
    '2026.12', '', null, undefined]) assert.equal(f.mod.labelVersion(label), null, String(label));
  assert.equal(await f.mod.ensureOpenClawDefaults('vendor'), 'present');
  assert.equal(await f.mod.ensureOpenClawDefaults('beta'), 'present');
  assert.equal(await f.mod.ensureOpenClawDefaults('plain'), 'written');
  assert.deepEqual(namesFor(f, 'patch'), ['plain']);
  assert.ok(f.logs.warn.filter((log) => /unknown-version/.test(log)).length === 2);
});

test('version range and image label gate writes, without recording skipped rows', async () => {
  assert.deepEqual(decision({}, null, 'OpenClaw 2026.09.03 (fixture)').write, [browserId]);
  const configs = { old: {}, unknown: {}, noLabel: {}, broken: {} };
  const listing = [{ container: 'old', version: '2026.9.2' }, { container: 'unknown', version: 'not-a-version' },
    { container: 'noLabel' }, { container: 'broken', version: new Error('sensitive inspect error') }];
  const f = fixture({ configs, listing });
  for (const container of Object.keys(configs)) {
    assert.equal(await f.mod.ensureOpenClawDefaults(container), container === 'broken' ? 'failed' : 'present');
  }
  // An older OpenClaw is an info line, not a warning on every pass.
  assert.equal(f.logs.warn.length, 3);
  assert.ok(f.logs.warn.every((log) => !/unsupported-version/.test(log)));
  assert.match(f.logs.warn[0], /unknown-version/);
  assert.ok(f.logs.log.some((log) => /old: not for this OpenClaw version: browser-no-sandbox/.test(log)));
  assert.ok(f.logs.warn.every((log) => !log.includes('sensitive')));
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.deepEqual(f.markers, {});
  assert.deepEqual(json(withDefaults({}, null)), {});
});

test('one lock across combined read, busy recheck, one merged patch, read-back and atomic marker', async () => {
  const configs = { a: { enabled: true, browser: { headless: true }, tools: { test: { other: false } } } };
  const f = fixture({ configs, multi: true });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'written');
  assert.deepEqual(ops(f), ['lock', 'inspect', 'read', 'claimed', 'patch', 'read-back', 'marker']);
  assert.deepEqual(callsFor(f, 'patch')[0][2], { ...browserPatch, tools: { test: { mode: 'quiet', items: ['one', 'two'] } } });
  assert.deepEqual(configs.a, { enabled: true, browser: { headless: true, noSandbox: true }, tools: { test: {
    other: false, mode: 'quiet', items: ['one', 'two'],
  } } });
  assert.equal(f.markers.a, markerFor('tool-mode', 'tool-list', browserId));
  assert.deepEqual(f.logs, { log: ['[openclaw-defaults] a: applied tool-mode, tool-list, browser-no-sandbox'], warn: [] });
});

test('fake rows obey independent ranges, conditions and nested parent protection', () => {
  const f = fixture({ multi: true });
  const choose = (config, tag) => json(f.mod.decideOpenClawDefaults(JSON.stringify(config), null, tag));
  assert.deepEqual(choose({ enabled: true }, '2026.10.1').write, ['tool-mode', browserId]);
  assert.deepEqual(choose({}, '2026.10.10').skipped, [{ id: 'tool-list', reason: 'condition' }]);
  assert.deepEqual(choose({ enabled: true }, '2026.12.1').write, ['tool-list', browserId]);
  assert.deepEqual(choose({ enabled: true, tools: { test: { $include: './test.json5' } } }, version).skipped.map(({ reason }) => reason), ['opaque', 'opaque']);
  assert.deepEqual(choose({ enabled: true, tools: { test: [] } }, version).skipped.map(({ reason }) => reason), ['opaque', 'opaque']);
});

test('present rows are recorded once, false stays false, deletion is never undone', async () => {
  const configs = { a: { browser: { noSandbox: false } }, b: browserPatch };
  const f = fixture({ configs });
  for (const name of ['a', 'b']) {
    assert.equal(await f.mod.ensureOpenClawDefaults(name), 'present');
    assert.equal(f.markers[name], markerFor(browserId));
  }
  assert.deepEqual(configs.a, { browser: { noSandbox: false } });
  configs.a = {};
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.deepEqual(configs.a, {});
  assert.deepEqual(json(withDefaults(configs.a, version, f.markers.a)), {});
  assert.equal(callsFor(f, 'patch').length, 0);
  assert.equal(callsFor(f, 'marker').length, 2);
  assert.deepEqual(f.logs, { warn: [], log: [] });
});

test('a missing marker behaves as empty; other ids survive a rewrite', async () => {
  const configs = { a: {}, d: {} };
  const markers = { d: markerFor('another-default') };
  const f = fixture({ configs, markers });
  for (const name of Object.keys(configs)) assert.equal(await f.mod.ensureOpenClawDefaults(name), 'written');
  assert.deepEqual(marked(f, 'd'), ['another-default', browserId]);
});

test('a damaged marker changes nothing: it may hold an opt-out (deleted key)', async () => {
  const damaged = { empty: '', truncated: '{"applied":{"browser-no-sa', array: '[]', noApplied: '{}', badApplied: '{"applied":[]}' };
  const configs = Object.fromEntries(Object.keys(damaged).map((name) => [name, {}]));
  const markers = { ...damaged };
  const f = fixture({ configs, markers });
  for (const name of Object.keys(damaged)) {
    assert.equal(await f.mod.ensureOpenClawDefaults(name), 'invalid');
    assert.deepEqual(decision({}, damaged[name]).write, []);
    assert.deepEqual(json(f.mod.seedOpenClawDefaults({}, version, damaged[name])), { config: {}, record: [] });
  }
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.deepEqual(callsFor(f, 'marker'), []);
  assert.deepEqual(markers, damaged);
  assert.ok(f.logs.warn.some((log) => /marker is damaged/.test(log)));
  assert.deepEqual(configs, Object.fromEntries(Object.keys(damaged).map((name) => [name, {}])));
});

test('a FIFO or a file that grows past the cap after stat fails the read, with no patch', async () => {
  const f = fixture({
    configs: { fifo: {}, grown: {} },
    // grown: the bytes read exceed the cap whatever stat said; fifo: opened without blocking, then refused.
    markers: { fifo: markerFor(browserId), grown: markerFor('another-default') + ' '.repeat(33 * 1024) },
    special: { fifo: { [markerPath]: { isFile: false } } },
  });
  assert.equal(await f.mod.ensureOpenClawDefaults('fifo'), 'failed');
  assert.equal(await f.mod.ensureOpenClawDefaults('grown'), 'failed');
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.deepEqual(callsFor(f, 'marker'), []);
});

test('an unreadable or oversized marker fails the check: a recorded opt-out is never lost to a read error', async () => {
  // The user deleted the key after it was recorded; the marker cannot be read this time.
  const markers = { b: new Error('EIO'), big: markerFor(browserId) + ' '.repeat(33 * 1024) };
  const f = fixture({ configs: { b: {}, big: {} }, markers });
  assert.equal(await f.mod.ensureOpenClawDefaults('b'), 'failed');
  assert.equal(await f.mod.ensureOpenClawDefaults('big'), 'failed');
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.ok(markers.b instanceof Error);
});

test('marker entries with an invalid id are dropped and odd timestamps replaced on rewrite; a recorded id still counts', async () => {
  const marker = JSON.stringify({ applied: { 'another-default': now, 'Bad Key': now, 'secret-ish': 'x'.repeat(41), n: 5 } });
  const f = fixture({ configs: { a: {} }, markers: { a: marker } });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'written');
  assert.deepEqual(marked(f, 'a'), ['another-default', browserId, 'n', 'secret-ish']);
  const applied = JSON.parse(f.markers.a).applied;
  assert.equal(applied['secret-ish'], 'unknown');
  assert.equal(applied.n, 'unknown');
  assert.ok(!f.markers.a.includes('xxxx'));
  // A recorded browser row with a damaged timestamp still blocks the write (the user may have deleted the key).
  const optOut = JSON.stringify({ applied: { [browserId]: 'yesterday' } });
  assert.deepEqual(decision({}, optOut).write, []);
});

test('read-back decides after a patch timeout or a nominally successful no-op', async () => {
  const matches = fixture({ configs: { a: {} }, patchFails: true });
  assert.equal(await matches.mod.ensureOpenClawDefaults('a'), 'written');
  assert.equal(matches.markers.a, markerFor(browserId));
  const mismatch = fixture({ configs: { a: {} }, apply: false });
  assert.equal(await mismatch.mod.ensureOpenClawDefaults('a'), 'failed');
  assert.deepEqual(ops(mismatch), ['lock', 'inspect', 'read', 'claimed', 'patch', 'read-back']);
  assert.deepEqual(mismatch.markers, {});
});

test('partial read-back records only present and verified rows and retries the remaining row', async () => {
  const configs = { a: { enabled: true, browser: { noSandbox: false } } };
  const f = fixture({ configs, multi: true, apply: (patch) => patch.tools.test.mode ? { tools: { test: { mode: patch.tools.test.mode } } } : {} });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'failed');
  assert.deepEqual(marked(f, 'a'), [browserId, 'tool-mode']);
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'failed');
  assert.deepEqual(callsFor(f, 'patch').at(-1)[2], { tools: { test: { items: ['one', 'two'] } } });
});

test('failed atomic marker writes retry without patching over the now-present value', async () => {
  const writeFails = { a: true };
  const f = fixture({ configs: { a: {} }, writeFails });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'failed');
  assert.deepEqual(f.markers, {});
  delete writeFails.a;
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.equal(f.markers.a, markerFor(browserId));
  assert.equal(callsFor(f, 'patch').length, 1);
});

test('a patch whose marker cannot be saved warns instead of logging applied', async () => {
  const f = fixture({ configs: { a: {} }, writeFails: { a: true } });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'failed');
  assert.deepEqual(f.logs.log, []);
  assert.ok(f.logs.warn.some((line) => /applied browser-no-sandbox but could not record it/.test(line)));
});

test('a container replaced under the same name is judged by its own version, read under the lock', async () => {
  const listing = [{ container: 'box', agentId: 'box', running: true, version }];
  const claimed = { box: 'recreate' };
  const f = fixture({ configs: { box: {} }, listing, claimed });
  let sleeps = 0;
  f.mod.__setSleepForTests(async () => {
    // While the hook waits, the agent is recreated on an OpenClaw version without the key.
    if (++sleeps === 1) { listing[0].version = '2026.9.2'; delete claimed.box; }
  });
  assert.equal(await f.mod.ensureOpenClawDefaultsWhenReady('box', 'box'), 'present');
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.equal(f.markers.box, undefined);
  // Startup: listed while on a supported version, recreated on an older one right after the listing.
  listing[0].version = version;
  const g = fixture({ configs: { box: {} }, listing, afterList: () => { listing[0].version = '2026.9.2'; } });
  await g.mod.repairOpenClawDefaultsAtStartup();
  assert.deepEqual(namesFor(g, 'patch'), []);
});

test('commands after the version check target the inspected container id, so a replacement is never patched', async () => {
  const f = fixture({ configs: { box: {} }, listing: [{ container: 'box', agentId: 'box', running: true, version, id: 'gone:box' }] });
  assert.equal(await f.mod.ensureOpenClawDefaults('box'), 'failed');
  assert.deepEqual(ops(f), ['lock', 'inspect', 'gone']);
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.equal(f.markers.box, undefined);
});

test('the state header is strict', () => {
  const f = fixture();
  for (const bad of [' 0\n{}', '-0\n{}', '+0\n{}', '0x1\n{}', '1e0\n{}', '01\n{}', '-1.0\n{}']) {
    assert.throws(() => f.mod.parseOpenClawDefaultsState(bad), undefined, JSON.stringify(bad));
  }
});

test('a config over 1 MiB fails the read as before and is never patched', async () => {
  const f = fixture({ configs: { big: { pad: 'x'.repeat(1024 * 1024) } } });
  assert.equal(await f.mod.ensureOpenClawDefaults('big'), 'failed');
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.equal(f.markers.big, undefined);
});

test('a marker that would exceed the cap keeps only declared rows', async () => {
  // A valid marker just under the cap, full of rows no longer declared: adding one more would exceed it.
  const rows = {};
  for (let i = 0; JSON.stringify({ applied: rows }).length < 32 * 1024 - 60; i++) rows['old-row-' + i] = now;
  const f = fixture({ configs: { a: { browser: { noSandbox: false } } }, markers: { a: JSON.stringify({ applied: rows }) } });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.deepEqual(marked(f, 'a'), [browserId]);
  assert.ok(f.markers.a.length <= 32 * 1024);
});

test('the state read frames the config raw, so its size limit is the same as a plain cat', () => {
  const f = fixture();
  const config = JSON.stringify({ x: '\n'.repeat(1000), q: '"\\' });
  for (const marker of [null, '', markerFor(browserId), '{"a":\n"line\nbreak"}', '{"é":"日本😀"}']) {
    const text = (marker === null ? '-1' : String(marker.length)) + '\n' + (marker ?? '') + config;
    assert.equal(text.length, config.length + (marker ?? '').length + String(marker === null ? -1 : marker.length).length + 1);
    assert.deepEqual(json(f.mod.parseOpenClawDefaultsState(text)), { configText: config, markerText: marker });
  }
  for (const bad of ['', '\n{}', 'x\n{}', '-2\n{}', '1.5\n{}', '99\n{}']) {
    assert.throws(() => f.mod.parseOpenClawDefaultsState(bad));
  }
});

test('declared rows have unique ids and disjoint paths', () => {
  const rows = fixture({ full: true }).mod.openClawDefaultPaths();
  assert.deepEqual(json(rows.map(({ id }) => id)), [browserId, attachmentsId, telegramId]);
  assert.ok(rows.length >= 1);
  assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length);
  for (const a of rows) for (const b of rows) {
    if (a === b) continue;
    const prefix = a.path.length <= b.path.length && a.path.every((key, i) => key === b.path[i]);
    assert.ok(!prefix, a.id + ' and ' + b.id + ' overlap');
  }
});

test('invalid and unreadable config warnings never contain config or command error text', async () => {
  const f = fixture({ configs: { invalid: 'sensitive config', failed: new Error('sensitive read failure') } });
  assert.equal(await f.mod.ensureOpenClawDefaults('invalid'), 'invalid');
  assert.equal(await f.mod.ensureOpenClawDefaults('failed'), 'failed');
  assert.deepEqual(f.logs.warn, [
    '[openclaw-defaults] invalid: could not apply defaults (invalid)',
    '[openclaw-defaults] failed: could not apply defaults (failed)',
  ]);
  assert.deepEqual(f.markers, {});
  assert.deepEqual(namesFor(f, 'patch'), []);
});

test('a claim just before patch suppresses both patch and marker', async () => {
  const f = fixture({ configs: { box: {} }, claimed: { 'label-id': 'edit' },
    listing: [{ container: 'box', agentId: 'label-id', version }] });
  assert.equal(await f.mod.ensureOpenClawDefaults('box'), 'busy');
  assert.deepEqual(callsFor(f, 'claimed'), [['claimed', 'label-id', ['box']]]);
  assert.deepEqual(f.markers, {});
  assert.deepEqual(namesFor(f, 'patch'), []);
});

test('ready hook uses the label, waits for claims and the Gateway, and reads the version again under the lock', async () => {
  const claimed = { 'label-id': 'edit' };
  const f = fixture({ configs: { box: {} }, claimed, listing: [{ container: 'box', agentId: 'label-id', version }] });
  let sleeps = 0;
  f.mod.__setSleepForTests(async (ms) => { assert.equal(ms, 15_000); if (++sleeps === 3) delete claimed['label-id']; });
  assert.equal(await f.mod.ensureOpenClawDefaultsWhenReady('box'), 'written');
  assert.equal(sleeps, 3);
  assert.deepEqual(namesFor(f, 'inspect'), ['box', 'box']);
  assert.deepEqual(ops(f).slice(-7), ['lock', 'inspect', 'read', 'claimed', 'patch', 'read-back', 'marker']);
  assert.ok(callsFor(f, 'claimed').every(([, id]) => id === 'label-id'));
  assert.deepEqual(callsFor(f, 'ready'), [['ready', 'box', 120_000]]);
  assert.deepEqual(namesFor(f, 'patch'), ['box']);
  const down = fixture({ ready: false });
  assert.equal(await down.mod.ensureOpenClawDefaultsWhenReady('box', 'label-id'), 'failed');
  assert.deepEqual(ops(down), ['claimed', 'ready']);
});

test('ready hook gives up after ten minutes of busy without a patch', async () => {
  const f = fixture({ configs: { a: {} }, claimed: { a: 'backup' } });
  let sleeps = 0;
  f.mod.__setSleepForTests(async (ms) => { assert.equal(ms, 15_000); sleeps++; });
  assert.equal(await f.mod.ensureOpenClawDefaultsWhenReady('a', 'a'), 'busy');
  assert.equal(sleeps, 40);
  assert.ok(ops(f).every((op) => op === 'claimed'));
});

test('overlapping ready hooks on one container share one wait; a call during the check gets one follow-up (DEBT-13)', async () => {
  const claimed = { box: 'restart' };
  const f = fixture({ configs: { box: {} }, claimed, listing: [{ container: 'box', agentId: 'box', version }] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.mod.__setSleepForTests(async () => { await gate; delete claimed.box; });
  const a = f.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  const b = f.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  const c = f.mod.ensureOpenClawDefaultsWhenReady('box');
  assert.equal(b, c, 'joiners share one promise');
  release();
  assert.deepEqual(await Promise.all([a, b, c]), ['written', 'written', 'written']);
  assert.deepEqual(callsFor(f, 'ready').length, 1, 'one Gateway wait');
  assert.deepEqual(namesFor(f, 'lock'), ['box'], 'one lock hold');
  // A call while the check runs (lock taken): it waits for that check, then checks once more; callers share it.
  let during = [];
  let onLock = () => {};
  const g = fixture({ configs: { box: {} }, listing: [{ container: 'box', agentId: 'box', version }], onLock: () => onLock() });
  let first;
  onLock = () => { if (!during.length) during = [g.mod.ensureOpenClawDefaultsWhenReady('box', 'box'), g.mod.ensureOpenClawDefaultsWhenReady('box', 'box')]; };
  first = g.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  assert.equal(await first, 'written');
  assert.equal(during.length, 2);
  assert.equal(during[0], during[1]);
  assert.equal(await during[0], 'present');
  assert.deepEqual(namesFor(g, 'lock'), ['box', 'box']);
  // Settled: the next call starts a new wait.
  assert.equal(await g.mod.ensureOpenClawDefaultsWhenReady('box', 'box'), 'present');
  assert.deepEqual(namesFor(g, 'lock'), ['box', 'box', 'box']);
});

test('a hook that joins a wait which then fails gets one shared fresh attempt (dr-1521)', async () => {
  // The first wait's Gateway window runs out; a restart that joined it near the end must still be checked.
  let readyCalls = 0;
  const f = fixture({ configs: { box: {} }, listing: [{ container: 'box', agentId: 'box', version }], ready: () => ++readyCalls > 1 });
  const first = f.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  const joined = f.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  const joined2 = f.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  assert.equal(joined, joined2, 'joiners share one fresh attempt');
  assert.equal(await first, 'failed');
  assert.equal(await joined, 'written');
  assert.equal(readyCalls, 2);
  assert.deepEqual(namesFor(f, 'patch'), ['box']);
  // A wait that succeeds does not trigger the extra attempt.
  const g = fixture({ configs: { box: {} }, listing: [{ container: 'box', agentId: 'box', version }] });
  const a = g.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  const b = g.mod.ensureOpenClawDefaultsWhenReady('box', 'box');
  assert.deepEqual(await Promise.all([a, b]), ['written', 'written']);
  assert.deepEqual(namesFor(g, 'lock'), ['box']);
});

test('the ready hook deadline is wall clock: slow Gateway waits count (DEBT-13)', async () => {
  let clock = 0;
  const f = fixture({ configs: { a: {} }, claimed: { a: 'backup' } });
  let sleeps = 0;
  f.mod.__setSleepForTests(async (ms) => { sleeps++; clock += ms + 60_000; }, () => clock);
  assert.equal(await f.mod.ensureOpenClawDefaultsWhenReady('a', 'a'), 'busy');
  assert.equal(sleeps, 8, '8 polls of 15 s plus 60 s elsewhere each reach ten minutes');
});

test('startup lists once per pass, checks two agents at a time, and retries only busy/failed running agents once', async () => {
  const configs = { 'legacy-box': {}, claimed: {}, transient: new Error('read timed out'),
    stillFailing: new Error('read timed out'), badBusy: {}, invalid: '{', present: { browser: { noSandbox: false } },
    first: {}, last: {}, newer: {}, stopped: {} };
  const listing = Object.keys(configs).map((container) => ({ container, running: container !== 'stopped', version }));
  listing[0].agentId = 'legacy-id';
  listing.find((row) => row.container === 'newer').version = 'unknown';
  const busy = { 'legacy-id': 'backup', badBusy: new Error('sensitive busy failure') };
  const claimed = { claimed: 'edit' };
  const f = fixture({ configs, listing, busy, claimed });
  assert.equal(await f.mod.repairOpenClawDefaultsAtStartup(), 2);
  assert.equal(f.peak(), 2);
  assert.equal(callsFor(f, 'ps').length, 1);
  // The version is read per agent under its lock, never from the listing.
  assert.deepEqual(namesFor(f, 'inspect'), namesFor(f, 'lock'));
  assert.ok(!namesFor(f, 'lock').includes('stopped'));
  assert.deepEqual(namesFor(f, 'patch'), ['first', 'last']);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].ms, 10 * 60_000);
  const retryLine = f.logs.log.find((line) => /agent\(s\) busy or not checked \(.*\): trying again in 10 min/.test(line));
  assert.ok(retryLine, 'the retry line names the agents');
  for (const name of ['legacy-box', 'transient', 'stillFailing']) assert.ok(retryLine.includes(name), name);
  assert.ok(!retryLine.includes('first') && !retryLine.includes('present'));
  assert.ok(namesFor(f, 'busy').includes('legacy-id'));
  assert.ok(!namesFor(f, 'busy').includes('legacy-box'));
  assert.deepEqual(marked(f, 'present'), [browserId]);
  delete busy['legacy-id'];
  delete claimed.claimed;
  delete busy.badBusy;
  configs.transient = {};
  // Re-list rather than use a stale version/identity snapshot. A stopped agent is not retried.
  listing.find((row) => row.container === 'claimed').running = false;
  listing[0].version = '2026.9.2';
  const firstPassCalls = f.calls.length;
  f.timers[0].fn();
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(callsFor(f, 'ps').length, 2);
  assert.deepEqual(namesFor({ calls: f.calls.slice(firstPassCalls) }, 'busy'), ['badBusy', 'legacy-id', 'stillFailing', 'transient']);
  assert.deepEqual(namesFor(f, 'patch'), ['badBusy', 'first', 'last', 'transient']);
  assert.equal(f.timers.length, 1, 'no third pass');
  assert.ok(f.logs.warn.every((log) => !log.includes('sensitive')));
});

test('a failed first agent listing at startup schedules one fresh pass later', async () => {
  const configs = { first: {} };
  const listing = [{ container: 'first', running: true }];
  const f = fixture({ configs, listing, listFails: true });
  assert.equal(await f.mod.repairOpenClawDefaultsAtStartup(1234), 0);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].ms, 1234);
  assert.ok(f.logs.warn.some((log) => /could not list agents/.test(log)));
  assert.ok(f.logs.warn.every((log) => !log.includes('Docker daemon')));
});

// FEAT-38: attachment size caps, on the production list.
const full = fixture({ full: true }).mod;
const fullDecision = (config, marker = null, tag = version) => json(full.decideOpenClawDefaults(JSON.stringify(config), marker, tag));
const attachmentsPatch = { agents: { defaults: { mediaMaxMb: 100 } } };
const telegramPatch = { channels: { telegram: { mediaMaxMb: 50 } } };

test('attachment cap: written when absent, kept when set, the Telegram cap only with a Telegram block', () => {
  assert.deepEqual(fullDecision({}), {
    patch: { ...browserPatch, ...attachmentsPatch }, write: [browserId, attachmentsId], present: [],
    skipped: [{ id: telegramId, reason: 'condition' }],
  });
  const telegram = { channels: { telegram: { enabled: true, botToken: 'x', dmPolicy: 'pairing' } }, agents: { defaults: { model: 'm' } } };
  const before = json(telegram);
  assert.deepEqual(fullDecision(telegram).patch, {
    ...browserPatch, agents: { defaults: { mediaMaxMb: 100 } }, channels: { telegram: { mediaMaxMb: 50 } },
  });
  assert.deepEqual(json(full.withOpenClawDefaults(telegram, version)), {
    ...before, browser: { noSandbox: true },
    agents: { defaults: { model: 'm', mediaMaxMb: 100 } },
    channels: { telegram: { ...before.channels.telegram, mediaMaxMb: 50 } },
  });
  assert.deepEqual(telegram, before);
  // A disabled channel block (Telegram disconnected from Rev4a) still counts: the cap is harmless there.
  assert.deepEqual(fullDecision({ channels: { telegram: { enabled: false } } }).write, [browserId, attachmentsId, telegramId]);
  // Values set by anyone, including lower ones and odd types, are present and never replaced.
  for (const value of [5, 20, 100, 500, 0.5, '20', null]) {
    const d = fullDecision({ agents: { defaults: { mediaMaxMb: value } }, channels: { telegram: { mediaMaxMb: value } } });
    assert.deepEqual(d.present, [attachmentsId, telegramId], String(value));
    assert.deepEqual(d.patch, browserPatch);
  }
  // A Telegram block without channels, or channels without Telegram, skips the row without recording it.
  for (const config of [{ channels: {} }, { channels: { discord: { enabled: true } } }]) {
    assert.deepEqual(fullDecision(config).skipped, [{ id: telegramId, reason: 'condition' }]);
  }
});

test('attachment cap: the Telegram cap never raises a lower global cap and never caps a self-hosted Bot API server', () => {
  const tg = (extra = {}) => ({ enabled: true, ...extra });
  // The agent's own global cap below 50 MB: the Telegram key would raise it for Telegram. Skipped, not recorded.
  for (const value of [5, 20, 49.5]) {
    const d = fullDecision({ agents: { defaults: { mediaMaxMb: value } }, channels: { telegram: tg() } });
    assert.deepEqual(d.present, [attachmentsId], String(value));
    assert.deepEqual(d.skipped, [{ id: telegramId, reason: 'condition' }], String(value));
  }
  // 50 MB or more, or a value Rev4a writes in the same pass: the Telegram cap applies.
  for (const config of [{ agents: { defaults: { mediaMaxMb: 50 } } }, { agents: { defaults: { mediaMaxMb: 500 } } }, {}]) {
    assert.ok(fullDecision({ ...config, channels: { telegram: tg() } }).write.includes(telegramId), JSON.stringify(config));
  }
  // A self-hosted Bot API server takes far bigger files: at the channel or on any account.
  for (const telegram of [tg({ apiRoot: 'http://bot-api:8081' }), tg({ accounts: { work: { apiRoot: 'http://bot-api:8081' } } })]) {
    assert.deepEqual(fullDecision({ channels: { telegram } }).skipped, [{ id: telegramId, reason: 'condition' }]);
  }
  for (const telegram of [tg({ apiRoot: '' }), tg({ accounts: { work: { botToken: 'x' } } })]) {
    assert.ok(fullDecision({ channels: { telegram } }).write.includes(telegramId));
  }
  // Accounts or the global cap from another file: unknown, so nothing is written or recorded for Telegram.
  for (const config of [{ channels: { telegram: tg({ accounts: { $include: './a.json' } }) } },
    { agents: { defaults: { $include: './d.json' } }, channels: { telegram: tg() } }]) {
    assert.ok(!fullDecision(config).write.includes(telegramId), JSON.stringify(config));
  }
});

test('attachment cap: includes and non-object parents are opaque, never written or recorded', () => {
  for (const config of [{ agents: { $include: './agents.json5' } }, { agents: { defaults: { $include: './d.json5' } } },
    { agents: [] }, { agents: { defaults: 'x' } }]) {
    const d = fullDecision(config);
    assert.ok(!d.write.includes(attachmentsId) && !d.present.includes(attachmentsId), JSON.stringify(config));
    assert.ok(d.skipped.some(({ id, reason }) => id === attachmentsId && reason === 'opaque'), JSON.stringify(config));
  }
  for (const config of [{ channels: { $include: './channels.json5' } }, { channels: { telegram: { $include: './t.json5' } } },
    { channels: { telegram: 'x' } }, { channels: { telegram: [] } }, { channels: 'x' }]) {
    const d = fullDecision(config);
    assert.ok(!d.write.includes(telegramId) && !d.present.includes(telegramId), JSON.stringify(config));
    assert.deepEqual(d.skipped.filter(({ id }) => id === telegramId), [{ id: telegramId, reason: 'opaque' }], JSON.stringify(config));
  }
});

test('attachment cap: OpenClaw 2026.9.9 or newer; older and unknown versions skip both rows', () => {
  const config = { channels: { telegram: { enabled: true } } };
  for (const tag of ['2026.9.9', '2026.9.10', '2026.12.3']) {
    assert.deepEqual(fullDecision(config, null, tag).write.filter((id) => id !== browserId), [attachmentsId, telegramId], tag);
  }
  for (const tag of ['2026.9.3', '2026.9.8']) {
    const d = fullDecision(config, null, tag);
    assert.deepEqual(d.write, [browserId], tag);
    assert.deepEqual(d.skipped, [{ id: attachmentsId, reason: 'unsupported-version' }, { id: telegramId, reason: 'unsupported-version' }]);
  }
  assert.deepEqual(fullDecision(config, null, null).write, []);
});

test('attachment cap: a recorded row is never written again, also after the key is deleted', () => {
  const marker = markerFor(browserId, attachmentsId, telegramId);
  assert.deepEqual(fullDecision({ channels: { telegram: {} } }, marker), {
    patch: {}, write: [], present: [],
    skipped: [browserId, attachmentsId, telegramId].map((id) => ({ id, reason: 'applied' })),
  });
});

test('attachment cap: one merged patch, read back and recorded; Telegram connected later gets its cap on the next check', async () => {
  const configs = { a: { agents: { defaults: { model: 'm' } } } };
  const f = fixture({ configs, full: true });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'written');
  assert.deepEqual(callsFor(f, 'patch').map(([, , patch]) => patch), [{ ...browserPatch, ...attachmentsPatch }]);
  assert.deepEqual(marked(f, 'a'), [attachmentsId, browserId]);
  assert.equal(configs.a.agents.defaults.mediaMaxMb, 100);
  assert.equal(configs.a.agents.defaults.model, 'm');
  // Nothing more to do until Telegram exists: no patch, no marker change.
  const marker = f.markers.a;
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.equal(callsFor(f, 'patch').length, 1);
  assert.equal(f.markers.a, marker);
  // Telegram connected (as setTelegramConfig writes it): the next check adds only the Telegram cap.
  configs.a.channels = { telegram: { enabled: true, botToken: 'x', dmPolicy: 'pairing' } };
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'written');
  assert.deepEqual(callsFor(f, 'patch').at(-1)[2], telegramPatch);
  assert.deepEqual(marked(f, 'a'), [attachmentsId, browserId, telegramId]);
  assert.equal(configs.a.channels.telegram.mediaMaxMb, 50);
  assert.equal(configs.a.channels.telegram.botToken, 'x');
  // An operator who later lowers or deletes a cap keeps that choice.
  delete configs.a.agents.defaults.mediaMaxMb;
  configs.a.channels.telegram.mediaMaxMb = 10;
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.equal(callsFor(f, 'patch').length, 2);
  assert.equal(configs.a.agents.defaults.mediaMaxMb, undefined);
  assert.equal(configs.a.channels.telegram.mediaMaxMb, 10);
});

test('attachment cap: an agent with its own caps is recorded, not patched', async () => {
  const configs = { a: { browser: { noSandbox: false }, agents: { defaults: { mediaMaxMb: 20 } }, channels: { telegram: { mediaMaxMb: 20 } } } };
  const f = fixture({ configs, full: true });
  assert.equal(await f.mod.ensureOpenClawDefaults('a'), 'present');
  assert.deepEqual(namesFor(f, 'patch'), []);
  assert.deepEqual(marked(f, 'a'), [attachmentsId, browserId, telegramId]);
  assert.equal(configs.a.agents.defaults.mediaMaxMb, 20);
});
