#!/usr/bin/env node
/**
 * Tests of `PUT /api/gateway/agent` around subscription model references: the ChatGPT mark is
 * unchanged, the Claude mark is accepted and stored as a bare `anthropic/<id>`, bad ids are
 * refused, a Claude mark on an agent without a Claude plan answers 409, and a stored bare
 * `anthropic/<id>` fallback keeps no `rev4a/` prefix. Also tests first-model setup under
 * the real config lock, including configs without defaults.
 *
 * The route runs for real with its Next.js, Docker and subscription dependencies stubbed.
 * Run: node scripts/test-gateway-agent-subscription.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { format } from 'node:util';
import { promisify } from 'node:util';
import { atomicWriteArgv, CONTAINER_NAME_RE } from '../lib/container-file-write.ts';

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`ok   ${name}`); }

const routeFile = 'app/api/gateway/agent/route.ts';

/** The same error class shape lib/subscriptions.ts exports, shared by the route and the fixtures. */
class SubscriptionError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function loadModule(file, dependencies, routeConsole = console) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    console: routeConsole,
    Buffer,
    JSON,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext('(function(require,module,exports){' + code + '\n})', sandbox)(
    (name) => {
      if (name === '@/lib/agent-read-cache' && !(name in dependencies)) return { invalidate() {}, invalidatePrefix() {}, invalidateAgentReadKind() {}, invalidateAgentReads() {}, cachedAgentRead: (_key, _ttl, load) => load() };
      if (!(name in dependencies)) throw new Error('Unexpected dependency: ' + name);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
}

const configLock = loadModule('lib/agent-config-lock.ts', {});
const modelSetup = loadModule('lib/agent-model-setup.ts', {});
const modelVerify = loadModule('lib/gateway-agent-verify.ts', {});
const redactor = loadModule('lib/redact-secret.ts', { './update-state.js': {} });

function loadRoute(deps = {}, routeConsole) {
  return loadModule(routeFile, {
    'next/server': {
      NextRequest: class {},
      NextResponse: class NextResponse {
        constructor(body, init) { this.body = body; this.status = init?.status ?? 200; }
        static json(body, init) { return new NextResponse(body, init); }
      },
    },
    '@/lib/agent-busy': { agentBusyReason: async () => null, currentBusyReason: () => null },
    // Docker answers with the canonical name (leading slash) and the AGENT_ID label, tab-separated.
    '@/lib/docker-cli': { dockerRead: async (args) => `/${args[args.length - 1]}\t\n` },
    '@/lib/docker-exec': { dockerExec: async () => '' },
    '@/lib/container-file-write': { CONTAINER_NAME_RE, writeContainerFileAtomicAsync: () => assert.fail('Unexpected file write') },
    '@/lib/agent-config-lock': configLock,
    '@/lib/rev4a-auth': { requireAuthJWT: async () => null },
    '@/lib/subscriptions': {
      readFastStatus: async () => ({ status: 'ok', state: { profiles: [{ id: 'openai:fixture' }] } }),
      statusReadFailedMessage: (reason) => `Could not read this agent's subscription status: ${reason}`,
      SubscriptionError,
      UNSUPPORTED_AGENT_MESSAGE: 'This agent is not on a supported OpenClaw version (2026.9.x). Update it first.',
    },
    '@/lib/subscription-claude': {
      readClaudeAgent: async () => ({ claude: { state: 'connected' } }),
    },
    '@/lib/agent-model-setup': modelSetup,
    '@/lib/gateway-agent-verify': modelVerify,
    '@/lib/redact-secret': redactor,
    ...deps,
  }, routeConsole);
}

const config = () => ({
  agents: {
    list: [{ id: 'main', model: { primary: 'rev4a/deepseek-flash', fallbacks: ['anthropic/claude-haiku-5-5'] } }],
    defaults: { model: { primary: 'rev4a/deepseek-flash', fallbacks: ['anthropic/claude-haiku-5-5'] } },
  },
});

/** The route with a real in-memory openclaw.json; every read and write is visible. */
function harness({
  claudeState = 'connected', claudeError = null, claudeThrows = false, claudeFailure = null,
  profiles = [{ id: 'openai:fixture' }], agentId = 'agent_fixture', initialConfig = config(),
  initialRaw, verifyRaw, writeError, claimedDuringRead = null, inspectError = null,
} = {}) {
  let stored = initialConfig;
  const calls = { openai: 0, claude: 0, writes: 0 };
  const logs = [];
  let busy = null;
  // Docker resolves a name or an id to the one canonical name, agent_fixture.
  const dockerRead = async (args) => {
    assert.equal(args[0], 'inspect');
    if (inspectError) throw inspectError;
    return `/agent_fixture\t${agentId}\n`;
  };
  const dockerExec = async (container, args, options) => {
    assert.equal(container, 'agent_fixture');
    assert.deepEqual(Array.from(args), ['cat', '/root/.openclaw/openclaw.json']);
    assert.equal(options.rejectOnHostTimeout, true, 'a cut-off read is never parsed or verified');
    busy = claimedDuringRead;
    return (calls.writes ? verifyRaw : initialRaw) ?? JSON.stringify(stored);
  };
  const writer = loadModule('lib/container-file-write.ts', {
    util: { promisify },
    child_process: { execFile: Object.assign(() => {}, { [promisify.custom](command, args, options) {
      assert.equal(command, 'docker');
      assert.equal(options.timeout, 15000);
      const { promise, resolve, reject } = Promise.withResolvers();
      const child = { exitCode: 0, signalCode: null, killed: false, stdin: { on() {}, end(input) {
        assert.deepEqual(Array.from(args), [
          'exec', '-i', 'agent_fixture',
          ...atomicWriteArgv('/root/.openclaw/openclaw.json', Buffer.byteLength(input, 'utf8')),
        ]);
        calls.writes++;
        if (writeError) { reject(writeError); return; }
        stored = JSON.parse(input);
        resolve({ stdout: '', stderr: '' });
      } } };
      return Object.assign(promise, { child });
    } }) },
  });
  const route = loadRoute({
    '@/lib/docker-cli': { dockerRead },
    '@/lib/docker-exec': { dockerExec },
    '@/lib/agent-busy': { agentBusyReason: async () => busy, currentBusyReason: (id, options) => {
      assert.equal(id, agentId);
      assert.equal(options?.includePreparing, true, 'the same claims as the first check');
      return busy;
    } },
    '@/lib/container-file-write': writer,
    '@/lib/subscriptions': {
      readFastStatus: async () => {
        calls.openai++;
        return { status: 'ok', state: { profiles } };
      },
      statusReadFailedMessage: (reason) => `Could not read this agent's subscription status: ${reason}`,
      SubscriptionError,
      UNSUPPORTED_AGENT_MESSAGE: 'This agent is not on a supported OpenClaw version (2026.9.x). Update it first.',
    },
    '@/lib/subscription-claude': {
      readClaudeAgent: async () => {
        calls.claude++;
        if (claudeFailure) throw claudeFailure;
        if (claudeThrows) throw new Error('agent unreadable');
        return { claude: { state: claudeState }, error: claudeError };
      },
    },
  }, {
    warn: (...args) => logs.push(format(...args)),
    error: (...args) => logs.push(format(...args)),
  });
  return { route, calls, logs, stored: () => stored };
}

const put = (route, body) => route.PUT({ json: async () => body });
const modelOf = (configValue) => configValue.agents.defaults.model;
const mainModelOf = (configValue) => configValue.agents.list.find((a) => a.id === 'main').model;

await test('anthropic mark: accepted and stored as the bare anthropic/<id>', async () => {
  const h = harness();
  const res = await put(h.route, {
    containerName: 'agent_fixture',
    model: 'subscription:anthropic/claude-haiku-5-5',
    fallbacks: ['rev4a/deepseek-v4-pro'],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.verify.ok, true);
  assert.equal(modelOf(h.stored()).primary, 'anthropic/claude-haiku-5-5');
  assert.deepEqual(modelOf(h.stored()).fallbacks, ['rev4a/deepseek-v4-pro']);
  assert.equal(mainModelOf(h.stored()).primary, 'anthropic/claude-haiku-5-5');
  assert.equal(h.calls.claude, 1, 'the Claude state is read once');
  assert.equal(h.calls.openai, 0, 'the ChatGPT status is not read for a Claude mark');
});

const fixtureCredential = 'sk-live-FAKECRED-123'; // secret-ok: synthetic fixture
const malformedConfig = `{"apiKey": "${fixtureCredential}",`;
const modelRequest = { containerName: 'agent_fixture', model: 'rev4a/deepseek-flash' };

await test('invalid initial config returns a fixed 500 and a log without file content', async () => {
  const h = harness({ initialRaw: malformedConfig });
  const res = await put(h.route, modelRequest);
  assert.equal(res.status, 500);
  assert.equal(JSON.stringify(res.body), JSON.stringify({ status: 'error', error: 'Failed to parse config from container' }));
  assert.equal(Object.hasOwn(res.body, 'detail'), false);
  assert.ok(!JSON.stringify(res.body).includes(fixtureCredential));
  assert.deepEqual(h.logs, ['[gateway:agent] openclaw.json of agent_fixture is not valid JSON']);
  assert.equal(h.calls.writes, 0);
});

await test('a write failure returns a fixed 500 and logs only the error kind and exit code', async () => {
  const writeError = Object.assign(new Error(malformedConfig), { code: 2, stderr: malformedConfig });
  const h = harness({ writeError });
  const res = await put(h.route, modelRequest);
  assert.equal(res.status, 500);
  assert.equal(JSON.stringify(res.body), JSON.stringify({ status: 'error', error: 'Could not set the model.' }));
  assert.deepEqual(h.logs, ['[gateway:agent] PUT failed: Error (exit 2)']);
  assert.equal(h.calls.writes, 1);
});

await test('a long operation that claims the agent during the read stops the write', async () => {
  const h = harness({ claimedDuringRead: 'A recreate of this agent is running' });
  const res = await put(h.route, modelRequest);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'A recreate of this agent is running');
  assert.equal(h.calls.writes, 0);
});

await test('container names that Docker could read as an option are refused', async () => {
  for (const containerName of ['--help', '.x', 'a b', ['agent_fixture']]) {
    const h = harness();
    assert.equal((await put(h.route, { ...modelRequest, containerName })).status, 400);
    assert.equal(h.calls.writes, 0);
  }
});

await test('an unrelated primary, a different main primary or an invalid read-back preserves HTTP 200 with verify false', async () => {
  const wrongMain = config();
  mainModelOf(wrongMain).primary = 'rev4a/other';
  for (const verifyRaw of ['{"other":{"primary":"rev4a/deepseek-flash"}}', JSON.stringify(wrongMain), malformedConfig, '']) {
    const h = harness({ verifyRaw });
    const res = await put(h.route, modelRequest);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.verify.ok, false);
    assert.equal(res.body.verify.bytes, verifyRaw.length);
    assert.ok(!JSON.stringify(res.body).includes(fixtureCredential));
  }
});

await test('anthropic mark: refused with 409 when the agent is not connected to Claude', async () => {
  for (const claudeState of ['not-installed', 'signed-out', 'route-off', 'needs-reconnect']) {
    const h = harness({ claudeState });
    const res = await put(h.route, { containerName: 'agent_fixture', model: 'subscription:anthropic/claude-haiku-5-5' });
    assert.equal(res.status, 409, claudeState);
    assert.equal(res.body.error, 'This agent is not connected to a Claude subscription.');
    assert.equal(h.calls.writes, 0, claudeState);
  }
});

await test('anthropic mark: a generic Claude read failure stays 409 "not connected" (unknown agent)', async () => {
  const h = harness({ claudeThrows: true });
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'subscription:anthropic/claude-haiku-5-5' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'This agent is not connected to a Claude subscription.');
  assert.equal(h.calls.writes, 0);
});

await test('anthropic mark: a SubscriptionError 503 read failure answers 503 with its message, like ChatGPT', async () => {
  const message = "Could not read this agent's subscription status: the read was cut off (timed out)";
  const h = harness({ claudeFailure: new SubscriptionError(503, message) });
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'subscription:anthropic/claude-haiku-5-5' });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, message);
  assert.equal(h.calls.writes, 0);
});

await test('anthropic mark: a row carrying an error is refused (409 unsupported line, 503 for any other error)', async () => {
  const unsupported = 'This agent is not on a supported OpenClaw version (2026.9.x). Update it first.';
  const h = harness({ claudeState: 'not-installed', claudeError: unsupported });
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'subscription:anthropic/claude-haiku-5-5' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, unsupported);
  assert.equal(h.calls.writes, 0);

  for (const claudeState of ['connected', 'route-off']) {
    const failed = harness({ claudeState, claudeError: 'Could not read the agent configuration.' });
    const denied = await put(failed.route, { containerName: 'agent_fixture', model: 'subscription:anthropic/claude-haiku-5-5' });
    assert.equal(denied.status, 503, claudeState);
    assert.equal(denied.body.error, 'Could not read the agent configuration.');
    assert.equal(failed.calls.writes, 0);
  }
});

await test('bad ids: leading dots, path traversal, spaces, slashes and an empty id are refused before any read', async () => {
  for (const model of [
    'subscription:anthropic/..',
    'subscription:anthropic/.',
    'subscription:anthropic/.x',
    'subscription:anthropic/../x',
    'subscription:anthropic/bad id',
    'subscription:anthropic/',
    'subscription:anthropic/a/b',
    'subscription:anthropic',
    'subscription:openai/..',
    'subscription:openai/.',
    'subscription:openai/.x',
    'subscription:openai/../x',
    'subscription:openai/',
  ]) {
    const h = harness();
    const res = await put(h.route, { containerName: 'agent_fixture', model });
    assert.equal(res.status, 400, model);
    assert.equal(res.body.error, 'Invalid subscription model reference', model);
    assert.deepEqual(h.calls, { openai: 0, claude: 0, writes: 0 }, model);
  }
});

await test('good ids: a leading letter or digit, then letters, digits, dots, underscores and hyphens are accepted', async () => {
  for (const model of ['subscription:anthropic/claude-haiku-5-5', 'subscription:openai/gpt-6.1-sol']) {
    const h = harness();
    const res = await put(h.route, { containerName: 'agent_fixture', model });
    assert.equal(res.status, 200, model);
    assert.equal(modelOf(h.stored()).primary, model.slice('subscription:'.length), model);
  }
});

await test('bad ids: a marked fallback is refused too, not only the primary', async () => {
  const h = harness();
  const res = await put(h.route, {
    containerName: 'agent_fixture',
    model: 'rev4a/deepseek-flash',
    fallbacks: ['subscription:anthropic/../x'],
  });
  assert.equal(res.status, 400);
  assert.equal(h.calls.writes, 0);
});

await test('ChatGPT mark: unchanged, stored bare and checked against the ChatGPT sign-in', async () => {
  const h = harness();
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'subscription:openai/gpt-5.6-sol' });
  assert.equal(res.status, 200);
  assert.equal(modelOf(h.stored()).primary, 'openai/gpt-5.6-sol');
  assert.equal(h.calls.openai, 1);
  assert.equal(h.calls.claude, 0);

  const none = harness({ profiles: [] });
  const denied = await put(none.route, { containerName: 'agent_fixture', model: 'subscription:openai/gpt-5.6-sol' });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error, 'This agent is not connected to a ChatGPT subscription.');
  assert.equal(none.calls.writes, 0);
});

await test('stored bare anthropic/<id> refs keep no rev4a/ prefix when fallbacks are omitted', async () => {
  const h = harness();
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'rev4a/deepseek-flash' });
  assert.equal(res.status, 200);
  assert.deepEqual(modelOf(h.stored()).fallbacks, ['anthropic/claude-haiku-5-5']);
  assert.deepEqual(mainModelOf(h.stored()).fallbacks, ['anthropic/claude-haiku-5-5']);
});

await test('stored bare openai/<id> refs still keep no rev4a/ prefix', async () => {
  const h = harness();
  h.stored().agents.defaults.model.fallbacks = ['openai/gpt-5.6-sol'];
  h.stored().agents.list[0].model.fallbacks = ['openai/gpt-5.6-sol'];
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'rev4a/deepseek-flash' });
  assert.equal(res.status, 200);
  assert.deepEqual(modelOf(h.stored()).fallbacks, ['openai/gpt-5.6-sol']);
});

await test('an unmarked anthropic/… id is still a Rev4a catalogue model and gains rev4a/', async () => {
  const h = harness();
  const res = await put(h.route, { containerName: 'agent_fixture', model: 'anthropic/claude-haiku-5-5' });
  assert.equal(res.status, 200);
  assert.equal(modelOf(h.stored()).primary, 'rev4a/anthropic/claude-haiku-5-5');
});

const setup = {
  containerName: 'agent_fixture',
  model: 'subscription:openai/gpt-6-astra',
  fallbacks: [],
  onlyIfUnset: true,
};

await test('guarded setup loses to a queued manual save and preserves its primary and fallbacks', async () => {
  const h = harness({ initialConfig: { agents: { defaults: {} } } });
  const manual = { primary: 'rev4a/deepseek/selected-by-user', fallbacks: ['rev4a/deepseek/another'] };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const lock = configLock.withAgentConfigLock(setup.containerName, () => held);
  const manualSave = put(h.route, { containerName: setup.containerName, model: manual.primary, fallbacks: manual.fallbacks });
  const automaticSave = put(h.route, setup);
  release();
  await lock;
  assert.equal((await manualSave).status, 200);
  const result = await automaticSave;
  assert.equal(result.status, 409);
  assert.deepEqual({ ...result.body }, {
    status: 'error',
    code: 'model-already-set',
    error: 'This agent already has a model.',
  });
  assert.equal(h.calls.writes, 1);
  assert.deepEqual(modelOf(h.stored()), manual);
  console.log('     ' + JSON.stringify({ httpStatus: result.status, ...result.body, writes: h.calls.writes, model: modelOf(h.stored()) }));
});

for (const [location, agents] of [
  ['defaults only', { defaults: { model: 'legacy/model' } }],
  ['list main only', { list: [{ id: 'main', model: { primary: 'list/model' } }] }],
  ['entries.main only', { entries: { main: { model: 'entries/model' } } }],
]) {
  await test(`guarded setup preserves an existing primary in ${location}`, async () => {
    const initialConfig = { agents };
    const h = harness({ initialConfig });
    const result = await put(h.route, setup);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'model-already-set');
    assert.equal(h.calls.writes, 0);
    assert.deepEqual(h.stored(), initialConfig);
  });
}

await test('guarded setup reports an existing primary even if the subscription signed out', async () => {
  const h = harness({ profiles: [] });
  const result = await put(h.route, setup);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'model-already-set');
  assert.equal(h.calls.writes, 0);
});

await test('guarded setup writes when there is no effective primary and creates missing defaults or agents', async () => {
  for (const initialConfig of [
    { agents: { defaults: { model: { primary: '' } } } },
    { agents: { list: [{ id: 'other', model: 'other/model' }, { id: 'main' }] } },
    { agents: { defaults: {}, entries: { main: { model: {} } } } },
    {},
  ]) {
    const h = harness({ initialConfig });
    const result = await put(h.route, setup);
    assert.equal(result.status, 200);
    assert.equal(result.body.verify.ok, true);
    assert.equal(h.calls.writes, 1);
    assert.deepEqual(modelOf(h.stored()), { primary: 'openai/gpt-6-astra', fallbacks: [] });
    if (initialConfig.agents?.list) assert.deepEqual(mainModelOf(h.stored()), modelOf(h.stored()));
    console.log('     ' + JSON.stringify({ status: result.status, verify: result.body.verify, writes: h.calls.writes, model: modelOf(h.stored()) }));
  }
});

await test('a normal PUT can still replace an existing primary', async () => {
  const h = harness();
  const { containerName, model, fallbacks } = setup;
  const result = await put(h.route, { containerName, model, fallbacks });
  assert.equal(result.status, 200);
  assert.equal(h.calls.writes, 1);
  assert.deepEqual(modelOf(h.stored()), { primary: 'openai/gpt-6-astra', fallbacks: [] });
});

await test('guarded setup keeps fallbacks already stored on the agent (defaults and main entry)', async () => {
  const h = harness({ initialConfig: { agents: {
    defaults: { model: { fallbacks: ['rev4a/keep-default'] } },
    list: [{ id: 'main', model: { fallbacks: ['rev4a/keep-main'] } }],
  } } });
  const res = await put(h.route, { ...setup, fallbacks: [] });
  assert.equal(res.status, 200);
  const stored = h.stored();
  assert.deepEqual(stored.agents.defaults.model, { primary: 'openai/gpt-6-astra', fallbacks: ['rev4a/keep-default'] });
  assert.deepEqual(stored.agents.list[0].model, { primary: 'openai/gpt-6-astra', fallbacks: ['rev4a/keep-main'] });
});

await test('a save by container id and a guarded save by name share one config lock', async () => {
  const h = harness({ initialConfig: { agents: { defaults: {} } } });
  const manual = { primary: 'rev4a/deepseek/selected-by-user', fallbacks: ['rev4a/deepseek/another'] };
  const byId = put(h.route, { containerName: '3f9c2a1b7d4e', model: manual.primary, fallbacks: manual.fallbacks });
  const byName = put(h.route, setup);
  assert.equal((await byId).status, 200);
  const guarded = await byName;
  assert.equal(guarded.status, 409, 'the guarded save sees the manual primary');
  assert.equal(guarded.body.code, 'model-already-set');
  assert.equal(h.calls.writes, 1);
  assert.deepEqual(modelOf(h.stored()), manual);
  assert.equal((await byId).body.agent, 'agent_fixture', 'the answer names the canonical container');
});

await test('Docker not answering the inspect: 503 and nothing is read or written', async () => {
  const h = harness({ inspectError: Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }) });
  const res = await put(h.route, modelRequest);
  assert.equal(res.status, 503);
  assert.match(res.body.error, /nothing was changed/);
  assert.equal(h.calls.writes, 0);
});

await test('a missing container: 404 before any read', async () => {
  const h = harness({ inspectError: Object.assign(new Error('exit 1'), { code: 1, stderr: 'Error: No such object: agent_fixture\n' }) });
  const res = await put(h.route, modelRequest);
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'Container not found');
  assert.equal(h.calls.writes, 0);
});

console.log(`\n${passed} passed`);
