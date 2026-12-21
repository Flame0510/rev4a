#!/usr/bin/env node
/**
 * BUG-90: the Skills editor may only save over a SKILL.md it has read.
 *
 * Runs the real app/skills/PageClient.tsx in a VM, with small stand-ins for the React hooks and the UI
 * primitives. The stand-in re-renders on every state change, so each click hits what is on screen at
 * that moment, and every read, save and delete is a promise the case settles when it wants to.
 *
 * INVARIANT, checked on every POST of every case: no POST carries a text that was not derived from a
 * successful read of that same file (path + container). The text sent must start with what such a read
 * returned and hold no other file's text.
 *
 * Usage: node scripts/test-skill-editor.mjs [path/to/another/PageClient.tsx]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const sourcePath = process.argv[2] ?? new URL('../app/skills/PageClient.tsx', import.meta.url);
const script = new vm.Script(`(function (exports, require) { ${ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText}\n})`);

// ─── Fixtures ────────────────────────────────────────────────────────────────

const WS_PATH = '/ws/skills/demo/SKILL.md';
const workspace = (agent) => ({
  name: 'demo', type: 'workspace', agentId: agent.toLowerCase(), agentName: agent,
  containerName: `agent-${agent.toLowerCase()}`, skillMdPath: WS_PATH,
});
const ALICE = workspace('Alice');
const BOB = workspace('Bob');
const BUNDLED = { name: 'weather', type: 'bundled', skillMdPath: '/bundled/weather/SKILL.md' };
const MANAGED = { name: 'rev4a', type: 'shared', managed: true, skillMdPath: '/shared/rev4a/SKILL.md' };
const BARE = { name: 'bare', type: 'shared' };
const SKILLS = [ALICE, BOB, BUNDLED, MANAGED, BARE];

const fileKey = (path, containerName) => `${containerName || 'host'}:${path}`;
/** Each file's text names the file, so another file's text in a POST cannot go unnoticed. */
const textOf = (skill) => `# [[${fileKey(skill.skillMdPath, skill.containerName)}]]\n`;
const labelOf = (skill) => (skill.agentId ? `agent:${skill.agentName}` : skill.type);

// ─── React and UI stand-ins ──────────────────────────────────────────────────

const Fragment = Symbol('Fragment');
const jsx = (type, props) => ({ type, props: props ?? {} });

const ui = {
  Button: ({ children, loading, disabled, onClick }) => jsx('button', { disabled: !!(disabled || loading), onClick, children }),
  Pill: ({ children }) => jsx('span', { children }),
  LoadingSpinner: ({ label }) => jsx('div', { 'data-spinner': true, children: label }),
  ListContainer: ({ children }) => jsx('div', { children }),
  ListItem: ({ children, onClick }) => jsx('button', { 'data-item': true, onClick, children }),
  ConfirmModal: ({ open, onClose, onConfirm }) => (open ? jsx('div', {
    children: [jsx('button', { onClick: onClose, children: 'CLOSE MODAL' }), jsx('button', { onClick: onConfirm, children: 'CONFIRM' })],
  }) : null),
};

function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (typeof node !== 'object') return [String(node)];
  if (node.type === Fragment) return expand(node.props.children);
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return [{ type: node.type, props: node.props, children: expand(node.props.children) }];
}

const findAll = (nodes, match) => nodes.flatMap((node) => (typeof node === 'string' ? [] : [
  ...(match(node) ? [node] : []),
  ...findAll(node.children, match),
]));
const textContent = (node) => (typeof node === 'string' ? node : node.children.map(textContent).join(''));
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };

function createRuntime(load) {
  const hooks = [];
  let cursor = 0;
  let dirty = true;
  let mounted = true;
  let tree = [];
  let Component;
  const changed = (before, after) => !before || !after || before.some((value, i) => !Object.is(value, after[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!hooks[i]) {
        const hook = { value: typeof initial === 'function' ? initial() : initial };
        hook.set = (next) => {
          if (!mounted) return;
          const value = typeof next === 'function' ? next(hook.value) : next;
          if (!Object.is(value, hook.value)) { hook.value = value; dirty = true; }
        };
        hooks[i] = hook;
      }
      return [hooks[i].value, hooks[i].set];
    },
    useRef(initial) {
      const i = cursor++;
      hooks[i] ??= { current: initial };
      return hooks[i];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!hooks[i] || changed(hooks[i].deps, deps)) hooks[i] = { fn, deps };
      return hooks[i].fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!hooks[i] || changed(hooks[i].deps, deps)) hooks[i] = { effect: true, deps, pending: fn, cleanup: hooks[i]?.cleanup };
    },
  };
  Component = load(react);

  function screen() {
    for (let renders = 0; mounted && dirty; renders++) {
      assert.ok(renders < 20, 'render loop');
      dirty = false;
      cursor = 0;
      tree = expand(Component({}));
      for (const hook of hooks) {
        if (!hook?.effect || !hook.pending) continue;
        const effect = hook.pending;
        hook.pending = null;
        hook.cleanup?.();
        hook.cleanup = effect();
      }
    }
    return tree;
  }

  function unmount() {
    screen();
    mounted = false;
    for (const hook of hooks) if (hook?.effect) hook.cleanup?.();
    tree = [];
  }

  return { screen, unmount };
}

// ─── The page under test ─────────────────────────────────────────────────────

/** `honourAbort: false` delivers answers the page aborted, as one already on the wire would be. */
async function openPage({ honourAbort = true } = {}) {
  const calls = [];
  const reads = new Map();
  const violations = [];

  const response = (status, raw) => ({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(raw) });

  function fakeFetch(url, options = {}) {
    if (url === '/api/skills') return Promise.resolve(response(200, JSON.stringify({ skills: SKILLS })));
    const parsed = new URL(url, 'http://test');
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const params = Object.fromEntries(parsed.searchParams);
    const file = method === 'GET' ? fileKey(params.path, params.containerName) : fileKey(body.skillPath, body.containerName);
    const call = { method, url: parsed.pathname, params, body, file, signal: options.signal };
    calls.push(call);
    if (method === 'POST') {
      assert.equal(call.url, '/api/skills/save');
      const derived = (reads.get(file) ?? []).some((text) => body.content.startsWith(text));
      const foreign = (body.content.match(/\[\[[^\]]+\]\]/g) ?? []).filter((marker) => marker !== `[[${file}]]`);
      if (!derived || foreign.length) violations.push({ file, content: body.content });
    }
    return new Promise((resolve, reject) => {
      const aborted = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      if (honourAbort) {
        if (options.signal?.aborted) aborted();
        options.signal?.addEventListener('abort', aborted);
      }
      call.answerRaw = async (status, raw) => {
        if (method === 'GET' && status >= 200 && status < 300 && !(honourAbort && options.signal?.aborted)) {
          let content;
          try { content = JSON.parse(raw)?.content; } catch { /* not a read */ }
          if (typeof content === 'string') reads.set(file, [...(reads.get(file) ?? []), content]);
        }
        resolve(response(status, raw));
        await settle();
      };
      call.answer = (status, json) => call.answerRaw(status, JSON.stringify(json));
      call.fail = async (message) => { reject(new TypeError(message)); await settle(); };
    });
  }

  const context = vm.createContext({
    fetch: fakeFetch, AbortController, URLSearchParams, setTimeout: () => 0,
  });
  const runtime = createRuntime((react) => {
    const exports = {};
    const modules = {
      react,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment },
      '../design-system': { useResponsive: () => false },
      '../components/ui': ui,
    };
    script.runInContext(context)(exports, (name) => {
      assert.ok(Object.hasOwn(modules, name), `unexpected import: ${name}`);
      return modules[name];
    });
    return exports.default;
  });

  const all = (match) => findAll(runtime.screen(), match);
  const buttons = (label) => all((node) => node.type === 'button' && textContent(node) === label);

  const page = {
    calls,
    reads: () => calls.filter((call) => call.method === 'GET'),
    saves: () => calls.filter((call) => call.method === 'POST'),
    lastRead: () => page.reads().at(-1),
    lastSave: () => page.saves().at(-1),
    button: (label) => buttons(label)[0],
    textarea: () => all((node) => node.type === 'textarea')[0],
    shown: () => all((node) => node.type === 'pre').map(textContent)[0],
    alert: () => all((node) => node.props.role === 'alert').map(textContent).join(' '),
    toast: () => all((node) => node.props.style?.position === 'fixed').map(textContent).join(' '),
    loading: () => all((node) => node.props['data-spinner']).length > 0,
    body: () => runtime.screen().map(textContent).join(''),
    async unmount() { runtime.unmount(); await settle(); },

    /** Click a skill in the list; returns the read it started, if any. */
    async select(skill) {
      const item = all((node) => node.props['data-item']).find((node) => {
        const spans = findAll(node.children, (child) => child.type === 'span').map(textContent);
        return spans.includes(skill.name) && spans.includes(labelOf(skill));
      });
      assert.ok(item, `list item ${skill.name} ${labelOf(skill)}`);
      const before = page.reads().length;
      item.props.onClick();
      await settle();
      return page.reads()[before];
    },
    /** A user's click: a disabled button does nothing. */
    async click(label) {
      const button = page.button(label);
      assert.ok(button, `button ${label} is on screen`);
      if (!button.props.disabled) button.props.onClick();
      await settle();
    },
    /** Calls a handler directly, past a disabled or vanished button. */
    async force(button) {
      button.props.onClick();
      await settle();
    },
    async type(more) {
      const area = page.textarea();
      assert.ok(area, 'textarea is on screen');
      if (!area.props.disabled) area.props.onChange({ target: { value: area.props.value + more } });
      await settle();
    },
    async editAndSave(more) {
      await page.click('EDIT SKILL.MD');
      await page.type(more);
      await page.click('SAVE');
      return page.lastSave();
    },
    /** What an operator does who does not notice the file was never read. */
    async tryToSave() {
      if (page.button('EDIT SKILL.MD')) await page.click('EDIT SKILL.MD');
      if (page.textarea()) await page.type('typed by the operator');
      if (page.button('SAVE')) await page.click('SAVE');
      page.assertSafe();
    },
    /** EDIT is there, disabled, and its handler refuses too. */
    async assertBlocked() {
      const edit = page.button('EDIT SKILL.MD');
      assert.ok(edit, 'EDIT SKILL.MD stays visible');
      assert.equal(edit.props.disabled, true, 'EDIT SKILL.MD is disabled');
      await page.force(edit);
      assert.equal(page.textarea(), undefined, 'the EDIT handler refuses');
      assert.equal(page.button('SAVE'), undefined);
    },
    assertSafe() {
      assert.deepEqual(violations, [], 'a POST carried text that was not derived from a successful read of that file');
    },
  };
  runtime.screen(); // mount: the effect starts the list read
  await settle();
  return page;
}

function scenario(name, run) {
  test(name, async () => {
    const pages = [];
    await run(async (options) => {
      const page = await openPage(options);
      pages.push(page);
      return page;
    });
    for (const page of pages) page.assertSafe();
  });
}

const saved = (skill, content) => ({ skillPath: skill.skillMdPath, content, containerName: skill.containerName });
const ALICE_FILE = 'SKILL.md of "demo" (agent:Alice)';

/** Select a skill, read it, change the text and press SAVE; the POST is left unanswered. */
async function startSave(page, skill = ALICE, more = 'v2') {
  await (await page.select(skill)).answer(200, { content: textOf(skill) });
  return page.editAndSave(more);
}

// ─── Failed and slow reads ───────────────────────────────────────────────────
// Invariant of each case: no POST carries a text that was not derived from a successful read of that file.

for (const [name, answer, message] of [
  ['404', (read) => read.answer(404, { error: 'Skill not found in Alice' }), 'Skill not found in Alice'],
  ['500', (read) => read.answer(500, { error: 'docker is not answering' }), 'docker is not answering'],
  ['an error status without a message', (read) => read.answer(502, {}), 'HTTP 502'],
  ['an error object without primitive conversion', (read) => read.answer(502, { error: { toString: null, valueOf: null } }), 'HTTP 502'],
  ['a whitespace-only message', (read) => read.answer(502, { error: ' ' }), 'HTTP 502'],
  ['an error status with content', (read) => read.answer(500, { content: 'half a file' }), 'HTTP 500'],
  ['200 without content', (read) => read.answer(200, {}), 'HTTP 200'],
  ['200 with null content', (read) => read.answer(200, { content: null }), 'HTTP 200'],
  ['200 with a numeric content', (read) => read.answer(200, { content: 7 }), 'HTTP 200'],
  ['200 with a JSON null body', (read) => read.answer(200, null), 'HTTP 200'],
  ['200 with a body that is not JSON', (read) => read.answerRaw(200, '<html>login</html>'), 'HTTP 200'],
  ['504 with a body that is not JSON', (read) => read.answerRaw(504, '<html>timeout</html>'), 'HTTP 504'],
  ['a network error', (read) => read.fail('Failed to fetch'), 'Failed to fetch'],
]) {
  scenario(`a failed read cannot be edited: ${name}`, async (open) => {
    const page = await open();
    await answer(await page.select(ALICE));
    await page.tryToSave();
    await page.assertBlocked();
    assert.ok(page.alert().includes(`Could not read SKILL.md: ${message}`), page.alert());
    assert.ok(page.button('Retry'));
    assert.equal(page.loading(), false);
    assert.equal(page.shown(), undefined);
    assert.equal(page.saves().length, 0);
  });
}

scenario('EDIT pressed during a slow read does nothing', async (open) => {
  const page = await open();
  const read = await page.select(ALICE);
  assert.equal(page.loading(), true);
  await page.click('EDIT SKILL.MD');
  await read.answer(200, { content: textOf(ALICE) });
  if (page.textarea()) {
    await page.type('typed by the operator');
    await page.click('SAVE');
  }
  page.assertSafe();
  assert.equal(page.saves().length, 0);
  assert.equal(page.button('EDIT SKILL.MD').props.disabled, false);
  await page.editAndSave('v2');
  assert.deepEqual(page.lastSave().body, saved(ALICE, `${textOf(ALICE)}v2`));
});

scenario('EDIT is disabled while the read runs', async (open) => {
  const page = await open();
  await page.select(ALICE);
  await page.tryToSave();
  await page.assertBlocked();
  assert.equal(page.saves().length, 0);
});

scenario('Retry reads the same file again and unlocks the editor when it succeeds', async (open) => {
  const page = await open();
  const first = await page.select(ALICE);
  await first.answer(404, { error: 'Skill not found in Alice' });
  await page.tryToSave();
  await page.click('Retry');
  assert.equal(page.reads().length, 2);
  assert.deepEqual(page.lastRead().params, first.params);
  assert.equal(page.alert(), '');
  await page.assertBlocked();
  await page.lastRead().answer(200, { content: textOf(ALICE) });
  assert.equal(page.shown(), textOf(ALICE));
  assert.equal(page.button('Retry'), undefined);
  await page.editAndSave('v2');
  assert.deepEqual(page.lastSave().body, saved(ALICE, `${textOf(ALICE)}v2`));
});

scenario('a Retry that fails says why and stays locked', async (open) => {
  const page = await open();
  await (await page.select(ALICE)).answer(404, { error: 'Skill not found in Alice' });
  await page.click('Retry');
  await page.lastRead().answer(500, { error: 'still broken' });
  await page.tryToSave();
  await page.assertBlocked();
  assert.equal(page.alert(), '⚠ Could not read SKILL.md: still broken');
  await page.click('Retry');
  assert.equal(page.reads().length, 3);
  assert.equal(page.saves().length, 0);
});

scenario('an empty file says so and can be edited; the route still refuses empty text', async (open) => {
  const page = await open();
  await (await page.select(ALICE)).answer(200, { content: '' });
  assert.ok(page.body().includes('SKILL.md is empty'));
  assert.equal(page.alert(), '');
  await page.click('EDIT SKILL.MD');
  assert.equal(page.textarea().props.value, '');
  await page.click('SAVE');
  assert.deepEqual(page.lastSave().body, saved(ALICE, ''));
  await page.lastSave().answer(400, { error: 'Missing skillPath or content' });
  assert.equal(page.toast(), 'Error: Missing skillPath or content');
  assert.equal(page.textarea().props.value, '');
  await page.type('# new');
  await page.click('SAVE');
  await page.lastSave().answer(200, { ok: true });
  assert.equal(page.textarea(), undefined);
  assert.equal(page.shown(), '# new');
});

// ─── Superseded reads ────────────────────────────────────────────────────────

scenario('A slow then B: the aborted read of A leaves the read of B alone', async (open) => {
  const page = await open();
  const a = await page.select(ALICE);
  const b = await page.select(BOB);
  assert.equal(a.signal.aborted, true);
  await page.tryToSave();
  assert.equal(page.loading(), true, 'B is still loading');
  await page.assertBlocked();
  await b.answer(200, { content: textOf(BOB) });
  await a.answer(200, { content: textOf(ALICE) });
  assert.equal(page.shown(), textOf(BOB));
  await page.editAndSave('v2');
  assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}v2`));
});

for (const order of ['A first', 'B first']) {
  for (const outcome of ['succeeds', 'fails']) {
    scenario(`late answers, ${order}, A ${outcome}: only the newest read changes the panel`, async (open) => {
      const page = await open({ honourAbort: false });
      const a = await page.select(ALICE);
      const b = await page.select(BOB);
      const answerA = () => (outcome === 'succeeds'
        ? a.answer(200, { content: textOf(ALICE) })
        : a.answer(404, { error: 'Skill not found in Alice' }));
      if (order === 'A first') {
        await answerA();
        await page.tryToSave();
        assert.equal(page.loading(), true, 'B is still loading');
        assert.equal(page.alert(), '');
        await page.assertBlocked();
        await b.answer(200, { content: textOf(BOB) });
      } else {
        await b.answer(200, { content: textOf(BOB) });
        await answerA();
      }
      const seen = { alert: page.alert(), shown: page.shown() };
      await page.editAndSave('v2');
      page.assertSafe();
      assert.deepEqual(seen, { alert: '', shown: textOf(BOB) });
      assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}v2`));
    });
  }
}

scenario('B failed and A answers late: the text of A never appears', async (open) => {
  const page = await open({ honourAbort: false });
  const a = await page.select(ALICE);
  const b = await page.select(BOB);
  await b.answer(404, { error: 'Skill not found in Bob' });
  await a.answer(200, { content: textOf(ALICE) });
  await page.tryToSave();
  await page.assertBlocked();
  assert.equal(page.alert(), '⚠ Could not read SKILL.md: Skill not found in Bob');
  assert.equal(page.shown(), undefined);
  assert.equal(page.saves().length, 0);
});

scenario('the same skill name in two containers is two files', async (open) => {
  const page = await open();
  await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
  await page.click('EDIT SKILL.MD');
  await page.type('unsaved');
  const b = await page.select(BOB);
  assert.deepEqual(b.params, { path: WS_PATH, containerName: 'agent-bob' });
  assert.equal(page.textarea(), undefined, 'the editor of Alice closed');
  assert.equal(page.shown(), undefined);
  await page.tryToSave();
  await b.answer(200, { content: textOf(BOB) });
  await page.editAndSave('v2');
  assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}v2`));
  await page.lastSave().answer(200, { ok: true });
  await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
  await page.editAndSave('v3');
  assert.deepEqual(page.lastSave().body, saved(ALICE, `${textOf(ALICE)}v3`));
});

// ─── Saving ──────────────────────────────────────────────────────────────────

scenario('while a save runs nothing can be typed, cancelled or saved twice', async (open) => {
  const page = await open();
  await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
  await page.click('EDIT SKILL.MD');
  await page.type('v2');
  const save = page.button('SAVE');
  await page.force(save);
  await page.force(save);
  assert.equal(page.saves().length, 1);
  assert.equal(page.textarea().props.disabled, true);
  assert.equal(page.button('CANCEL').props.disabled, true);
  assert.equal(page.button('SAVING…').props.disabled, true);
  await page.force(page.button('SAVING…'));
  assert.equal(page.saves().length, 1);
  await page.lastSave().answer(200, { ok: true });
  assert.equal(page.toast(), 'SKILL.md saved');
  assert.equal(page.textarea(), undefined);
  assert.equal(page.shown(), `${textOf(ALICE)}v2`);
  assert.equal(page.reads().length, 1);
  assert.equal(page.button('EDIT SKILL.MD').props.disabled, false);
});

for (const [name, answer, message] of [
  ['an error status', (save) => save.answer(500, { error: 'disk full' }), 'disk full'],
  ['an error status that claims ok', (save) => save.answer(500, { ok: true }), 'HTTP 500'],
  ['an error object without primitive conversion', (save) => save.answer(502, { error: { toString: null, valueOf: null } }), 'HTTP 502'],
  ['200 without ok', (save) => save.answer(200, { ok: false, error: 'refused' }), 'refused'],
  ['200 with a truthy non-boolean ok', (save) => save.answer(200, { ok: 'false', error: 'refused' }), 'refused'],
  ['a body that is not JSON', (save) => save.answerRaw(502, '<html>bad gateway</html>'), 'HTTP 502'],
  ['a network error', (save) => save.fail('Failed to fetch'), 'Failed to fetch'],
]) {
  scenario(`a failed save keeps the editor and the text: ${name}`, async (open) => {
    const page = await open();
    await answer(await startSave(page));
    assert.equal(page.toast(), `Error: ${message}`);
    assert.equal(page.textarea().props.value, `${textOf(ALICE)}v2`);
    assert.equal(page.textarea().props.disabled, false);
    await page.click('SAVE');
    assert.deepEqual(page.lastSave().body, saved(ALICE, `${textOf(ALICE)}v2`));
  });
}

for (const [outcome, answer, toast] of [
  ['ok', (save) => save.answer(200, { ok: true }), `${ALICE_FILE} saved`],
  ['failed', (save) => save.answer(500, { error: 'disk full' }), `Error saving ${ALICE_FILE}: disk full`],
]) {
  scenario(`save A, select B before the answer (${outcome}), B still loading`, async (open) => {
    const page = await open();
    const save = await startSave(page);
    const b = await page.select(BOB);
    await answer(save);
    assert.equal(page.toast(), toast);
    assert.equal(page.loading(), true);
    assert.equal(page.shown(), undefined);
    assert.equal(b.signal.aborted, false);
    await page.tryToSave();
    await b.answer(200, { content: textOf(BOB) });
    assert.equal(page.shown(), textOf(BOB));
    assert.equal(page.reads().length, 2);
    await page.editAndSave('mine');
    assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}mine`));
  });

  scenario(`save A, select B before the answer (${outcome}), B loaded`, async (open) => {
    const page = await open();
    const save = await startSave(page);
    await (await page.select(BOB)).answer(200, { content: textOf(BOB) });
    await answer(save);
    const seen = { toast: page.toast(), shown: page.shown(), textarea: page.textarea(), reads: page.reads().length };
    await page.editAndSave('mine');
    page.assertSafe();
    assert.deepEqual(seen, { toast, shown: textOf(BOB), textarea: undefined, reads: 2 });
    assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}mine`));
  });

  scenario(`save A, open the editor of B before the answer (${outcome})`, async (open) => {
    const page = await open();
    const save = await startSave(page);
    await (await page.select(BOB)).answer(200, { content: textOf(BOB) });
    await page.click('EDIT SKILL.MD');
    const during = { textarea: page.textarea().props.disabled, save: page.button('SAVING…')?.props.disabled };
    assert.equal(page.saves().length, 1);
    await answer(save);
    if (!page.textarea()) await page.tryToSave();
    assert.deepEqual(during, { textarea: true, save: true });
    assert.equal(page.toast(), toast);
    assert.equal(page.textarea().props.value, textOf(BOB));
    assert.equal(page.textarea().props.disabled, false);
    await page.type('mine');
    await page.click('SAVE');
    assert.deepEqual(page.lastSave().body, saved(BOB, `${textOf(BOB)}mine`));
  });

  scenario(`save A, select a skill without SKILL.md before the answer (${outcome})`, async (open) => {
    const page = await open();
    const save = await startSave(page);
    await page.select(BARE);
    await answer(save);
    assert.equal(page.toast(), toast);
    assert.ok(page.body().includes('no SKILL.md found for this skill'));
    assert.equal(page.shown(), undefined);
    assert.equal(page.reads().length, 1);
  });
}

for (const meanwhile of ['returned the old text', 'is still running', 'failed']) {
  scenario(`A, B, A during a save, the second read of A ${meanwhile}: A is read again`, async (open) => {
    const page = await open({ honourAbort: false });
    const save = await startSave(page);
    await (await page.select(BOB)).answer(200, { content: textOf(BOB) });
    const stale = await page.select(ALICE);
    if (meanwhile === 'returned the old text') {
      await stale.answer(200, { content: textOf(ALICE) });
      await page.click('EDIT SKILL.MD');
      assert.equal(page.textarea().props.disabled, true, 'nothing can be typed into the old text');
    }
    if (meanwhile === 'failed') await stale.answer(500, { error: 'busy' });
    await save.answer(200, { ok: true });
    assert.equal(page.toast(), 'SKILL.md saved');
    assert.equal(page.reads().length, 4);
    assert.deepEqual(page.lastRead().params, { path: WS_PATH, containerName: 'agent-alice' });
    assert.equal(page.textarea(), undefined, 'the editor on the old text closed');
    await page.assertBlocked();
    if (meanwhile === 'is still running') {
      await stale.answer(200, { content: textOf(ALICE) });
      assert.equal(page.loading(), true, 'the superseded read changes nothing');
      await page.assertBlocked();
    }
    await page.lastRead().answer(200, { content: `${textOf(ALICE)}v2` });
    assert.equal(page.shown(), `${textOf(ALICE)}v2`);
    await page.editAndSave('v3');
    assert.deepEqual(page.lastSave().body, saved(ALICE, `${textOf(ALICE)}v2v3`));
  });
}

scenario('A, B, A during a save that fails: the text read meanwhile stays', async (open) => {
  const page = await open();
  const save = await startSave(page);
  await page.select(BOB);
  await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
  await save.answer(500, { error: 'disk full' });
  assert.equal(page.toast(), 'Error: disk full');
  assert.equal(page.reads().length, 3);
  assert.equal(page.shown(), textOf(ALICE));
});

// ─── Read-only and missing files ─────────────────────────────────────────────

for (const skill of [BUNDLED, MANAGED]) {
  scenario(`a ${skill.managed ? 'managed' : 'bundled'} skill stays read-only`, async (open) => {
    const page = await open();
    await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
    const editAlice = page.button('EDIT SKILL.MD');
    await page.click('EDIT SKILL.MD');
    const read = await page.select(skill);
    assert.deepEqual(read.params, { path: skill.skillMdPath });
    await read.answer(200, { content: textOf(skill) });
    assert.equal(page.shown(), textOf(skill));
    assert.equal(page.button('EDIT SKILL.MD'), undefined);
    assert.equal(page.button('SAVE'), undefined);
    assert.equal(page.textarea(), undefined);
    // A click handler left over from the previous skill cannot open it either.
    await page.force(editAlice);
    assert.equal(page.textarea(), undefined);
    assert.equal(page.saves().length, 0);
  });

  scenario(`a ${skill.managed ? 'managed' : 'bundled'} skill shows why it could not be read`, async (open) => {
    const page = await open();
    await (await page.select(skill)).answer(403, { error: 'Host path not in allowed skill roots' });
    assert.equal(page.alert(), '⚠ Could not read SKILL.md: Host path not in allowed skill roots');
    assert.equal(page.button('EDIT SKILL.MD'), undefined);
  });
}

scenario('a skill without skillMdPath is not read and cannot be edited', async (open) => {
  const page = await open({ honourAbort: false });
  const a = await page.select(ALICE);
  assert.equal(await page.select(BARE), undefined);
  assert.equal(a.signal.aborted, true);
  await a.answer(200, { content: textOf(ALICE) });
  assert.ok(page.body().includes('no SKILL.md found for this skill'));
  assert.equal(page.shown(), undefined);
  assert.equal(page.loading(), false);
  assert.equal(page.button('EDIT SKILL.MD'), undefined);
  assert.equal(page.saves().length, 0);
});

// ─── Leaving the page and deleting ───────────────────────────────────────────

scenario('leaving the page aborts the running read', async (open) => {
  const page = await open();
  const read = await page.select(ALICE);
  await page.unmount();
  assert.equal(read.signal.aborted, true);
});

scenario('leaving the page during a save starts no new read', async (open) => {
  const page = await open();
  const save = await startSave(page);
  await page.select(BOB);
  await page.select(ALICE);
  await page.unmount();
  await save.answer(200, { ok: true });
  assert.equal(page.reads().length, 3);
});

scenario('deleting the selected skill aborts its read', async (open) => {
  const page = await open({ honourAbort: false });
  const read = await page.select(ALICE);
  await page.click('DELETE');
  await page.click('CONFIRM');
  await page.calls.at(-1).answer(200, { ok: true });
  assert.equal(read.signal.aborted, true);
  await read.answer(200, { content: textOf(ALICE) });
  assert.ok(page.body().includes('← select a skill'));
  assert.equal(page.shown(), undefined);
  assert.equal(page.saves().length, 0);
});

scenario('a delete that ends after another skill was selected leaves that one alone', async (open) => {
  const page = await open();
  await (await page.select(ALICE)).answer(200, { content: textOf(ALICE) });
  await page.click('DELETE');
  await page.click('CONFIRM');
  const deletion = page.calls.at(-1);
  await page.click('CLOSE MODAL');
  const b = await page.select(BOB);
  await deletion.answer(200, { ok: true });
  assert.equal(b.signal.aborted, false);
  await b.answer(200, { content: textOf(BOB) });
  assert.equal(page.shown(), textOf(BOB));
});
