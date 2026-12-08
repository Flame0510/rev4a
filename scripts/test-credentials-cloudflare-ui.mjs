#!/usr/bin/env node
/** Run the Credentials component and polling hook with deferred fetches and a fake clock. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const profileId = 'cloudflare-profile';
const agentId = 'agent_cloudflare';
const authorizeUrl = 'https://mcp.cloudflare.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Foauth%2Fmcp%2Fcallback';
const base = '/api/credentials';
const row = { container: agentId, agentId };
const assignment = { profileId, agentId, enabled: true };
const profile = { id: profileId, providerId: 'cloudflare', label: 'Cloudflare', oauth: { preset: 'Read' } };
const provider = { id: 'cloudflare', label: 'Cloudflare', category: 'cloud', authType: 'oauth-mcp', fields: [] };
const detected = (state) => ({
  agents: [{ ...row, cloudflareState: state, credentials: [{
    providerId: 'cloudflare', present: true, profileId, profileIds: [profileId], method: 'oauth-mcp',
  }] }],
});

function harness(fetch) {
  const slots = [];
  const timers = new Map();
  const effects = [];
  let cursor = 0;
  let timerId = 0;
  let now = 0;
  const input = { value: 'fixture' };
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
    '@/app/components/ui': new Proxy({}, { get: (_, name) => name }),
    '@/app/components/Skeleton': new Proxy({}, { get: (_, name) => name }),
    '@/lib/credentials/native': {},
  };
  const paths = {
    './useCloudflarePolling': 'app/credentials/useCloudflarePolling.ts',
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
      fetch, AbortController, URL, document: { getElementById: () => input },
      setTimeout: (callback, delay) => {
        timers.set(++timerId, { callback, at: now + delay });
        return timerId;
      },
      clearTimeout: (id) => timers.delete(id),
    });
    return exports;
  }
  const Page = load('app/credentials/PageClient.tsx').default;
  return {
    render() {
      cursor = 0;
      const page = Page();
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

function find(node, type, label) {
  if (Array.isArray(node)) return node.map((child) => find(child, type, label)).find(Boolean);
  if (node?.type === type && node.props.children === label) return node.props;
  return node?.props && find(node.props.children, type, label);
}

const response = (data) => Promise.resolve({ ok: true, json: async () => data });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  let authorized = false;
  const detects = [];
  const polls = [];
  const ui = harness((url, opts) => {
    if (url === base) return response({ profiles: [profile], providers: [provider] });
    if (url === `${base}/assignments`) return response({ assignments: [assignment], knownAgents: [agentId], agents: [row] });
    if (url === `${base}/detect`) {
      if (!detects.length || authorized) {
        detects.push({ signal: opts.signal });
        return response(detected(authorized ? 'authorized' : 'unauthenticated'));
      }
      return new Promise((resolve) => detects.push({ signal: opts.signal, resolve }));
    }
    if (url.endsWith('oauth-callback')) {
      authorized = true;
      return response({ state: 'authorized' });
    }
    if (url.includes('oauth-status?')) return new Promise((resolve) => polls.push({ signal: opts.signal, resolve }));
    if (opts.method === 'PUT') return response({
      results: [{ status: 'ok', authorizeUrl, pasteBack: true, oauthState: 'pending-authorization' }],
    });
    assert.fail(`Unexpected fixture request to ${url}`);
  });
  return { ui, detects, polls };
}

async function connect(ui) {
  ui.render();
  await flush();
  await find(ui.render(), 'Button', 'Connect').onClick();
  assert.ok(find(ui.render(), 'Button', 'Finish sign-in'));
}

test('a late detect response cannot undo confirmed paste-back sign-in', async (t) => {
  const { ui, detects, polls } = fixture();
  await connect(ui);
  ui.advance(4_999);
  assert.equal(polls.length, 0);
  ui.advance(1);
  assert.equal(polls.length, 1);
  await find(ui.render(), 'Button', 'Finish sign-in').onClick();
  assert.ok(find(ui.render(), 'Pill', 'Connected'));
  assert.equal(detects[1].signal.aborted, true);
  assert.equal(polls[0].signal.aborted, true);
  detects[1].resolve(await response(detected('unauthenticated')));
  polls[0].resolve(await response({ state: 'unauthenticated' }));
  await flush();
  const page = ui.render();
  assert.ok(find(page, 'Pill', 'Connected'));
  assert.equal(find(page, 'Button', 'Connect'), undefined);
  ui.unmount();
  t.diagnostic('4999 ms → 0 polls, 5000 ms → 1 poll; finish → Connected; late detect and poll → Connected');
});

test('polling expires at ten minutes and aborts on unmount', async (t) => {
  const { ui, polls } = fixture();
  await connect(ui);
  ui.advance(599_999);
  assert.equal(polls.length, 1);
  assert.equal(polls[0].signal.aborted, false);
  assert.ok(find(ui.render(), 'ExternalButtonLink', 'Open Cloudflare'));
  ui.advance(1);
  assert.equal(polls[0].signal.aborted, true);
  assert.equal(find(ui.render(), 'ExternalButtonLink', 'Open Cloudflare'), undefined);
  assert.ok(find(ui.render(), 'Button', 'Connect'));
  await find(ui.render(), 'Button', 'Connect').onClick();
  ui.advance(5_000);
  assert.equal(polls.length, 2);
  ui.unmount();
  assert.equal(polls[1].signal.aborted, true);
  t.diagnostic('600000 ms → poll aborted and consent link cleared; unmount → active poll aborted');
});
