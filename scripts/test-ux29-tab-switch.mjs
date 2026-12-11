#!/usr/bin/env node
/** Drive the production components with controlled hooks, requests and JSX. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const scripts = new Map();
const ui = { Button: 'Button', Input: 'Input', Modal: 'Modal' };
const jsx = (type, props) => ({ type, props });

function load(file, imports = {}, globals = {}) {
  if (!scripts.has(file)) {
    const { outputText } = ts.transpileModule(read(file), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    scripts.set(file, new vm.Script(outputText, { filename: file }));
  }
  const exports = {};
  const modules = { 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' }, '../components/ui': ui, ...imports };
  scripts.get(file).runInNewContext({
    exports, AbortController, URLSearchParams, ...globals,
    require(id) {
      assert.ok(Object.hasOwn(modules, id), `Unexpected import ${id} in ${file}`);
      return modules[id];
    },
  });
  return exports;
}

function component(file, name, imports, globals) {
  const slots = [];
  const effects = new Map();
  let cursor, pending, changed;
  const dependenciesChanged = (slot, deps) => !slot || deps.some((value, i) => !Object.is(value, slot.deps[i]));
  const react = {
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (value) => {
        const next = typeof value === 'function' ? value(slots[index].value) : value;
        if (!Object.is(next, slots[index].value)) changed = true;
        slots[index].value = next;
      }];
    },
    useRef(current) {
      const index = cursor++;
      return slots[index] ??= { current };
    },
    useCallback(value, deps) {
      const index = cursor++;
      if (dependenciesChanged(slots[index], deps)) slots[index] = { value, deps };
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = effects.get(index);
      if (dependenciesChanged(previous, deps)) pending.push(() => {
        previous?.cleanup?.();
        effects.set(index, { deps, cleanup: effect() });
      });
    },
  };
  // A function receives this fake React, so a real hook module can share the component's slots.
  const renderComponent = load(file, { react, ...(typeof imports === 'function' ? imports(react) : imports) }, globals)[name];
  return {
    render(props) {
      for (let pass = 0; pass < 10; pass++) {
        cursor = 0;
        pending = [];
        changed = false;
        const tree = renderComponent(props);
        if (changed) continue; // React retries a render-phase state adjustment before committing effects.
        for (const commit of pending) commit();
        if (!changed) return tree;
      }
      assert.fail(`${name} did not settle`);
    },
    // The first render pass for these props, before any effect runs: what React commits first.
    firstPass(props) {
      cursor = 0;
      pending = [];
      changed = false;
      return renderComponent(props);
    },
    suspendEffects() {
      for (const effect of effects.values()) effect.cleanup?.();
      effects.clear();
    },
  };
}

function* nodes(tree) {
  if (Array.isArray(tree)) {
    for (const child of tree) yield* nodes(child);
  } else if (tree?.props) {
    yield tree;
    yield* nodes(tree.props.children);
  }
}

const find = (tree, type, match = () => true) =>
  [...nodes(tree)].find((node) => node.type === type && match(node.props))?.props;
const button = (tree, label) => find(tree, ui.Button, (props) => props.children === label);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function requests() {
  const calls = [];
  const fetch = (url, { signal }) => new Promise((resolve) => {
    // Let even aborted reads resolve so the tests can check for stale writes.
    calls.push({ url, signal, reply: (body, status = 200) => resolve(Response.json(body, { status })) });
  });
  return { calls, fetch };
}

// The spend alerts poll through the real useVisiblePolling (PERF-8), driven by fake timers on a visible page.
const visibleDocument = { hidden: false, addEventListener() {}, removeEventListener() {} };
const pollingHook = (react, globals) => ({
  '@/lib/hooks/useVisiblePolling': load('lib/hooks/useVisiblePolling.ts', { react }, { document: visibleDocument, ...globals }),
});

const cronIds = load('lib/cron-ids.ts');
const navigation = load('lib/control-ui-navigation.ts', { './cron-ids': cronIds });
const tunnelUrl = 'http://localhost:4550/';

function tunnel({ clipboardWorks = true, ...initialProps } = {}) {
  const { calls, fetch } = requests();
  const location = { protocol: 'http:', hostname: 'rev4a.example' };
  const tabs = [];
  let clipboardAttempts = 0;
  const window = { location, isSecureContext: false, open: (path) => tabs.push(path) };
  const document = {
    createElement: () => ({ setAttribute() {}, style: {}, select() {} }),
    body: { appendChild() {}, removeChild() {} },
    execCommand(command) {
      assert.equal(command, 'copy');
      clipboardAttempts++;
      return clipboardWorks;
    },
  };
  const openButton = component('app/agents/BrowserAccessSection.tsx', 'OpenControlUiButton', {
    '../components/Skeleton': {},
    './ControlUiExposureModal': { ControlUiExposureModal: 'ControlUiExposureModal' },
    '@/lib/control-ui-navigation': navigation, '@/lib/cron-ids': cronIds,
  }, { window, fetch });
  const modal = component('app/agents/ControlUiExposureModal.tsx', 'ControlUiExposureModal', {
    '@/lib/control-ui-navigation': navigation,
  }, { window, document, location, fetch });
  const props = { agentId: 'agent_a', ...initialProps };
  const render = (next) => {
    Object.assign(props, next);
    const parent = openButton.render(props);
    return modal.render(find(parent, 'ControlUiExposureModal'));
  };
  const open = () => button(openButton.render(props), 'Open ↗').onClick({});
  open();
  return { calls, tabs, open, render, unmount: modal.suspendEffects, clipboardAttempts: () => clipboardAttempts };
}

for (const outcome of ['Copied', 'manual fallback', 'link error']) {
  test(`an in-flight link keeps its ${outcome} outcome across a tab switch`, async () => {
    const h = tunnel({ active: true, clipboardWorks: outcome !== 'manual fallback' });
    assert.equal(find(h.render(), ui.Modal).open, true);
    button(h.render(), 'Copy tunnel link').onClick();
    const [port, link] = h.calls;
    assert.match(port.url, /\?tunnel=port$/);
    assert.match(link.url, /\?tunnel=1$/);
    assert.equal(button(h.render(), 'Copying…').loading, true);
    assert.equal(find(h.render({ active: false }), ui.Modal).open, false);
    assert.equal(port.signal.aborted, false);
    assert.equal(link.signal.aborted, false);
    port.reply({ port: 4550 });
    if (outcome === 'link error') link.reply({ error: 'Could not issue link' }, 502);
    else link.reply({ url: tunnelUrl, port: 4550 });
    await settle();
    const returned = h.render({ active: true });
    assert.equal(find(returned, ui.Modal).open, true);
    assert.equal(h.calls.length, 2, 'Showing the same warning must not reread the port');
    assert.match(find(returned, ui.Input, (p) => p['aria-label'] === 'SSH tunnel command').value, /4550/);
    if (outcome === 'Copied') assert.equal(button(returned, 'Copied').disabled, false);
    if (outcome === 'manual fallback') assert.equal(find(returned, ui.Input, (p) => p['aria-label'] === 'Text to copy by hand').value, tunnelUrl);
    if (outcome === 'link error') assert.ok(find(returned, 'p', (p) => p.children === 'Could not issue link'));
  });
}

for (const exit of ['close', 'open anyway', 'unmount', 'change agent']) {
  test(`${exit} aborts the port and link requests`, async () => {
    const h = tunnel(); // Agents list, Create Agent and Crons omit the active prop.
    const tree = h.render();
    assert.equal(find(tree, ui.Modal).open, true);
    button(tree, 'Copy tunnel link').onClick();
    const [port, link] = h.calls;
    if (exit === 'unmount') h.unmount();
    else {
      if (exit === 'close') find(tree, ui.Modal).onClose();
      if (exit === 'open anyway') button(tree, 'Open anyway').onClick();
      const closed = h.render(exit === 'change agent' ? { agentId: 'agent_b' } : {});
      assert.equal(find(closed, ui.Modal).open, false);
    }
    assert.equal(port.signal.aborted, true);
    assert.equal(link.signal.aborted, true);
    assert.equal(h.calls.length, 2);
    if (exit === 'open anyway') assert.deepEqual(h.tabs, ['/api/agents/agent_a/open-control-ui']);
    port.reply({ port: 4550 });
    link.reply({ url: tunnelUrl, port: 4550 });
    await settle();
    assert.equal(h.clipboardAttempts(), 0);
  });
}

test('reopening reads the port again and ignores a late result from the closed warning', async () => {
  const h = tunnel();
  button(h.render(), 'Copy tunnel link').onClick();
  find(h.render(), ui.Modal).onClose();
  h.render();
  h.open();
  const reopened = h.render();
  assert.equal(find(reopened, ui.Modal).open, true);
  assert.match(h.calls[2].url, /\?tunnel=port$/);
  button(reopened, 'Copy tunnel link').onClick();
  h.calls[1].reply({ error: 'Old warning failed' }, 502);
  await settle();
  const copying = h.render();
  assert.equal(button(copying, 'Copying…').loading, true);
  assert.equal(find(copying, 'p', (p) => p.children === 'Old warning failed'), undefined);
  h.unmount();
});

test('Resources retains alerts across Activity cleanup and clears them for a new container or agent', async () => {
  const page = read('app/agents/PageClient.tsx');
  assert.match(page, /<Activity mode=\{active \? 'visible' : 'hidden'\}>\s*<AgentSpendAlerts container=\{agent\.name\} agentId=\{agent\.agentId\}/);
  const { calls, fetch } = requests();
  const timers = new Set();
  let reloadAfterSnooze;
  const timerGlobals = {
    // A timeout fires once: firing removes it, as clearing does.
    setTimeout(fn, delay) {
      assert.ok(delay <= 60_000, `poll delay ${delay}`);
      const fire = () => { timers.delete(fire); fn(); };
      timers.add(fire);
      return fire;
    },
    clearTimeout(fire) { timers.delete(fire); },
  };
  const alerts = component('app/system/AgentSpendAlerts.tsx', 'AgentSpendAlerts', react => ({
    '@/lib/apiFetch': { apiFetch: fetch },
    './SnoozeButton': {
      SnoozeButton: 'SnoozeButton',
      useSnooze(onDone) { reloadAfterSnooze = onDone; return { running: null }; },
    },
    ...pollingHook(react, timerGlobals),
  }), timerGlobals);
  const props = { container: 'alpha', agentId: 'agent_a' };
  const show = () => alerts.render(props);
  const note = (message) => ({ message, ts: Date.now(), metric: 'spend.limit', agent: props.agentId });

  assert.equal(show(), null);
  calls[0].reply({ alerts: [note('Original warning')] });
  await settle();
  assert.ok(find(show(), 'span', (p) => p.children === 'Original warning'));
  const [poll] = timers;
  poll();
  alerts.suspendEffects(); // Activity hides the subtree and cleans up effects while keeping hook state.
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(timers.size, 0);
  reloadAfterSnooze();
  assert.equal(calls.length, 2, 'A snooze finishing while hidden must wait for the next visible read');
  assert.ok(find(show(), 'span', (p) => p.children === 'Original warning'));
  assert.equal(calls.length, 3);
  calls[2].reply({ alerts: [] });
  await settle();
  assert.equal(show(), null);
  calls[1].reply({ alerts: [note('Obsolete warning')] });
  await settle();
  assert.equal(show(), null);

  for (const [field, next] of [['container', 'beta'], ['agentId', 'agent_b']]) {
    pollCurrent();
    calls.at(-1).reply({ alerts: [note('Previous target warning')] });
    await settle();
    assert.ok(find(show(), 'span', (p) => p.children === 'Previous target warning'));
    props[field] = next;
    assert.equal(alerts.firstPass(props), null, 'The previous target\'s alert must not reach the first commit');
    assert.equal(show(), null);
    assert.equal(new URL(calls.at(-1).url, 'http://localhost').searchParams.get(field === 'agentId' ? 'agent' : field), next);
  }
  alerts.suspendEffects();

  function pollCurrent() {
    const [tick] = timers;
    tick();
  }
});

test('a kept spend alert past the 24-hour cutoff is not shown on return, even if the refresh fails', async () => {
  const { calls, fetch } = requests();
  let now = 1_000_000_000_000;
  const clock = { now: () => now };
  const timerGlobals = { Date: { now: () => clock.now() }, setTimeout() { return 1; }, clearTimeout() {} };
  const alerts = component('app/system/AgentSpendAlerts.tsx', 'AgentSpendAlerts', react => ({
    '@/lib/apiFetch': { apiFetch: fetch },
    './SnoozeButton': { SnoozeButton: 'SnoozeButton', useSnooze() { return { running: null }; } },
    ...pollingHook(react, timerGlobals),
  }), timerGlobals);
  const props = { container: 'alpha', agentId: 'agent_a' };
  assert.equal(alerts.render(props), null);
  calls[0].reply({ alerts: [{ message: 'Day-old warning', ts: now - 1000, metric: 'spend.limit', agent: 'agent_a' }] });
  await settle();
  assert.ok(find(alerts.render(props), 'span', (p) => p.children === 'Day-old warning'));
  alerts.suspendEffects();
  now += 24 * 3600 * 1000; // The alert is now 24 h + 1 s old.
  assert.equal(alerts.firstPass(props), null);
  assert.equal(alerts.render(props), null);
  calls.at(-1).reply({ error: 'unavailable' }, 503);
  await settle();
  assert.equal(alerts.render(props), null);
  alerts.suspendEffects();
});
