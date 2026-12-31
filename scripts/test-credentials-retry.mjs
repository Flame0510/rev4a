#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import ts from 'typescript';

const minute = 60_000;
const configPatchPending = 'The agent is still applying the change (OpenClaw is slow to reload); try again in a minute.';
const gatewayNotReady = 'Gateway not ready — credentials not re-applied';
function compile(name) {
  const path = `lib/credentials/${name}.ts`;
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return new vm.Script(outputText, { filename: path });
}
const compiled = compile('retry');
const native = {};
compile('native').runInNewContext({ exports: native, require: () => ({ gatewayCliArgv: (argv) => argv }) });

function loadRetry(logs = []) {
  const exports = {};
  compiled.runInNewContext({
    exports, Date, Error, setTimeout, clearTimeout, setInterval, clearInterval,
    console: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    require(id) {
      if (id === './delivery') return { GATEWAY_NOT_READY_ERROR: gatewayNotReady };
      if (id === './native') return native;
      if (id === './cloudflare-profile') return { CLOUDFLARE_PROVIDER_ID: 'cloudflare' };
      assert.ok(['../agent-readiness', './assignments', './vault'].includes(id), `Unexpected dependency: ${id}`);
      return {};
    },
  });
  return exports;
}

const assignment = (changes = {}) => ({
  profileId: 'profile-1', agentId: 'agent-1', enabled: true, mode: 'env',
  syncedAt: null, lastError: gatewayNotReady, pendingRemoval: false,
  ...changes,
});

test('matches only supported transient errors, case-insensitively', () => {
  const { isTransientCredentialError } = loadRetry();
  for (const error of [
    'docker exec agent-1: failed — command output hidden',
    'The command timed out', 'The command was killed', 'docker exec agent-1: exit 137',
    'docker exec exited with code 137',
    'connect ECONNREFUSED 127.0.0.1', 'read ECONNRESET', 'socket hang up', gatewayNotReady,
    'Gateway call failed: RPC request timeout after 5000ms',
    'Busy: An update of this agent is running — try again when it finishes',
    'Not running — start the agent to change its credentials',
  ]) {
    assert.equal(isTransientCredentialError(error), true, error);
    assert.equal(isTransientCredentialError(error.toUpperCase()), true, error);
  }
  for (const error of [
    '', 'Bad credentials', 'HTTP 401', 'This requires OpenClaw 2026.9.9', 'Missing token',
    'Protected mode is not available yet', 'No native delivery for example',
    'Gateway call failed: bad token', 'Gateway token mismatch', 'Gateway not ready',
    'A different timeout', 'docker exec agent-1: exit 1370',
  ]) {
    assert.equal(isTransientCredentialError(error), false, error);
  }
});

test('selects only enabled transient failures and respects every backoff boundary', () => {
  const { selectRetryCandidates } = loadRetry();
  const row = assignment();
  const rows = [row, assignment({ enabled: false }), assignment({ pendingRemoval: true }),
    assignment({ lastError: null }), assignment({ lastError: 'Bad credentials' })];
  assert.deepEqual(Array.from(selectRetryCandidates(rows, 0, new Map())), [row]);

  const key = `${row.profileId}|${row.agentId}`;
  for (const [index, delay] of [2, 5, 10, 20, 40, 60].entries()) {
    const saved = Object.freeze({ attempts: index + 1, nextAt: delay * minute, error: 'timed out' });
    const state = new Map([[key, saved]]);
    assert.equal(selectRetryCandidates(rows, saved.nextAt - 1, state).length, 0);
    for (const now of [saved.nextAt, saved.nextAt + 1]) {
      // The row now reports a different transient error. It keeps both the delay and the cap.
      assert.deepEqual(Array.from(selectRetryCandidates(rows, now, state)), index === 5 ? [] : [row]);
    }
    assert.deepEqual(Array.from(state), [[key, saved]], 'selection leaves the input state alone');
  }
});

function retryLoop(t, rows, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  const logs = [];
  const { startCredentialRetry, stopCredentialRetry } = loadRetry(logs);
  const deps = {
    listFailedEnabledAssignments: () => rows.filter((row) => row.enabled && row.lastError != null && !row.pendingRemoval)
      .map((row) => ({ ...row })),
    listLiveForAgent: (agentId) => rows.filter((row) => row.agentId === agentId && (row.enabled || row.pendingRemoval)),
    providerOf: (profileId) => profileId,
    probeGateway: async () => 'ready',
    ...overrides,
  };
  startCredentialRetry(deps);
  t.after(stopCredentialRetry);
  return {
    logs,
    startCredentialRetry,
    stopCredentialRetry,
    async advance(minutes) {
      t.mock.timers.tick(minutes * minute);
      await new Promise(setImmediate);
    },
  };
}

test('OAuth MCP rows are skipped before probing the Gateway', async (t) => {
  let probes = 0;
  const loop = retryLoop(t, [assignment()], {
    providerOf: () => 'cloudflare',
    probeGateway: async () => { probes++; return 'ready'; },
    enableAssignment: async () => assert.fail('Unexpected retry for an OAuth assignment'),
  });
  await loop.advance(3);
  assert.equal(probes, 0);
  assert.deepEqual(loop.logs, []);
});

test('runs delayed retries to the cap, then clears the budget when delivery is healthy', async (t) => {
  const row = assignment();
  const calls = [];
  let probes = 0;
  const loop = retryLoop(t, [row], {
    probeGateway: async () => ++probes === 1 ? 'starting' : 'ready',
    enableAssignment: async (profileId, agentId, mode, opts) => {
      assert.equal(profileId, row.profileId);
      assert.equal(agentId, row.agentId);
      assert.equal(mode, row.mode);
      assert.equal(opts.onlyIfEnabled, true);
      calls.push(Date.now() / minute);
      row.lastError = calls.length % 2 ? 'timed out' : 'ECONNRESET';
      return { status: 'error', error: `${row.lastError}: private command output` };
    },
  });
  loop.startCredentialRetry(); // Starting twice must leave only one timer.
  await loop.advance(2);
  assert.equal(probes, 0);
  await loop.advance(1);
  assert.equal(probes, 1);
  assert.deepEqual(calls, [], 'a non-ready Gateway does not spend an attempt');

  for (let elapsed = 5; elapsed <= 145; elapsed += 2) await loop.advance(2);
  assert.deepEqual(calls, [5, 7, 13, 23, 43, 83]);
  assert.equal(loop.logs.filter((line) => line.includes('giving up')).length, 1);
  assert.equal(loop.logs.some((line) => line.includes('private command output')), false);
  assert.equal(loop.logs[0], '[credentials] retry 1/6 on agent-1 (profile-1): timed out');
  assert.equal(loop.logs[5], '[credentials] retry 6/6 on agent-1 (profile-1): ECONNRESET');

  row.lastError = null;
  await loop.advance(2);
  row.lastError = 'socket hang up';
  await loop.advance(2);
  assert.equal(calls.length, 7);
  assert.match(loop.logs.at(-1), /retry 1\/6/);
  loop.stopCredentialRetry();
  await loop.advance(2);
  assert.equal(calls.length, 7);
});

test('a permanent result stops retries even when delivery leaves the old error stored', async (t) => {
  const row = assignment();
  const loop = retryLoop(t, [row], {
    enableAssignment: async () => ({ status: 'error', error: 'HTTP 401 — private command output' }),
  });
  await loop.advance(3);
  await loop.advance(2);
  assert.deepEqual(loop.logs, [
    '[credentials] retry 1/6 on agent-1 (profile-1): error details hidden',
    '[credentials] giving up retry on agent-1 (profile-1)',
  ]);

  row.enabled = false;
  await loop.advance(2);
  row.enabled = true;
  await loop.advance(2);
  assert.equal(loop.logs[2], '[credentials] retry 1/6 on agent-1 (profile-1): error details hidden');
});

test('passes cannot overlap and a switch-off while probing wins', async (t) => {
  const first = assignment();
  const second = assignment({ profileId: 'profile-2', agentId: 'agent-2' });
  const rows = [first, second];
  const calls = [];
  let finishProbe;
  const probe = new Promise((resolve) => { finishProbe = resolve; });
  const loop = retryLoop(t, rows, {
    listFailedEnabledAssignments: () => { calls.push('list failed'); return rows.map((row) => ({ ...row })); },
    probeGateway: async (agentId) => {
      calls.push(agentId);
      return agentId === first.agentId ? probe : 'ready';
    },
    enableAssignment: async (profileId) => {
      calls.push(profileId);
      second.lastError = null;
      return { status: 'ok' };
    },
  });
  await loop.advance(3);
  await loop.advance(2);
  assert.deepEqual(calls, ['list failed', 'agent-1']);
  first.enabled = false;
  first.pendingRemoval = true;
  finishProbe('ready');
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['list failed', 'agent-1', 'agent-2', 'profile-2']);
  assert.deepEqual(loop.logs, ['[credentials] retry 1/6 on agent-2 (profile-2): ok']);
});

test('leaves competing failures and pending removals of the same provider for the user', async (t) => {
  const first = assignment();
  const peer = assignment({ profileId: 'profile-2' });
  const otherProvider = assignment({ profileId: 'profile-3' });
  const calls = [];
  const loop = retryLoop(t, [first, peer, otherProvider], {
    providerOf: (profileId) => profileId === otherProvider.profileId ? 'vercel' : 'github-pat',
    enableAssignment: async (profileId) => {
      calls.push(profileId);
      return { status: 'ok' };
    },
  });
  await loop.advance(3);
  assert.deepEqual(calls, ['profile-3']);
  otherProvider.lastError = null;
  peer.lastError = 'HTTP 401';
  peer.syncedAt = 1;
  await loop.advance(2);
  assert.deepEqual(calls, ['profile-3'], 'a permanent sibling error blocks');
  peer.lastError = null;
  peer.syncedAt = null;
  await loop.advance(2);
  assert.deepEqual(calls, ['profile-3'], 'an enabled sibling that was never delivered blocks');
  peer.enabled = false;
  peer.pendingRemoval = true;
  await loop.advance(2);
  assert.deepEqual(calls, ['profile-3']);
  peer.pendingRemoval = false;
  await loop.advance(2);
  assert.deepEqual(calls, ['profile-3', 'profile-1']);
  assert.equal(loop.logs.at(-1), '[credentials] retry 1/6 on agent-1 (profile-1): ok');
});

test('slow-reload messages from native.ts are transient', () => {
  const { isTransientCredentialError } = loadRetry();
  assert.equal(isTransientCredentialError(configPatchPending), true);
  assert.equal(isTransientCredentialError('The secrets reload could not be confirmed (OpenClaw is slow to reload); try again in a minute.'), true);
});

test('a sibling switch-off made while the retry waits for the lock wins (stillEligible)', async (t) => {
  const row = assignment();
  const peer = assignment({ profileId: 'profile-2', lastError: null, syncedAt: 1 });
  const delivered = [];
  const loop = retryLoop(t, [row, peer], {
    enableAssignment: async (profileId, _agent, _mode, opts) => {
      // The user switches the sibling off while this call waited for the agent lock.
      peer.enabled = false;
      peer.pendingRemoval = true;
      if (opts.stillEligible && !opts.stillEligible()) return { container: 'agent-1', status: 'ok', skipped: true };
      delivered.push(profileId);
      return { status: 'ok' };
    },
    providerOf: () => 'github-pat',
  });
  await loop.advance(3);
  assert.deepEqual(delivered, []);
  assert.deepEqual(loop.logs, [], 'a skipped retry is not an attempt and logs nothing');
});

test('one agent failing does not stop the pass for the next agent', async (t) => {
  const broken = assignment({ agentId: 'agent-1' });
  const healthy = assignment({ profileId: 'profile-2', agentId: 'agent-2' });
  const calls = [];
  const rows = [broken, healthy];
  const loop = retryLoop(t, rows, {
    listLiveForAgent: (agentId) => {
      if (agentId === 'agent-1') throw new Error('database locked');
      return rows.filter((r) => r.agentId === agentId);
    },
    enableAssignment: async (profileId) => { calls.push(profileId); return { status: 'ok' }; },
  });
  await loop.advance(3);
  assert.deepEqual(calls, ['profile-2']);
  assert.ok(loop.logs.includes('[credentials] retry check failed on agent-1'));
});

test('a parked row reopens when a different error is stored later', async (t) => {
  const row = assignment();
  let result = { status: 'error', error: 'HTTP 401 — private command output' };
  const calls = [];
  const loop = retryLoop(t, [row], {
    enableAssignment: async () => { calls.push(1); return result; },
  });
  await loop.advance(3);
  assert.equal(calls.length, 1);
  await loop.advance(10);
  assert.equal(calls.length, 1, 'parked while the stored error is unchanged');
  row.lastError = 'HTTP 403';
  await loop.advance(2);
  assert.equal(calls.length, 1, 'a different permanent error does not reopen a parked row');
  row.lastError = 'connect ECONNREFUSED 127.0.0.1';
  result = { status: 'ok' };
  await loop.advance(2);
  assert.equal(calls.length, 2);
  assert.equal(loop.logs.at(-1), '[credentials] retry 2/6 on agent-1 (profile-1): ok');
});

test('a failed post-attempt read preserves the retry cap', async (t) => {
  const row = assignment();
  const attempts = [];
  let failRead = false;
  const loop = retryLoop(t, [row], {
    listLiveForAgent: () => {
      if (failRead) {
        failRead = false;
        throw new Error('database busy during result read');
      }
      return [row];
    },
    enableAssignment: async () => {
      attempts.push(Date.now() / minute);
      failRead = true;
      return { status: 'error', error: 'docker exec exited with code 137' };
    },
  });
  await loop.advance(3);
  for (let elapsed = 5; elapsed <= 200; elapsed += 2) await loop.advance(2);
  assert.deepEqual(attempts, [3, 5, 11, 21, 41, 81]);
  assert.equal(loop.logs.filter((line) => line.includes('giving up')).length, 1);
});

test('a failed result read cannot reopen a parked row whose known error is unchanged', async (t) => {
  const row = assignment();
  let attempts = 0;
  let failRead = false;
  const loop = retryLoop(t, [row], {
    listLiveForAgent: () => {
      if (failRead) {
        failRead = false;
        throw new Error('database busy during result read');
      }
      return [row];
    },
    enableAssignment: async (_profile, _agent, _mode, opts) => {
      attempts++;
      if (attempts === 1) row.lastError = 'ECONNRESET'; // A different transient error arrived while waiting for the lock.
      assert.equal(opts.stillEligible(), true);
      failRead = true;
      return { status: 'error', error: 'HTTP 401' };
    },
  });
  await loop.advance(3);
  await loop.advance(2);
  assert.equal(attempts, 1);
  row.lastError = 'timed out';
  await loop.advance(2);
  assert.equal(attempts, 2);
});

test('SQLite candidate filtering and update-only writes use existing assignment columns', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE credential_assignments (
      profile_id TEXT, agent_id TEXT, enabled INTEGER, mode TEXT,
      synced_at INTEGER, last_error TEXT, pending_removal INTEGER,
      PRIMARY KEY (profile_id, agent_id)
    )`);
    const assignments = {};
    compile('assignments').runInNewContext({
      exports: assignments,
      require(id) {
        if (id === './db') return { openCredentialsDb: () => ({ prepare: db.prepare.bind(db), close() {} }), storedErrorsClean: () => true };
        if (id === './native') return native;
        assert.equal(id, '../command-error');
        return { storedErrorText: (error) => error };
      },
    });
    const { recordAssignment, listFailedEnabledAssignments, deleteAssignmentsForAgent, getAssignment } = assignments;
    const failed = { enabled: true, ok: false, error: 'timed out' };
    recordAssignment('healthy', 'agent', { enabled: true, ok: true });
    recordAssignment('disabled', 'agent', { ...failed, enabled: false });
    recordAssignment('pending', 'agent', { ...failed, pendingRemoval: true });
    recordAssignment('candidate', 'agent', failed);
    assert.deepEqual(Array.from(listFailedEnabledAssignments(), (row) => row.profileId), ['candidate']);
    assert.equal(recordAssignment('candidate', 'agent', { enabled: true, ok: true }, { updateOnly: true }), true);
    assert.equal(listFailedEnabledAssignments().length, 0);
    deleteAssignmentsForAgent('agent');
    assert.equal(recordAssignment('candidate', 'agent', failed, { updateOnly: true }), false);
    assert.equal(getAssignment('candidate', 'agent'), null);
  } finally { db.close(); }
});

// REG (BUG-107): the timer is an automatic delivery, so it must never force a GitHub profile.
test('REG: retry attempts never pass userRequested, so the same-token skip applies', async (t) => {
  const row = assignment({ lastError: 'timed out' });
  const seen = [];
  const loop = retryLoop(t, [row], {
    probeGateway: async () => 'ready',
    enableAssignment: async (_p, _a, _m, opts) => {
      seen.push(opts);
      row.lastError = null;
      return { status: 'ok' };
    },
  });
  loop.startCredentialRetry();
  for (let i = 0; i < 10; i++) await loop.advance(2);
  loop.stopCredentialRetry();
  assert.ok(seen.length >= 1, 'at least one attempt ran');
  for (const opts of seen) {
    assert.notEqual(opts.userRequested, true);
    assert.equal(opts.onlyIfEnabled, true);
    assert.equal(typeof opts.stillEligible, 'function');
  }
});
