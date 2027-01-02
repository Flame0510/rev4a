#!/usr/bin/env node
/** Delivery orchestration with fake Docker/vault boundaries. No network, Docker, or SSH. */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const vaultUrl = new URL('../lib/credentials/vault.ts', import.meta.url).href;
const stubs = {
  '@/lib/docker-exec': `
    const state = () => globalThis.__credentialDeliveryTest;
    export async function dockerExec(container, argv, opts) {
      const call = { container, argv, opts }; state().calls.push(call);
      return state().onExec(call);
    }
    export async function dockerExecWithInput(container, argv, input, opts) {
      const call = { container, argv, input, opts }; state().calls.push(call);
      return state().onExec(call);
    }
    export async function mapWithConcurrency(items, _limit, fn) { return Promise.all(items.map(fn)); }
  `,
  '@/lib/agent-busy': `
    export function currentBusyReason() { return globalThis.__credentialDeliveryTest.busy ?? null; }
    export async function agentBusyReason() { return currentBusyReason(); }
  `,
  '@/lib/subscriptions': `export async function listAgentContainers() {
    const state = globalThis.__credentialDeliveryTest;
    state.agentLists++;
    state.onAgentList?.();
    return state.agents ?? [{ container: 'agent-test', agentId: 'test', running: true }];
  }`,
  '@/lib/agent-readiness': `export async function waitForGatewayReady(name, timeout) {
    const state = globalThis.__credentialDeliveryTest;
    state.readinessChecks.push([name, timeout]);
    return state.ready !== false;
  }`,
  '@/lib/rev4a-skills': 'export async function ensureRev4aSkill() {}',
  '../docker-socket-path': `export async function dockerRequestJson(method, path) {
    const state = globalThis.__credentialDeliveryTest;
    const query = new URL(path, 'http://offline').searchParams;
    state.backupReads.push([method, JSON.parse(query.get('filters'))]);
    return state.onBackupList ? state.onBackupList() : [];
  }`,
  './vault': `
    export { getSecret } from ${JSON.stringify(vaultUrl)};
    const state = () => globalThis.__credentialDeliveryTest;
    export function getProfile(id) {
      return { providerId: state().providers?.[id] ?? 'github-pat', label: state().labels?.[id] };
    }
    export function markSynced(_id, status) { state().status = status; }
    export function markDesynced() { state().status = 'off'; }
  `,
  './assignments': `
    const state = () => globalThis.__credentialDeliveryTest;
    export function getAssignment(id, name) {
      return state().rows ? state().rows.get(name)?.get(id) : state().assignment;
    }
    export function listAllAssignments() {
      state().assignmentLists++;
      if (state().rows) return [...state().rows.entries()].flatMap(([agentId, m]) => [...m.values()].map((r) => ({ ...r, agentId })));
      return state().assignment ? [{ ...state().assignment, agentId: 'agent-test' }] : [];
    }
    export function listLiveForAgent(name) {
      state().reads?.push(name);
      return state().rows ? [...(state().rows.get(name)?.values() ?? [])]
        : state().assignment ? [state().assignment] : [];
    }
    export function recordAssignment(id, name, next, { updateOnly } = {}) {
      if (state().failRecord && next.ok) throw new Error('fixture persistence error');
      if (updateOnly && !getAssignment(id, name)) return false;
      const row = { profileId: id, ...getAssignment(id, name), ...next, pendingRemoval: next.pendingRemoval ?? false,
        syncedAt: next.ok ? 1 : null, lastError: next.ok ? null : next.error };
      if (state().rows) state().rows.get(name).set(id, row);
      else state().assignment = row;
      return true;
    }
    export function removalRecordState(existing, held, errors) {
      if (!existing && (!held || errors.length === 0)) return null;
      return errors.length
        ? { enabled: false, pendingRemoval: true, ok: false, error: 'Removal failed: ' + errors.join('; ') }
        : { enabled: false, ok: true };
    }
    export function setAssignmentError(_id, _name, error) { state().assignment.error = error; }
    export function supersedeSiblings(id, provider, name) {
      state().superseded?.push([name, id]);
      for (const row of state().rows?.get(name)?.values() ?? []) {
        if (row.profileId !== id && (row.enabled || row.pendingRemoval)
          && (state().providers?.[row.profileId] ?? 'github-pat') === provider) {
          Object.assign(row, { enabled: false, pendingRemoval: false, syncedAt: null, lastError: null });
        }
      }
    }
  `,
  './providers': 'export function getProvider(id) { return { label: ({ supabase: "Supabase", "github-pat": "GitHub" })[id] }; }',
  './detect': 'export async function listAgentContainers() { return []; }',
};
const vaultStubs = {
  './db': `
    export const CREDENTIALS_DB_PATH = 'offline-credentials-test.db';
    export function openCredentialsDb() {
      const state = globalThis.__credentialDeliveryTest;
      if (state.vaultOpenError) throw state.vaultOpenError;
      return {
        prepare: () => ({ get: (id) => {
          if (state.vaultReadError) throw state.vaultReadError;
          const payload = state.payloads?.[id] ?? JSON.stringify(state.secrets?.[id] ?? { token: 'ghp_offline_test_secret' }); // secret-ok: fixture
          return { payload };
        } }),
        close() { if (state.vaultCloseError) throw state.vaultCloseError; },
      };
    }
  `,
  './cloudflare-proxy': 'export function cutCloudflareAccess() {}',
};
const lockUrl = new URL('../lib/agent-config-lock.ts', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
  import { existsSync } from 'node:fs';
  import { pathToFileURL } from 'node:url';
  const stubs = ${JSON.stringify(stubs)};
  const vaultStubs = ${JSON.stringify(vaultStubs)};
  export async function resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/credentials/delivery.ts') && stubs[specifier]) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    }
    const vaultReader = ['/credentials/vault.ts', '/credentials/cloudflare-encryption.ts']
      .some((suffix) => context.parentURL?.endsWith(suffix));
    if (vaultReader && vaultStubs[specifier]) {
      return { url: 'data:text/javascript,' + encodeURIComponent(vaultStubs[specifier]), shortCircuit: true };
    }
    if (specifier === '@/lib/docker-socket') return { url: 'data:text/javascript,export function resolveDockerSocket() { throw new Error("Real Docker forbidden in offline tests"); }', shortCircuit: true };
    if (specifier === '@/lib/agent-config-lock') return next(${JSON.stringify(lockUrl)}, context);
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\\.\\w+$/.test(specifier)) {
      const p = new URL(specifier, context.parentURL).pathname + '.ts';
      if (existsSync(p)) return next(pathToFileURL(p).href, context);
      const js = new URL(specifier, context.parentURL).pathname + '.js';
      if (existsSync(js)) return next(pathToFileURL(js).href, context);
    }
    return next(specifier, context);
  }
`), pathToFileURL(import.meta.dirname + '/'));

const d = await import('../lib/credentials/delivery.ts');
const { getSecret } = await import(vaultUrl);
const n = await import('../lib/credentials/native.ts');
const { MONGOSH_BIN, MONGOSH_CHECK_ARGV } = await import('../lib/credentials/mongodb.ts');
const { withAgentConfigLock } = await import('../lib/agent-config-lock.ts');
const { runWithWrapperFallback } = await import('../lib/docker-exec.ts');
let passed = 0;
let state;
let clock = 0;
const realPerformance = globalThis.performance;
globalThis.performance = { now: () => clock };

function reset({ lands = true, failReload = false, slow = false } = {}) {
  clock = 0;
  state = globalThis.__credentialDeliveryTest = {
    calls: [], assignment: null, config: '{}', status: null,
    agentLists: 0, assignmentLists: 0, readinessChecks: [], backupReads: [],
    onExec: ({ argv, input, opts }) => {
      if (argv[1] === '--version') return 'OpenClaw 2026.10.10';
      if (argv.includes('patch')) {
        assert.equal(opts.timeoutMs, 150000);
        if (lands) state.config = input.includes(':null') ? '{}' : input;
        if (slow) clock += 158000;
        throw new Error('docker exec timed out or was killed (exit 137) after 150000ms');
      }
      if (argv[0] === 'cat') return state.config;
      if (argv.includes('reload') && failReload) throw new Error('docker exec timed out');
      return '';
    },
  };
}
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
}

const mismatch = 'unauthorized: Gateway TOKEN mismatch';
const assignment = (profileId, fields = {}) => ({
  profileId, agentId: 'agent-test', enabled: true, mode: 'env', pendingRemoval: false,
  syncedAt: null, lastError: mismatch, ...fields,
});
const ambiguousMismatch = '[rev4a] Credentials not re-applied on agent-test: another credential of the same service is switched on; choose in Credentials';
const refusedMismatch = '[rev4a] Credentials not repaired on agent-test: agent is busy, unavailable, or ownership could not be verified';
const repairedMismatch = '[rev4a] Credentials repaired after a token mismatch: agent-test';
const supabaseRemoval = (call) => call.argv.includes('rm') && call.argv.includes('SUPABASE_ACCESS_TOKEN');
const deliveredAssignment = (id) => assignment(id, { syncedAt: 1, lastError: null });
const replacementWarning = 'Supabase credential “New Supabase credential” is recorded as delivered to this agent, so nothing was removed; only Rev4a’s setting was cleared';

function assertAgentFilesUntouched(calls) {
  const paths = [
    '/root/.config/gh',
    '/root/.local/share/gh',
    '/root/.supabase/access-token',
    '/root/.config/trello',
    '/root/.config/notion',
    '/root/.openclaw/workspace/TOOLS.md',
  ];
  assert.ok(calls.length > 0, 'expected native delivery or removal commands');
  for (const { argv } of calls) {
    for (const path of paths) {
      assert.ok(!argv.some((arg) => arg.includes(path)), `unexpected exec touching ${path}`);
    }
  }
}

function switchOffRows(rows) {
  reset();
  state.providers = { old: 'supabase', replacement: 'supabase' };
  state.labels = { replacement: 'New Supabase credential' };
  state.status = 'active';
  const assignments = new Map(rows.map((row) => [row.profileId, row]));
  state.rows = new Map([['agent-test', assignments]]);
  return assignments;
}

async function startupRepairLogs() {
  const { log, warn } = console;
  const lines = [];
  console.log = console.warn = (line) => lines.push(line);
  try { await d.repairCredentialTimeoutsAtStartup(); }
  finally { Object.assign(console, { log, warn }); }
  return lines;
}

async function repairWhileLockHeld(beforeRelease) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holder = withAgentConfigLock('agent-test', async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const repair = startupRepairLogs();
  let logs;
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.agentLists, 2, 'discovery and the pre-lock ownership check have run');
    assert.equal(state.backupReads.length, 1);
    assert.equal(state.calls.length, 0);
    beforeRelease();
  } finally {
    release.resolve();
    await holder;
    logs = await repair;
  }
  return logs;
}

try {
  await test('switch-on confirms a slow patch, delivers GitHub, and records success', async () => {
    reset({ slow: true });
    assert.equal((await d.enableAssignment('profile', 'agent-test')).status, 'ok');
    assert.equal(state.assignment.ok, true);
    assert.equal(state.status, 'active');
    assert.deepEqual(state.calls.filter((c) => c.input?.includes('"method"')).map((c) => JSON.parse(c.input).method),
      ['secrets.store.set', 'tools.github.configure']);
    assert.equal(state.calls.find((c) => c.argv.includes('reload')).opts.timeoutMs, 150000);
    assert.equal(state.calls.find((c) => c.argv.includes('GH_TOKEN')).opts.timeoutMs, 30000);
    for (const c of state.calls) assert.ok(!JSON.stringify([c.argv, c.opts]).includes('ghp_offline_test_secret'));
  });
  await test('switch-on returns the foreign mongosh note and logs the version once', async () => {
    reset();
    state.providers = { profile: 'mongodb' };
    state.secrets = { profile: { uri: 'mongodb://localhost:27017/fixture' } };
    state.onExec = ({ argv }) => {
      if (argv[0] === MONGOSH_BIN) return '2.5.10';
      if (argv[1] === '--version') return 'OpenClaw 2026.12.3';
      if (argv[2] === MONGOSH_CHECK_ARGV[2]) return '{"kind":"foreign"}';
      if (argv[1] === 'skills') return '{"eligible":true}';
      assert.notEqual(argv[0], 'npm');
      return '';
    };
    const log = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    let result;
    try { result = await d.enableAssignment('profile', 'agent-test'); }
    finally { console.log = log; }
    assert.deepEqual(result, {
      container: 'agent-test',
      status: 'ok',
      warning: 'Switched on, using the mongosh 2.5.10 already in the agent at /root/.local/bin/mongosh (not installed by Rev4a, so Rev4a does not update it)',
    });
    assert.deepEqual(lines, ['[credentials] agent-test: using the mongosh 2.5.10 not installed by Rev4a']);
    assert.equal(state.assignment.lastError, null);
    assert.equal(state.status, 'active');
  });
  await test('automatic retry skips a lifecycle refusal that appears while waiting for the lock', async () => {
    reset();
    state.assignment = assignment('profile');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const holder = withAgentConfigLock('agent-test', async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const retry = d.enableAssignment('profile', 'agent-test', 'env', {
      onlyIfEnabled: true,
      stillEligible: () => true,
    });
    try {
      await new Promise(setImmediate);
      assert.equal(state.agentLists, 1, 'pre-lock ownership check has run');
      state.busy = 'An update of this agent is running';
    } finally {
      release.resolve();
      await holder;
    }
    assert.deepEqual(await retry, { container: 'agent-test', status: 'ok', skipped: true });
    assert.equal(state.calls.length, 0);
    assert.equal(state.agentLists, 2, 'ownership was checked again under the lock');
  });
  await test('a throwing retry eligibility read is skipped', async () => {
    reset();
    state.assignment = assignment('profile');
    const result = await d.enableAssignment('profile', 'agent-test', 'env', {
      onlyIfEnabled: true,
      stillEligible: () => { throw new Error('database busy'); },
    });
    assert.deepEqual(result, { container: 'agent-test', status: 'ok', skipped: true });
    assert.equal(state.calls.length, 0);
  });
  await test('an onlyIfEnabled delivery skips an assignment that was switched off', async () => {
    reset();
    state.assignment = assignment('profile', { enabled: false });
    const result = await d.enableAssignment('profile', 'agent-test', 'env', { onlyIfEnabled: true });
    assert.deepEqual(result, { container: 'agent-test', status: 'ok', skipped: true });
    assert.equal(state.calls.length, 0);
  });
  await test('automatic delivery cannot recreate an assignment deleted during delivery', async () => {
    for (const failed of [false, true]) {
      reset();
      state.assignment = assignment('profile');
      state.superseded = [];
      const ordinary = state.onExec;
      state.onExec = (call) => {
        if (call.input && JSON.parse(call.input).method === 'tools.github.configure') {
          state.assignment = null;
          if (failed) throw new Error('docker exec timed out');
        }
        return ordinary(call);
      };
      const result = await d.enableAssignment('profile', 'agent-test', 'env', { stillEligible: () => true });
      assert.deepEqual(result, { container: 'agent-test', status: 'ok', ...(failed ? { skipped: true } : {}) });
      assert.equal(state.assignment, null);
      assert.equal(state.status, null);
      assert.deepEqual(state.superseded, []);
    }
  });
  await test('unconfirmed patch persists the clear error and skips managed delivery', async () => {
    reset({ lands: false });
    const result = await d.enableAssignment('profile', 'agent-test');
    assert.equal(result.error, n.CONFIG_PATCH_PENDING_ERROR);
    assert.equal(state.assignment.error, result.error);
    assert.equal(state.assignment.enabled, true, 'intent survives for a later consistency pass');
    assert.ok(!state.calls.some((c) => c.input?.includes('"method"')));
  });
  await test('CLI stderr cannot carry another provider credential into delivery errors or logs', async () => {
    const otherKey = 'sk-other-fixture';
    for (const [hasInput, tokenMismatch] of [[false, false], [true, false], [true, true]]) {
      reset();
      const ordinary = state.onExec;
      let fail = true;
      state.onExec = (call) => {
        if (hasInput ? call.argv.includes('patch') : call.argv.includes('reload')) {
          if (!fail) return '';
          const detail = tokenMismatch ? 'Gateway TOKEN mismatch; ' : '';
          const stderr = `${detail}openclaw.json; provider key: ${otherKey}\nmore config`;
          throw new Error(hasInput ? stderr : `docker exec agent-test: exit 1 — ${stderr}`);
        }
        if (!hasInput && call.argv.includes('patch')) return '';
        return ordinary(call);
      };
      const { log, warn, error } = console;
      const lines = [];
      console.log = console.warn = console.error = (...args) => lines.push(args.join(' '));
      try {
        const result = await d.enableAssignment('profile', 'agent-test');
        assert.equal(result.status, 'error');
        const stored = state.assignment.lastError;
        assert.deepEqual(lines, [`[credentials] switch-on failed on agent-test (github-pat): ${stored}`]);
        await d.reapplyAssignments('agent-test');
        assert.deepEqual([
          result.error.includes(otherKey),
          stored.includes(otherKey),
          state.assignment.lastError.includes(otherKey),
          lines.some((line) => line.includes(otherKey)),
        ], [false, false, false, false], 'foreign key reached the response, stored error, re-apply error, or log');
        const expected = tokenMismatch ? 'gateway token mismatch' : 'command output hidden';
        assert.ok(result.error.endsWith(` — ${expected}`));
        assert.ok(state.assignment.lastError.endsWith(` — ${expected}`));
        assert.ok(lines.some((line) => line.includes(expected)), 're-apply failure was logged');
        if (tokenMismatch) {
          fail = false;
          await d.repairCredentialTimeoutsAtStartup();
          assert.equal(state.assignment.lastError, null);
          assert.equal(state.assignment.enabled, true);
          assert.ok(lines.includes(repairedMismatch));
        }
      } finally { Object.assign(console, { log, warn, error }); }
    }
  });
  for (const [label, payload] of [
    ['malformed JSON', 'CREDENTIAL_FIXTURE'],
    ['null', 'null'],
    ['string', '"CREDENTIAL_FIXTURE"'],
    ['array', '["CREDENTIAL_FIXTURE"]'],
    ['number', '42'],
  ]) await test(`switch-on and re-apply report a fixed error for ${label}`, async () => {
    reset();
    state.payloads = { profile: payload };
    if (label === 'malformed JSON') assert.throws(() => JSON.parse(payload), (error) => error.message.includes(payload));
    const lines = [];
    const warn = console.warn;
    console.warn = (...parts) => lines.push(parts.join(' '));
    try {
      const result = await d.enableAssignment('profile', 'agent-test');
      const message = 'The stored credential could not be read';
      assert.equal(result.error, message);
      assert.equal(state.assignment.lastError, message);
      await d.reapplyAssignments('agent-test');
      assert.equal(state.assignment.lastError, message);
      assert.deepEqual(lines, [
        `[credentials] switch-on failed on agent-test (github-pat): ${message}`,
        `[credentials] re-apply failed on agent-test (profile): ${message}`,
      ]);
      console.log(`   ${label}: response and re-apply last_error="${message}"`);
    } finally { console.warn = warn; }
  });
  await test('vault open, read and close errors propagate unchanged', () => {
    for (const phase of ['Open', 'Read', 'Close']) {
      reset();
      const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      state['vault' + phase + 'Error'] = busy;
      assert.throws(() => getSecret('profile'), error => error === busy);
    }
    console.log('   vault: original SQLITE_BUSY preserved on open, read and close');
  });
  await test('the switch-on journal masks a credential that overlaps the error length limit', async () => {
    reset();
    const value = 'PRIVATE_FIXTURE_CREDENTIAL';
    const prefix = 'x'.repeat(486) + '\n';
    state.providers = { profile: 'vercel' };
    state.secrets = { profile: { token: value } };
    state.onExec = () => { throw new Error(prefix + value + 'x'.repeat(20)); };
    const lines = [];
    const warn = console.warn;
    console.warn = (line) => lines.push(line);
    try {
      const result = await d.enableAssignment('profile', 'agent-test');
      assert.equal(result.status, 'error');
      assert.deepEqual(lines, [
        `[credentials] switch-on failed on agent-test (vercel): ${'x'.repeat(486)} ***${'x'.repeat(8)} …`,
      ]);
      console.log('   journal: length=500, credential crossing the cut masked as ***, one line');
    } finally { console.warn = warn; }
  });
  await test('consistency pass repairs a failed enabled assignment using the same recovery', async () => {
    reset();
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: false, error: 'old timeout' };
    await d.reapplyAssignments('agent-test');
    assert.equal(state.assignment.ok, true);
    assert.ok(state.calls.some((c) => c.input?.includes('tools.github.configure')));
  });
  await test('BUG-107: re-apply with the token the active GitHub identity already holds makes no configure call', async () => {
    reset();
    const token = 'ghp_offline_test_secret'; // secret-ok: the vault fixture default
    const { hashToken } = await import('../lib/credentials/hash.ts');
    const base = state.onExec;
    const hashReads = [];
    state.onExec = (call) => {
      if (call.argv[0] === 'node' && call.argv[3] === '--') { hashReads.push(call.argv.at(-1)); return hashToken(token); }
      if (call.argv[0] === 'cat') {
        const config = JSON.parse(base(call));
        return JSON.stringify({ ...config, agents: { entries: { main: { tools: { github: { profileId: 'fixture_profile' } } } } } });
      }
      return base(call);
    };
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: false, error: 'old timeout' };
    const log = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try { await d.reapplyAssignments('agent-test'); } finally { console.log = log; }
    assert.equal(state.assignment.ok, true);
    assert.deepEqual(hashReads, ['fixture_profile']);
    assert.ok(!state.calls.some((c) => c.input?.includes('tools.github.configure')), 'no configure call');
    assert.ok(!state.calls.some((c) => c.input?.includes('secrets.store.set')), 'no handoff');
    assert.ok(!state.calls.some((c) => [...c.argv, c.input ?? ''].some((v) => v.includes(token))), 'token in an exec call');
    assert.ok(lines.includes('[credentials] GitHub identity on agent-test already holds this token; nothing delivered'));
  });
  await test('BUG-107: a user switch-on or Redeliver with the same GitHub token still writes a fresh profile', async () => {
    reset();
    const token = 'ghp_offline_test_secret'; // secret-ok: the vault fixture default
    const { hashToken } = await import('../lib/credentials/hash.ts');
    const base = state.onExec;
    state.onExec = (call) => {
      if (call.argv[0] === 'node' && call.argv[3] === '--') return hashToken(token);
      if (call.argv[0] === 'cat') {
        const config = JSON.parse(base(call));
        return JSON.stringify({ ...config, agents: { entries: { main: { tools: { github: { profileId: 'fixture_profile' } } } } } });
      }
      return base(call);
    };
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    const result = await d.enableAssignment('profile', 'agent-test', 'env', { userRequested: true });
    assert.equal(result.status, 'ok');
    assert.ok(state.calls.some((c) => c.input?.includes('tools.github.configure')), 'configure called');
  });
  await test('BUG-107: the legacy sync route with the same GitHub token still writes a fresh profile', async () => {
    reset();
    const token = 'ghp_offline_test_secret'; // secret-ok: the vault fixture default
    const { hashToken } = await import('../lib/credentials/hash.ts');
    const base = state.onExec;
    state.onExec = (call) => {
      if (call.argv[0] === 'node' && call.argv[3] === '--') return hashToken(token);
      if (call.argv[0] === 'cat') {
        const config = JSON.parse(base(call));
        return JSON.stringify({ ...config, agents: { entries: { main: { tools: { github: { profileId: 'fixture_profile' } } } } } });
      }
      return base(call);
    };
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    const results = await d.syncProfileToAgents('profile', 'github-pat', ['agent-test']);
    assert.deepEqual(results.map((r) => r.status), ['ok']);
    assert.ok(state.calls.some((c) => c.input?.includes('tools.github.configure')), 'configure called');
  });
  // ── Regression set (2026-12-28): every delivery path against the BUG-107 skip. ──
  const holdingExec = (token, { digest } = {}) => {
    const base = state.onExec;
    const reads = [];
    state.onExec = (call) => {
      if (call.argv[0] === 'node' && call.argv[3] === '--') {
        reads.push(call.argv.at(-1));
        if (digest instanceof Error) throw digest;
        return digest ?? hashTokenFn(token);
      }
      if (call.argv[0] === 'cat') {
        const config = JSON.parse(base(call));
        return JSON.stringify({ ...config, agents: { entries: { main: { tools: { github: { profileId: 'fixture_profile' } } } } } });
      }
      return base(call);
    };
    return reads;
  };
  const configured = () => state.calls.filter((c) => c.input?.includes('tools.github.configure')).length;
  const handoffs = () => state.calls.filter((c) => c.input?.includes('secrets.store.set')).length;
  const { hashToken: hashTokenFn } = await import('../lib/credentials/hash.ts');
  const FIXTURE = 'ghp_offline_test_secret'; // secret-ok: the vault fixture default
  await test('BUG-110: applied GitHub changes can report a retired token', async () => {
    reset(); holdingExec('previous-fixture-value');
    assert.deepEqual(await d.enableAssignment('profile', 'agent-test'), {
      container: 'agent-test', status: 'ok', githubTokenRemains: true,
    });
    reset(); holdingExec(FIXTURE);
    assert.deepEqual(await d.enableAssignment('profile', 'agent-test'), { container: 'agent-test', status: 'ok' });
    reset(); holdingExec('previous-fixture-value');
    assert.deepEqual(await d.enableAssignment('profile', 'agent-test', 'env', { onlyIfEnabled: true }), {
      container: 'agent-test', status: 'ok', skipped: true,
    });
    reset(); holdingExec('previous-fixture-value');
    state.assignment = { enabled: true };
    assert.deepEqual(await d.disableAssignment('profile', 'agent-test'), {
      container: 'agent-test', status: 'ok', githubTokenRemains: true,
    });
  });
  await test('REG: secret edit (onlyIfEnabled) with the same token makes no configure call', async () => {
    reset(); holdingExec(FIXTURE);
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    const r = await d.enableAssignment('profile', 'agent-test', 'env', { onlyIfEnabled: true });
    assert.equal(r.status, 'ok');
    assert.equal(configured(), 0); assert.equal(handoffs(), 0);
  });
  await test('REG: secret edit (onlyIfEnabled) with a different token configures once', async () => {
    reset(); holdingExec('ghp_some_other_fixture'); // secret-ok: fixture
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    const r = await d.enableAssignment('profile', 'agent-test', 'env', { onlyIfEnabled: true });
    assert.equal(r.status, 'ok');
    assert.equal(configured(), 1); assert.equal(handoffs(), 1);
  });
  await test('REG: a retry-shaped call (onlyIfEnabled + stillEligible) with the same token is skipped and clears the error', async () => {
    reset();
    const reads = holdingExec(FIXTURE);
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: false, syncedAt: null, lastError: 'Gateway not ready — credentials not re-applied' };
    let eligibleAsked = 0;
    const r = await d.enableAssignment('profile', 'agent-test', 'env', { onlyIfEnabled: true, stillEligible: () => { eligibleAsked++; return true; } });
    assert.equal(r.status, 'ok');
    assert.ok(eligibleAsked >= 1, 'stillEligible consulted');
    assert.deepEqual(reads, ['fixture_profile'], 'the digest of the active profile was read');
    assert.equal(configured(), 0); assert.equal(handoffs(), 0);
    assert.equal(state.assignment.lastError, null);
    assert.equal(state.assignment.syncedAt, 1, 'success persisted');
  });
  await test('REG: repeated automatic re-apply with the same token never configures (5 passes)', async () => {
    reset(); const reads = holdingExec(FIXTURE);
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    for (let i = 0; i < 5; i++) await d.reapplyAssignments('agent-test');
    assert.equal(configured(), 0); assert.equal(handoffs(), 0);
    assert.deepEqual(reads, Array(5).fill('fixture_profile'), 'one digest read per pass, always the active profile');
  });
  await test('REG: Redeliver twice with the same token configures twice (forced by design)', async () => {
    reset(); holdingExec(FIXTURE);
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    for (let i = 0; i < 2; i++) assert.equal((await d.enableAssignment('profile', 'agent-test', 'env', { userRequested: true })).status, 'ok');
    assert.equal(configured(), 2); assert.equal(handoffs(), 2);
  });
  for (const [label, digest] of [
    ['a failed digest read', new Error('docker exec failed')],
    ['an empty digest', ''],
    ['a malformed digest', 'not-hex!'],
    ['a digest of the wrong length', 'abc'],
  ]) {
    await test(`REG: uncertain comparison (${label}) on re-apply delivers as before`, async () => {
      reset(); const reads = holdingExec(FIXTURE, { digest });
      state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: false, lastError: 'old timeout' };
      await d.reapplyAssignments('agent-test');
      assert.deepEqual(reads, ['fixture_profile'], 'the uncertain read really ran');
      assert.equal(configured(), 1); assert.equal(handoffs(), 1);
      assert.equal(state.assignment.lastError, null, 'delivery succeeded');
    });
  }
  await test('REG: the legacy sync route, called twice, configures twice and never skips', async () => {
    reset(); holdingExec(FIXTURE);
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    for (let i = 0; i < 2; i++) assert.deepEqual((await d.syncProfileToAgents('profile', 'github-pat', ['agent-test'])).map((r) => r.status), ['ok']);
    assert.equal(configured(), 2); assert.equal(handoffs(), 2);
  });
  // Other providers: a repeated delivery must reuse the same store names or files, never add new ones.
  const nativeCases = [
    ['supabase', { accessToken: 'fixture-supabase' }, ['SUPABASE_ACCESS_TOKEN']], // secret-ok: fixture
    ['trello', { apiKey: 'fixture-key', token: 'fixture-trello' }, ['TRELLO_API_KEY', 'TRELLO_TOKEN']], // secret-ok: fixture
    ['notion', { token: 'fixture-notion' }, ['NOTION_API_TOKEN']], // secret-ok: fixture
  ];
  const storeSetNames = () => state.calls
    .filter((c) => c.argv.includes('store') && c.argv.includes('set'))
    .map((c) => c.argv.find((a) => /^[A-Z][A-Z0-9_]+$/.test(a)));
  for (const [providerId, secret, names] of nativeCases) {
    await test(`REG: ${providerId} delivered 3 times (switch-on, re-apply, Redeliver) writes only ${names.join(', ')}`, async () => {
      reset();
      state.providers = { profile: providerId };
      state.secrets = { profile: secret };
      const passes = [];
      const pass = async (fn) => { state.calls.length = 0; await fn(); passes.push({ names: storeSetNames().sort(), calls: [...state.calls] }); };
      await pass(async () => assert.equal((await d.enableAssignment('profile', 'agent-test')).status, 'ok'));
      await pass(() => d.reapplyAssignments('agent-test'));
      await pass(async () => assert.equal((await d.enableAssignment('profile', 'agent-test', 'env', { userRequested: true })).status, 'ok'));
      assert.equal(state.assignment.lastError, null);
      for (const [i, p] of passes.entries()) {
        assert.deepEqual(p.names, [...names].sort(), `pass ${i}: exactly these store entries, once each`);
        for (const c of p.calls) {
          assert.ok(!c.input?.includes('tools.github.configure'), `pass ${i}: no GitHub RPC`);
          assert.ok(c.argv[0] !== 'sh' || !/>\s*\S/.test(String(c.argv[2] ?? '')), `pass ${i}: no file write`);
          const storeSet = c.argv.includes('store') && c.argv.includes('set');
          if (storeSet) assert.ok(names.some((nm) => c.argv.includes(nm)), `pass ${i}: unexpected store entry`);
        }
      }
      for (const c of state.calls) for (const v of Object.values(secret)) assert.ok(!c.argv.join(' ').includes(v), 'secret in argv');
    });
  }
  await test('REG: vercel delivered 3 times rewrites the same two files once per pass', async () => {
    reset();
    state.providers = { profile: 'vercel' };
    state.secrets = { profile: { token: 'fixture-vercel' } }; // secret-ok: fixture
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({
      ok: true,
      json: async () => (String(url).endsWith('/v2/user') ? { user: { id: 'u1' } } : { teams: [] }),
    });
    const passes = [];
    const pass = async (fn) => { state.calls.length = 0; await fn(); passes.push([...state.calls]); };
    try {
      await pass(async () => assert.equal((await d.enableAssignment('profile', 'agent-test')).status, 'ok'));
      await pass(() => d.reapplyAssignments('agent-test'));
      await pass(async () => assert.equal((await d.enableAssignment('profile', 'agent-test', 'env', { userRequested: true })).status, 'ok'));
    } finally { globalThis.fetch = realFetch; }
    assert.equal(passes.length, 3);
    for (const [i, calls] of passes.entries()) {
      const writers = calls.filter((c) => c.argv[0] === 'sh' && /(^|[^2])>\s*\S/.test(String(c.argv[2] ?? '')));
      assert.equal(writers.length, 1, `pass ${i}: exactly one writing script, no other file writes`);
      const written = [...String(writers[0].argv[2]).matchAll(/> (\S+)/g)].map((m) => m[1]);
      assert.deepEqual(written, ['/root/.local/share/com.vercel.cli/auth.json', '/root/.local/share/com.vercel.cli/config.json'], `pass ${i}: the same two files`);
      assert.equal(calls.filter((c) => c.argv.includes('store') && c.argv.includes('set')).length, 0, `pass ${i}: no store entries`);
      assert.ok(calls.every((c) => !c.input?.includes('tools.github.configure')), `pass ${i}: no GitHub RPC`);
      for (const c of calls) assert.ok(!c.argv.join(' ').includes('fixture-vercel'), `pass ${i}: secret in argv`);
    }
    assert.equal(state.assignment.lastError, null);
    assert.equal(configured(), 0);
  });
  await test('GitHub switch-off preserves native reload failures as pending removal', async () => {
    reset({ failReload: true });
    holdingExec(FIXTURE);
    state.assignment = { enabled: true };
    const result = await d.disableAssignment('profile', 'agent-test');
    assert.equal(result.status, 'error');
    assert.match(result.error, /reload could not be confirmed/);
    assert.equal(result.githubTokenRemains, true);
    assert.equal(state.assignment.pendingRemoval, true);
  });
  await test('GitHub switch-off reports a retired profile even if leftover environment entry removal fails', async () => {
    reset(); holdingExec(FIXTURE);
    state.assignment = { enabled: true };
    const base = state.onExec;
    state.onExec = (call) => {
      if (call.argv.includes('rm') && call.argv.includes('GH_TOKEN')) throw new Error('fixture removal failure');
      return base(call);
    };
    const result = await d.disableAssignment('profile', 'agent-test');
    assert.equal(result.status, 'error');
    assert.match(result.error, /remove the leftover environment entries: fixture removal failure/);
    assert.equal(result.githubTokenRemains, true);
    assert.equal(state.assignment.pendingRemoval, true);
  });
  await test('BUG-66 a: stale held switch-off preserves the delivered replacement (0 exec calls)', async () => {
    const replacement = deliveredAssignment('replacement');
    const rows = switchOffRows([replacement, assignment('old', { enabled: false, lastError: null })]);
    const before = structuredClone(replacement);
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(state.calls.length, 0);
    assert.deepEqual(result, { container: 'agent-test', status: 'ok', keptOther: true, warning: replacementWarning });
    assert.equal(rows.get('old').enabled, false);
    assert.equal(rows.get('old').ok, true);
    assert.deepEqual(rows.get('replacement'), before);
    assert.equal(state.status, 'active', 'no desync is recorded');
  });
  await test('BUG-66 b: stale held switch-off clears pending removal (0 exec calls)', async () => {
    const rows = switchOffRows([
      deliveredAssignment('replacement'), assignment('old', { enabled: false, pendingRemoval: true }),
    ]);
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(state.calls.length, 0);
    assert.equal(result.status, 'ok');
    assert.equal(result.warning, replacementWarning);
    assert.equal(rows.get('old').enabled, false);
    assert.equal(rows.get('old').ok, true);
    assert.equal(rows.get('old').pendingRemoval, false);
    assert.equal(rows.get('old').lastError, null);
  });
  await test('BUG-66 c: BUG-37 held removal without a row still runs and records a failed removal', async () => {
    for (const fail of [false, true]) {
      const rows = switchOffRows([]);
      const ordinary = state.onExec;
      state.onExec = (call) => {
        if (fail && supabaseRemoval(call)) throw new Error('fixture removal failure');
        return ordinary(call);
      };
      const result = await d.disableAssignment('old', 'agent-test', { held: true });
      assert.ok(state.calls.some(supabaseRemoval));
      assert.equal(result.status, fail ? 'error' : 'ok');
      if (fail) {
        assert.equal(rows.get('old').enabled, false);
        assert.equal(rows.get('old').pendingRemoval, true);
      } else {
        assert.equal(rows.has('old'), false);
      }
    }
  });
  await test('BUG-66 d: an undelivered sibling still allows held removal', async () => {
    const rows = switchOffRows([assignment('replacement'), assignment('old', { enabled: false, lastError: null })]);
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(result.status, 'ok');
    assert.ok(state.calls.some(supabaseRemoval));
    assert.deepEqual(rows.get('replacement'), assignment('replacement'));
  });
  await test('BUG-66 e: a delivered sibling of a different provider still allows held removal', async () => {
    switchOffRows([deliveredAssignment('replacement'), assignment('old', { enabled: false, lastError: null })]);
    state.providers.replacement = 'notion';
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(result.status, 'ok');
    assert.ok(state.calls.some(supabaseRemoval));
  });
  await test('BUG-66 f: queued held switch-off sees the replacement delivered under the lock (0 exec calls)', async () => {
    const rows = switchOffRows([deliveredAssignment('old')]);
    const entered = Promise.withResolvers();
    const replace = Promise.withResolvers();
    const holder = withAgentConfigLock('agent-test', async () => {
      entered.resolve();
      await replace.promise;
      rows.set('replacement', deliveredAssignment('replacement'));
      rows.set('old', assignment('old', { enabled: false, lastError: null }));
    });
    await entered.promise;
    const change = d.disableAssignment('old', 'agent-test', { held: true });
    let result;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(state.agentLists, 1, 'the switch-off reached its pre-lock check');
      assert.equal(rows.has('replacement'), false);
      assert.equal(state.calls.length, 0);
    } finally {
      replace.resolve();
      await holder;
      result = await change;
    }
    assert.equal(state.calls.length, 0);
    assert.deepEqual(result, { container: 'agent-test', status: 'ok', keptOther: true, warning: replacementWarning });
    assert.equal(rows.get('old').ok, true);
    assert.deepEqual(rows.get('replacement'), deliveredAssignment('replacement'));
  });
  await test('BUG-66 g: ordinary switch-off of the delivered credential still removes it', async () => {
    const rows = switchOffRows([deliveredAssignment('old')]);
    const result = await d.disableAssignment('old', 'agent-test');
    assert.deepEqual(result, { container: 'agent-test', status: 'ok' });
    assert.ok(state.calls.some(supabaseRemoval));
    assert.equal(rows.get('old').enabled, false);
    assert.equal(rows.get('old').ok, true);
  });
  await test('BUG-66: a delivered sibling blocks removal without creating a row for the old credential', async () => {
    for (const held of [true, undefined]) {
      const rows = switchOffRows([deliveredAssignment('replacement')]);
      state.labels = {};
      const result = await d.disableAssignment('old', 'agent-test', { held });
      assert.equal(state.calls.length, 0);
      assert.equal(rows.has('old'), false);
      assert.deepEqual(result, {
        container: 'agent-test', status: 'ok', keptOther: true,
        warning: 'Another Supabase credential is recorded as delivered to this agent, so nothing was removed; only Rev4a’s setting was cleared',
      });
    }
  });
  await test('BUG-66: ordinary switch-off clears an enabled but undelivered row when a sibling is delivered', async () => {
    const rows = switchOffRows([deliveredAssignment('replacement'), assignment('old')]);
    const result = await d.disableAssignment('old', 'agent-test');
    assert.equal(state.calls.length, 0);
    assert.deepEqual(result, { container: 'agent-test', status: 'ok', keptOther: true, warning: replacementWarning });
    assert.equal(rows.get('old').enabled, false);
    assert.equal(rows.get('old').ok, true);
  });
  await test('BUG-66: a switch-off of a delivered row still removes it when a sibling also claims delivery', async () => {
    // A lifecycle re-apply can record both as delivered; this row's token may be the one on the agent.
    for (const held of [true, undefined]) {
      const rows = switchOffRows([deliveredAssignment('replacement'), deliveredAssignment('old')]);
      const result = await d.disableAssignment('old', 'agent-test', { held });
      assert.equal(result.status, 'ok');
      assert.equal(result.keptOther, undefined);
      assert.ok(state.calls.some(supabaseRemoval), 'native removal runs');
      assert.equal(rows.get('old').enabled, false);
    }
  });
  await test('BUG-66: a held switch-off of an enabled but undelivered row still removes it', async () => {
    // Its switch-on may have timed out after landing; the page saw it on the agent.
    const rows = switchOffRows([deliveredAssignment('replacement'), assignment('old')]);
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(result.keptOther, undefined);
    assert.ok(state.calls.some(supabaseRemoval), 'native removal runs');
    assert.equal(rows.get('old').enabled, false);
  });
  await test('BUG-66: a failed write of the kept-other switch-off is an error, not ok', async () => {
    switchOffRows([deliveredAssignment('replacement'), assignment('old', { enabled: false, pendingRemoval: true })]);
    state.failRecord = true;
    const result = await d.disableAssignment('old', 'agent-test', { held: true });
    assert.equal(result.status, 'error');
    assert.match(result.error, /fixture persistence error/);
    assert.equal(state.calls.length, 0);
  });
  await test('queued enable and disable wait beyond the removed budget and execute only after lock release', async () => {
    for (const holdMs of [269999, 270000, 270001]) for (const disable of [false, true]) {
      reset();
      state.assignment = { profileId: 'profile', enabled: true, mode: 'env' };
      let release;
      let entered;
      const ready = new Promise((resolve) => { entered = resolve; });
      const holder = withAgentConfigLock('agent-test', async () => {
        entered();
        await new Promise((resolve) => { release = resolve; });
      });
      await ready;
      let settled = false;
      const change = (disable ? d.disableAssignment('profile', 'agent-test') : d.enableAssignment('profile', 'agent-test'))
        .then((result) => { settled = true; return result; });
      clock = holdMs;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(state.calls.length, 0);
      release();
      await holder;
      assert.equal((await change).status, 'ok');
      assert.ok(state.calls.length > 0);
    }
    console.log('queue holds 269999/270000/270001ms: enable + disable waited, then succeeded');
  });
  await test('wrapper fallback finishes its old write before the next config-lock writer commits', async () => {
    reset();
    let releaseRetry;
    let retryEntered;
    let value;
    const events = [];
    const ready = new Promise((resolve) => { retryEntered = resolve; });
    const pendingRetry = new Promise((resolve) => { releaseRetry = resolve; });
    const ordinary = state.onExec;
    state.onExec = async (call) => {
      if (!call.argv.includes('patch')) return ordinary(call);
      return runWithWrapperFallback('agent-test', async (wrapped) => {
        if (wrapped) throw Object.assign(new Error('no timeout binary'), { wrapperMissing: true });
        clock = 98999;
        events.push('unwrapped retry started at ' + clock);
        retryEntered();
        await pendingRetry;
        value = 'OLD credential';
        events.push('unwrapped retry committed OLD credential at ' + clock);
        return '';
      }, async () => ({ code: 127, output: 'timeout: not found' }), new Set());
    };
    const first = d.enableAssignment('profile', 'agent-test');
    await ready;
    let secondStarted = false;
    const second = withAgentConfigLock('agent-test', async () => {
      secondStarted = true;
      value = 'NEW credential';
      events.push('second writer committed NEW credential at ' + clock);
    });
    clock = 100000;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(secondStarted, false, 'lock still held while fallback can write');
    clock = 101000;
    releaseRetry();
    assert.equal((await first).status, 'ok');
    await second;
    assert.equal(value, 'NEW credential');
    console.log(JSON.stringify({ events, finalValue: value }));
  });
  await test('startup selection groups mismatch and timeout rows and the timeout selector excludes ambiguous providers', () => {
    const first = assignment('first');
    const second = assignment('second');
    const independent = assignment('independent');
    const pending = assignment('pending', { enabled: false, pendingRemoval: true });
    const legacy = assignment('legacy', { lastError: 'docker exec timed out or was killed' });
    const killed = assignment('killed', { lastError: 'docker exec (exit 137)', agentId: 'other-agent' });
    const selected = d.selectCredentialStartupRepairs([
      first, second, independent, pending, legacy, killed,
      assignment('unrelated', { lastError: 'connection refused', agentId: 'ignored' }),
      assignment('disabled', { enabled: false, agentId: 'ignored' }),
      assignment('pending-timeout', { enabled: false, pendingRemoval: true, lastError: 'exit 137', agentId: 'ignored' }),
      assignment('non-native', { agentId: 'ignored' }),
      assignment('non-native-pending', { enabled: false, pendingRemoval: true, agentId: 'ignored' }),
    ], (id) => id === 'legacy' || id.startsWith('non-native') ? 'custom-provider' : 'supabase');
    assert.deepEqual([...selected.keys()], ['agent-test', 'other-agent']);
    assert.deepEqual(selected.get('agent-test'), {
      mismatchedEnables: [first, second, independent], pendingRemovals: [pending], timedOut: [legacy],
    });
    assert.deepEqual(selected.get('other-agent').timedOut, [killed]);
    const providerOf = (id) => id === 'first' || id === 'second' ? 'shared' : id;
    assert.deepEqual(d.selectUnambiguousCredentialEnables([first, second, independent, legacy], providerOf), [independent, legacy]);
    assert.deepEqual(d.selectUnambiguousCredentialEnables([first, legacy], () => 'shared'), []);
  });
  await test('startup leaves a mismatch and any enabled sibling untouched', async () => {
    for (const siblingState of [
      { lastError: 'connection refused' },
      { syncedAt: 1, lastError: null },
      { lastError: mismatch },
    ]) {
      reset();
      const rows = new Map([['candidate', assignment('candidate')], ['sibling', assignment('sibling', siblingState)]]);
      state.rows = new Map([['agent-test', rows]]);
      const before = structuredClone(rows);
      assert.deepEqual(await startupRepairLogs(), Array(siblingState.lastError === mismatch ? 2 : 1).fill(ambiguousMismatch));
      assert.equal(state.calls.length, 0);
      assert.deepEqual(rows, before);
    }
  });
  await test('startup leaves a pending removal alone while an undelivered or unknown sibling is switched on', async () => {
    const skipped = '[rev4a] Credential removal not retried on agent-test: another credential of the same service is switched on; finish it in Credentials';
    for (const { siblingState, providers } of [
      { siblingState: { lastError: 'connection refused' }, providers: {} },
      { siblingState: { syncedAt: 1, lastError: null }, providers: { sibling: '' } },
    ]) {
      reset();
      state.providers = providers;
      const rows = new Map([
        ['pending', assignment('pending', { enabled: false, pendingRemoval: true })],
        ['sibling', assignment('sibling', siblingState)],
      ]);
      state.rows = new Map([['agent-test', rows]]);
      const before = structuredClone(rows);
      const logs = await startupRepairLogs();
      assert.ok(logs.includes(skipped), JSON.stringify(logs));
      assert.equal(state.calls.length, 0);
      assert.deepEqual(rows, before);
    }
  });
  await test('startup does not switch on over a pending removal of the same service', async () => {
    reset();
    const rows = new Map([
      ['candidate', assignment('candidate')],
      ['pending', assignment('pending', { enabled: false, pendingRemoval: true, lastError: 'Removal failed: reload could not be confirmed' })],
    ]);
    state.rows = new Map([['agent-test', rows]]);
    const before = structuredClone(rows);
    assert.deepEqual(await startupRepairLogs(), [ambiguousMismatch]);
    assert.equal(state.calls.length, 0);
    assert.deepEqual(rows, before);
  });
  await test('startup sees a same-provider sibling switched on after selection while the lock is held', async () => {
    reset();
    const candidate = assignment('candidate');
    const sibling = assignment('sibling', { enabled: false, lastError: null });
    const rows = new Map([['candidate', candidate], ['sibling', sibling]]);
    state.rows = new Map([['agent-test', rows]]);
    const logs = await repairWhileLockHeld(() => { sibling.enabled = true; });
    assert.deepEqual(logs, [ambiguousMismatch]);
    assert.equal(state.calls.length, 0);
    assert.deepEqual(rows, new Map([
      ['candidate', assignment('candidate')],
      ['sibling', assignment('sibling', { lastError: null })],
    ]));
  });
  await test('startup delivers a sole mismatched switch-on and clears its error', async () => {
    reset();
    state.assignment = assignment('profile');
    assert.deepEqual(await startupRepairLogs(), [repairedMismatch]);
    assert.ok(state.calls.some((c) => c.input?.includes('tools.github.configure')));
    assert.equal(state.assignment.enabled, true);
    assert.equal(state.assignment.lastError, null);
    assert.equal(state.status, 'active');
  });
  await test('startup skips a switch-on or pending removal whose mismatch error changed while queued', async () => {
    for (const enabled of [true, false]) {
      reset();
      const row = assignment('profile', { enabled, pendingRemoval: !enabled });
      state.assignment = row;
      const logs = await repairWhileLockHeld(() => { row.lastError = 'different error'; });
      assert.deepEqual(logs, []);
      assert.equal(state.calls.length, 0);
      assert.deepEqual(state.assignment, assignment('profile', { enabled, pendingRemoval: !enabled, lastError: 'different error' }));
    }
  });
  await test('startup skips mismatch delivery and removal when a lifecycle job takes ownership while queued', async () => {
    for (const enabled of [true, false]) {
      reset();
      state.assignment = assignment('profile', { enabled, pendingRemoval: !enabled });
      const before = structuredClone(state.assignment);
      const logs = await repairWhileLockHeld(() => { state.busy = 'An update of this agent is running'; });
      assert.deepEqual(logs, [refusedMismatch]);
      assert.equal(state.calls.length, 0);
      assert.deepEqual(state.assignment, before);
    }
  });
  await test('startup skips mismatch delivery and removal when an ownership read throws under the lock', async () => {
    const unreadable = () => { throw new Error('fixture Docker read failure'); };
    for (const enabled of [true, false]) for (const read of ['onAgentList', 'onBackupList']) {
      reset();
      state.assignment = assignment('profile', { enabled, pendingRemoval: !enabled });
      const before = structuredClone(state.assignment);
      const logs = await repairWhileLockHeld(() => { state[read] = unreadable; });
      assert.deepEqual(logs, [refusedMismatch]);
      assert.equal(state.calls.length, 0);
      assert.deepEqual(state.assignment, before);
    }
  });
  await test('user switches still attempt delivery and removal when the ownership read throws', async () => {
    for (const change of [d.enableAssignment, d.disableAssignment]) {
      reset();
      state.assignment = assignment('profile');
      state.onAgentList = () => { throw new Error('fixture Docker read failure'); };
      assert.equal((await change('profile', 'agent-test')).status, 'ok');
      assert.ok(state.calls.length > 0);
      assert.equal(state.backupReads.length, 0);
    }
  });
  await test('startup skips mismatch repair when a cold backup owns the agent under the lock', async () => {
    reset();
    state.assignment = assignment('profile');
    const before = structuredClone(state.assignment);
    const logs = await repairWhileLockHeld(() => { state.onBackupList = () => [{ State: 'paused' }]; });
    assert.deepEqual(logs, [refusedMismatch]);
    assert.deepEqual(state.backupReads.at(-1), ['GET', {
      label: ['rev4a.backup.agent=test'], status: ['running', 'paused', 'restarting'],
    }]);
    assert.equal(state.calls.length, 0);
    assert.deepEqual(state.assignment, before);
  });
  await test('a successful lifecycle removal clears the assignment without touching agent login files', async () => {
    reset();
    state.providers = { profile: 'supabase' };
    state.assignment = assignment('profile', { enabled: false, pendingRemoval: true });
    await d.reapplyAssignments('agent-test');
    assert.ok(state.calls.some(supabaseRemoval));
    assertAgentFilesUntouched(state.calls);
    assert.equal(state.assignment.pendingRemoval, false);
    assert.equal(state.assignment.lastError, null);
  });
  await test('startup repairs token mismatches on running agents and clears taken-over removals without exec', async () => {
    reset();
    state.agents = ['agent-test', 'taken-over', 'stopped'].map((container) => ({
      container, agentId: container, running: container !== 'stopped',
    }));
    state.providers = { enable: 'supabase', remove: 'supabase', replaced: 'supabase', current: 'supabase' };
    state.secrets = { enable: { accessToken: 'fixture-credential' } }; // secret-ok: fixture
    const pending = (id) => assignment(id, { enabled: false, pendingRemoval: true });
    state.rows = new Map([
      ['agent-test', new Map([['enable', assignment('enable')], ['remove', pending('remove')]])],
      ['taken-over', new Map([['replaced', pending('replaced')], ['current', assignment('current', { syncedAt: 1, lastError: null })]])],
      ['stopped', new Map([['stopped', pending('stopped')]])],
    ]);
    const log = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try {
      await d.repairCredentialTimeoutsAtStartup();
      assert.deepEqual(state.readinessChecks, [['agent-test', 120000], ['taken-over', 120000]]);
      const rows = state.rows.get('agent-test');
      assert.equal(rows.get('enable').lastError, null);
      assert.equal(rows.get('remove').pendingRemoval, false);
      assert.equal(state.rows.get('taken-over').get('replaced').pendingRemoval, false);
      assert.equal(state.rows.get('stopped').get('stopped').pendingRemoval, true);
      assertAgentFilesUntouched(state.calls);
      assert.ok(!state.calls.some((c) => c.container === 'taken-over'), 'a taken-over removal runs no exec');
      assert.ok(state.calls.some((c) => c.container === 'agent-test' && c.argv.includes('set')));
      const writes = state.calls.filter((c) => c.argv.includes('rm') || c.argv.includes('set'));
      assert.deepEqual(writes.map((c) => [c.container, c.argv[6]]), [['agent-test', 'rm'], ['agent-test', 'set']]);
      const listed = state.agentLists;
      const calls = state.calls.length;
      state.rows.delete('stopped');
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.assignmentLists, 2, 'one assignment table read per run');
      assert.equal(state.agentLists, listed, 'no Docker listing once there are no repair candidates');
      assert.equal(state.calls.length, calls);
    } finally { console.log = log; }
    assert.deepEqual(lines, [
      '[rev4a] Credentials repaired after a token mismatch: agent-test',
      '[rev4a] Credentials repaired after a token mismatch: taken-over',
    ]);
  });
  await test('a failed sibling switch-on cannot clear a pending removal when neither write succeeds', async () => {
    reset();
    state.providers = { old: 'supabase', replacement: 'supabase' };
    state.secrets = { replacement: { accessToken: 'fixture-credential' } }; // secret-ok: fixture
    const rows = new Map([
      ['old', assignment('old', { enabled: false, pendingRemoval: true })],
      ['replacement', assignment('replacement')],
    ]);
    state.rows = new Map([['agent-test', rows]]);
    const ordinary = state.onExec;
    state.onExec = (call) => {
      if (['rm', 'set', 'patch', 'reload'].some((operation) => call.argv.includes(operation))) throw new Error(mismatch);
      return ordinary(call);
    };
    const warnings = [];
    const warn = console.warn;
    console.warn = (...parts) => warnings.push(parts.join(' '));
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { console.warn = warn; }
    const attempts = state.calls.filter((c) => c.argv.includes('rm') || c.argv.includes('set'));
    // The removal failed, so the switch-on would supersede a still-pending removal: it is left alone.
    assert.deepEqual(attempts.map((c) => c.argv[6]), ['rm']);
    assert.equal(rows.get('old').pendingRemoval, true);
    assert.equal(rows.get('replacement').syncedAt, null);
    assert.deepEqual(warnings, [ambiguousMismatch, '[rev4a] Credentials after a token mismatch are still failing: agent-test']);
  });
  await test('startup skips non-native mismatches before listing agents or logging', async () => {
    reset();
    state.providers = { enabled: 'custom-provider', pending: 'custom-provider' };
    state.rows = new Map([['agent-test', new Map([
      ['enabled', assignment('enabled')],
      ['pending', assignment('pending', { enabled: false, pendingRemoval: true })],
    ])]]);
    const warn = console.warn;
    console.warn = () => assert.fail('non-native mismatches must not log a repair warning');
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { console.warn = warn; }
    assert.equal(state.assignmentLists, 1);
    assert.equal(state.agentLists, 0);
  });
  await test('startup reports mismatch repair success only when the row is persisted', async () => {
    reset();
    state.providers = { profile: 'supabase' };
    state.secrets = { profile: { accessToken: 'fixture-credential' } }; // secret-ok: fixture
    state.assignment = assignment('profile');
    state.failRecord = true;
    const { log, warn } = console;
    const outcomes = [];
    console.log = (...parts) => outcomes.push(parts.join(' '));
    console.warn = (...parts) => { if (parts[0].startsWith('[rev4a]')) outcomes.push(parts.join(' ')); };
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { Object.assign(console, { log, warn }); }
    assert.ok(state.calls.some((c) => c.argv.includes('set')));
    assert.equal(state.assignment.lastError, mismatch);
    assert.deepEqual(outcomes, ['[rev4a] Credentials after a token mismatch are still failing: agent-test']);
  });
  await test('startup retries native removal only after readiness and logs one outcome without exception text', async () => {
    reset();
    state.providers = { profile: 'supabase' };
    state.assignment = assignment('profile', { enabled: false, pendingRemoval: true });
    const warnings = [];
    const warn = console.warn;
    console.warn = (...parts) => warnings.push(parts.join(' '));
    const ordinary = state.onExec;
    state.onExec = (call) => {
      if (call.argv.includes('rm')) throw new Error(mismatch);
      return ordinary(call);
    };
    try {
      state.ready = false;
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.calls.length, 0);
      assert.equal(state.assignment.lastError, mismatch);
      state.ready = true;
      await d.repairCredentialTimeoutsAtStartup();
      assert.ok(state.calls.some((c) => c.argv.includes('rm')));
      assert.equal(state.assignment.pendingRemoval, true);
      state.onExec = ordinary;
      const log = console.log;
      const lines = [];
      console.log = (line) => lines.push(line);
      try { await d.repairCredentialTimeoutsAtStartup(); }
      finally { console.log = log; }
      assert.equal(state.assignment.pendingRemoval, false);
      assert.equal(state.assignment.lastError, null);
      assert.deepEqual(lines, ['[rev4a] Credentials repaired after a token mismatch: agent-test']);
    } finally { console.warn = warn; }
    assert.deepEqual(warnings, Array(2).fill('[rev4a] Credentials after a token mismatch are still failing: agent-test'));
  });
  await test('startup selects running agents with enabled legacy timeout errors, sequentially and idempotently', async () => {
    reset();
    state.agents = ['old-kill', 'exit-137', 'healthy', 'disabled', 'stopped'].map((name) => ({
      container: name, agentId: name, running: name !== 'stopped',
    }));
    state.reads = [];
    const row = (id, enabled, lastError) => ({ profileId: id, enabled, mode: 'env', lastError });
    state.rows = new Map([
      ['old-kill', new Map([['p1', row('p1', true, 'docker exec timed out or was killed after 30000ms')]])],
      ['exit-137', new Map([['p2', row('p2', true, 'docker exec (exit 137)')]])],
      ['healthy', new Map(Array.from({ length: 100000 }, (_, i) => ['h' + i, row('h' + i, true, i % 2 ? null : 'different error')]))],
      ['disabled', new Map([['d', row('d', false, 'exit 137')]])],
      ['stopped', new Map([['s', row('s', true, 'timed out or was killed')]])],
    ]);
    const log = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    let active = 0;
    let maxActive = 0;
    const ordinary = state.onExec;
    state.onExec = async (call) => {
      active++;
      maxActive = Math.max(active, maxActive);
      try { await new Promise((resolve) => setImmediate(resolve)); return ordinary(call); }
      finally { active--; }
    };
    try {
      await d.repairCredentialTimeoutsAtStartup();
      assert.deepEqual([...new Set(state.calls.map((c) => c.container))], ['old-kill', 'exit-137']);
      assert.equal(maxActive, 1);
      assert.ok(!state.reads.includes('stopped'));
      const count = state.calls.length;
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.calls.length, count, 'cleared errors do not trigger a second repair');
      assert.equal(lines.length, 2, 'one success line per repaired agent');
      assert.equal(state.rows.get('old-kill').get('p1').lastError, null);
      assert.equal(state.rows.get('exit-137').get('p2').lastError, null);
    } finally { console.log = log; }
    console.log(JSON.stringify({ unrelatedRows: 100000, repaired: ['old-kill', 'exit-137'], maxActive, secondStartExecs: 0, lines }));
  });
  for (const [label, lastError] of [
    ['a timed-out switch-on', 'docker exec timed out or was killed after 30000ms'],
    ['a legacy hidden-output GitHub error', 'docker exec agent-test: failed — command output hidden'],
  ]) {
    for (const same of [true, false]) {
      await test(`REG: startup repair of ${label} with ${same ? 'the same' : 'a different'} token ${same ? 'skips configure' : 'configures once'} and clears the error`, async () => {
        reset();
        holdingExec(same ? FIXTURE : 'ghp_some_other_fixture'); // secret-ok: fixture
        state.agents = [{ container: 'agent-test', agentId: 'agent-test', running: true }];
        state.rows = new Map([['agent-test', new Map([['profile', { profileId: 'profile', enabled: true, mode: 'env', pendingRemoval: false, lastError }]])]]);
        const log = console.log; const warn = console.warn; const lines = [];
        console.log = console.warn = (line) => lines.push(String(line));
        try { await d.repairCredentialTimeoutsAtStartup(); } finally { console.log = log; console.warn = warn; }
        assert.equal(configured(), same ? 0 : 1);
        assert.equal(state.rows.get('agent-test').get('profile').lastError, null);
        const before = state.calls.length;
        await d.repairCredentialTimeoutsAtStartup();
        assert.equal(state.calls.length, before, 'a second start finds nothing to repair');
      });
    }
  }
  // The profile script prints nothing when the profile on disk is not usable (open modes,
  // symlink, hard link, other owner, unparseable hosts.yml): that persisted error must be repaired.
  for (const [label, lastError] of [
    ['a timed-out switch-on', 'docker exec timed out or was killed after 30000ms'],
    ['a legacy hidden-output GitHub error', 'docker exec agent-test: failed — command output hidden'],
  ]) {
    await test(`REG: startup repair of ${label} with an unusable profile (same token) configures once and clears the error`, async () => {
      reset();
      const reads = holdingExec(FIXTURE, { digest: '' });
      state.agents = [{ container: 'agent-test', agentId: 'agent-test', running: true }];
      state.rows = new Map([['agent-test', new Map([['profile', { profileId: 'profile', enabled: true, mode: 'env', pendingRemoval: false, lastError }]])]]);
      const log = console.log; const warn = console.warn;
      console.log = console.warn = () => {};
      try { await d.repairCredentialTimeoutsAtStartup(); } finally { console.log = log; console.warn = warn; }
      assert.ok(reads.length >= 1, 'the profile was checked');
      assert.equal(configured(), 1);
      assert.equal(handoffs(), 1);
      assert.equal(state.rows.get('agent-test').get('profile').lastError, null);
      const before = state.calls.length;
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.calls.length, before, 'a second start finds nothing to repair');
    });
  }
  await test('REG: automatic re-apply with an unusable profile (same token) configures once per pass', async () => {
    reset(); const reads = holdingExec(FIXTURE, { digest: '' });
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', ok: true };
    await d.reapplyAssignments('agent-test');
    assert.equal(configured(), 1);
    await d.reapplyAssignments('agent-test');
    assert.equal(configured(), 2, 'the fake RPC never writes a usable profile, so each pass delivers again');
    assert.equal(handoffs(), 2);
    assert.ok(reads.length >= 2, 'the profile was checked on each pass');
    assert.ok(!state.assignment.lastError, 'no error persisted');
  });
  await test('startup repairs only the timed-out switch-on, which supersedes the older credential', async () => {
    reset();
    state.agents = [{ container: 'conflict', agentId: 'conflict', running: true }];
    state.superseded = [];
    // A delivered credential has syncedAt; a never-delivered one would block the repair (sibling rule).
    const row = (id, lastError) => ({ profileId: id, enabled: true, mode: 'env', lastError, syncedAt: lastError ? null : 1 });
    // Table order puts the healthy credential last: a full re-apply would leave it delivered.
    state.rows = new Map([['conflict', new Map([
      ['failed', row('failed', 'docker exec timed out or was killed (exit 137) after 30000ms')],
      ['healthy', row('healthy', null)],
    ])]]);
    const log = console.log;
    console.log = () => {};
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { console.log = log; }
    assert.deepEqual(state.superseded, [['conflict', 'failed']], 'only the timed-out switch-on is delivered, then supersedes');
    assert.equal(state.rows.get('conflict').get('failed').lastError, null);
  });
  await test('a same-provider mismatch does not block the legacy timeout repair', async () => {
    reset();
    state.superseded = [];
    const rows = new Map([
      ['mismatch', assignment('mismatch')],
      ['timeout', assignment('timeout', { lastError: 'docker exec (exit 137)' })],
    ]);
    state.rows = new Map([['agent-test', rows]]);
    const { log, warn } = console;
    const outcomes = [];
    console.log = console.warn = (line) => outcomes.push(line);
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { Object.assign(console, { log, warn }); }
    assert.deepEqual(state.superseded, [['agent-test', 'timeout']]);
    assert.equal(rows.get('timeout').lastError, null);
    assert.equal(rows.get('mismatch').enabled, false, 'only the timeout was delivered');
    assert.deepEqual(outcomes, [
      '[rev4a] Credential with a token mismatch left to the timeout repair on agent-test',
      '[rev4a] Credentials re-applied after a timeout: agent-test',
    ]);
  });
  await test('startup leaves two timed-out credentials of one service alone, and waits for the Gateway', async () => {
    const timeout = 'docker exec timed out or was killed (exit 137) after 30000ms';
    const row = (id) => ({ profileId: id, enabled: true, mode: 'env', lastError: timeout });
    const warn = console.warn;
    const warnings = [];
    console.warn = (...parts) => warnings.push(parts.join(' '));
    try {
      reset();
      state.agents = [{ container: 'twice', agentId: 'twice', running: true }];
      state.rows = new Map([['twice', new Map([['a', row('a')], ['z', row('z')]])]]);
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.calls.length, 0, 'neither sibling delivered');
      assert.equal(state.rows.get('twice').get('a').lastError, timeout);
      assert.equal(state.rows.get('twice').get('z').lastError, timeout);
      assert.ok(warnings.some((w) => w.includes('two credentials of the same service')));
      reset();
      state.ready = false;
      state.agents = [{ container: 'starting', agentId: 'starting', running: true }];
      state.rows = new Map([['starting', new Map([['p', row('p')]])]]);
      await d.repairCredentialTimeoutsAtStartup();
      assert.equal(state.calls.length, 0, 'nothing runs before the Gateway is ready');
      assert.equal(state.rows.get('starting').get('p').lastError, timeout, 'still eligible at the next start');
      assert.ok(warnings.some((w) => w.includes('Gateway not ready')));
    } finally { console.warn = warn; }
  });
  await test('startup logs a failed re-apply instead of reporting swallowed errors as success', async () => {
    reset({ lands: false });
    state.assignment = { profileId: 'profile', enabled: true, mode: 'env', lastError: 'exit 137' };
    const warn = console.warn;
    const warnings = [];
    console.warn = (...parts) => warnings.push(parts.join(' '));
    try { await d.repairCredentialTimeoutsAtStartup(); }
    finally { console.warn = warn; }
    assert.equal(state.assignment.lastError, n.CONFIG_PATCH_PENDING_ERROR);
    assert.ok(warnings.includes('[rev4a] Credentials re-apply after a timeout failed: agent-test'));
    assert.ok(warnings.every((line) => !line.includes('ghp_offline_test_secret')));
  });
  await test('intent-only removal makes no execs and refuses pending removal', async () => {
    for (const pendingRemoval of [false, true]) {
      reset();
      state.assignment = { enabled: true, pendingRemoval };
      const result = await d.disableAssignment('profile', 'agent-test', { intentOnly: true });
      assert.equal(result.status, pendingRemoval ? 'error' : 'ok');
      assert.equal(result.githubTokenRemains, undefined);
      assert.equal(state.calls.length, 0);
    }
  });
  await test('older OpenClaw refuses delivery before recording any new assignment', async () => {
    reset();
    state.onExec = () => 'OpenClaw 2026.8.9';
    assert.equal((await d.enableAssignment('profile', 'agent-test')).status, 'error');
    assert.equal(state.calls.length, 1);
    assert.equal(state.assignment, null);
  });
  for (const providerId of ['github-pat', 'supabase']) {
    await test(`${providerId} switch-on and switch-off leave agent login files and TOOLS.md alone`, async () => {
      reset();
      state.providers = { profile: providerId };
      if (providerId === 'supabase') {
        state.secrets = { profile: { accessToken: 'fixture-credential' } }; // secret-ok: fixture
      }
      const success = { container: 'agent-test', status: 'ok' };
      assert.deepEqual(await d.enableAssignment('profile', 'agent-test'), success);
      assert.equal(state.assignment.enabled, true);
      assertAgentFilesUntouched(state.calls);

      state.calls.length = 0;
      assert.deepEqual(await d.disableAssignment('profile', 'agent-test'), success);
      assert.equal(state.assignment.enabled, false);
      assertAgentFilesUntouched(state.calls);
    });
  }
} finally {
  globalThis.performance = realPerformance;
  delete globalThis.__credentialDeliveryTest;
}
console.log(`\n${passed} passed`);
