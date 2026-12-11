#!/usr/bin/env node
/** Execute startup orchestration and the GitHub repair with offline boundaries. */
import assert from 'node:assert/strict';
import { register as registerLoader } from 'node:module';
import { pathToFileURL } from 'node:url';

const modules = {
  './lib/credentials/file-mode': 'export function secureDbFiles() {}',
  './lib/credentials/db': 'export const CREDENTIALS_DB_PATH = "offline";',
  './app/api/gateway/sync': `export async function syncAllAgents() {
    const s = globalThis.__credentialStartupTest;
    s.events.push('sync started');
    await s.sync;
    s.events.push('sync finished');
    if (s.failSync) throw new Error('offline sync failed');
    return { ok: true, summary: 'offline' };
  }`,
  './lib/credentials/delivery': `export async function repairCredentialTimeoutsAtStartup() {
    const s = globalThis.__credentialStartupTest;
    s.events.push('repair started');
    await s.repair;
    s.events.push('repair finished');
  }`,
  './lib/credentials/retry': `export function startCredentialRetry() {
    globalThis.__credentialStartupTest.retryStarted = true;
  }`,
  './lib/price-schedule-sync': 'export function startPriceScheduleSync() {}',
  './lib/agent-update': 'export async function recoverInterruptedUpdates() { return 0; } export async function resolveFailedUpdatesAtStartup() {}',
  './lib/backup-cron-evidence': 'export function readPreUpdateCronEvidence() {}',
  './lib/agent-update-cron-account': 'export function startCronAccountModelRecovery() {}',
  './lib/agent-recreate': 'export async function recoverInterruptedRecreates() { return 0; }',
  './lib/agent-restore': 'export async function recoverInterruptedRestores() { return 0; }',
  './lib/agent-edit': 'export async function recoverInterruptedEdits() { return 0; }',
  './lib/cold-backup': 'export async function reconcileColdBackups() {}',
  './lib/backups-migration-host': 'export function startBackupsMigration() {}',
  './lib/agent-images': 'export async function repairUntaggedAgentImages() { return []; }',
  './lib/agent-token': 'export async function repairAllTokenFileModes() { return 0; }',
  './lib/agent-token-lock': 'export async function withTokenLock() { return []; }',
  './lib/agent-busy': 'export async function agentBusyReason() { return null; }',
  './lib/rev4a-paths': 'export const AGENTS_TOKEN_FILE = "/virtual/token";', // secret-ok
  './lib/claude-lean-tools': 'export async function repairLeanClaudeToolsAtStartup() {}',
  './lib/agent-jobs-maintenance': 'export function pruneLifecycleRows() { return []; }',
};
const deliveryModules = {
  '@/lib/docker-exec': `
    export async function dockerExec(_container, argv) {
      if (argv[1] === '--version') return 'OpenClaw 2026.12.3';
      return argv[0] === 'cat' ? '{}' : '';
    }
    export async function dockerExecWithInput(_container, _argv, input) {
      const state = globalThis.__githubStartupTest;
      const { method } = JSON.parse(input);
      if (method) state.rpcMethods.push(method);
      if (method === 'secrets.store.set' && state.failure) throw new Error(state.failure);
      return '';
    }
    export async function mapWithConcurrency() { throw new Error('Unexpected batch exec'); }
  `,
  '@/lib/agent-busy': `
    export function currentBusyReason() { return globalThis.__githubStartupTest.busy; }
    export async function agentBusyReason() { return currentBusyReason(); }
  `,
  '@/lib/subscriptions': `export async function listAgentContainers() {
    return [{ container: 'agent-test', agentId: 'test', running: true }];
  }`,
  '@/lib/agent-readiness': `export async function waitForGatewayReady() {
    const state = globalThis.__githubStartupTest;
    if (state.switchedOff) state.row.enabled = false;
    if (state.newConflict) state.ambiguous = true;
    return true;
  }`,
  '@/lib/rev4a-skills': 'export async function ensureRev4aSkill() {}',
  '../backup-helper': 'export const LABEL_AGENT = "offline";',
  '../docker-socket-path': `export async function dockerRequestJson() {
    const state = globalThis.__githubStartupTest;
    if (state.unavailable) throw new Error('Ownership could not be verified');
    return [];
  }`,
  './detect': 'export async function listAgentContainers() { return []; }',
  './mongodb': 'export async function enableMongodb() { throw new Error("Unexpected MongoDB enable"); }',
  './providers': 'export function getProvider() {}',
  './vault': `
    export function getProfile() { return { providerId: 'github-pat' }; }
    export function getSecret() { return { token: 'offline-credential-fixture' }; }
    export function markSynced() {}
    export function markDesynced() {}
  `,
  './assignments': `
    const state = () => globalThis.__githubStartupTest;
    export function getAssignment() { return state().row; }
    export function listAllAssignments() {
      const { row, ambiguous, pendingSibling } = state();
      if (ambiguous) return [row, { ...row, profileId: 'other-github' }];
      if (pendingSibling) return [row, { ...row, profileId: 'other-github', enabled: false, pendingRemoval: true }];
      return [row];
    }
    export function recordAssignment(_profile, _agent, write, opts) {
      if (!opts.updateOnly) throw new Error('Expected an update-only repair');
      Object.assign(state().row, { enabled: write.enabled, lastError: write.ok ? null : write.error });
      return true;
    }
    export function listLiveForAgent() { return listAllAssignments(); }
    export function removalRecordState() {}
    export function setAssignmentError() {}
    export function supersedeSiblings() {}
  `,
};
const lockUrl = new URL('../lib/agent-config-lock.ts', import.meta.url).href;
registerLoader('data:text/javascript,' + encodeURIComponent(`
  import { existsSync } from 'node:fs';
  const modules = ${JSON.stringify(modules)};
  const deliveryModules = ${JSON.stringify(deliveryModules)};
  export async function resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/instrumentation.ts') && modules[specifier]) {
      return { url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/credentials/delivery.ts')) {
      if (specifier === '@/lib/agent-config-lock') return next(${JSON.stringify(lockUrl)}, context);
      if (deliveryModules[specifier]) {
        return { url: 'data:text/javascript,' + encodeURIComponent(deliveryModules[specifier]), shortCircuit: true };
      }
    }
    if (specifier.startsWith('.') && context.parentURL?.includes('/lib/credentials/')) {
      const tsFile = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(tsFile)) return next(tsFile.href, context);
    }
    return next(specifier, context);
  }
`), pathToFileURL(import.meta.dirname + '/'));
const { register } = await import('../instrumentation.ts');
const previousRuntime = process.env.NEXT_RUNTIME;
const tick = () => new Promise((resolve) => setImmediate(resolve));
try {
  process.env.NEXT_RUNTIME = 'nodejs';
  const until = async (ok, ms = 10_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };
  for (const failSync of [false, true]) {
    let finishSync;
    let finishRepair;
    const state = globalThis.__credentialStartupTest = {
      events: [], failSync,
      sync: new Promise((resolve) => { finishSync = resolve; }),
      repair: new Promise((resolve) => { finishRepair = resolve; }),
    };
    let returned = false;
    const startup = register().then(() => { returned = true; });
    await until(() => state.events.includes('sync started')); // dynamic imports: wall clock, not turns
    let timer;
    try {
      await Promise.race([startup, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Startup blocked on fleet sync')), 2000);
      })]);
      assert.equal(returned, true);
      assert.deepEqual(state.events, ['sync started'], 'repair cannot precede startup sync');
      assert.equal(state.retryStarted, undefined, 'the timer cannot start before startup sync');
      finishSync();
      await until(() => state.events.includes('repair started') && state.retryStarted); // dynamic imports: wall clock, not turns
      assert.deepEqual(state.events, ['sync started', 'sync finished', 'repair started']);
      assert.equal(state.retryStarted, true);
      console.log(JSON.stringify({ failSync, startupReturned: returned, repairStillPending: true, events: state.events }));
    } finally {
      clearTimeout(timer);
      finishRepair();
      await tick();
    }
  }
  process.env.NEXT_RUNTIME = 'edge';
  globalThis.__credentialStartupTest = { events: [] };
  await register();
  assert.deepEqual(globalThis.__credentialStartupTest.events, []);
  console.log('3 passed: background repair after sync success/failure; no repair outside Node runtime');
} finally {
  if (previousRuntime === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = previousRuntime;
  delete globalThis.__credentialStartupTest;
}

const { selectCredentialStartupRepairs, repairCredentialTimeoutsAtStartup } = await import('../lib/credentials/delivery.ts');
const legacyError = 'docker exec agent-test: failed — command output hidden';
const killed = 'docker exec timed out or was killed (exit 137) after 90000ms';
const github = { profileId: 'github', agentId: 'agent-test', mode: 'env', enabled: true, lastError: legacyError };
const selected = selectCredentialStartupRepairs([
  github,
  { ...github, profileId: 'github-off', enabled: false },
  { ...github, profileId: 'vercel' },
], (id) => id === 'vercel' ? 'vercel' : 'github-pat');
assert.deepEqual(selected.get('agent-test'), { timedOut: [github], pendingRemovals: [], mismatchedEnables: [] });
console.log('ok   startup selects the hidden-command failure only for enabled GitHub credentials');

const { log, warn } = console;
const lines = [];
console.log = console.warn = (...parts) => lines.push(parts.join(' '));
try {
  for (const flags of [
    {}, { failure: 'RPC refused' }, { failure: killed }, { busy: 'Backup running' }, { unavailable: true },
    { switchedOff: true }, { ambiguous: true }, { newConflict: true }, { pendingSibling: true },
  ]) {
    lines.length = 0;
    const state = globalThis.__githubStartupTest = { row: { ...github }, rpcMethods: [], ...flags };
    await repairCredentialTimeoutsAtStartup();
    assert.equal(state.row.enabled, !flags.switchedOff);
    assert.ok(lines.every((line) => !line.includes('offline-credential-fixture')));
    if (flags.busy || flags.unavailable || flags.switchedOff || state.ambiguous || flags.pendingSibling) {
      assert.deepEqual(state.rpcMethods, []);
      assert.equal(state.row.lastError, legacyError);
      if (flags.ambiguous) assert.match(lines.join('\n'), /two credentials of the same service/);
      else if (flags.newConflict || flags.pendingSibling) assert.match(lines.join('\n'), /another credential of the same service needs attention/);
      else if (flags.switchedOff) assert.deepEqual(lines, []);
      else assert.match(lines.join('\n'), /agent is busy, unavailable, or ownership could not be verified/);
      continue;
    }
    assert.deepEqual(state.rpcMethods, flags.failure ? ['secrets.store.set'] : ['secrets.store.set', 'tools.github.configure']);
    const reported = flags.failure === killed ? killed : legacyError;
    assert.equal(state.row.lastError, flags.failure ? `GitHub credential re-apply failed. ${reported}` : null);
    assert.match(lines.join('\n'), flags.failure ? /re-apply after a timeout failed/ : /re-applied after a timeout/);
    const calls = state.rpcMethods.length;
    await repairCredentialTimeoutsAtStartup();
    assert.equal(state.rpcMethods.length, calls, 'a completed repair is attempted once');
  }
} finally {
  Object.assign(console, { log, warn });
  delete globalThis.__githubStartupTest;
}
console.log('ok   startup repairs a legacy GitHub error once and skips busy, unverified, switched-off, ambiguous, or pending sibling cases');
