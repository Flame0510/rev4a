#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const compiled = new Map();

// Legacy route from 4cda88114. Kept inline so the comparison also runs from shallow clones.
const BASE_ROUTE = `import { type NextRequest } from 'next/server';
import { DB_PATH } from '@/lib/db';
import { openCostsDb } from '@/lib/costs-db';
import Database from 'better-sqlite3';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { dashboardCosts } from '@/lib/agent-costs';
import { listSessions, costsDbSignature, recentEvents, sessionsChanged, sessionsVersion } from '@/lib/agent-sessions-db';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<Response> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  let lastEventId = 0;
  let lastSessionsVersion: number | null = null;
  let lastCostSignature = '';
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      const send = (data: unknown) => {
        controller.enqueue(encoder.encode(\`data: \${JSON.stringify(data)}\\n\\n\`));
      };

      const poll = () => {
        try {
          const db = new Database(DB_PATH, { readonly: true });
          let newEvents: { id: number }[] = [];
          let sessions: ReturnType<typeof listSessions>['sessions'] | null = null;
          let sessionsTotal = 0;
          let costsDb: ReturnType<typeof openCostsDb> = null;
          try {
            try { newEvents = recentEvents(db, { limit: 20, afterId: lastEventId, ascending: true }) as { id: number }[]; } catch { newEvents = []; }
            // The sessions frame is sent when the collector bumped the version (and on the first poll) or when
            // the cost fields of the list changed (costs.db fills them at read time, without a version bump).
            // It carries the same list GET /api/sessions answers (same window, same cap). A failed read keeps the last frame.
            // Both checks are one cheap read each; the list itself is built only when one of them moved.
            const version = sessionsVersion(db);
            try { costsDb = openCostsDb(); } catch { costsDb = null; }
            const signature = costsDbSignature(costsDb);
            if (sessionsChanged(lastSessionsVersion, version) || signature !== lastCostSignature) {
              const listed = listSessions(db, { costsDb });
              if (!listed.error) {
                sessions = listed.sessions;
                sessionsTotal = listed.total;
                lastSessionsVersion = version;
                lastCostSignature = signature;
              }
            }
          } finally {
            try { costsDb?.close(); } catch { /* ignore */ }
            db.close();
          }
          // What the agents' OpenClaw priced today (UTC day), like GET /api/costs.
          const costs = dashboardCosts();

          if (newEvents.length > 0) {
            lastEventId = newEvents[newEvents.length - 1].id;
            send({ type: 'events', data: newEvents });
          }
          if (sessions) send({ type: 'sessions', data: sessions, total: sessionsTotal });
          send({ type: 'costs', data: { today: costs?.today ?? 0 } });
        } catch {
          // Ignore DB read errors to keep stream alive.
        }
      };

      poll();
      const interval = setInterval(poll, 5000);

      request.signal.addEventListener('abort', () => {
        clearInterval(interval);
        controller.close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
`;

function loadModules(globals, stubs, sources = {}) {
  const context = vm.createContext({ ReadableStream, Response, URL, AbortController, TextEncoder, ...globals });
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
const WEEK = 7 * 24 * 3600 * 1000;
const plain = (value) => JSON.parse(JSON.stringify(value));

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
    now: () => now,
    pending: () => timers.size,
    advance(ms) {
      const until = now + ms;
      while (true) {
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

function streamFixture(t) {
  const clock = fakeClock();
  const events = new Database(':memory:');
  const costs = new Database(':memory:');
  let liveEvents = events;
  let liveCosts = costs;
  const databases = [events, costs];
  t.after(() => { for (const db of databases) db.close(); });
  events.exec(`
    CREATE TABLE agent_sessions (container TEXT, session_key TEXT, agent_name TEXT, session_id TEXT, kind TEXT,
      parent_key TEXT, parent_kind TEXT, spawn_depth INTEGER, label TEXT, status TEXT, last_error TEXT, model TEXT,
      provider TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost_usd REAL,
      cron_job_id TEXT, started_at INTEGER, updated_at INTEGER, ended_at INTEGER, archived_at INTEGER, gone_at INTEGER,
      PRIMARY KEY (container, session_key));
    CREATE TABLE agent_sessions_meta (id INTEGER PRIMARY KEY, version INTEGER);
    INSERT INTO agent_sessions_meta VALUES (1, 1);
    CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER, session_id TEXT, type TEXT, data TEXT);
    INSERT INTO events VALUES (1, 1, 'a', 'session_started', '{"container":"alpha"}');
  `);
  costs.exec(`
    CREATE TABLE agent_cost_sessions (container TEXT, session_id TEXT, provider TEXT, cost REAL);
    INSERT INTO agent_cost_sessions VALUES ('alpha', 'sa', 'deepseek', 1);
    CREATE TABLE agent_cost_daily (container TEXT, date TEXT, cost REAL);
    INSERT INTO agent_cost_daily VALUES ('alpha', '2026-12-11', 2);
    CREATE TABLE agent_cost_model_daily (container TEXT, date TEXT, provider TEXT, cost REAL,
      model TEXT DEFAULT 'model', tokens INTEGER DEFAULT 0, calls INTEGER DEFAULT 0);
    INSERT INTO agent_cost_model_daily (container, date, provider, cost) VALUES ('alpha', '2026-12-11', 'openai', 0.5);
    CREATE TABLE agent_cost_sources (container TEXT);
  `);
  const insert = events.prepare(`INSERT INTO agent_sessions
    (container, session_key, session_id, label, kind, status, updated_at, started_at, parent_key, cron_job_id)
    VALUES (@container, @key, @id, @label, @kind, @status, @updated, @started, @parent, @job)`);
  const row = (key, options = {}) => insert.run({
    container: 'alpha', key, id: `s${key}`, label: key, kind: 'direct', status: 'done',
    updated: NOW, started: null, parent: null, job: null, ...options,
  });
  const stats = { eventsOpened: 0, eventsClosed: 0, costsOpened: 0, costsClosed: 0, lists: 0 };
  const handles = new Set();
  let failedQuery;
  let costsAvailable = true;
  let failedCostsOpens = 0;
  let corruptCosts = false;
  let denied = false;
  function open(name, db) {
    stats[`${name}Opened`]++;
    const handle = {
      prepare(sql) {
        assert.ok(handles.has(handle), 'query on a closed handle');
        if (failedQuery?.test(sql)) {
          failedQuery = undefined;
          throw new Error('injected read failure');
        }
        return db.prepare(sql);
      },
      transaction(fn) { return db.transaction(fn); },
      pragma(...args) { return db.pragma(...args); },
      close() {
        assert.ok(handles.delete(handle), 'handle closed twice');
        stats[`${name}Closed`]++;
      },
    };
    handles.add(handle);
    return handle;
  }

  const stubs = {
    'node:fs': { statSync(file) {
      const db = file === 'events.db' ? liveEvents : liveCosts;
      return { dev: 1n, ino: BigInt(databases.indexOf(db) + 1) };
    } },
    'better-sqlite3': function (file, options) {
      assert.equal(file, 'events.db');
      assert.equal(options.readonly, true);
      return open('events', liveEvents);
    },
    '@/lib/db': { DB_PATH: 'events.db' },
    '@/lib/costs-db': { COSTS_DB_PATH: 'costs.db', openCostsDb },
    './costs-db': { openCostsDb },
    './proxy-usage': { ASSISTANT_AGENT: 'assistant', UNKNOWN_AGENT: 'unknown' },
    '@/lib/rev4a-auth': { requireAuthJWT: async () => denied ? new Response(null, { status: 401 }) : null },
  };
  function openCostsDb() {
    if (failedCostsOpens) {
      failedCostsOpens--;
      throw new Error('injected costs open failure');
    }
    if (corruptCosts) throw new Error('file is not a database');
    const tables = liveCosts.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('agent_cost_sessions', 'agent_cost_daily', 'agent_cost_model_daily', 'agent_cost_sources')").get();
    return costsAvailable && tables.n === 4 ? open('costs', liveCosts) : null;
  }

  const load = loadModules(clock.globals, stubs);
  const helpers = load('../lib/agent-sessions-db.ts', 'scripts/test.mjs');
  stubs['@/lib/agent-sessions-db'] = {
    ...helpers,
    listSessions(...args) {
      stats.lists++;
      return helpers.listSessions(...args);
    },
  };
  const { GET } = load('../app/api/stream/route.ts', 'scripts/test.mjs');
  const baseLoad = loadModules(clock.globals, {
    ...stubs,
    '@/lib/agent-sessions-db': {
      ...helpers,
      costsDbSignature(db) {
        if (!db) return '';
        try {
          const { n, s } = db.prepare('SELECT COUNT(*) AS n, TOTAL(cost) AS s FROM agent_cost_sessions').get();
          return `${n}:${Number(s).toFixed(6)}`;
        } catch { return ''; }
      },
    },
  }, { 'base-stream-route.ts': BASE_ROUTE });

  async function connect(query = '?delta=1', get = GET) {
    const controller = new AbortController();
    const response = await get({ url: 'http://localhost/api/stream' + query, signal: controller.signal });
    assert.equal(response.headers.get('Content-Type'), 'text/event-stream');
    const reader = response.body.getReader();
    t.after(() => controller.abort());
    return {
      async poll() {
        const frames = [];
        for (;;) {
          const { value, done } = await reader.read();
          assert.equal(done, false);
          const wire = new TextDecoder().decode(value);
          assert.match(wire, /^data: .*\n\n$/);
          const message = JSON.parse(wire.slice(6));
          frames.push({ message, bytes: value.byteLength, wire });
          if (message.type === 'costs') return frames;
        }
      },
      abort: () => controller.abort(),
      cancel: () => reader.cancel(),
      reader,
    };
  }
  return {
    clock, events, costs, stats, connect, row, helpers, get: GET,
    connectBase: (query = '') => connect(query, baseLoad('@/base-stream-route.ts').GET),
    list: () => plain(helpers.listSessions(liveEvents, { costsDb: liveCosts, now: clock.now() })),
    bump: () => events.exec('UPDATE agent_sessions_meta SET version = version + 1'),
    failNext: (query) => { failedQuery = query; },
    setCostsAvailable: (available) => { costsAvailable = available; },
    failCostsOpenOnce: () => { failedCostsOpens++; },
    setCostsCorrupt: (corrupt) => { corruptCosts = corrupt; },
    deny: () => { denied = true; },
    replaceDatabases() {
      liveEvents = new Database(liveEvents.serialize());
      liveCosts = new Database(liveCosts.serialize());
      databases.push(liveEvents, liveCosts);
      return { events: liveEvents, costs: liveCosts };
    },
  };
}

const messages = (frames) => frames.map(({ message }) => message);
const sessionFrame = (frames) => messages(frames).find(({ type }) => type.startsWith('sessions'));
const costsFrame = { type: 'costs', data: { today: 1.5 } };
const fullFrame = ({ sessions, total }) => ({ type: 'sessions', data: sessions, total });
const emptySessions = { type: 'sessions', data: [], total: 0 };

await test('legacy stream sends the original frame shapes and cadence', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const stream = await f.connect('');
  assert.deepEqual(messages(await stream.poll()), [
    { type: 'events', data: [{ id: 1, ts: 1, session_id: 'a', type: 'session_started', data: '{"container":"alpha"}', session_label: 'a', agent_name: null, container: 'alpha' }] },
    fullFrame(f.list()), costsFrame,
  ]);
  f.clock.advance(5000);
  assert.deepEqual(messages(await stream.poll()), [costsFrame]);
  f.bump();
  f.clock.advance(5000);
  assert.deepEqual(messages(await stream.poll()), [fullFrame(f.list()), costsFrame], 'legacy clients get a full frame even if only the version changed');
  f.costs.exec('UPDATE agent_cost_sessions SET cost = 2');
  f.clock.advance(5000);
  assert.deepEqual(messages(await stream.poll()), [fullFrame(f.list()), costsFrame]);
});

await test('unflagged frames match the base across costs failures and missing tables', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  f.failCostsOpenOnce();
  const base = await f.connectBase();
  f.failCostsOpenOnce();
  const current = await f.connect('');
  const summaries = [];

  async function compare(label, advance = true) {
    if (advance) f.clock.advance(5000);
    const oldFrames = await base.poll();
    const newFrames = await current.poll();
    assert.deepEqual(newFrames.map(({ wire }) => wire), oldFrames.map(({ wire }) => wire), label);
    const session = sessionFrame(newFrames);
    summaries.push(`${label}: ${messages(newFrames).map(({ type }) => type).join(',')}` +
      ` (session cost=${session?.data[0]?.cost_usd ?? 'null'}, today=${newFrames.at(-1).message.data.today})`);
    return newFrames;
  }
  const first = await compare('transient costs open', false);
  assert.equal(sessionFrame(first).data[0].cost_usd, null);
  assert.deepEqual(first.at(-1).message, costsFrame);
  assert.equal(sessionFrame(await compare('recovered')).data[0].cost_usd, 1);
  const costsClosed = f.stats.costsClosed;
  f.costs.exec('DROP TABLE agent_cost_sessions');
  assert.equal(sessionFrame(await compare('costs table dropped')).data[0].cost_usd, null);
  assert.ok(f.stats.costsClosed > costsClosed, 'the open costs handle was discarded');
  f.events.exec('DROP TABLE agent_sessions');
  f.bump();
  assert.deepEqual(sessionFrame(await compare('sessions table missing, meta present')), emptySessions);
  assert.equal(sessionFrame(await compare('same meta version')), undefined);

  f.setCostsCorrupt(true);
  for (let i = 0; i < 4; i++) {
    f.bump();
    assert.deepEqual(sessionFrame(await compare(`corrupt costs tick ${i + 1}`)), emptySessions);
  }
  for (const summary of summaries) t.diagnostic(summary);
});

await test('only delta=1 opts in and denied or pre-aborted requests open no handles', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const baseUrl = 'http://localhost/api/stream';
  const aborted = await f.get({ url: baseUrl, signal: AbortSignal.abort() });
  assert.equal((await aborted.body.getReader().read()).done, true);
  assert.equal(f.stats.eventsOpened + f.stats.costsOpened + f.clock.pending(), 0);

  const inputs = ['', '?delta=0', '?delta=01', '?delta=1'];
  const streams = [];
  for (const query of inputs) {
    const stream = await f.connect(query);
    assert.equal(sessionFrame(await stream.poll()).type, 'sessions');
    streams.push(stream);
  }
  f.bump();
  f.clock.advance(5000);
  const types = [];
  for (const stream of streams) types.push(sessionFrame(await stream.poll())?.type ?? null);
  assert.deepEqual(types, ['sessions', 'sessions', 'sessions', null]);
  const opens = f.stats.eventsOpened + f.stats.costsOpened;
  f.deny();
  const denied = await f.get({ url: baseUrl, signal: new AbortController().signal });
  assert.equal(denied.status, 401);
  assert.equal(f.stats.eventsOpened + f.stats.costsOpened, opens);
  t.diagnostic(`missing, 0, 01, 1 on version-only bump: ${JSON.stringify(types)}; pre-abort opens 0; denied 401`);
});

await test('backdated events are delivered once, by the ID cursor, across polls', async (t) => {
  const f = streamFixture(t);
  const insert = f.events.prepare("INSERT INTO events VALUES (?, ?, 'a', 'session_ended', '{}')");
  for (let id = 2; id <= 21; id++) insert.run(id, -id);
  const stream = await f.connect();
  const batches = [];
  for (let poll = 0; poll < 3; poll++) {
    const frames = messages(await stream.poll());
    batches.push(frames.find(({ type }) => type === 'events')?.data.map(({ id }) => id) ?? []);
    // Written after the cursor passed them, with a ts older than every row already sent.
    if (poll === 0) for (let id = 22; id <= 23; id++) insert.run(id, -100 - id);
    f.clock.advance(5000);
  }
  assert.deepEqual(batches.flat(), Array.from({ length: 23 }, (_, i) => i + 1));
  assert.deepEqual(batches.map(({ length }) => length), [21, 2, 0]);
  t.diagnostic('backdated event batches by ID: 21,2,0');
});

function browserFixture(clock, stubs = {}) {
  const sources = [];
  class Source {
    constructor(url) {
      this.url = url;
      sources.push(this);
    }
    close() { this.closed = true; }
    send(message) { this.onmessage({ data: JSON.stringify(message) }); }
    error() { this.onerror(); }
  }
  const load = loadModules({ ...clock.globals, EventSource: Source }, stubs);
  const atRoot = (name) => load(name, 'scripts/test.mjs');
  const { Rev4aEventBus: bus } = atRoot('../lib/patterns/EventBus.ts');
  const { sessionsFromResponse } = atRoot('../lib/patterns/ApiClient.ts');
  return { bus, sources, sessionsFromResponse, load: atRoot };
}

await test('deltas apply exactly in server order, with cost-only, window, total and field changes', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  f.row('a', { container: 'beta' });
  f.row('b', { updated: null, started: NOW });
  f.row('c', { parent: 'a' });
  f.row('clock', { updated: NOW - WEEK + 5000, kind: 'cron_run', job: 'clock' });
  f.row('ancient', { status: 'running', updated: 90_000_000_000 });
  f.row('oldest', { status: 'running', updated: 1_800_000_000 });
  const stream = await f.connect();
  const browser = browserFixture(f.clock);
  const notifications = [];
  const unsubscribe = browser.bus.subscribe({
    onSessions: (sessions, total) => notifications.push(plain({ sessions, total })),
  });
  t.after(unsubscribe);
  const [source] = browser.sources;
  assert.equal(source.url, '/api/stream?delta=1');

  async function deliver() {
    const frame = sessionFrame(await stream.poll());
    if (frame) source.send(frame);
    const expected = f.list();
    assert.deepEqual(notifications.at(-1), {
      sessions: plain(browser.sessionsFromResponse(expected)),
      total: expected.total,
    });
    return frame;
  }
  const initial = await deliver();
  assert.deepEqual(initial, fullFrame(f.list()));
  source.send(initial);
  assert.equal(notifications.length, 1, 'identical full frame is deduplicated');

  // Change the cost at the inclusive edge of the window, so the removal arrives on the following poll.
  f.costs.exec("UPDATE agent_cost_sessions SET cost = 2, provider = 'openai'");
  f.clock.advance(5000);
  const delta = await deliver();
  const changed = f.list().sessions.find(({ uid }) => uid === 'alpha|a');
  assert.equal(changed.updated_at, NOW);
  assert.equal(changed.cost_usd, 2);
  assert.equal(changed.uses_subscription, true);
  assert.deepEqual(delta, { type: 'sessions-delta', upsert: [changed], remove: [], total: 7 });

  f.clock.advance(5000);
  assert.deepEqual(await deliver(), { type: 'sessions-delta', upsert: [], remove: ['alpha|clock'], total: 6 });

  f.events.exec("UPDATE agent_sessions SET model = 'updated' WHERE container = 'alpha' AND session_key = 'a'");
  f.bump();
  f.clock.advance(5000);
  assert.equal((await deliver()).upsert[0].model, 'updated', 'a field outside the old fingerprint still reaches observers');
  f.events.exec("UPDATE agent_sessions SET started_at = started_at + 1 WHERE session_key = 'b'");
  f.bump();
  f.clock.advance(5000);
  assert.equal((await deliver()).upsert[0].uid, 'alpha|b');
  assert.equal(notifications.at(-1).sessions[0].uid, 'alpha|b');

  f.events.exec("DELETE FROM agent_sessions WHERE container = 'alpha' AND session_key = 'a'");
  f.bump();
  f.clock.advance(5000);
  const parentChange = await deliver();
  assert.deepEqual(parentChange.remove, ['alpha|a']);
  assert.equal(parentChange.upsert[0].uid, 'alpha|c');
  assert.equal(parentChange.upsert[0].parent_uid, null);
  assert.equal(parentChange.upsert[0].updated_at, NOW);

  f.bump();
  f.clock.advance(5000);
  assert.equal(await deliver(), undefined);
  const before = notifications.length;
  source.send(fullFrame(f.list()));
  assert.equal(notifications.length, before, 'a full snapshot after deltas is deduplicated');

  f.events.exec("UPDATE agent_sessions SET label = 'mass update' WHERE session_key != 'ancient'");
  f.bump();
  f.clock.advance(5000);
  assert.deepEqual(await deliver(), fullFrame(f.list()), 'more than half the rows uses a full frame');

  let replay;
  t.after(browser.bus.subscribe({ onSessions: (sessions, total) => { replay = plain({ sessions, total }); } }));
  assert.deepEqual(replay, notifications.at(-1));
  assert.equal(browser.sources.length, 1, 'observers share an EventSource');

  source.error();
  f.clock.advance(5000);
  const replacement = browser.sources[1];
  assert.ok(replacement);
  const beforeReconnect = notifications.length;
  replacement.send(delta);
  assert.equal(notifications.length, beforeReconnect, 'a delta needs a baseline on its own connection');
  replacement.send(fullFrame(f.list()));
  assert.equal(notifications.length, beforeReconnect, 'a reconnect can repeat the same snapshot');
});

await test('a capped row removal or a total-only change stays a delta and one upsert is under 50 KB', async (t) => {
  const f = streamFixture(t);
  f.events.transaction(() => {
    f.row('a');
    for (let i = 1; i <= 2000; i++) f.row(`s${i}`, { updated: NOW - i });
  })();
  const stream = await f.connect();
  const initial = sessionFrame(await stream.poll());
  assert.equal(initial.data.length, 2000);
  assert.equal(initial.total, 2001);

  f.costs.exec('UPDATE agent_cost_sessions SET cost = 2');
  f.clock.advance(5000);
  const frames = await stream.poll();
  const { message, bytes } = frames.find(({ message }) => message.type === 'sessions-delta');
  assert.equal(message.upsert.length, 1);
  assert.equal(message.upsert[0].uid, 'alpha|a');
  assert.ok(bytes < 50_000, `steady-state one-row SSE delta is ${bytes} bytes`);
  t.diagnostic(`steady-state one-row SSE delta: ${bytes} bytes`);

  f.row('new', { updated: NOW + 1 });
  f.bump();
  f.clock.advance(5000);
  const capped = sessionFrame(await stream.poll());
  assert.deepEqual(capped.remove, ['alpha|s1999']);
  assert.equal(capped.upsert[0].uid, 'alpha|new');

  f.row('uncapped', { updated: NOW - 3000 });
  f.bump();
  f.clock.advance(5000);
  assert.deepEqual(sessionFrame(await stream.poll()), { type: 'sessions-delta', upsert: [], remove: [], total: 2003 });
});

await test('six rows send deltas through half, a full list above half and an empty full list on deletion', async (t) => {
  const f = streamFixture(t);
  for (let i = 0; i < 6; i++) f.row(`s${i}`);
  const stream = await f.connect();
  await stream.poll();
  const frameTypes = [];
  for (const changed of [2, 3, 4, 0]) {
    f.events.prepare('UPDATE agent_sessions SET label = ? WHERE session_key < ?').run(`change ${changed}`, `s${changed}`);
    f.bump();
    f.clock.advance(5000);
    const frame = sessionFrame(await stream.poll());
    frameTypes.push(frame?.type ?? null);
    if (frame?.type === 'sessions-delta') assert.equal(frame.upsert.length, changed);
  }
  assert.deepEqual(frameTypes, ['sessions-delta', 'sessions-delta', 'sessions', null]);
  f.events.exec('DELETE FROM agent_sessions');
  f.bump();
  f.clock.advance(5000);
  assert.deepEqual(sessionFrame(await stream.poll()), emptySessions);
  t.diagnostic(`2, 3, 4 and 0 changed: ${JSON.stringify(frameTypes)}; all deleted: total=0`);
});

await test('collector-accepted long keys still follow the row-count threshold', async (t) => {
  const { mapListRow } = require('../lib/agent-sessions.js');
  const f = streamFixture(t);
  f.row('a');
  const longRows = [16_477, 16_478, 16_479].map((length) => {
    const key = 'agent:main:'.padEnd(length, 'k');
    const row = mapListRow({ key, label: 'before', sessionId: 'long', status: 'done', updatedAt: NOW }, { container: 'alpha' });
    assert.ok(row);
    f.row(row.session_key, { id: row.session_id, label: row.label, kind: row.kind, status: row.status, updated: row.updated_at });
    return row;
  });
  const stream = await f.connect();
  await stream.poll();
  const update = f.events.prepare('UPDATE agent_sessions SET label = ? WHERE session_key = ?');
  for (const row of longRows) {
    update.run('after a label update', row.session_key);
    f.bump();
    f.clock.advance(5000);
    const { message, bytes } = (await stream.poll()).find(({ message }) => message.type === 'sessions-delta');
    assert.equal(message.upsert.length, 1);
    assert.equal(message.upsert[0].session_key, row.session_key);
    t.diagnostic(`collector key ${row.session_key.length} characters: ${bytes} bytes`);
  }
});

await test('cost-only changes reach existing and new connections without a version bump', async (t) => {
  const f = streamFixture(t);
  for (const key of ['a', 'b', 'c', 'd']) f.row(key);
  f.costs.exec("INSERT INTO agent_cost_sessions VALUES ('alpha', 'sb', 'deepseek', 2)");
  const existing = await f.connect();
  await existing.poll();
  const price = ({ uid, cost_usd, uses_subscription }) => [uid, cost_usd, uses_subscription];
  for (const [label, sql, expected] of [
    ['provider only', "UPDATE agent_cost_sessions SET provider = 'openai' WHERE session_id = 'sa'", [['alpha|a', 1, true]]],
    ['offsetting prices', 'UPDATE agent_cost_sessions SET cost = 1.5',
      [['alpha|a', 1.5, true], ['alpha|b', 1.5, false]]],
    ['sub-micro price', "UPDATE agent_cost_sessions SET cost = 1.5000001 WHERE session_id = 'sa'", [['alpha|a', 1.5000001, true]]],
  ]) {
    f.costs.exec(sql);
    // Connect before the old connection polls, inside the previous snapshot's reuse window.
    f.clock.advance(1000);
    const fresh = await f.connect();
    const initial = sessionFrame(await fresh.poll());
    assert.deepEqual(initial, fullFrame(f.list()));
    fresh.abort();
    f.clock.advance(4000);
    const frame = sessionFrame(await existing.poll());
    assert.deepEqual(frame.upsert.map(price), expected);
    assert.ok(frame.upsert.every(({ updated_at }) => updated_at === NOW));
    t.diagnostic(`${label}: ${JSON.stringify(frame.upsert.map(price))}`);
  }
  assert.equal(f.list().version, 1);
});

await test('new connections reject a five-second-old list and delta polls recheck a signature collision', async (t) => {
  const f = streamFixture(t);
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) f.row(key);
  f.costs.exec("INSERT INTO agent_cost_sessions VALUES ('alpha', 'sb', 'deepseek', 2), ('alpha', 'sc', 'deepseek', 3)");
  const original = await f.connect();
  await original.poll();
  const before = f.helpers.costsDbSignatures(f.costs).delta;
  f.costs.exec("UPDATE agent_cost_sessions SET cost = CASE session_id WHEN 'sa' THEN 1.25 WHEN 'sb' THEN 1.5 ELSE 3.25 END");
  assert.equal(f.helpers.costsDbSignatures(f.costs).delta, before, 'both cost aggregates collide');
  f.clock.advance(4999);
  const inside = await f.connect();
  assert.equal(sessionFrame(await inside.poll()).data[0].cost_usd, 1);
  inside.abort();
  f.clock.advance(1);
  assert.equal(sessionFrame(await original.poll()), undefined);
  const fresh = await f.connect();
  assert.equal(sessionFrame(await fresh.poll()).data[0].cost_usd, 1.25);
  fresh.abort();
  f.clock.advance(55_000);
  for (let i = 0; i < 10; i++) assert.equal(sessionFrame(await original.poll()), undefined);
  const changed = sessionFrame(await original.poll());
  assert.equal(changed.type, 'sessions-delta');
  assert.deepEqual(changed.upsert.map(({ cost_usd }) => cost_usd), [1.25, 1.5, 3.25]);
  assert.equal(f.list().version, 1);
  t.diagnostic(`collision: new tab at 4,999 ms = 1, at 5,000 ms = 1.25, original tab at 60,000 ms = ${changed.upsert.map(({ cost_usd }) => cost_usd)}`);
});

await test('overlapping database identities share separately and both old handles rotate at 60 seconds', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const old = await f.connect();
  assert.equal(sessionFrame(await old.poll()).data[0].label, 'a');
  const secondOld = await f.connect();
  await secondOld.poll();
  assert.equal(f.stats.lists, 1);

  const replacement = f.replaceDatabases();
  replacement.events.exec("UPDATE agent_sessions SET label = 'replacement'");
  replacement.costs.exec("UPDATE agent_cost_sessions SET session_id = 'unmatched'");
  // Both signatures and meta versions match, so the file identities must separate the snapshots.
  assert.deepEqual(f.helpers.costsDbSignatures(replacement.costs), f.helpers.costsDbSignatures(f.costs));
  const fresh = await f.connect();
  const secondFresh = await f.connect();
  for (const stream of [fresh, secondFresh]) {
    const { data: [row] } = sessionFrame(await stream.poll());
    assert.equal(row.label, 'replacement');
    assert.equal(row.cost_usd, null);
  }
  assert.equal(f.stats.lists, 2);

  f.bump();
  replacement.events.exec("UPDATE agent_sessions SET label = 'replacement refreshed'; UPDATE agent_sessions_meta SET version = 2");
  f.clock.advance(5000);
  for (const stream of [old, secondOld, fresh, secondFresh]) {
    assert.equal(sessionFrame(await stream.poll())?.data[0].label, stream === old || stream === secondOld ? undefined : 'replacement refreshed');
  }
  assert.equal(f.stats.lists, 4, 'interleaved generations each compute once');

  f.clock.advance(55_000);
  for (let i = 0; i < 10; i++) assert.equal(sessionFrame(await old.poll()), undefined);
  const refreshed = sessionFrame(await old.poll()).data[0];
  assert.equal(refreshed.label, 'replacement refreshed');
  assert.equal(refreshed.cost_usd, null);
  assert.deepEqual(f.stats, { eventsOpened: 8, eventsClosed: 4, costsOpened: 8, costsClosed: 4, lists: 5 });
  t.diagnostic(`after 60,000 ms: ${refreshed.label}, cost=${refreshed.cost_usd}, ${f.stats.eventsClosed} events and ${f.stats.costsClosed} costs handles rotated`);
});

await test('connections share snapshots, hold handles across ticks and release them on abort or cancel', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const delta = await f.connect();
  const legacy = await f.connect('');
  assert.deepEqual(sessionFrame(await delta.poll()), sessionFrame(await legacy.poll()));
  assert.equal(f.stats.lists, 1);

  f.clock.advance(5000);
  assert.deepEqual(messages(await delta.poll()), [costsFrame]);
  assert.deepEqual(messages(await legacy.poll()), [costsFrame]);
  assert.equal(f.stats.lists, 1);

  f.events.exec("UPDATE agent_sessions SET label = 'updated'");
  f.bump();
  f.clock.advance(5000);
  assert.deepEqual(sessionFrame(await delta.poll()), sessionFrame(await legacy.poll()));
  assert.equal(f.stats.lists, 2);
  assert.deepEqual(f.stats, { eventsOpened: 2, eventsClosed: 0, costsOpened: 2, costsClosed: 0, lists: 2 });

  delta.abort();
  assert.equal((await delta.reader.read()).done, true);
  await legacy.cancel();
  legacy.abort();
  assert.equal(f.clock.pending(), 0);
  assert.equal(f.stats.eventsClosed, 2);
  assert.equal(f.stats.costsClosed, 2);
});

await test('read errors release handles and leave the last snapshot for a retry', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const stream = await f.connect();
  await stream.poll();

  f.bump();
  f.failNext(/COUNT\(\*\).*AS n, MIN/);
  f.clock.advance(5000);
  assert.deepEqual(messages(await stream.poll()), [costsFrame]);
  assert.equal(f.stats.eventsClosed, 1);
  assert.equal(f.stats.costsClosed, 0);

  f.clock.advance(5000);
  assert.deepEqual(messages(await stream.poll()), [costsFrame]);
  assert.equal(f.stats.lists, 3, 'a failed refresh is retried and an identical result is quiet');
  assert.equal(f.stats.eventsOpened, 2);
  assert.equal(f.stats.costsOpened, 1);
});

await test('a costs database that appears after the first poll is picked up on the next poll', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  f.setCostsAvailable(false);
  const stream = await f.connect();
  const first = messages(await stream.poll());
  assert.equal(first.find(({ type }) => type === 'sessions').data[0].cost_usd, null);
  assert.deepEqual(first.at(-1), { type: 'costs', data: { today: 0 } });

  f.setCostsAvailable(true);
  f.clock.advance(5000);
  const next = messages(await stream.poll());
  assert.equal(next[0].data[0].cost_usd, 1);
  assert.deepEqual(next.at(-1), costsFrame);
});

await test('delta streams keep sessions available across costs-only open and read failures', async (t) => {
  const f = streamFixture(t);
  for (const key of ['a', 'b', 'c', 'd']) f.row(key);
  f.setCostsCorrupt(true);
  const stream = await f.connect();
  assert.equal(sessionFrame(await stream.poll()).data[0].cost_usd, null);
  for (let i = 0; i < 4; i++) {
    f.events.prepare("UPDATE agent_sessions SET label = ? WHERE session_key = 'a'").run(`change ${i}`);
    f.bump();
    f.clock.advance(5000);
    const frames = await stream.poll();
    assert.deepEqual(messages(frames).map(({ type }) => type), ['sessions-delta', 'costs']);
    assert.equal(sessionFrame(frames).upsert[0].cost_usd, null);
  }
  f.setCostsCorrupt(false);
  f.clock.advance(5000);
  assert.equal(sessionFrame(await stream.poll()).upsert[0].cost_usd, 1);

  for (const query of [/TOTAL\(cost\)/, /SELECT session_id, cost, provider/, /SELECT \* FROM agent_cost_daily/]) {
    f.bump();
    const closed = f.stats.costsClosed;
    f.failNext(query);
    f.clock.advance(5000);
    const failed = messages(await stream.poll());
    assert.deepEqual(failed.at(-1), costsFrame, `a failed ${query} read repeats the last spend instead of \$0`);
    assert.equal(f.stats.eventsClosed, 0);
    assert.equal(f.stats.costsClosed, closed + 1);
    f.clock.advance(5000);
    await stream.poll();
    assert.equal(f.stats.costsOpened, closed + 2);
  }
  t.diagnostic('corrupt costs: sessions-delta,costs on all 4 changed ticks; signature, enrichment and spend failures each reopened only costs');
});

await test('a blank first run and a large existing list both serve a shared initial snapshot', async (t) => {
  const blank = streamFixture(t);
  blank.events.exec('DROP TABLE agent_sessions; DROP TABLE agent_sessions_meta');
  blank.setCostsAvailable(false);
  assert.deepEqual(sessionFrame(await (await blank.connect()).poll()), emptySessions);

  const f = streamFixture(t);
  f.events.transaction(() => {
    f.row('running', { status: 'running', updated: NOW - 2 * WEEK });
    for (let i = 0; i < 40_000; i++) f.row(`s${i}`, { updated: NOW - WEEK + 5000 });
  })();
  const clients = [await f.connect(), await f.connect()];
  for (const client of clients) {
    const initial = sessionFrame(await client.poll());
    assert.equal(initial.total, 40_001);
    assert.equal(initial.data.length, 2000);
  }
  assert.equal(f.stats.lists, 1);
  f.clock.advance(5000);
  for (const client of clients) assert.equal(sessionFrame(await client.poll()), undefined, 'the exact cutoff is inclusive');
  f.clock.advance(1);
  const fresh = sessionFrame(await (await f.connect()).poll());
  assert.equal(fresh.total, 1, 'one millisecond past the cutoff expires all done rows');
  assert.equal(fresh.data[0].uid, 'alpha|running');
  assert.equal(f.stats.lists, 2);
  f.clock.advance(4999);
  for (const client of clients) assert.deepEqual(sessionFrame(await client.poll()), fresh);
  assert.equal(f.stats.lists, 2);
  t.diagnostic('blank total=0; 40,001 total / 2,000 returned; at cutoff +1 ms total=1; two list reads');
});

await test('a rolled-back server can send full frames to the delta EventBus', async (t) => {
  const f = streamFixture(t);
  f.row('a');
  const browser = browserFixture(f.clock);
  const labels = [];
  t.after(browser.bus.subscribe({ onSessions: (sessions) => labels.push(sessions[0].label) }));
  const source = browser.sources[0];
  const stream = await f.connectBase(new URL(source.url, 'http://localhost').search);
  const first = sessionFrame(await stream.poll());
  source.send(first);
  source.send(first);
  f.events.exec("UPDATE agent_sessions SET label = 'rollback update'");
  f.bump();
  f.clock.advance(5000);
  const second = sessionFrame(await stream.poll());
  assert.equal(first.type, 'sessions');
  assert.equal(second.type, 'sessions');
  source.send(second);
  assert.deepEqual(labels, ['a', 'rollback update']);
  t.diagnostic('rollback frames: sessions,sessions; renders: a,rollback update');
});

function dashboardFixture() {
  const clock = fakeClock();
  const effects = [];
  const actions = [];
  const requests = [];
  const browser = browserFixture(clock, {
    react: {
      useCallback: (fn) => fn,
      useEffect: (fn) => effects.push(fn),
      useMemo: (fn) => fn(),
      useReducer: (_reduce, state) => [state, (action) => actions.push(plain(action))],
      useRef: (current) => ({ current }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    },
    'next/navigation': {
      useRouter: () => ({}), useSearchParams: () => new URLSearchParams(), usePathname: () => '/',
    },
    '@/lib/hooks/useVisiblePolling': { useVisiblePolling: () => () => {} },
    '../apiFetch': { apiFetch(url, options) {
      if (url !== '/api/sessions') return new Promise(() => {});
      const { promise, resolve } = Promise.withResolvers();
      requests.push({ signal: options.signal, resolve: (body) => resolve({ ok: true, json: async () => body }) });
      return promise;
    } },
  });
  const { useDashboard } = browser.load('../lib/hooks/useDashboard.ts');

  function mount() {
    useDashboard();
    const cleanups = effects.splice(0).map((effect) => effect());
    return () => { for (const cleanup of cleanups) cleanup?.(); };
  }

  return {
    ...browser, clock, mount, requests,
    sessionActions: () => actions.filter(({ type }) => type === 'SET_SESSIONS'),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

await test('the dashboard trusts prompt live frames, including empty snapshots', (t) => {
  const f = dashboardFixture();
  t.after(f.mount());
  assert.equal(f.requests.length, 0, 'mount starts no sessions GET');
  f.clock.advance(3999);
  f.sources[0].send(emptySessions);
  f.sources[0].error();
  f.clock.advance(4001);
  assert.equal(f.requests.length, 0, 'a late error does not start the fallback');
  assert.equal(f.sessionActions().length, 1);
});

await test('a cached replay still lets a remount fall back on an early error or at four seconds', async (t) => {
  for (const earlyError of [true, false]) {
    const f = dashboardFixture();
    const unmount = f.mount();
    f.sources[0].send({ type: 'sessions', data: [{ uid: 'alpha|stale', container: 'alpha', session_key: 'stale' }], total: 1 });
    unmount();
    t.after(f.mount());
    assert.equal(f.sources.length, 2);
    assert.equal(f.sessionActions().at(-1).sessions[0].uid, 'alpha|stale', 'the replay renders');
    f.clock.advance(3999);
    assert.equal(f.requests.length, 0);
    if (earlyError) f.sources[1].error();
    else f.clock.advance(1);
    assert.equal(f.requests.length, 1);
    f.clock.advance(1);
    assert.equal(f.requests.length, 1);
    f.requests[0].resolve({ sessions: [], total: 23 });
    await flush();
    assert.equal(f.sessionActions().at(-1).total, 23);
    t.diagnostic(`deliver, unmount, remount, no live frame, ${earlyError ? 'error at 3,999 ms' : '4,000 ms deadline'}: GETs 0 → ${f.requests.length}`);
  }
});

await test('a repeated live frame confirms a replay and supersedes a fallback without redundant renders', async (t) => {
  const f = dashboardFixture();
  const firstUnmount = f.mount();
  f.sources[0].send(emptySessions);
  firstUnmount();

  const secondUnmount = f.mount();
  f.clock.advance(3999);
  f.sources[1].send(emptySessions);
  f.clock.advance(1);
  assert.equal(f.requests.length, 0, 'live confirmation cancels the timer');
  assert.equal(f.sessionActions().length, 2, 'identical live data does not render again');
  secondUnmount();

  t.after(f.mount());
  f.clock.advance(4000);
  f.requests[0].resolve({ sessions: [], total: 23 });
  await flush();
  assert.equal(f.sessionActions().at(-1).total, 23);
  f.sources[2].send(emptySessions);
  assert.equal(f.sessionActions().at(-1).total, 0, 'live data takes over again even when it matches the replay');
  const renders = f.sessionActions().length;
  f.sources[2].send(emptySessions);
  assert.equal(f.sessionActions().length, renders);
});

await test('the dashboard falls back at 4 seconds and accepts the GET if the stream stays down', async (t) => {
  const f = dashboardFixture();
  t.after(f.mount());
  f.sources[0].send(costsFrame);
  f.clock.advance(3999);
  assert.equal(f.requests.length, 0);
  f.clock.advance(1);
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve({ sessions: [], total: 23 });
  await flush();
  assert.deepEqual(f.sessionActions(), [{ type: 'SET_SESSIONS', sessions: [], total: 23 }]);
  f.sources[0].error();
  f.clock.advance(5000);
  assert.equal(f.requests.length, 1);
});

await test('an early stream error starts the fallback, and a stream snapshot aborts its stale response', async (t) => {
  const f = dashboardFixture();
  t.after(f.mount());
  f.sources[0].error();
  assert.equal(f.requests.length, 1, 'the error triggers an immediate GET');
  f.clock.advance(5000);
  assert.equal(f.requests.length, 1, 'the timer and reconnect do not issue another GET');
  f.sources[1].send(emptySessions);
  assert.equal(f.requests[0].signal.aborted, true);
  f.requests[0].resolve({ sessions: [], total: 23 });
  await flush();
  assert.deepEqual(f.sessionActions(), [{ type: 'SET_SESSIONS', sessions: [], total: 0 }]);
});

await test('unmount cancels the fallback timer or request', async () => {
  const f = dashboardFixture();
  f.mount()();
  f.clock.advance(4000);
  assert.equal(f.requests.length, 0);
  const unmount = f.mount();
  f.clock.advance(4000);
  unmount();
  assert.equal(f.requests[0].signal.aborted, true);
  f.requests[0].resolve({ sessions: [], total: 23 });
  await flush();
  assert.deepEqual(f.sessionActions(), []);
});
