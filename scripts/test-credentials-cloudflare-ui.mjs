#!/usr/bin/env node
/** Run the Credentials page and Cloudflare controls with deferred fetches and a fake clock. */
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
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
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
    './CloudflareProfileControls': 'app/credentials/CloudflareProfileControls.tsx',
    '@/lib/credentials/cloudflare-profile': 'lib/credentials/cloudflare-profile.ts',
  };
  function load(file) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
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
  if (node?.type === type && (label === undefined || node.props.children === label) && filter(node.props)) return node.props;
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
      if (url === `${base}/detect`) return response(detected);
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
      assert.deepEqual(requests, [{ agent: agentId, enabled: true, mode: 'env' }]);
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
      if (url === `${base}/detect`) return response(seen);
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
    assert.deepEqual(requests, [{ agent: agentId, enabled: false, held: false, mode: 'env' }]);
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
    if (url === `${base}/detect`) return response(detected);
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
