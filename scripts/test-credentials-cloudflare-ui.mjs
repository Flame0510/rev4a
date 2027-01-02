#!/usr/bin/env node
/** Run the Credentials page (busy agents included) and Cloudflare controls with deferred fetches and a fake clock. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const profileId = 'cloudflare-profile';
const agentId = 'agent_cloudflare';
const authorizeUrl = 'https://mcp.cloudflare.com/authorize?state=fixture';
const attempt = '0123456789abcdef';
const base = '/api/credentials';
const fleetDetect = `${base}/detect?logins=0`;
const agentDetect = (agent) => `${base}/detect?agent=${encodeURIComponent(agent)}&logins=0`;
const row = { container: agentId, agentId };
const notConnected = { state: 'not-connected', summary: 'Not connected', scopes: [], pending: false };
const connected = { state: 'connected', summary: 'Read only', scopes: ['dns.read'], pending: false, connectedAt: 10 };
const removedNotice = 'Rev4a removed its access to Cloudflare. Cloudflare still lists "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications; revoke it there if no other tool of yours uses Cloudflare\'s MCP server.';
const revokeWarning = 'Rev4a could not reach Cloudflare to revoke its access. Revoke "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications in Cloudflare.';
const profile = { id: profileId, providerId: 'cloudflare', label: 'Cloudflare', oauth: notConnected };
const provider = { id: 'cloudflare', label: 'Cloudflare', category: 'cloud', authType: 'oauth-mcp', fields: [] };
const detected = { agents: [{ ...row, credentials: [{ providerId: 'cloudflare', present: false, profileId: null, profileIds: [] }] }] };

function harness(fetch, file = 'app/credentials/PageClient.tsx', exportName = 'default') {
  const slots = [];
  const timers = new Map();
  const effects = [];
  let cursor = 0;
  let timerId = 0;
  let now = 0;
  const toasts = [];
  const input = { value: 'fixture' };
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', hidden: false });
  const nextSlot = (initial) => slots[cursor++] ?? (slots[cursor - 1] = initial());
  const memo = (callback, deps, schedule) => {
    const slot = nextSlot(() => ({}));
    if (!slot.deps || deps.some((dep, i) => !Object.is(dep, slot.deps[i]))) {
      slot.deps = deps;
      slot.callback = callback;
      if (schedule) effects.push(() => {
        slot.cleanup?.();
        slot.cleanup = callback();
      });
    }
    return slot.callback;
  };
  const hooks = {
    useState(initial) {
      const state = nextSlot(() => ({ value: initial }));
      return [state.value, (value) => { state.value = typeof value === 'function' ? value(state.value) : value; }];
    },
    useRef(initial) { return nextSlot(() => ({ current: initial })); },
    useEffect(callback, deps) { memo(callback, deps, true); },
    useCallback: memo,
  };
  const jsx = (type, props) => ({ type, props });
  const cache = {
    react: hooks,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    '@/app/components/ui': new Proxy({ showToast: (...args) => toasts.push(args) }, { get: (target, name) => target[name] ?? name }),
    '@/app/components/Skeleton': new Proxy({}, { get: (_, name) => name }),
    '@/lib/credentials/native': {},
  };
  const paths = {
    './GithubTokenNotice': 'app/credentials/GithubTokenNotice.tsx',
    './CloudflareProfileControls': 'app/credentials/CloudflareProfileControls.tsx',
    '@/lib/credentials/cloudflare-profile': 'lib/credentials/cloudflare-profile.ts',
    '@/lib/hooks/useVisiblePolling': 'lib/hooks/useVisiblePolling.ts',
  };
  function load(file) {
    let source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    if (file === 'app/credentials/PageClient.tsx' && exportName === 'AddEditModal') source += '\nexport { AddEditModal };';
    const compiled = ts.transpileModule(source, {
      fileName: file, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const exports = {};
    runInNewContext(compiled, {
      exports, require: (name) => cache[name] ?? (cache[name] = load(paths[name])),
      fetch, AbortController, URL, window, document, Date: class extends Date { static now() { return now; } },
      setTimeout: (callback, delay) => {
        timers.set(++timerId, { callback, at: now + delay });
        return timerId;
      },
      clearTimeout: (id) => timers.delete(id),
    });
    return exports;
  }
  const Page = load(file)[exportName];
  return {
    input, toasts,
    focus() { window.dispatchEvent(new Event('focus')); },
    visible(value) {
      document.visibilityState = value ? 'visible' : 'hidden';
      document.hidden = !value;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    render(props) {
      cursor = 0;
      const page = Page(props);
      const field = find(page, 'Input', undefined, (props) => props.label === 'Cloudflare callback address');
      if (field) field.ref.current = input;
      for (const effect of effects.splice(0)) effect();
      return page;
    },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (!timer || timer.at > end) break;
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
      now = end;
    },
    unmount() { for (const slot of slots) slot.cleanup?.(); },
  };
}

function find(node, type, label, filter = () => true) {
  if (Array.isArray(node)) return node.map((child) => find(child, type, label, filter)).find(Boolean);
  if (node?.props && (type === undefined || node.type === type) && (label === undefined || node.props.children === label) && filter(node.props)) return node.props;
  return node?.props && find(node.props.children, type, label, filter);
}

const response = (data, ok = true) => Promise.resolve({ ok, json: async () => data });
const flush = () => new Promise((resolve) => setImmediate(resolve));
const details = `${base}/${profileId}`;
const endpoint = (action) => `${details}/cloudflare/${action}`;

function fixture(work, initial = notConnected) {
  const ui = harness(work, 'app/credentials/CloudflareProfileControls.tsx', 'CloudflareProfileControls');
  let oauth = initial;
  let busy = null;
  const props = {
    id: profileId,
    updateProfile(id, next) { assert.equal(id, profileId); oauth = next; },
    claimBusy(key) { if (busy) return false; busy = key; return true; },
    releaseBusy() { busy = null; },
    async refreshAgents() {},
  };
  return { ...ui, busy: () => busy, render: () => ui.render({ ...props, profile: oauth, busy }) };
}

test('direct consent opens in a new tab and the profile polls every three seconds until connected', async () => {
  const polls = [];
  let resolveConnect;
  let reads = 0;
  const ui = fixture((url, opts) => {
    if (url === endpoint('connect')) return new Promise((resolve) => { resolveConnect = resolve; });
    if (url === endpoint('status')) return new Promise((resolve) => polls.push({ signal: opts.signal, resolve }));
    if (url === details) { reads++; return response({ oauth: connected }); }
    assert.fail(`Unexpected fixture request to ${url}`);
  });
  const click = find(ui.render(), 'Button', 'Connect').onClick();
  assert.equal(find(ui.render(), 'Button', 'Connecting…').loading, true);
  assert.equal(find(ui.render(), 'Button', 'Connecting…').disabled, true);
  resolveConnect(response({ authorizeUrl, pasteBack: false, attempt }));
  await click;
  const pending = ui.render();
  assert.ok(find(pending, 'Pill', 'Waiting for Cloudflare…'));
  assert.equal(find(pending, 'ExternalButtonLink', 'Open Cloudflare').href, authorizeUrl);
  assert.equal(find(pending, 'Button', 'Finish'), undefined);
  ui.advance(2999);
  assert.equal(polls.length, 0);
  ui.advance(1);
  assert.equal(polls.length, 1);
  ui.advance(6000);
  assert.equal(polls.length, 1, 'never overlaps an in-flight status request');
  polls[0].resolve(response({ ...notConnected, pending: true, attempt }));
  await flush();
  ui.advance(3000);
  assert.equal(polls.length, 2);
  assert.equal(polls[0].signal.aborted, true);
  polls[1].resolve(response(connected));
  await flush();
  const updated = ui.render();
  assert.ok(find(updated, 'Pill', 'Connected'));
  assert.ok(find(updated, 'Accordion', undefined, (props) => props.title === 'Permissions granted (1)'));
  assert.equal(reads, 1);
  assert.deepEqual(ui.toasts.at(-1), ['Cloudflare connected: Read only', 'success']);
  ui.advance(10000);
  assert.equal(polls.length, 2);
  const external = fs.readFileSync(new URL('../app/components/ui/Button.tsx', import.meta.url), 'utf8');
  assert.match(external, /target="_blank" rel="noopener noreferrer"/);
});

test('paste-back clears the address, aborts the earlier poll and locks sibling actions', async () => {
  let poll;
  let finish;
  const url = 'http://127.0.0.1:3740/api/credentials/cloudflare/callback?code=fixture&state=fixture';
  const ui = fixture((path, opts) => {
    if (path === endpoint('connect')) return response({ authorizeUrl, pasteBack: true, attempt });
    if (path === endpoint('status')) return new Promise((resolve) => { poll = { signal: opts.signal, resolve }; });
    if (path === endpoint('finish')) {
      assert.deepEqual(JSON.parse(opts.body), { url });
      return new Promise((resolve) => { finish = resolve; });
    }
    if (path === details) return response({ oauth: connected });
    assert.fail(`Unexpected fixture request to ${path}`);
  });
  await find(ui.render(), 'Button', 'Connect').onClick();
  const waiting = ui.render();
  assert.ok(find(waiting, 'Input', undefined, (props) => props.label === 'Cloudflare callback address'));
  ui.advance(3000);
  ui.input.value = url;
  const click = find(waiting, 'Button', 'Finish').onClick();
  assert.equal(ui.input.value, '');
  assert.equal(poll.signal.aborted, true);
  const finishing = ui.render();
  assert.equal(find(finishing, 'Button', 'Finishing…').loading, true);
  // Pending controls are Open Cloudflare or Start again, Cancel, and Finish in paste-back mode.
  assert.equal(find(finishing, 'Button', 'Connect'), undefined);
  assert.equal(find(finishing, 'Button', 'Disconnect'), undefined);
  assert.equal(find(finishing, 'Button', 'Cancel').disabled, true);
  assert.equal(find(finishing, 'ExternalButtonLink', 'Open Cloudflare').disabled, true);
  finish(response(connected));
  await click;
  poll.resolve(response({ ...notConnected, pending: true }));
  await flush();
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  assert.equal(find(ui.render(), 'Button', 'Finish'), undefined);
  assert.deepEqual(ui.toasts.at(-1), ['Cloudflare connected: Read only', 'success']);
});

test('poll stops at the deadline or on unmount', async () => {
  for (const reason of ['deadline', 'unmount']) {
    const polls = [];
    const ui = fixture((url, opts) => {
      if (url === endpoint('status')) return new Promise((resolve) => polls.push({ signal: opts.signal, resolve }));
      assert.fail(`Unexpected fixture request to ${url}`);
    }, { ...notConnected, pending: true });
    ui.render();
    ui.advance(3000);
    if (reason === 'deadline') {
      ui.advance(600000);
      assert.match(ui.toasts.at(-1)[0], /expired/);
    } else ui.unmount();
    if (reason !== 'unmount') ui.render();
    assert.equal(polls[0].signal.aborted, true);
    ui.advance(3000);
    assert.equal(polls.length, 1);
  }
});

test('Reconnect and Disconnect use separate loading states and revocation warnings', async () => {
  let resolveDisconnect;
  const warning = revokeWarning;
  const ui = fixture((url) => {
    assert.equal(url, endpoint('disconnect'));
    return new Promise((resolve) => { resolveDisconnect = resolve; });
  }, connected);
  assert.ok(find(ui.render(), 'Button', 'Reconnect'));
  const click = find(ui.render(), 'Button', 'Disconnect').onClick();
  assert.equal(find(ui.render(), 'Button', 'Disconnecting…').loading, true);
  assert.equal(find(ui.render(), 'Button', 'Reconnect').disabled, true);
  resolveDisconnect(response({ ok: true, warning }));
  await click;
  assert.ok(find(ui.render(), 'Pill', 'Not connected'));
  assert.ok(find(ui.render(), 'span', revokeWarning));
  assert.deepEqual(ui.toasts, [[warning, 'error']]);
});

test('Credentials uses an ordinary agent Switch gated on the profile connection', async () => {
  for (const oauth of [notConnected, connected]) {
    const requests = [];
    const ui = harness((url, opts) => {
      if (url === base) return response({ profiles: [{ ...profile, oauth }], providers: [provider] });
      if (url === `${base}/assignments`) return response({ assignments: [], knownAgents: [agentId], agents: [row] });
      if (url === fleetDetect || url === agentDetect(agentId)) return response(detected);
      if (url === `${details}/assignments` && opts.method === 'PUT') {
        requests.push(JSON.parse(opts.body));
        return response({ results: [{ status: 'ok' }] });
      }
      assert.fail(`Unexpected fixture request to ${url}`);
    });
    ui.render();
    await flush();
    const card = ui.render();
    const toggle = find(card, 'Switch');
    assert.equal(toggle.checked, false);
    assert.equal(toggle.disabled, oauth.state !== 'connected');
    if (oauth.state === 'connected') {
      await toggle.onChange(true);
      assert.deepEqual(requests, [{ agent: agentId, enabled: true, mode: 'env', rows: false }]);
    } else assert.equal(toggle.title, 'Connect the profile first');
    assert.equal(find(card, 'Button', 'Connect'), undefined, 'no agent-row Connect button');
  }
});

test('Connected renders from status immediately and a failed refresh retries silently', async () => {
  const reads = [];
  const ui = fixture((url, opts) => {
    if (url === endpoint('status')) return response(connected);
    assert.equal(url, details);
    reads.push(opts.signal);
    return reads.length === 1 ? response({ error: 'Temporary read failure' }, false) : response({ oauth: connected });
  }, { ...notConnected, pending: true });
  ui.render();
  ui.advance(3000);
  await flush();
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  await flush();
  assert.equal(reads.length, 1);
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  ui.advance(3000);
  await flush();
  assert.equal(reads.length, 2);
  assert.equal(reads[0].aborted, true);
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  assert.deepEqual(ui.toasts, [['Cloudflare connected: Read only', 'success']]);
});

test('a reloaded pending sign-in shows Waiting and Start again opens a replacement link', async () => {
  const ui = fixture((url, opts) => {
    assert.equal(url, endpoint('connect'));
    assert.equal(opts.method, 'POST');
    return response({ authorizeUrl, pasteBack: false, attempt });
  }, { ...notConnected, pending: true, attempt });
  const reloaded = ui.render();
  assert.ok(find(reloaded, 'Pill', 'Waiting for Cloudflare…'));
  assert.equal(find(reloaded, 'ExternalButtonLink', 'Open Cloudflare'), undefined);
  await find(reloaded, 'Button', 'Start again').onClick();
  const restarted = ui.render();
  assert.ok(find(restarted, 'Pill', 'Waiting for Cloudflare…'));
  assert.equal(find(restarted, 'ExternalButtonLink', 'Open Cloudflare').href, authorizeUrl);
});

test('unmount aborts a pending action and releases the page busy key', async () => {
  let signal;
  const ui = fixture((url, opts) => {
    assert.equal(url, endpoint('connect'));
    signal = opts.signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const action = find(ui.render(), 'Button', 'Connect').onClick();
  assert.equal(ui.busy(), `cloudflare:${profileId}:connect`);
  ui.unmount();
  await action;
  assert.equal(signal.aborted, true);
  assert.equal(ui.busy(), null);
  assert.deepEqual(ui.toasts, []);
});

test('assigned Cloudflare agents can switch off while disconnected, busy, stopped or unreachable', async () => {
  for (const [state, availability] of [
    ['not-connected', 'running'], ['needs-reconnect', 'busy'],
    ['needs-reconnect', 'unreachable'], ['not-connected', 'stopped'], ['not-connected', 'unlisted'],
  ]) {
    const requests = [];
    const oauth = { ...notConnected, state };
    const seen = availability === 'unreachable' ? { agents: [{ ...row, error: 'Container did not respond' }] }
      : ['stopped', 'unlisted'].includes(availability) ? { agents: [] } : detected;
    const assignments = [{
      profileId, agentId, enabled: true, pendingRemoval: false, mode: 'env', syncedAt: 10, lastError: null,
    }];
    const ui = harness((url, opts) => {
      if (url === base) return response({ profiles: [{ ...profile, oauth }], providers: [provider] });
      if (url === `${base}/assignments`) return response({
        assignments, knownAgents: availability === 'unlisted' ? [] : [agentId],
        agents: [{ ...row, running: availability !== 'stopped', busy: availability === 'busy' ? 'Updating' : null }],
      });
      if (url === fleetDetect || url === agentDetect(agentId)) return response(seen);
      if (url === `${details}/assignments` && opts.method === 'PUT') {
        requests.push(JSON.parse(opts.body));
        assignments[0] = { ...assignments[0], enabled: false, pendingRemoval: true };
        return response({ results: [{ status: 'error', error: 'Config cleanup deferred' }] });
      }
      assert.fail(`Unexpected fixture request to ${url}`);
    });
    ui.render();
    await flush();
    const toggle = find(ui.render(), 'Switch');
    assert.equal(toggle.checked, true);
    assert.equal(toggle.disabled, false);
    await toggle.onChange(false);
    assert.deepEqual(requests, [{ agent: agentId, enabled: false, held: false, mode: 'env', rows: false }]);
    assert.notEqual(find(ui.render(), 'Switch')?.checked, true);
  }
});

test('successful Disconnect and Delete show the shared Cloudflare notice once', async () => {
  const pendingWarning = `Rev4a has cut agent access to Cloudflare. It removes the config from ${agentId} when they are running.`;
  const controls = fixture((url) => {
    assert.equal(url, endpoint('disconnect'));
    return response({ ok: true, warning: pendingWarning });
  }, connected);
  await find(controls.render(), 'Button', 'Disconnect').onClick();
  assert.deepEqual(controls.toasts, [[removedNotice, 'info'], [pendingWarning, 'error']]);

  let deleted = false;
  const page = harness((url, opts) => {
    if (url === base) return response({ profiles: deleted ? [] : [{ ...profile, oauth: connected }], providers: [provider] });
    if (url === `${base}/assignments`) return response({
      assignments: deleted ? [] : [{ profileId, agentId, enabled: true }],
      knownAgents: [agentId], agents: [row],
    });
    if (url === fleetDetect || url === agentDetect(agentId)) return response(detected);
    if (url === details && opts.method === 'DELETE') {
      deleted = true;
      return response({ ok: true });
    }
    assert.fail(`Unexpected fixture request to ${url}`);
  });
  page.render();
  await flush();
  find(page.render(), 'RemoveButton').onClick();
  const confirm = page.render();
  assert.ok(find(confirm, 'p', 'Rev4a revokes its access to Cloudflare and switches Cloudflare off on 1 agents.'));
  find(confirm, 'Button', 'Delete').onClick();
  await flush();
  assert.equal(deleted, true);
  assert.deepEqual(page.toasts, [[removedNotice, 'info']]);
});

test('temporary status failures keep paste-back controls and retry quietly every three seconds', async () => {
  const polls = [];
  const ui = fixture((url, opts) => {
    if (url === endpoint('connect')) return response({ authorizeUrl, pasteBack: true, attempt });
    if (url === endpoint('status')) return new Promise((resolve) => polls.push({ signal: opts.signal, resolve }));
    if (url === details) return response({ oauth: connected });
    assert.fail('Unexpected fixture request');
  });
  await find(ui.render(), 'Button', 'Connect').onClick();
  ui.render();
  ui.input.value = 'fixture-callback';
  for (let index = 0; index < 3; index++) {
    ui.advance(2999);
    assert.equal(polls.length, index);
    ui.advance(1);
    polls[index].resolve(response({ error: 'Temporary read failure' }, false));
    await flush();
    const card = ui.render();
    assert.ok(find(card, 'Pill', 'Waiting for Cloudflare…'));
    assert.ok(find(card, 'ExternalButtonLink', 'Open Cloudflare'));
    assert.equal(find(card, 'Button', 'Cancel').disabled, false);
    assert.ok(find(card, 'Button', 'Finish'));
    assert.equal(ui.input.value, 'fixture-callback');
    assert.deepEqual(ui.toasts, []);
  }
  ui.advance(3000);
  polls[3].resolve(response(connected));
  await flush();
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
});

test('focus and visibility reconcile settled Cloudflare status and cancel stale reads', async () => {
  const reads = [];
  const ui = fixture((url, opts) => {
    assert.equal(url, endpoint('status'));
    return new Promise((resolve) => reads.push({ signal: opts.signal, resolve }));
  }, connected);
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  ui.visible(false);
  assert.equal(reads.length, 0);
  ui.focus();
  ui.visible(true);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].signal.aborted, true);
  reads[1].resolve(response({ ...notConnected, revokeWarning }));
  await flush();
  reads[0].resolve(response(connected));
  await flush();
  const card = ui.render();
  assert.ok(find(card, 'Pill', 'Not connected'));
  assert.ok(find(card, 'span', revokeWarning));
  assert.deepEqual(ui.toasts, []);
  ui.focus();
  ui.unmount();
  assert.equal(reads[2].signal.aborted, true);
});

test('Cancel submits the attempt the card shows and reports an already completed sign-in', async () => {
  const newerAttempt = 'abcdef0123456789';
  let cancelReply;
  const ui = fixture((url, opts) => {
    if (url === endpoint('connect')) return response({ authorizeUrl, pasteBack: false, attempt });
    if (url === endpoint('status')) return response({ ...notConnected, pending: true, attempt: newerAttempt });
    if (url === endpoint('cancel')) {
      // After a refresh shows a newer sign-in (another tab), Cancel acts on what the card now shows.
      assert.deepEqual(JSON.parse(opts.body), { attempt: newerAttempt });
      return new Promise((resolve) => { cancelReply = resolve; });
    }
    assert.fail('Unexpected fixture request');
  });
  await find(ui.render(), 'Button', 'Connect').onClick();
  ui.render();
  ui.focus();
  await flush();
  // The stale local link gives way to the newer server attempt.
  assert.equal(find(ui.render(), 'ExternalButtonLink', 'Open Cloudflare'), undefined);
  assert.ok(find(ui.render(), 'Button', 'Start again'));
  const click = find(ui.render(), 'Button', 'Cancel').onClick();
  assert.equal(find(ui.render(), 'Button', 'Cancelling…').loading, true);
  cancelReply(response({ ...connected, alreadyConnected: true }));
  await click;
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  assert.deepEqual(ui.toasts, [['Cloudflare was already connected.', 'info']]);
});

test('a reloaded pending paste-back attempt keeps Finish and uses its server deadline', async () => {
  const ui = fixture((url) => {
    assert.equal(url, endpoint('status'));
    return response(null, false);
  }, { ...notConnected, pending: true, attempt, pasteBack: true, pendingUntil: 5000 });
  const card = ui.render();
  assert.ok(find(card, 'Button', 'Start again'));
  assert.ok(find(card, 'Button', 'Finish'));
  assert.equal(find(card, 'Button', 'Cancel').disabled, false);
  ui.advance(3000);
  await flush();
  assert.ok(find(ui.render(), 'Button', 'Finish'));
  ui.advance(2000);
  assert.ok(find(ui.render(), 'Button', 'Connect'));
  assert.match(ui.toasts[0][0], /expired/);
});

/** A page with one MongoDB credential; assignments reads are answered by the test, in any order. */
async function busyPage(agents, put) {
  const reads = [];
  let detects = 0;
  const row = { container: 'agent_a', agentId: 'agent_a' };
  const ui = harness((url, opts) => {
    if (url === base) return response({ profiles: [{ id: 'mongo', providerId: 'mongodb', label: 'Mongo' }], providers: [{ id: 'mongodb', label: 'MongoDB', category: 'db', fields: [] }] });
    if (url === `${base}/assignments`) return new Promise((resolve) => reads.push({ signal: opts.signal, answer: (data, ok) => resolve(response(data, ok)) }));
    if (url === fleetDetect || url === agentDetect(row.container)) {
      detects++;
      return response({ agents: [{ ...row, credentials: [{ providerId: 'mongodb', present: false, profileId: null, profileIds: [] }] }] });
    }
    if (url === `${base}/mongo/assignments`) return put();
    assert.fail(`Unexpected fixture request to ${url}`);
  });
  const page = {
    ...ui, reads,
    detects: () => detects,
    toggle: () => find(ui.render(), 'Switch'),
    async answer(index, data, ok) { reads[index].answer(data, ok); await flush(); ui.render(); await flush(); },
  };
  ui.render();
  await flush();
  await page.answer(0, agents);
  return page;
}
const REASON = 'A lifecycle operation for this agent is in progress';
const agentsWith = (busy, extra = []) => ({ assignments: [], knownAgents: ['agent_a'], agents: [{ container: 'agent_a', displayName: null, running: true, busy }, ...extra] });
const BUSY = agentsWith(REASON);
const FREE = agentsWith(null);

test('a busy agent unlocks without a reload, says why meanwhile, and detect runs once at the end', async () => {
  const page = await busyPage(BUSY);
  assert.equal(page.toggle().disabled, true);
  const note = `Busy: ${REASON} — updates by itself when it finishes`;
  assert.ok(find(page.render(), 'div', note), 'the reason is text on the row');
  assert.equal(page.detects(), 1);
  page.advance(4999);
  assert.equal(page.reads.length, 1);
  page.advance(1);
  assert.equal(page.reads.length, 2);
  page.advance(20_000);
  assert.equal(page.reads.length, 2, 'never overlaps a read in flight');
  await page.answer(1, BUSY);
  assert.equal(page.toggle().disabled, true);
  assert.equal(page.detects(), 1, 'no detect while the job runs');
  page.advance(5000);
  await page.answer(2, FREE);
  assert.equal(page.toggle().disabled, false);
  assert.equal(find(page.render(), 'div', note), undefined);
  assert.equal(page.detects(), 2);
  page.advance(120_000);
  assert.equal(page.reads.length, 3, 'no polling once nothing is busy');
  assert.equal(page.detects(), 2);
});

test('an idle page never polls', async () => {
  const page = await busyPage(FREE);
  page.advance(300_000);
  assert.equal(page.reads.length, 1);
});

test('a failed poll or an answer without agents keeps the state and is retried', async () => {
  const page = await busyPage(BUSY);
  for (const [data, ok] of [[{ error: 'down' }, false], [{ assignments: [], agentsRead: false, knownAgents: [], agents: [] }, true]]) {
    page.advance(5000);
    await page.answer(page.reads.length - 1, data, ok);
    assert.equal(page.toggle().disabled, true, 'the switch is still shown, still locked');
    assert.equal(page.detects(), 1);
  }
  page.advance(5000);
  assert.equal(page.reads.length, 4);
  await page.answer(3, FREE);
  assert.equal(page.toggle().disabled, false);
});

test('detect waits until no agent is busy', async () => {
  const other = (busy) => [{ container: 'agent_b', displayName: null, running: true, busy }];
  const page = await busyPage(agentsWith(REASON, other(REASON)));
  for (const [a, b] of [[null, REASON], [REASON, null], [null, REASON]]) {
    page.advance(5000);
    await page.answer(page.reads.length - 1, agentsWith(a, other(b)));
    assert.equal(page.toggle().disabled, a !== null);
    assert.equal(page.detects(), 1);
  }
  page.advance(5000);
  await page.answer(page.reads.length - 1, agentsWith(null, other(null)));
  assert.equal(page.detects(), 2);
});

test('a late poll answer never overwrites a newer read', async () => {
  const on = { agentId: 'agent_a', profileId: 'mongo', enabled: true };
  const withB = (assignments) => ({ ...agentsWith(null, [{ container: 'agent_b', displayName: null, running: true, busy: REASON }]), assignments });
  const page = await busyPage(withB([]), () => response({ results: [{ status: 'ok' }] }));
  const detectsBefore = page.detects();
  page.advance(5000);
  const click = page.toggle().onChange(true);
  await flush();
  assert.equal(page.reads.length, 3, 'the poll and the read after the switch');
  page.reads[2].answer(withB([on]));
  await click;
  await page.answer(1, FREE);
  // The fixture container never holds it, so a switched-on credential reads as Redeliver.
  assert.ok(find(page.render(), 'Button', 'Redeliver'), 'the switched-on setting is kept');
  assert.equal(page.detects(), detectsBefore + 1, 'the stale answer starts no detect');
  page.advance(5000);
  assert.equal(page.reads.length, 4, 'agent_b is still known as busy');
});

test('a switch refused by a job started later locks the row, then unlocks it', async () => {
  const page = await busyPage(FREE, () => response({ error: REASON }, false));
  const refused = page.toggle().onChange(true);
  await flush();
  assert.equal(page.toasts.at(-1)[0], REASON);
  assert.equal(page.detects(), 1, 'detect waits for the busy state');
  await page.answer(1, BUSY);
  await refused;
  assert.equal(page.detects(), 2);
  assert.equal(page.toggle().disabled, true);
  page.advance(5000);
  await page.answer(2, FREE);
  assert.equal(page.toggle().disabled, false);
});

test('a refused switch never hides the switches or drops a busy flag when the re-read fails', async () => {
  for (const [data, ok] of [[{ error: 'down' }, false], [{ assignments: [], agentsRead: false, knownAgents: [], agents: [] }, true]]) {
    const other = [{ container: 'agent_b', displayName: null, running: true, busy: REASON }];
    const page = await busyPage(agentsWith(null, other), () => response({ error: 'Refused' }, false));
    const refused = page.toggle().onChange(true);
    await flush();
    await page.answer(1, data, ok);
    await refused;
    assert.ok(page.toggle(), 'the switch is still shown');
    page.advance(5000);
    assert.equal(page.reads.length, 3, 'agent_b is still known as busy');
  }
});

test('a busy agent missing while its container is replaced stays busy, but not for ever', async () => {
  const other = { container: 'agent_b', displayName: null, running: true, busy: null };
  const onlyB = { assignments: [], knownAgents: ['agent_b'], agents: [other] };
  const page = await busyPage(agentsWith(REASON, [other]));
  const poll = async (data) => { page.advance(5000); await page.answer(page.reads.length - 1, data); };
  for (let i = 0; i < 24; i++) await poll(onlyB);
  assert.equal(page.toggle().disabled, true);
  assert.equal(page.detects(), 1, 'no detect while the agent is being replaced');
  await poll(agentsWith(REASON, [other]));
  await poll(agentsWith(null, [other]));
  assert.equal(page.toggle().disabled, false);
  assert.equal(page.detects(), 2);

  const gone = await busyPage(agentsWith(REASON, [other]));
  for (let i = 0; i < 25; i++) { gone.advance(5000); await gone.answer(gone.reads.length - 1, onlyB); }
  gone.advance(60_000);
  assert.equal(gone.reads.length, 26, 'a removed agent does not keep the page polling');

  const last = await busyPage(BUSY);
  for (let i = 0; i < 30 && last.reads.length === i + 1; i++) {
    last.advance(5000);
    if (last.reads.length === i + 2) await last.answer(i + 1, { assignments: [], agentsRead: true, knownAgents: [], agents: [] });
  }
  assert.equal(last.reads.length, 26, 'nor does the only agent of the host');
});

test('an ordinary read without agents keeps the known busy agents', async () => {
  const other = [{ container: 'agent_b', displayName: null, running: true, busy: REASON }];
  const page = await busyPage(agentsWith(null, other), () => response({ results: [{ status: 'ok' }] }));
  const click = page.toggle().onChange(true);
  await flush();
  await page.answer(1, { assignments: [], agentsRead: false, knownAgents: [], agents: [] });
  await click;
  page.advance(5000);
  assert.equal(page.reads.length, 3);
});

test('a poll leaves the field to an ordinary read in flight', async () => {
  const other = [{ container: 'agent_b', displayName: null, running: true, busy: REASON }];
  const page = await busyPage(agentsWith(null, other), () => response({ results: [{ status: 'ok' }] }));
  const click = page.toggle().onChange(true);
  await flush();
  page.advance(5000);
  await flush();
  assert.equal(page.reads.length, 2, 'no second read beside the one after the switch');
  await page.answer(1, agentsWith(null, other));
  await click;
  page.advance(5000);
  assert.equal(page.reads.length, 3, 'polling goes on');
});

test('polling pauses in a hidden tab, reads on return and stops on unmount', async () => {
  const page = await busyPage(BUSY);
  page.visible(false);
  page.advance(60_000);
  assert.equal(page.reads.length, 1);
  page.visible(true);
  assert.equal(page.reads.length, 2);
  page.unmount();
  assert.equal(page.reads[1].signal.aborted, true);
  page.advance(120_000);
  assert.equal(page.reads.length, 2);
});

const mongo = { id: 'mongo', providerId: 'mongodb', label: 'Mongo' };
const spare = { ...mongo, id: 'spare', label: 'Spare' };
const mongoProvider = { id: 'mongodb', label: 'MongoDB', category: 'db', fields: [] };
const visibleAgent = (container, running = true, busy = null) => ({
  container, displayName: container.toUpperCase(), running, busy,
});
const fleet = ['a', 'b', 'c', 'd'].map((container) => visibleAgent(container));
const listing = (agents = fleet, assignments = []) => ({ knownAgents: agents.map((a) => a.container), agents, assignments });
const setting = (profileId, agentId, enabled, pendingRemoval = false, lastError = null) =>
  ({ profileId, agentId, enabled, pendingRemoval, lastError });
const agentStatus = (container, held) => ({
  container, agentId: container, displayName: container.toUpperCase(),
  credentials: [
    { providerId: 'mongodb', present: !!held, profileIds: held ? [held.id] : [] },
    { providerId: 'cloudflare', present: false, profileIds: [] },
  ],
  installedProviders: held ? ['mongodb'] : [],
  matchedProfiles: held ? [{ profileId: held.id, providerId: 'mongodb', label: held.label }] : [],
});
const toggleFor = (page, profile, name) =>
  find(page, 'Switch', undefined, ({ ariaLabel }) => ariaLabel === `${profile.label} delivered to ${name}`);
const deleteFor = (page, profile) =>
  find(page, 'RemoveButton', undefined, ({ label }) => label === profile.label);

function deferredPage(profiles = [mongo, spare, { ...profile, oauth: connected }]) {
  const calls = [];
  const ui = harness((url, opts = {}) => new Promise((resolve) => calls.push({
    url, ...opts, answer: (data, status = 200) =>
      resolve({ ok: status >= 200 && status < 300, status, json: async () => data }),
  })));
  const requests = (url, method) => calls.filter((r) => r.url === url && (!method || method === (r.method ?? 'GET')));
  const answer = async (request, data, status) => {
    request.answer(data, status);
    await flush();
    ui.render();
  };
  ui.render();
  return {
    ...ui, calls, requests, answer,
    paint: () => answer(requests(base)[0], { profiles, providers: [mongoProvider, provider] }),
    async ready(agents = fleet, assignments = [], status = fleet.map(({ container }) => agentStatus(container))) {
      await this.paint();
      await answer(requests(`${base}/assignments`)[0], listing(agents, assignments));
      await answer(requests(fleetDetect)[0], { agents: status });
    },
    switch(profile, name, on) { return toggleFor(ui.render(), profile, name).onChange(on); },
  };
}

test('cards paint from profiles while assignments and one light fleet detect are in flight', async () => {
  const page = deferredPage();
  assert.deepEqual(page.calls.map(({ url }) => url), [base, `${base}/assignments`, fleetDetect]);
  await page.paint();
  assert.ok(find(page.render(), 'div', 'Mongo'));
  assert.ok(find(page.render(), 'AgentSyncRowsSkeleton'));
  assert.equal(find(page.render(), 'Switch'), undefined);
  assert.equal(find(page.render(), 'RemoveButton'), undefined);
  await page.answer(page.requests(`${base}/assignments`)[0], listing(
    [fleet[0], fleet[1], visibleAgent('stopped', false)],
    [setting(mongo.id, 'a', false, true), setting(profile.id, 'a', false, true),
      setting(mongo.id, 'stopped', true), setting(mongo.id, 'gone', true)],
  ));
  const checking = page.render();
  assert.equal(find(checking, 'AgentSyncRowsSkeleton'), undefined);
  assert.equal(toggleFor(checking, mongo, 'A').checked, true);
  assert.equal(toggleFor(checking, profile, 'A').checked, false);
  assert.equal(toggleFor(checking, mongo, 'B').checked, false);
  assert.equal(toggleFor(checking, mongo, 'B').disabled, true);
  assert.ok(find(checking, 'span', 'Checking…'));
  assert.equal(find(checking, 'span', '✓'), undefined);
  assert.equal(find(checking, 'div', 'Not found in the agent'), undefined);
  assert.equal(find(checking, 'Button', 'Redeliver'), undefined);
  assert.equal(find(checking, 'Button', 'Remove'), undefined);
  assert.ok(find(checking, 'span', 'not running'));
  assert.ok(find(checking, 'span', 'no longer exists'));
  assert.ok(find(checking, 'Button', 'Forget'));
  assert.equal(toggleFor(checking, mongo, 'STOPPED').disabled, true);
  assert.equal(deleteFor(checking, mongo), undefined);
  await page.answer(page.requests(fleetDetect)[0], {}, 503);
  assert.equal(toggleFor(page.render(), mongo, 'A').disabled, true);
  assert.equal(find(page.render(), 'span', 'Checking…'), undefined);
  assert.ok(find(page.render(), 'span', undefined, ({ children }) => children?.[0] === 'Agent status unavailable'));
  assert.ok(deleteFor(page.render(), profile), 'Cloudflare Delete does not wait for the agents');
});

test('an unchecked Cloudflare row can revoke access, but cannot enable access or retry pending removal', async () => {
  const page = deferredPage();
  await page.paint();
  await page.answer(page.requests(`${base}/assignments`)[0], listing(
    [visibleAgent('a', true, REASON), fleet[1], fleet[2]],
    [setting(profile.id, 'a', true), setting(profile.id, 'c', false, true)],
  ));
  assert.equal(toggleFor(page.render(), profile, 'A').disabled, false, 'revocation does not wait for detect or a busy agent');
  assert.equal(toggleFor(page.render(), profile, 'C').disabled, true, 'pending removal is not switch-off');
  await page.answer(page.requests(fleetDetect)[0], {}, 503);
  assert.equal(toggleFor(page.render(), profile, 'B').disabled, true, 'switch-on still needs detect');
  const on = toggleFor(page.render(), profile, 'A');
  assert.equal(on.checked, true);
  assert.match(on.title, /^Proxy access stops immediately/);
  const click = on.onChange(false);
  const put = page.requests(`${base}/${profile.id}/assignments`, 'PUT')[0];
  assert.deepEqual(JSON.parse(put.body), { rows: false, agent: 'a', enabled: false, mode: 'env', held: false });
  assert.equal(toggleFor(page.render(), profile, 'A').loading, true);
  assert.equal(find(page.render(), 'Button', 'Retry').disabled, true, 'Retry waits for the switch');
  await page.answer(put, { results: [{ status: 'ok' }] });
  await page.answer(page.requests(`${base}/assignments`).at(-1), listing([fleet[0], fleet[1], fleet[2]]));
  await click;
  assert.equal(toggleFor(page.render(), profile, 'A').disabled, true, 'switch-on stays blocked even after revocation');
});

test('without the Docker inventory an enabled Cloudflare row can still revoke access, and says its status is unknown', async () => {
  const page = deferredPage();
  await page.paint();
  await page.answer(page.requests(`${base}/assignments`)[0], {
    knownAgents: [], agents: [], agentsRead: false,
    assignments: [setting(profile.id, 'a', true), setting(profile.id, 'c', false, false, 'old error')],
  });
  const before = page.render();
  const off = toggleFor(before, profile, 'a');
  assert.equal(off.checked, true);
  assert.equal(off.disabled, false, 'revocation works without the inventory, as in 1.51.2');
  assert.ok(find(before, 'span', 'status unknown'));
  assert.equal(find(before, 'span', 'no longer exists'), undefined, 'an unread inventory is not proof the agent is gone');
  assert.equal(find(before, 'Button', 'Forget'), undefined, 'nothing is forgotten on unknown state');
  await page.answer(page.requests(fleetDetect)[0], {}, 503);
  assert.equal(toggleFor(page.render(), profile, 'a').disabled, false, 'still revocable after a failed detect');
});

test('detect arriving first and a failed assignments read both withhold switches and every Delete', async () => {
  const page = deferredPage();
  await page.paint();
  await page.answer(page.requests(fleetDetect)[0], { agents: [agentStatus('a', mongo)] });
  assert.ok(find(page.render(), 'AgentSyncRowsSkeleton'));
  assert.equal(find(page.render(), 'Switch'), undefined);
  assert.equal(find(page.render(), 'RemoveButton'), undefined);
  await page.answer(page.requests(`${base}/assignments`)[0], {}, 500);
  assert.equal(find(page.render(), 'AgentSyncRowsSkeleton'), undefined);
  assert.equal(find(page.render(), 'Switch'), undefined);
  assert.equal(find(page.render(), 'RemoveButton'), undefined);
  find(page.render(), 'Button', 'Retry').onClick();
  await page.answer(page.requests(`${base}/assignments`)[1], listing([fleet[0]]));
  assert.equal(toggleFor(page.render(), mongo, 'A').checked, true);
  assert.equal(deleteFor(page.render(), mongo), undefined);
  assert.ok(deleteFor(page.render(), spare));
});

test('three switch claims are synchronous and only their exact rows load, with exclusive actions blocked', async () => {
  const page = deferredPage();
  await page.ready([fleet[0], fleet[1], fleet[2], visibleAgent('d', true, REASON)]);
  deleteFor(page.render(), spare).onClick();
  const before = page.render();
  const staleDelete = find(before, 'Button', 'Delete').onClick;
  const staleToggle = (p, a) => toggleFor(before, p, a).onChange;
  void staleToggle(mongo, 'A')(true);
  void staleToggle(spare, 'A')(true);
  void staleToggle(mongo, 'B')(true);
  void staleToggle(mongo, 'C')(true);
  void staleToggle(mongo, 'D')(true);
  staleDelete();
  const active = page.render();
  const puts = page.requests(`${base}/mongo/assignments`, 'PUT');
  assert.deepEqual(puts.map((put) => JSON.parse(put.body)), ['a', 'b', 'c'].map((agent) => ({ rows: false, agent, enabled: true, mode: 'env' })));
  assert.equal(new Set(puts.map(({ signal }) => signal)).size, 3);
  assert.ok(puts.every(({ signal }) => !signal.aborted));
  assert.equal(page.requests(`${base}/spare`, 'DELETE').length, 0);
  assert.equal(toggleFor(active, mongo, 'A').loading, true);
  assert.equal(toggleFor(active, spare, 'A').loading, false);
  assert.equal(toggleFor(active, spare, 'A').title, 'Another change on this agent is running');
  assert.equal(toggleFor(active, mongo, 'D').title, `Busy: ${REASON} — updates by itself when it finishes`);
  assert.equal(toggleFor(active, profile, 'D').disabled, true);
  assert.ok(find(active, 'span', 'Switching on…'));
  assert.equal(find(active, 'Button', 'Edit').disabled, true);
  assert.equal(find(active, 'Button', '+ Add another').disabled, true);
  assert.equal(find(active, 'Button', 'Delete').disabled, true);
  assert.equal(deleteFor(active, spare).disabled, true);
  const controls = find(active, undefined, undefined, (props) => props.refreshAgents);
  assert.equal(controls.busy, 'switch');
  assert.equal(controls.claimBusy('cloudflare:fixture:disconnect'), false);
  page.unmount();
  assert.ok(puts.every(({ signal }) => signal.aborted));
});

test('a fourth agent is disabled with the limit reason and an exclusive page action refuses a switch', async () => {
  const page = deferredPage();
  await page.ready();
  const before = page.render();
  const controls = find(before, undefined, undefined, (props) => props.refreshAgents);
  assert.equal(controls.claimBusy('cloudflare:fixture:disconnect'), true);
  void toggleFor(before, mongo, 'A').onChange(true);
  assert.equal(page.requests(`${base}/mongo/assignments`, 'PUT').length, 0);
  controls.releaseBusy();
  for (const agent of ['A', 'B', 'C']) void page.switch(mongo, agent, true);
  const fourth = toggleFor(page.render(), mongo, 'D');
  assert.equal(fourth.disabled, true);
  assert.equal(fourth.title, 'Up to 3 changes can run at once');
});

test('Add and Edit dialogs opened before a switch cannot submit while it runs', async () => {
  for (const edit of [false, true]) {
    const page = deferredPage();
    await page.ready();
    find(page.render(), 'Button', edit ? 'Edit' : '+ Add another').onClick();
    const dialog = () => find(page.render(), undefined, undefined, (props) =>
      props.open && props.onSaved && (!!props.editProfile === edit));
    const requests = [];
    const modal = harness((url, opts) => {
      requests.push([url, opts.method]);
      return response({ id: mongo.id });
    }, 'app/credentials/PageClient.tsx', 'AddEditModal');
    let props = { ...dialog(), onSaved: () => {} };
    const submit = edit ? 'Save Changes' : 'Save';
    modal.render(props);
    find(modal.render(props), 'Input', undefined, ({ label }) => label === 'Label').onChange({ target: { value: 'New label' } });
    const staleSubmit = find(modal.render(props), 'Button', submit).onClick;
    await flush();
    const change = page.switch(mongo, 'A', true);
    props = { ...dialog(), onSaved: () => {} };
    assert.equal(find(modal.render(props), 'Button', submit).disabled, true);
    staleSubmit();
    assert.deepEqual(requests, []);
    await page.answer(page.requests(`${base}/mongo/assignments`, 'PUT')[0], { results: [{ status: 'ok' }] });
    await page.answer(page.requests(`${base}/assignments`).at(-1), listing(fleet));
    await change;
    props = { ...dialog(), onSaved: () => {} };
    find(modal.render(props), 'Button', submit).onClick();
    await flush();
    assert.deepEqual(requests, edit ? [[`${base}/mongo`, 'PATCH']] : [[base, 'POST']]);
  }
});

test('removing a held token, clearing intent, and forgetting use the lean PUT and the right agent', async () => {
  const page = deferredPage();
  await page.ready(fleet, [setting(mongo.id, 'b', true), setting(mongo.id, 'gone', true)], [
    agentStatus('a', mongo), agentStatus('b', spare),
  ]);
  const view = page.render();
  void toggleFor(view, mongo, 'A').onChange(false);
  void find(view, 'Button', 'Remove').onClick();
  void find(view, 'Button', 'Forget').onClick();
  const writes = page.requests(`${base}/mongo/assignments`, 'PUT');
  assert.deepEqual(writes.map(({ body }) => JSON.parse(body)), [
    { agent: 'a', enabled: false, held: true, mode: 'env', rows: false },
    { agent: 'b', enabled: false, held: false, mode: 'env', intentOnly: true, rows: false },
    { agent: 'gone', forget: true, rows: false },
  ]);
  assert.ok(find(page.render(), 'Button', 'Forgetting…').loading);
  assert.equal(toggleFor(page.render(), mongo, 'A').loading, true);
  assert.equal(toggleFor(page.render(), spare, 'B').loading, false);
  // C and D run but the fleet read did not list them: each is asked for on its own meanwhile.
  assert.equal(toggleFor(page.render(), mongo, 'C').disabled, true);
  assert.deepEqual(['c', 'd'].map((c) => page.requests(agentDetect(c)).length), [1, 1]);
});

test('a fleet detect started before or during a switch applies other agents and skips the switched agent', async () => {
  for (const fleetStartsDuringSwitch of [false, true]) {
    const page = deferredPage();
    await page.ready([fleet[0], fleet[1], visibleAgent('c', true, REASON)]);
    const read = () => page.requests(`${base}/assignments`);
    const startsFleet = async () => {
      page.advance(5000);
      await page.answer(read().at(-1), listing(fleet));
      return page.requests(fleetDetect)[1];
    };
    let fleetRequest;
    if (!fleetStartsDuringSwitch) fleetRequest = await startsFleet();
    const click = page.switch(mongo, 'A', true);
    if (fleetStartsDuringSwitch) fleetRequest = await startsFleet();
    assert.ok(fleetRequest);
    await page.answer(page.requests(`${base}/mongo/assignments`, 'PUT')[0], { results: [{ status: 'ok' }] });
    await page.answer(read().at(-1), listing(fleet, [setting(mongo.id, 'a', true)]));
    await click;
    await page.answer(page.requests(agentDetect('a'))[0], { agents: [agentStatus('a', mongo)] });
    await page.answer(fleetRequest, { agents: [agentStatus('a'), agentStatus('b', spare)] });
    assert.equal(toggleFor(page.render(), mongo, 'A').checked, true);
    assert.equal(toggleFor(page.render(), spare, 'B').checked, true);
    assert.equal(page.requests(fleetDetect).length, 2);
  }
});

test('fleet response arriving during the write also skips the switched agent', async () => {
  const page = deferredPage();
  await page.ready([fleet[0], fleet[1], visibleAgent('c', true, REASON)]);
  const click = page.switch(mongo, 'A', true);
  page.advance(5000);
  await page.answer(page.requests(`${base}/assignments`).at(-1), listing(fleet));
  await page.answer(page.requests(fleetDetect)[1], { agents: [agentStatus('a', spare), agentStatus('b', spare)] });
  assert.equal(toggleFor(page.render(), spare, 'A').checked, false);
  assert.equal(toggleFor(page.render(), spare, 'B').checked, true);
  await page.answer(page.requests(`${base}/mongo/assignments`, 'PUT')[0], { results: [{ status: 'ok' }] });
  await page.answer(page.requests(`${base}/assignments`).at(-1), listing(fleet));
  await click;
});

async function settleSwitch(page, name, profile, on, assignments = [], agents = fleet) {
  const click = page.switch(profile, name, on);
  await page.answer(page.requests(`${base}/${profile.id}/assignments`, 'PUT').at(-1), { results: [{ status: 'ok' }] });
  await page.answer(page.requests(`${base}/assignments`).at(-1), listing(agents, assignments));
  await click;
  return page.requests(agentDetect(name.toLowerCase())).at(-1);
}

test('targeted reads run independently, fade only their rows, and newest wins for the same agent', async () => {
  const page = deferredPage();
  await page.ready();
  const aFirst = await settleSwitch(page, 'A', mongo, true);
  const opacity = (page, name) => find(page.render(), 'span', undefined,
    ({ style, children }) => children?.[0] === name && style?.opacity !== undefined).style.opacity;
  assert.equal(opacity(page, 'A'), 0.4);
  assert.equal(opacity(page, 'B'), 1);
  const b = await settleSwitch(page, 'B', mongo, true);
  assert.equal(aFirst.signal.aborted, false);
  assert.equal(b.signal.aborted, false);
  const aSecond = await settleSwitch(page, 'A', mongo, false);
  assert.equal(aFirst.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  await page.answer(aSecond, { agents: [agentStatus('a')] });
  await page.answer(aFirst, { agents: [agentStatus('a', mongo)] });
  assert.equal(toggleFor(page.render(), mongo, 'A').checked, false);
  assert.equal(opacity(page, 'A'), 1);
  assert.equal(opacity(page, 'B'), 0.4);
  await page.answer(b, { agents: [agentStatus('b', mongo)] });
  assert.equal(toggleFor(page.render(), mongo, 'B').checked, true);
  assert.equal(opacity(page, 'B'), 1);
  assert.equal(page.requests(fleetDetect).length, 1);
});

test('a later fleet read supersedes earlier targeted reads even if their replies arrive last', async () => {
  const page = deferredPage();
  const busyAgents = [fleet[0], fleet[1], visibleAgent('c', true, REASON)];
  await page.ready(busyAgents);
  const first = await settleSwitch(page, 'A', mongo, true, [], busyAgents);
  const second = await settleSwitch(page, 'B', mongo, true, [], busyAgents);
  page.advance(5000);
  await page.answer(page.requests(`${base}/assignments`).at(-1), listing(fleet));
  const latest = page.requests(fleetDetect)[1];
  assert.ok(first.signal.aborted && second.signal.aborted);
  await page.answer(latest, { agents: [agentStatus('a', spare), agentStatus('b', spare)] });
  await page.answer(second, { agents: [agentStatus('b', mongo)] });
  await page.answer(first, { agents: [agentStatus('a', mongo)] });
  for (const name of ['A', 'B']) {
    assert.equal(toggleFor(page.render(), spare, name).checked, true);
    assert.equal(toggleFor(page.render(), mongo, name).checked, false);
  }
});

test('a targeted HTTP or container failure gates stale switches and stored token Delete until a successful check', async () => {
  for (const recoverWithFleet of [false, true]) {
    const page = deferredPage();
    const busyAgents = [fleet[0], fleet[1], visibleAgent('c', true, REASON)];
    await page.ready(busyAgents);
    const cloudflareOn = [setting(profile.id, 'a', true)];
    const bad = await settleSwitch(page, 'A', mongo, true, cloudflareOn, busyAgents);
    if (recoverWithFleet) await page.answer(bad, { agents: [{ ...agentStatus('a'), error: 'Unreachable' }] });
    else await page.answer(bad, {}, 503);
    const unchecked = toggleFor(page.render(), mongo, 'A');
    assert.equal(unchecked.checked, false, 'show assignment intent, not the stale detect row');
    assert.equal(unchecked.disabled, true);
    assert.equal(unchecked.title, 'Agent status unavailable');
    assert.equal(toggleFor(page.render(), profile, 'A').disabled, false, 'Cloudflare switch-off is still allowed');
    assert.equal(toggleFor(page.render(), mongo, 'B').disabled, false, 'other agents are not gated');
    assert.equal(deleteFor(page.render(), spare), undefined);
    assert.ok(deleteFor(page.render(), profile), 'a Cloudflare grant can be revoked while an agent does not answer');
    const b = await settleSwitch(page, 'B', mongo, true, cloudflareOn, busyAgents);
    assert.equal(find(page.render(), 'Button', 'Retry').disabled, true, 'Retry waits for the targeted refresh');
    await page.answer(b, { agents: [agentStatus('b', mongo)] });
    assert.equal(deleteFor(page.render(), spare), undefined);
    if (recoverWithFleet) {
      const retry = find(page.render(), 'Button', 'Retry');
      assert.equal(retry.disabled, false);
      retry.onClick();
      retry.onClick();
      assert.equal(page.requests(fleetDetect).length, 2, 'rapid clicks share one fleet retry');
      assert.equal(find(page.render(), 'Button', 'Retrying…').loading, true);
      assert.equal(find(page.render(), 'Button', 'Retrying…').disabled, true);
      await page.answer(page.requests(fleetDetect)[1], { agents: [agentStatus('a', mongo), agentStatus('b', mongo), agentStatus('c'), agentStatus('d')] });
      assert.equal(find(page.render(), 'Button', 'Retry'), undefined);
      assert.equal(toggleFor(page.render(), mongo, 'A').checked, true);
      assert.equal(toggleFor(page.render(), mongo, 'A').disabled, false);
    } else {
      const newer = await settleSwitch(page, 'A', profile, false, [], busyAgents);
      await page.answer(newer, {}, 404);
      assert.equal(toggleFor(page.render(), mongo, 'A'), undefined, '404 removes the entry');
      assert.equal(deleteFor(page.render(), spare), undefined, 'A still counts as running: nobody checked it');
      await page.answer(page.requests(`${base}/assignments`).at(-1), listing([visibleAgent('a', false), ...busyAgents.slice(1)]));
    }
    assert.ok(deleteFor(page.render(), spare));
    assert.ok(deleteFor(page.render(), profile));
  }
});

test('latest assignments read wins and a superseded switch applies its confirmed result', async () => {
  const page = deferredPage();
  await page.ready();
  const first = page.switch(mongo, 'A', true);
  const second = page.switch(mongo, 'B', true);
  const [a, b] = page.requests(`${base}/mongo/assignments`, 'PUT');
  await page.answer(a, { results: [{ status: 'ok' }] });
  const aRead = page.requests(`${base}/assignments`).at(-1);
  await page.answer(b, { results: [{ status: 'ok' }] });
  const bRead = page.requests(`${base}/assignments`).at(-1);
  assert.equal(aRead.signal.aborted, true);
  await page.answer(bRead, listing(fleet, [setting(mongo.id, 'a', true), setting(mongo.id, 'b', true)]));
  await second;
  await page.answer(aRead, listing([visibleAgent('a', true, REASON)]));
  await first;
  assert.equal(toggleFor(page.render(), mongo, 'A').checked, true);
  assert.equal(toggleFor(page.render(), mongo, 'A').disabled, false);
  assert.equal(toggleFor(page.render(), mongo, 'B').checked, true);
  assert.equal(page.requests(agentDetect('a')).length, 1);
  assert.equal(page.requests(agentDetect('b')).length, 1);
});

test('Delete waits for every running agent, also one the fleet detect did not list', async () => {
  const page = deferredPage();
  await page.ready([fleet[0], fleet[1]], [], [agentStatus('a')]);
  assert.equal(deleteFor(page.render(), spare), undefined);
  assert.ok(deleteFor(page.render(), profile), 'a Cloudflare grant is revoked without the agents');
  // The missing agent is checked once on its own, and its answer unlocks Delete.
  assert.ok(find(page.render(), 'span', 'Checking…'));
  assert.equal(page.requests(agentDetect('b')).length, 1);
  await page.answer(page.requests(agentDetect('b'))[0], { agents: [agentStatus('b')] });
  assert.equal(toggleFor(page.render(), mongo, 'B').disabled, false);
  assert.ok(deleteFor(page.render(), spare));
  // An agent that is never found is asked for once, not in a loop.
  const lost = deferredPage();
  await lost.ready([fleet[0], fleet[1]], [], [agentStatus('a')]);
  await lost.answer(lost.requests(agentDetect('b'))[0], {}, 404);
  await lost.answer(lost.requests(`${base}/assignments`).at(-1), listing([fleet[0], fleet[1]]));
  lost.advance(120_000);
  await flush();
  assert.equal(lost.requests(agentDetect('b')).length, 1);
  assert.equal(lost.requests(`${base}/assignments`).length, 2);
  assert.equal(deleteFor(lost.render(), spare), undefined);
  const listed = deferredPage();
  await listed.ready([fleet[0], visibleAgent('b', false)], [], [agentStatus('a')]);
  assert.ok(deleteFor(listed.render(), spare), 'a stopped agent does not lock it');
});

test('a Cloudflare switch stays locked until the read that superseded its own shows the new state', async () => {
  for (const on of [true, false]) {
    const page = deferredPage();
    const before = on ? [] : [setting(profileId, 'a', true)];
    await page.ready(fleet, before);
    const first = page.switch(profile, 'A', on);
    const second = page.switch(mongo, 'B', true);
    await page.answer(page.requests(`${base}/${profileId}/assignments`, 'PUT')[0], { results: [{ status: 'ok' }] });
    const own = page.requests(`${base}/assignments`).at(-1);
    await page.answer(page.requests(`${base}/mongo/assignments`, 'PUT')[0], { results: [{ status: 'ok' }] });
    assert.equal(own.signal.aborted, true);
    await page.answer(own, {}, 503); // a browser rejects an aborted read; here it just ends
    assert.equal(toggleFor(page.render(), profile, 'A').disabled, true, 'never interactive with the old value');
    const newest = page.requests(`${base}/assignments`).at(-1);
    await page.answer(newest, listing(fleet, [...(on ? [setting(profileId, 'a', true)] : []), setting(mongo.id, 'b', true)]));
    await Promise.all([first, second]);
    assert.equal(toggleFor(page.render(), profile, 'A').checked, on);
    assert.equal(toggleFor(page.render(), profile, 'A').disabled, false);
  }
});

test('the read after a switch can be the one that sees a job end, and the fleet is checked again', async () => {
  const page = deferredPage();
  const busyAgents = [fleet[0], visibleAgent('b', true, REASON)];
  await page.ready(busyAgents, [], [agentStatus('a'), { ...agentStatus('b'), error: 'Unreachable' }]);
  await settleSwitch(page, 'A', mongo, true, [setting(mongo.id, 'a', true)], [fleet[0], fleet[1]]);
  page.render();
  await flush();
  const again = page.requests(fleetDetect);
  assert.equal(again.length, 2);
  await page.answer(again[1], { agents: [agentStatus('a', mongo), agentStatus('b')] });
  // A is checked by its own read when that one started later; B always comes from the fleet.
  assert.equal(toggleFor(page.render(), mongo, 'B').disabled, false);
});
