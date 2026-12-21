#!/usr/bin/env node
// The live event stream starts at the present and leaves no gap in the lists. A real events.db file
// behind the real /api/stream and /api/events routes, the real EventBus, dashboard reducer and Event
// history hook; only the clock, the EventSource and React itself are stand-ins.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const compiled = new Map();

// The server from before the stream cursor: the one the delta test keeps inline.
const BASE_ROUTE = vm.runInNewContext(readFileSync(path.join(root, 'scripts/test-sessions-stream-delta.mjs'), 'utf8')
  .match(/const BASE_ROUTE = (`[\s\S]*?\n`);\n/)[1]);

function loadModules(globals, stubs, sources = {}) {
  const context = vm.createContext({ ReadableStream, Response, URL, URLSearchParams, AbortController, TextEncoder, ...globals });
  const modules = new Map();

  function load(name, parent = '') {
    if (Object.hasOwn(stubs, name)) return stubs[name];
    const base = name.startsWith('@/') ? name.slice(2) : path.join(path.dirname(parent), name);
    if (!name.startsWith('.') && !name.startsWith('@/')) return require(name);
    const file = [base, base + '.ts', base + '/index.ts'].find(
      (candidate) => candidate.endsWith('.ts') && (Object.hasOwn(sources, candidate) || existsSync(path.join(root, candidate))),
    );
    assert.ok(file, `Module not found: ${name} from ${parent}`);
    if (modules.has(file)) return modules.get(file);
    if (!compiled.has(file)) {
      const source = sources[file] ?? readFileSync(path.join(root, file), 'utf8');
      const js = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      }).outputText;
      compiled.set(file, new vm.Script(`(function (exports, require) { ${js}\n})`, { filename: file }));
    }
    const exports = {};
    modules.set(file, exports);
    compiled.get(file).runInContext(context)(exports, (specifier) => load(specifier, file));
    return exports;
  }

  return load;
}

const NOW = Date.UTC(2026, 11, 11, 12);
const LIVE = 50;
const PAGE = 30;
const plain = (value) => JSON.parse(JSON.stringify(value));
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

function fakeClock() {
  let now = NOW;
  let nextId = 0;
  const timers = new Map();
  const schedule = (fn, delay, repeat = false) => {
    const id = ++nextId;
    timers.set(id, { fn, due: now + delay, repeat, delay });
    return id;
  };
  return {
    globals: {
      Date: class extends Date { static now() { return now; } },
      setTimeout: schedule,
      clearTimeout: (id) => timers.delete(id),
      setInterval: (fn, delay) => schedule(fn, delay, true),
      clearInterval: (id) => timers.delete(id),
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.due;
        if (timer.repeat) timer.due += timer.delay;
        else timers.delete(id);
        timer.fn();
      }
      now = until;
    },
  };
}

/** Enough of React for one component: queued updates, dependency checks, effects after each render. */
function hooks() {
  const cells = [];
  const effects = [];
  let index = 0;
  let dirty = true;
  let component = () => undefined;
  let view;
  const changed = (before, after) => !before || !after || after.some((value, i) => !Object.is(value, before[i]));
  function stateCell(initial, reduce) {
    const at = index++;
    if (!cells[at]) {
      const cell = { value: initial(), queue: [] };
      cell.dispatch = (action) => { cell.queue.push(action); dirty = true; };
      cells[at] = cell;
    }
    const cell = cells[at];
    for (const action of cell.queue.splice(0)) cell.value = reduce(cell.value, action);
    return [cell.value, cell.dispatch];
  }
  function useMemo(fn, deps) {
    const cell = cells[index++] ??= {};
    if (changed(cell.deps, deps)) Object.assign(cell, { deps, value: fn() });
    return cell.value;
  }
  const react = {
    useState: (initial) => stateCell(
      () => (typeof initial === 'function' ? initial() : initial),
      (value, next) => (typeof next === 'function' ? next(value) : next),
    ),
    useReducer: (reducer, initial) => stateCell(() => initial, reducer),
    useRef: (current) => cells[index++] ??= { current },
    useMemo,
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect(fn, deps) {
      const cell = cells[index++] ??= { effect: true };
      if (changed(cell.deps, deps)) {
        cell.deps = deps;
        effects.push({ cell, fn });
      }
    },
  };
  return {
    react,
    mount(fn) { component = fn; dirty = true; this.flush(); },
    flush() {
      for (let renders = 0; dirty; renders++) {
        assert.ok(renders < 100, 'render loop');
        dirty = false;
        index = 0;
        view = component();
        for (const { cell, fn } of effects.splice(0)) {
          cell.cleanup?.();
          const cleanup = fn();
          cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        }
      }
    },
    view: () => view,
    unmount() {
      for (const cell of cells) if (cell?.effect) cell.cleanup?.();
      cells.length = 0;
      dirty = true;
    },
  };
}

function createSchema(file) {
  const db = new Database(file);
  db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, session_id TEXT NOT NULL,
    type TEXT NOT NULL, data TEXT)`);
  return db;
}

function world(t, { rows = 0, server = 'current' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rev4a-stream-cursor-'));
  const file = path.join(dir, 'events.db');
  const clock = fakeClock();
  let db = createSchema(file);
  let written = 0;
  const insertRows = (target, count, options = {}) => {
    const insert = target.prepare('INSERT INTO events (ts, session_id, type, data) VALUES (?, ?, ?, ?)');
    const ids = [];
    target.transaction(() => {
      for (let i = 0; i < count; i++) {
        ids.push(Number(insert.run(options.ts ?? NOW - 1_000_000 + ++written, options.session ?? 'run', options.type ?? 'session_ended', JSON.stringify(options.data ?? {})).lastInsertRowid));
      }
    })();
    return ids;
  };
  const add = (count, options) => insertRows(db, count, options);
  if (rows) add(rows);

  const sources = [];
  const heldPages = [];
  const pageRequests = [];
  const control = { holdStream: false, holdPages: false, failPages: 0, streamGate: null };
  let pageHandler;
  let streamHandler;

  class Source {
    constructor(url) {
      this.url = url;
      this.queue = [];
      this.frames = [];
      this.controller = new AbortController();
      sources.push(this);
      void this.open();
    }
    async open() {
      const response = await streamHandler({ url: 'http://localhost' + this.url, signal: this.controller.signal });
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        this.queue.push(new TextDecoder().decode(value).slice(6).trim());
      }
    }
    deliver() {
      for (const data of this.queue.splice(0)) {
        this.frames.push(JSON.parse(data));
        this.onmessage?.({ data });
      }
    }
    close() { this.closed = true; this.controller.abort(); }
    error() { this.onerror(); }
    events() { return this.frames.filter(({ type }) => type === 'events'); }
  }

  async function apiFetch(url) {
    if (!url.startsWith('/api/events')) return new Promise(() => {});
    pageRequests.push(url);
    if (control.failPages) {
      control.failPages--;
      return new Response('{}', { status: 500 });
    }
    // The database is read now; the answer may reach the page later.
    const response = await pageHandler({ url: 'http://localhost' + url });
    if (control.holdPages) await new Promise((release) => heldPages.push(release));
    // Deliberately allow an aborted response to finish, exercising the client-side stale guard.
    return response;
  }

  const react = hooks();
  // Stable, like the real hook's refresh callback.
  const refresh = () => {};
  const stubs = {
    react: react.react,
    'next/server': { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) } },
    'next/navigation': { useRouter: () => ({}), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' },
    '@/lib/hooks/useVisiblePolling': { useVisiblePolling: () => refresh },
    '../apiFetch': { apiFetch },
    '@/lib/db': { DB_PATH: file, openDb: () => new Database(file, { readonly: true }) },
    '@/lib/costs-db': { COSTS_DB_PATH: path.join(dir, 'costs.db'), openCostsDb: () => null },
    './costs-db': { openCostsDb: () => null },
    './proxy-usage': { ASSISTANT_AGENT: 'assistant', UNKNOWN_AGENT: 'unknown' },
    '@/lib/agent-costs': {
      dashboardCosts: () => null, readDashboardCosts: () => ({ today: 0 }),
      readDashboardSpendToday: () => ({ cost: 0 }), utcDate: () => '2026-12-11',
    },
    '@/lib/agent-names': { CONTAINER_NAME_RE: /^[\w.-]+$/ },
    '@/lib/rev4a-auth': {
      requireAuthJWT: async (request) => {
        if (request.url.includes('/api/stream')) await control.streamGate;
        return null;
      },
    },
  };
  const load = loadModules({ ...clock.globals, EventSource: Source }, stubs);
  const atRoot = (name) => load(name, 'scripts/test.mjs');
  pageHandler = atRoot('../app/api/events/route.ts').GET;
  if (server === 'current') {
    streamHandler = atRoot('../app/api/stream/route.ts').GET;
  } else {
    const helpers = atRoot('../lib/agent-sessions-db.ts');
    streamHandler = loadModules(clock.globals, {
      ...stubs,
      '@/lib/agent-sessions-db': { ...helpers, costsDbSignature: () => '' },
    }, { 'base-stream-route.ts': BASE_ROUTE })('@/base-stream-route.ts').GET;
  }
  const { Rev4aEventBus: bus } = atRoot('../lib/patterns/EventBus.ts');

  async function settle() {
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      react.flush();
      if (!control.holdStream) for (const source of [...sources]) source.deliver();
      react.flush();
    }
  }

  /** A raw connection, read frame by frame, without the browser side. */
  async function connect(query = '?delta=1') {
    const source = new Source('/api/stream' + query);
    t.after(() => source.close());
    let seen = 0;
    const next = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      source.deliver();
      const frames = source.events().slice(seen);
      seen += frames.length;
      assert.ok(frames.length <= 1, 'one events frame per tick at most');
      return frames[0];
    };
    return { source, next, tick: (ms = 5000) => { clock.advance(ms); return next(); } };
  }

  const w = {
    clock, control, sources, bus, add, pageRequests, settle, connect, unmount: react.unmount,
    db: () => db,
    async mount(group = 'all', agent = 'all') {
      const { useDashboard } = atRoot('../lib/hooks/useDashboard.ts');
      const { useEventHistory } = atRoot('../lib/hooks/useEventHistory.ts');
      react.mount(() => {
        const dashboard = useDashboard();
        const history = useEventHistory(group, agent);
        return { dashboard, history };
      });
      await settle();
    },
    async tick(ms = 5000) {
      clock.advance(ms);
      await settle();
    },
    async releasePages() {
      control.holdPages = false;
      for (const release of heldPages.splice(0)) release();
      await settle();
    },
    async releaseStream() {
      control.holdStream = false;
      await settle();
    },
    /** The connection drops; `missed` runs while there is none, then the EventBus reconnects. */
    async reconnect(missed = () => {}) {
      sources.at(-1).error();
      await missed();
      await w.tick();
      return sources.at(-1);
    },
    replaceDatabase(count, options) {
      db.close();
      const replacement = createSchema(file + '.new');
      insertRows(replacement, count, options);
      replacement.close();
      renameSync(file + '.new', file);
      db = new Database(file);
    },
    /** Every id in the file, as the lists order them. */
    stored: () => db.prepare('SELECT id FROM events ORDER BY ts DESC, id DESC').all().map(({ id }) => id),
    // Copies: the arrays built inside the vm context are not this realm's Array.
    list: () => plain(react.view().dashboard.events.map(({ id }) => id)),
    history: () => react.view().history,
    historyIds: () => plain(react.view().history.rows.map(({ id }) => id)),
    resets: () => sources.flatMap((source) => source.events()).filter(({ reset }) => reset).length,
    async loadMore() {
      react.view().history.loadMore();
      await settle();
    },
    /** The dashboard holds the newest 50; Event history holds a newest stretch without holes. */
    assertLists(label = '') {
      const stored = w.stored();
      assert.deepEqual(w.list(), stored.slice(0, LIVE), `dashboard list ${label}`);
      const shown = w.historyIds();
      assert.ok(shown.length >= Math.min(PAGE, stored.length), `history has a page ${label}: ${shown.length}`);
      assert.deepEqual(shown, stored.slice(0, shown.length), `history without holes ${label}`);
    },
    async assertLoadMore(label = '', pages = 3) {
      for (let i = 0; i < pages && w.history().hasMore; i++) {
        const before = w.historyIds().length;
        await w.loadMore();
        // A full last page offers one more read, which comes back empty and ends the history.
        assert.ok(w.historyIds().length > before || !w.history().hasMore, `Load more advances ${label}`);
        w.assertLists(`after Load more ${label}`);
      }
    },
  };
  t.after(() => {
    react.unmount();
    for (const source of sources) source.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return w;
}

const ids = (frame) => frame?.data.map(({ id }) => id) ?? [];
function assertResume(source, cursor, generation) {
  const params = new URL(source.url, 'http://localhost').searchParams;
  assert.equal(params.get('after'), String(cursor));
  assert.equal(params.get('generation'), generation);
}

for (const count of [0, 1, 49, 50, 51, 5000]) {
  await test(`connect with ${count} retained rows: the newest tail, then a new event on the next tick`, async (t) => {
    const w = world(t, { rows: count });
    const stream = await w.connect();
    const first = await stream.next();
    assert.equal(first.reset, true);
    assert.equal(first.cursor, count);
    assert.match(first.generation, /^[a-f0-9]{64}$/);
    assert.deepEqual(first.snapshot.map(({ id }) => id), w.stored().slice(0, LIVE));
    assert.deepEqual(ids(first), range(Math.max(1, count - LIVE + 1), count));
    const [added] = w.add(1);
    assert.deepEqual(ids(await stream.tick()), [added]);
    assert.equal(await stream.tick(), undefined);
  });
}

for (const order of ['the page read answers first', 'the stream frame arrives first']) {
  await test(`an event written between the /api/events read and the first poll is listed: ${order}`, async (t) => {
    const w = world(t, { rows: 80 });
    let openStream;
    w.control.streamGate = new Promise((resolve) => { openStream = resolve; });
    w.control.holdPages = true;
    await w.mount();
    const [added] = w.add(1);
    openStream();
    if (order === 'the page read answers first') {
      w.control.holdStream = true;
      await w.settle();
      await w.releasePages();
      await w.releaseStream();
    } else {
      await w.settle();
      assert.equal(w.list()[0], added, 'the live frame is on screen');
      await w.releasePages();
    }
    assert.equal(w.list()[0], added);
    assert.equal(w.historyIds()[0], added);
    w.assertLists();
    await w.assertLoadMore();
  });
}

await test('a late /api/events answer merges with what the stream already brought', async (t) => {
  const w = world(t, { rows: 3 });
  w.control.holdPages = true;
  await w.mount();
  const added = w.add(2);
  await w.tick();
  assert.deepEqual(w.list().slice(0, 2), [...added].reverse());
  await w.releasePages();
  assert.deepEqual(w.list(), [5, 4, 3, 2, 1]);
  w.assertLists('ordinary arrivals after the snapshot survive a delayed GET');
});

await test('rows without an id or a ts do not break the order of the list', async (t) => {
  const w = world(t, { rows: 3 });
  await w.mount();
  const data = [{ type: 'no_ts', id: 90 }, { type: 'no_id', ts: NOW }, { type: 'neither' }, { type: 'neither' }];
  w.sources[0].onmessage({ data: JSON.stringify({ type: 'events', data }) });
  await w.settle();
  // Newest first; a missing ts or id sorts last, and a repeated row appears once.
  assert.deepEqual(w.list(), [undefined, 3, 2, 1, 90, undefined].map((id) => id ?? null));
});

for (const missed of [0, 1, 50, 51, 5000]) {
  await test(`reconnect after ${missed} missed events: none missing, no duplicate, reset from 51 on`, async (t) => {
    const w = world(t, { rows: 100 });
    await w.mount();
    await w.loadMore();
    w.assertLists('before the drop');
    const source = await w.reconnect(() => w.add(missed));
    assertResume(source, 100, w.sources[0].events()[0].generation);
    const frames = source.events();
    assert.equal(frames.length, missed ? 1 : 0);
    assert.deepEqual(ids(frames[0]), range(101 + Math.max(0, missed - LIVE), 100 + missed));
    assert.equal(frames[0]?.reset, missed > LIVE ? true : undefined);
    assert.equal(w.resets(), missed > LIVE ? 2 : 1);
    w.assertLists('after the reconnect');
    assert.equal(w.historyIds().length, missed > LIVE ? PAGE : 60 + missed);
    await w.assertLoadMore();
  });
}

for (const burst of [50, 200]) {
  await test(`a burst of ${burst} events within one tick leaves no hole`, async (t) => {
    const w = world(t, { rows: 100 });
    await w.mount();
    w.add(burst);
    await w.tick();
    assert.equal(w.sources[0].events().at(-1).data.length, LIVE);
    assert.equal(w.resets(), burst > LIVE ? 2 : 1);
    w.assertLists();
    await w.assertLoadMore();
    const [added] = w.add(1);
    await w.tick();
    assert.equal(w.list()[0], added);
    w.assertLists('after the burst');
  });
}

await test('a backdated event takes its place by time and never pushes a recent one out', async (t) => {
  const w = world(t, { rows: 100 });
  await w.mount();
  const [recent] = w.add(1);
  const [old] = w.add(1, { ts: NOW - 2_000_000 });
  const [between] = w.add(1, { ts: NOW - 1_000_000 + 95 });
  await w.tick();
  assert.deepEqual(ids(w.sources[0].events().at(-1)), [recent, old, between]);
  assert.equal(w.list()[0], recent);
  assert.ok(!w.list().includes(old), 'older than the newest 50');
  assert.ok(w.list().indexOf(between) > 0);
  w.assertLists();
  assert.ok(!w.historyIds().includes(old), 'waits for Load more');
  await w.assertLoadMore('', 10);
  assert.equal(w.historyIds().at(-1), old);
});

await test('a backdated event outside the newest 50 still reaches the part of Event history already loaded', async (t) => {
  const w = world(t, { rows: 200 });
  await w.mount();
  await w.loadMore();
  await w.loadMore();
  assert.equal(w.historyIds().length, 90);
  // Between the 70th and the 71st newest rows: out of the dashboard list, inside the history on screen.
  const [old] = w.add(1, { ts: NOW - 1_000_000 + 130 });
  await w.tick();
  assert.ok(!w.list().includes(old));
  assert.ok(w.historyIds().includes(old));
  w.assertLists();
  // Two frames before the next render are both kept.
  const more = w.add(1, { ts: NOW - 1_000_000 + 131 });
  w.clock.advance(5000);
  await new Promise((resolve) => setImmediate(resolve));
  more.push(...w.add(50));
  await w.tick();
  for (const id of more) assert.ok(w.historyIds().includes(id), String(id));
  w.assertLists('after two frames');
  await w.assertLoadMore();
});

await test('two reconnects in a row without new events keep the cursor and change nothing', async (t) => {
  const w = world(t, { rows: 100 });
  await w.mount();
  const list = w.list();
  const history = w.historyIds();
  for (let i = 0; i < 2; i++) {
    const source = await w.reconnect();
    assertResume(source, 100, w.sources[0].events()[0].generation);
    assert.deepEqual(source.events(), []);
  }
  assert.equal(w.sources.length, 3);
  assert.deepEqual(w.list(), list);
  assert.deepEqual(w.historyIds(), history);
  assert.equal(w.resets(), 1);
});

await test('a first connection that fails before any event gets an explicit resync on reconnect', async (t) => {
  const w = world(t, { rows: 10 });
  w.control.holdStream = true;
  await w.mount();
  const source = await w.reconnect(() => {
    w.add(80);
    w.control.holdStream = false;
  });
  assert.equal(source.url, '/api/stream?delta=1');
  assert.equal(source.events()[0].reset, true, 'the server saw a first connection');
  assert.equal(source.events().filter(({ reset }) => reset).length, 1);
  w.assertLists();
  await w.assertLoadMore();

  const replayed = [];
  const unsubscribe = w.bus.subscribe({ onEvents: (events, reset) => replayed.push({ count: events.length, reset }) });
  unsubscribe();
  assert.deepEqual(plain(replayed), [], 'new event observers start with a fresh GET, not a cached tail');
  assert.equal(w.sources.at(-1), source, 'the shared connection was reused');
});

await test('the cursor is forgotten when the last observer leaves', async (t) => {
  const w = world(t, { rows: 10 });
  const unsubscribe = w.bus.subscribe({});
  await w.settle();
  unsubscribe();
  t.after(w.bus.subscribe({}));
  assert.equal(w.sources.at(-1).url, '/api/stream?delta=1');
});

for (const when of ['on a live connection', 'across a reconnect']) {
  await test(`a database replaced by one with lower ids resets ${when}`, async (t) => {
    const w = world(t, { rows: 100 });
    await w.mount();
    if (when === 'on a live connection') {
      w.replaceDatabase(10);
      await w.tick(60_000);
    } else {
      await w.reconnect(() => w.replaceDatabase(10));
    }
    const frames = w.sources.at(-1).events().filter(({ reset }) => reset).slice(-1);
    assert.equal(frames.length, 1);
    assert.deepEqual(ids(frames[0]), range(1, 10));
    assert.equal(w.resets(), 2);
    assert.deepEqual(w.list(), range(1, 10).reverse());
    assert.deepEqual(w.historyIds(), range(1, 10).reverse());
    const [added] = w.add(1);
    await w.tick();
    assert.equal(w.list()[0], added);
    w.assertLists('after the new event');
    assertResume(await w.reconnect(), 11, frames[0].generation);
  });
}

await test('an emptied table sends one empty reset frame, then only what is new', async (t) => {
  const w = world(t, { rows: 100 });
  await w.mount();
  w.db().exec('DELETE FROM events');
  await w.tick();
  await w.tick();
  await w.tick();
  const resets = w.sources[0].events().filter(({ reset }) => reset);
  assert.equal(resets.length, 2);
  assert.deepEqual(resets[1], { type: 'events', data: [], reset: true, snapshot: [], cursor: 0, generation: resets[0].generation });
  assert.deepEqual(w.list(), []);
  assert.deepEqual(w.historyIds(), []);
  assertResume(await w.reconnect(), 0, resets[0].generation);
  assert.deepEqual(w.sources.at(-1).events(), []);
  const [added] = w.add(1);
  await w.tick();
  assert.deepEqual(w.list(), [added]);
  assert.deepEqual(w.historyIds(), [added]);
});

await test('a reset while a history read is running drops that read and keeps the rows on screen', async (t) => {
  const w = world(t, { rows: 100 });
  await w.mount();
  const shown = w.historyIds();
  w.control.holdPages = true;
  await w.loadMore();
  assert.equal(w.history().pending, 'more');
  w.add(200);
  await w.tick();
  assert.equal(w.history().pending, 'reload');
  assert.deepEqual(w.historyIds().slice(-shown.length), shown, 'the old rows stay until the new page');
  await w.releasePages();
  assert.equal(w.history().pending, null);
  assert.equal(w.historyIds().length, PAGE);
  w.assertLists();
  await w.assertLoadMore();
});

await test('a reset while the first history read is running reads the first page again', async (t) => {
  const w = world(t, { rows: 100 });
  w.control.holdPages = true;
  await w.mount();
  w.add(200);
  await w.tick();
  assert.equal(w.history().pending, 'first');
  await w.releasePages();
  w.assertLists();
  await w.assertLoadMore();
});

await test('a failed reload keeps the rows and the error, and Retry reads the first page', async (t) => {
  const w = world(t, { rows: 100 });
  await w.mount();
  await w.loadMore();
  const shown = w.historyIds();
  w.control.failPages = 1;
  w.add(200);
  await w.tick();
  assert.equal(w.history().error, true);
  assert.deepEqual(w.historyIds().slice(-shown.length), shown);
  await w.loadMore();
  assert.doesNotMatch(w.pageRequests.at(-1), /before_/);
  assert.equal(w.history().error, false);
  assert.equal(w.historyIds().length, PAGE);
  w.assertLists();
  await w.assertLoadMore();
});

await test('after: only one safe non-negative integer is a cursor', async (t) => {
  const w = world(t, { rows: 60 });
  const tail = range(11, 60);
  for (const query of ['', '&after=', '&after=abc', '&after=-1', '&after=1.5', '&after=1e3',
    '&after=9007199254740992', '&after=%2055', '&after=55&after=56']) {
    const first = await (await w.connect('?delta=1' + query)).next();
    assert.equal(first.reset, true, query);
    assert.equal(first.cursor, 60, query);
    assert.deepEqual(ids(first), tail, query);
  }
  assert.deepEqual(ids(await (await w.connect('?delta=1&after=55')).next()), range(56, 60));
  assert.equal(await (await w.connect('?delta=1&after=60')).next(), undefined);
  for (const query of ['&after=0', '&after=61', '&after=9007199254740991']) {
    const first = await (await w.connect('?delta=1' + query)).next();
    assert.equal(first.reset, true, query);
    assert.deepEqual(ids(first), tail, query);
  }
});

await test('a failed read keeps the cursor, and a failed first read leaves it unset', async (t) => {
  const w = world(t, { rows: 5000 });
  const rename = (from, to) => w.db().exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  rename('events', 'away');
  const stream = await w.connect();
  assert.equal(await stream.next(), undefined);
  rename('away', 'events');
  const tail = await stream.tick();
  assert.deepEqual(ids(tail), range(4951, 5000));
  assert.equal(tail.reset, true);
  rename('events', 'away');
  assert.equal(await stream.tick(), undefined);
  rename('away', 'events');
  w.add(3);
  assert.deepEqual(ids(await stream.tick()), range(5001, 5003));
});

await test('an old client gets the same tail and never a reset field', async (t) => {
  const w = world(t, { rows: 5000 });
  const stream = await w.connect('');
  const first = await stream.next();
  assert.deepEqual(Object.keys(first), ['type', 'data']);
  assert.deepEqual(ids(first), range(4951, 5000));
  w.add(200);
  const burst = await stream.tick();
  assert.deepEqual(Object.keys(burst), ['type', 'data']);
  assert.deepEqual(ids(burst), range(5151, 5200));
  w.replaceDatabase(10);
  const replaced = await stream.tick();
  assert.deepEqual(Object.keys(replaced), ['type', 'data']);
  assert.deepEqual(ids(replaced), range(1, 10));
  w.db().exec('DELETE FROM events');
  assert.equal(await stream.tick(), undefined, 'no empty frame for a client without reset');
});

await test('the new page keeps working against a server from before the cursor', async (t) => {
  const w = world(t, { rows: 100, server: 'legacy' });
  await w.mount();
  const newest = w.stored().slice(0, 20);
  assert.deepEqual(w.list().slice(0, 20), newest, 'the replay from id 0 stays below the newest rows');
  const [added] = w.add(1);
  for (let i = 0; i < 6; i++) await w.tick();
  assert.equal(w.list()[0], added);
  w.assertLists('after the replay');
  const source = await w.reconnect();
  assert.equal(source.url, '/api/stream?delta=1', 'legacy frames do not establish a resume checkpoint');
  assert.deepEqual(ids(source.events()[0]), range(1, 20), 'the old server ignores after');
  assert.equal(w.resets(), 0);
  w.assertLists('after the reconnect');
  await w.assertLoadMore();
});

await test('the first successful poll carries a timestamp snapshot and an explicit empty checkpoint', async (t) => {
  const w = world(t, { rows: 80 });
  w.add(51, { ts: NOW - 2_000_000 });
  const first = await (await w.connect()).next();
  assert.equal(first.reset, true);
  assert.equal(first.cursor, 131);
  assert.deepEqual(first.snapshot.map(({ id }) => id), w.stored().slice(0, LIVE));
  w.replaceDatabase(0);
  const empty = await (await w.connect()).next();
  assert.equal(empty.reset, true);
  assert.equal(empty.cursor, 0);
  assert.deepEqual(empty.snapshot, []);
  assert.notEqual(empty.generation, first.generation);
});

for (const count of [51, 200, 5000]) {
  for (const timing of ['initial handoff', 'reconnect']) {
    await test(
      timing + ' after a ' + count + '-row burst with backdated ties: both lists match SQLite',
      async (t) => {
        const w = world(t, { rows: 80 });
        let openStream;
        if (timing === 'initial handoff') {
          w.control.streamGate = new Promise((resolve) => { openStream = resolve; });
          w.control.holdPages = true;
        }
        await w.mount();
        const burst = () => {
          w.add(1, { ts: NOW - 1 });
          w.add(count - 1, { ts: NOW - 2_000_000 });
        };
        if (openStream) {
          burst();
          openStream();
          await w.settle();
          await w.releasePages();
        } else {
          await w.reconnect(burst);
        }
        assert.equal(w.list()[0], 81, 'newest by timestamp is outside the ID tail');
        w.assertLists();
        await w.assertLoadMore();
      },
    );
  }
}

await test('the first successful resync after SQL failure repairs a sparse filtered history', async (t) => {
  const w = world(t);
  const options = { type: 'session_error', data: { container: 'alpha' } };
  w.add(45, options);
  let openStream;
  w.control.streamGate = new Promise((resolve) => { openStream = resolve; });
  await w.mount('errors', 'alpha');
  w.db().exec('ALTER TABLE events RENAME TO away');
  openStream();
  await w.settle();
  assert.deepEqual(w.sources[0].events(), []);
  assert.equal(w.historyIds()[0], 45);
  w.db().exec('ALTER TABLE away RENAME TO events');
  const [matching] = w.add(1, options);
  w.add(30);
  w.add(25, { ...options, data: { container: 'beta' } });
  await w.tick();
  assert.ok(!ids(w.sources[0].events()[0]).includes(matching));
  assert.deepEqual(w.historyIds(), range(17, 46).reverse());
  await w.loadMore();
  assert.deepEqual(w.historyIds(), range(1, 46).reverse());
  assert.equal(w.history().hasMore, false);
});

await test('an empty first resync invalidates old GETs and resumes from zero', async (t) => {
  const w = world(t, { rows: 80 });
  let openStream;
  w.control.streamGate = new Promise((resolve) => { openStream = resolve; });
  w.control.holdPages = true;
  await w.mount();
  w.replaceDatabase(0);
  openStream();
  await w.settle();
  await w.releasePages();
  assert.deepEqual(w.list(), []);
  assert.deepEqual(w.historyIds(), []);
  const source = await w.reconnect();
  assertResume(source, 0, w.sources[0].events()[0].generation);
  assert.deepEqual(source.events(), []);
  const added = w.add(1);
  await w.tick();
  assert.deepEqual(w.list(), added);
  assert.deepEqual(w.historyIds(), added);
});

for (const keepStream of [false, true]) {
  await test('remount on a replaced quiet empty file, shared stream: ' + keepStream, async (t) => {
    const w = world(t, { rows: 80 });
    await w.mount();
    const observer = keepStream ? w.bus.subscribe({}) : null;
    if (observer) t.after(observer);
    w.unmount();
    w.replaceDatabase(0);
    await w.mount();
    assert.deepEqual(w.list(), []);
    assert.deepEqual(w.historyIds(), []);
    assert.equal(w.sources.length, keepStream ? 1 : 2);
    await w.tick(60_000);
    assert.deepEqual(w.list(), []);
    assert.deepEqual(w.historyIds(), []);
  });
}

for (const max of [100, 101, 110]) {
  await test('reconnect detects replacement even when its maximum ID is ' + max, async (t) => {
    const w = world(t, { rows: 100 });
    await w.mount();
    const { generation } = w.sources[0].events()[0];
    await w.loadMore();
    const source = await w.reconnect(() => w.replaceDatabase(max, { type: 'replacement', ts: NOW - 2_000_000 }));
    assertResume(source, 100, generation);
    const frame = source.events()[0];
    assert.equal(frame.reset, true);
    assert.notEqual(frame.generation, generation);
    assert.equal(frame.cursor, max);
    assert.ok(w.history().rows.every(({ type }) => type === 'replacement'));
    assert.equal(w.historyIds().length, PAGE);
    w.assertLists();
    await w.assertLoadMore();
  });
}

await test('the generation stays stable when an idle delta handle rotates', async (t) => {
  const w = world(t, { rows: 80 });
  await w.mount();
  const { generation } = w.sources[0].events()[0];
  await w.tick(60_000);
  assert.equal(w.sources[0].events().length, 1);
  const [added] = w.add(1);
  await w.tick();
  const frame = w.sources[0].events().at(-1);
  assert.equal(frame.generation, generation);
  assert.equal(frame.reset, undefined);
  assert.equal(frame.cursor, added);
  w.assertLists();
});

for (const overflow of [false, true]) {
  await test('an in-flight Load more retains a backdated arrival or restarts on overflow: ' + overflow, async (t) => {
    const w = world(t, { rows: 100 });
    await w.mount();
    w.control.holdPages = true;
    await w.loadMore();
    const [backdated] = w.add(1, { ts: NOW - 1_000_000 + 59 });
    await w.tick();
    for (let i = 0; i < (overflow ? 6 : 3); i++) {
      w.add(35, { ts: NOW - 2_000_000 });
      await w.tick();
    }
    assert.equal(w.resets(), 1, 'no server gap; only the client buffer can overflow');
    assert.equal(w.history().pending, overflow ? 'reload' : 'more');
    if (overflow) assert.doesNotMatch(w.pageRequests.at(-1), /before_/);
    await w.releasePages();
    w.assertLists();
    if (!overflow) assert.ok(w.historyIds().includes(backdated), 'the delayed page did not contain this row');
    await w.assertLoadMore();
    assert.ok(w.historyIds().includes(backdated), 'the row is reachable after recovery');
  });
}

await test('history can mount on an already anchored connection and merge a delayed first read', async (t) => {
  const w = world(t, { rows: 100 });
  t.after(w.bus.subscribe({}));
  await w.settle();
  w.control.holdPages = true;
  await w.mount();
  const [added] = w.add(1);
  await w.tick();
  await w.releasePages();
  assert.equal(w.sources.length, 1);
  assert.equal(w.historyIds()[0], added);
  w.assertLists();
});

await test('an early error against a legacy server does not replace the list with its oldest batch', async (t) => {
  const w = world(t, { rows: 100, server: 'legacy' });
  w.control.holdStream = true;
  await w.mount();
  const source = await w.reconnect(() => { w.control.holdStream = false; });
  assert.deepEqual(ids(source.events()[0]), range(1, 20));
  w.assertLists();
});
