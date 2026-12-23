#!/usr/bin/env node
/**
 * Tests for the pure Lineage UI logic (lib/patterns/sessionPresentation.ts, ApiAdapter.ts):
 * the tree (two containers with the same keys, depth-3 sub-agents, cron runs), labels, state,
 * the filters, the old `?agent=` links and the event join. Fixtures only: no server, no network.
 *
 *   node scripts/test-lineage-ui.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../lib/patterns/sessionPresentation.ts';
import { adaptSession, adaptEvent } from '../lib/patterns/ApiAdapter.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

function row(container, key, extra = {}) {
  return adaptSession({
    uid: `${container}|${key}`, container, agent_name: container === 'c1' ? 'Atlas' : 'Argus', session_key: key,
    kind: 'direct', parent_uid: null, status: 'done', started_at: NOW - MIN, updated_at: NOW - MIN, cost_usd: 0.01, ...extra,
  });
}

const MAIN1 = 'agent:main:main';
const sessions = [
  row('c1', MAIN1, { kind: 'main' }),
  row('c2', MAIN1, { kind: 'main', status: 'running' }),
  row('c1', 'agent:main:subagent:aaaaaa11', { kind: 'subagent', parent_uid: `c1|${MAIN1}`, parent_kind: 'spawn', status: 'running' }),
  row('c1', 'agent:main:subagent:bbbbbb22', { kind: 'subagent', parent_uid: 'c1|agent:main:subagent:aaaaaa11', parent_kind: 'spawn' }),
  row('c1', 'agent:main:subagent:cccccc33', { kind: 'subagent', parent_uid: 'c1|agent:main:subagent:bbbbbb22', parent_kind: 'spawn', status: 'failed' }),
  row('c1', 'agent:main:cron:job1', { kind: 'cron', cron_job_id: 'job1' }),
  row('c1', 'agent:main:cron:job1:run:run111', { kind: 'cron_run', cron_job_id: 'job1', parent_uid: 'c1|agent:main:cron:job1', parent_kind: 'cron' }),
  row('c1', 'dashboard:11111111-2222-3333-4444-555555555555', { kind: 'dashboard', parent_uid: `c1|${MAIN1}`, parent_kind: 'nav', started_at: NOW - 20 * DAY, updated_at: NOW - 20 * DAY }),
];
const agents = [
  { value: 'c1', label: 'Atlas', running: true },
  { value: 'c2', label: 'Argus', running: false },
];

function find(node, uid) {
  if (node.uid === uid) return node;
  for (const c of node.children ?? []) { const f = find(c, uid); if (f) return f; }
  return null;
}
function depthOf(node, uid, d = 0) {
  if (node.uid === uid) return d;
  for (const c of node.children ?? []) { const r = depthOf(c, uid, d + 1); if (r >= 0) return r; }
  return -1;
}

test('tree: containers are the roots, main below, sub-agents three deep, cron run under its job', () => {
  const t = P.buildSessionTree(sessions, agents, 'all');
  assert.deepEqual(t.children.map((n) => n.uid), ['__agent__:c1', '__agent__:c2']);
  assert.equal(t.children[0].name, 'Atlas');
  assert.equal(t.children[1].stopped, true);
  assert.equal(t.children[0].children[0].uid, `c1|${MAIN1}`);
  assert.equal(depthOf(t, 'c1|agent:main:subagent:cccccc33'), 5); // root>container>main>a>b>c
  assert.equal(find(t, 'c1|agent:main:cron:job1').children[0].uid, 'c1|agent:main:cron:job1:run:run111');
  assert.equal(find(t, 'c1|agent:main:cron:job1').children[0].name, 'Cron run run111');
});

test('tree: the same key in two containers stays two nodes', () => {
  const t = P.buildSessionTree(sessions, agents, 'all');
  assert.ok(find(t, `c1|${MAIN1}`));
  assert.ok(find(t, `c2|${MAIN1}`));
  assert.notEqual(find(t, `c1|${MAIN1}`), find(t, `c2|${MAIN1}`));
  assert.equal(find(t, 'c2|agent:main:subagent:aaaaaa11'), null);
});

test('tree: an agent filter keeps one container; a missing parent or a loop hangs from main', () => {
  const t = P.buildSessionTree(sessions, agents, 'c2');
  assert.deepEqual(t.children.map((n) => n.uid), ['__agent__:c2']);
  const odd = [
    row('c1', MAIN1, { kind: 'main' }),
    row('c1', 'agent:main:subagent:x', { kind: 'subagent', parent_uid: 'c1|agent:main:subagent:y', parent_kind: 'spawn' }),
    row('c1', 'agent:main:subagent:y', { kind: 'subagent', parent_uid: 'c1|agent:main:subagent:x', parent_kind: 'spawn' }),
    row('c1', 'agent:main:subagent:z', { kind: 'subagent', parent_uid: 'c1|gone', parent_kind: 'spawn' }),
  ];
  const t2 = P.buildSessionTree(odd, agents, 'all');
  const main = find(t2, `c1|${MAIN1}`);
  assert.ok(main.children.length >= 2);
  assert.ok(find(t2, 'c1|agent:main:subagent:z') && depthOf(t2, 'c1|agent:main:subagent:z') === 3);
});

test('tree: an agent node supplies its container as the filter value', () => {
  const tree = P.buildSessionTree(sessions, agents, 'all');
  const node = find(tree, '__agent__:c1');
  assert.equal(node._agentNode, true);
  assert.equal(node.container, 'c1');
  assert.equal(P.buildSessionTree(sessions, agents, node.container).children[0].uid, node.uid);
  assert.equal(tree._virtualRoot, true);
});

test('tree: without main the sessions hang from the container; a removed container is listed', () => {
  const t = P.buildSessionTree([row('c9', 'dashboard:abcdef123', { kind: 'dashboard', gone_at: NOW })], agents, 'all');
  assert.equal(t.children[0].uid, '__agent__:c9');
  assert.equal(t.children[0].stopped, true);
  assert.equal(t.children[0].children.length, 1);
});

test('state: running is working, except in a gone container; failed is error', () => {
  assert.equal(P.sessionState({ status: 'running', gone_at: null }), 'working');
  assert.equal(P.sessionState({ status: 'running', gone_at: NOW }), 'idle');
  assert.equal(P.sessionState({ status: 'failed', gone_at: null }), 'error');
  assert.equal(P.sessionState({ status: 'aborted', gone_at: null }), 'aborted');
  assert.equal(P.sessionState({ status: '', gone_at: null }), 'idle');
});

test('labels: every key shape has a readable name', () => {
  const L = (session_key, kind, label = null, cron_job_id = null) => P.deriveSessionDisplayLabel({ session_key, kind, label, cron_job_id });
  assert.equal(L(MAIN1, 'main'), 'main');
  assert.equal(L('agent:main:subagent:abcdef12-0000', 'subagent'), 'Sub-agent abcdef');
  assert.equal(L('agent:main:cron:job-1234', 'cron'), 'Cron job123');
  assert.equal(L('agent:main:cron:job-1234:run:sess99', 'cron_run'), 'Cron run sess99');
  assert.equal(L('dashboard:11111111-2222-3333-4444-555555555555', 'dashboard'), 'Dashboard 111111');
  assert.equal(L('explicit:nightly', 'explicit'), 'Explicit nightly');
  assert.equal(L('agent:main:11111111-2222-3333-4444-555555555555', 'direct'), 'Session 111111');
  assert.equal(L(MAIN1, 'direct', 'Weekly report'), 'Weekly report');
  assert.equal(L('agent:main:subagent:abcdef12', 'subagent', 'agent:main:subagent:abcdef12'), 'Sub-agent abcdef');
});

test('adapter: ms timestamps, null cost stays null, legacy parent_id maps into the container', () => {
  const s = adaptSession({ container: 'c1', session_key: 'k', cost_usd: null, started_at: 1_700_000_000, updated_at: NOW, status: 'RUNNING', parent_id: 'p' });
  assert.equal(s.uid, 'c1|k');
  assert.equal(s.cost_usd, null);
  assert.equal(s.started_at, 1_700_000_000_000);
  assert.equal(s.updated_at, NOW);
  assert.equal(s.status, 'running');
  assert.equal(s.parent_uid, 'c1|p');
  assert.equal(adaptSession({ container: 'c1', session_key: 'k', parent_uid: null, parent_id: 'p' }).parent_uid, null);
  assert.equal(adaptSession({ container: 'c1', session_key: 'k', status: 'weird' }).status, '');
});

test('adapter: uses_subscription is true only when the server says so; the tree carries it', () => {
  assert.equal(adaptSession({ container: 'c1', session_key: 'k' }).uses_subscription, false, 'an older server keeps today display');
  assert.equal(adaptSession({ container: 'c1', session_key: 'k', uses_subscription: true }).uses_subscription, true);
  assert.equal(adaptSession({ container: 'c1', session_key: 'k', uses_subscription: 'true' }).uses_subscription, false);
  const t = P.buildSessionTree([
    row('c1', MAIN1, { kind: 'main' }),
    row('c1', 'agent:main:subagent:sub', { kind: 'subagent', parent_uid: `c1|${MAIN1}`, parent_kind: 'spawn', uses_subscription: true }),
  ], agents, 'all');
  assert.equal(find(t, 'c1|agent:main:subagent:sub').uses_subscription, true);
  assert.equal(find(t, `c1|${MAIN1}`).uses_subscription, false);
});

const cfg = (extra = {}) => ({ agent: 'all', showOnlyActive: false, showCron: true, period: '7d', ...extra });

test('filters: agent, period, active only, no cron', () => {
  const ids = (c) => P.filterSessions(sessions, cfg(c), NOW).map((s) => s.uid);
  assert.equal(ids({}).length, sessions.length - 1); // the 20-day-old dashboard session is out
  assert.equal(ids({ period: '30d' }).length, sessions.length);
  assert.equal(ids({ period: '1d' }).length, sessions.length - 1);
  assert.ok(ids({ agent: 'c2' }).every((u) => u.startsWith('c2|')));
  assert.deepEqual(ids({ showOnlyActive: true }).sort(), [`c1|agent:main:subagent:aaaaaa11`, `c2|${MAIN1}`].sort());
  assert.ok(!ids({ showCron: false }).some((u) => u.includes(':cron:')));
});

test('filters: a working session is kept whatever its age', () => {
  const old = row('c1', 'agent:main:subagent:old', { kind: 'subagent', status: 'running', started_at: NOW - 40 * DAY, updated_at: NOW - 40 * DAY });
  assert.equal(P.filterSessions([old], cfg({ period: '1d' }), NOW).length, 1);
});

test('expandWithParents: a kept sub-agent brings its whole path to main', () => {
  const leaf = sessions.filter((s) => s.uid === 'c1|agent:main:subagent:cccccc33');
  const got = P.expandWithParents(sessions, leaf).map((s) => s.uid);
  assert.deepEqual(got.sort(), [`c1|${MAIN1}`, 'c1|agent:main:subagent:aaaaaa11', 'c1|agent:main:subagent:bbbbbb22', 'c1|agent:main:subagent:cccccc33'].sort());
  assert.deepEqual(P.expandWithParents(sessions, []), []);
});

test('tree: a navigation parent draws no edge; the session hangs from main as a normal one', () => {
  const nav = [
    row('c1', MAIN1, { kind: 'main' }),
    row('c1', 'agent:main:subagent:c', { kind: 'subagent', parent_uid: `c1|${MAIN1}`, parent_kind: 'spawn' }),
    row('c1', 'agent:main:direct:d', { kind: 'direct', parent_uid: 'c1|agent:main:subagent:c', parent_kind: 'nav' }),
    row('c1', 'agent:main:dashboard:e', { kind: 'dashboard', parent_uid: `c1|${MAIN1}`, parent_kind: 'nav' }),
  ];
  const t = P.buildSessionTree(nav, agents, 'all');
  assert.equal(depthOf(t, 'c1|agent:main:direct:d'), 3, 'under main, not under the sub-agent');
  assert.equal(find(t, 'c1|agent:main:subagent:c').children.length, 0);
  assert.equal(depthOf(t, 'c1|agent:main:dashboard:e'), 3);
  // expandWithParents follows spawn edges only
  const got = P.expandWithParents(nav, nav.filter((s) => s.uid === 'c1|agent:main:direct:d')).map((s) => s.uid);
  assert.deepEqual(got, ['c1|agent:main:direct:d']);
});

test('cron hidden: a sub-agent of a cron run does not bring the cron rows back; it hangs from main with a hint', () => {
  const k = 'agent:main:cron:j';
  const all = [
    row('c1', MAIN1, { kind: 'main' }),
    row('c1', k, { kind: 'cron', cron_job_id: 'j' }),
    row('c1', `${k}:run:s`, { kind: 'cron_run', cron_job_id: 'j', parent_uid: `c1|${k}`, parent_kind: 'cron' }),
    row('c1', 'agent:main:subagent:q', { kind: 'subagent', parent_uid: `c1|${k}:run:s`, parent_kind: 'spawn' }),
  ];
  const visible = P.filterSessions(all, cfg({ showCron: false }), NOW);
  assert.deepEqual(visible.map((s) => s.uid).sort(), [`c1|${MAIN1}`, 'c1|agent:main:subagent:q']);
  const expanded = P.expandWithParents(all, visible, { showCron: false });
  assert.ok(!expanded.some((s) => s.uid.includes(':cron:j')), 'no cron row returns');
  const t = P.buildSessionTree(expanded, agents, 'all');
  assert.equal(depthOf(t, 'c1|agent:main:subagent:q'), 3);
  assert.equal(find(t, 'c1|agent:main:subagent:q').hint, 'from a cron run');
  // with cron shown the path is kept as before
  const shown = P.expandWithParents(all, all.filter((s) => s.kind === 'subagent'), { showCron: true }).map((s) => s.uid);
  assert.ok(shown.includes(`c1|${k}:run:s`) && shown.includes(`c1|${k}`));
});

test('old links: an agent name resolves from the session rows when /api/agents is down; unknown falls back to all', () => {
  assert.equal(P.resolveAgentFilter('Atlas', [], sessions), 'c1');
  assert.equal(P.resolveAgentFilter('argus', [], sessions), 'c2');
  assert.equal(P.resolveAgentFilter('c2', [], sessions), 'c2');
  assert.equal(P.resolveAgentFilter('ghost', [], sessions), 'all');
  assert.equal(P.resolveAgentFilter('ghost', [], []), 'all');
});

test('graph cost keeps its dollar sign; a subscription session shows the word instead', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../app/components/SessionTopology.tsx', import.meta.url), 'utf8');
  assert.ok(src.includes('`$${Number(value).toFixed(4)}`'), 'formatCost shows $');
  assert.ok(src.includes("'not priced'"));
  assert.ok(src.includes("'subscription'"), 'a subscription session shows the word, not a price');
  const drawer = fs.readFileSync(new URL('../app/components/SessionDrawer.tsx', import.meta.url), 'utf8');
  assert.ok(drawer.includes("'subscription'"), 'the drawer COST row and children list show the word too');
});

test('old links: ?agent=<display name> maps to the container, unknown falls back to all', () => {
  assert.equal(P.resolveAgentFilter('Atlas', agents), 'c1');
  assert.equal(P.resolveAgentFilter('atlas', agents), 'c1');
  assert.equal(P.resolveAgentFilter('c2', agents), 'c2');
  assert.equal(P.resolveAgentFilter('ops', agents), 'all');
  assert.equal(P.resolveAgentFilter(null, agents), 'all');
});

test('agent options: running, stopped and removed containers have separate groups', () => {
  const remaining = [row('c7', 'k')];
  const known = [
    { container: 'c1', label: 'Atlas', running: true },
    { container: 'c2', label: 'Argus', running: false },
  ];
  const o = P.buildAgentOptions(known, remaining);
  assert.deepEqual(o.map((a) => a.value), ['c1', 'c2', 'c7']);
  assert.equal(o[2].removed, true);
  assert.match(o[2].label, /removed/);
  assert.deepEqual(P.groupAgentOptions(o), [
    { label: 'Running', options: [o[0]] },
    { label: 'Stopped', options: [o[1]] },
    { label: 'Removed', options: [{ ...o[2], label: o[2].label.replace(/ \(removed\)$/, '') }] },
  ]);
  assert.doesNotMatch(P.groupAgentOptions(o)[2].options[0].label, /removed/);
  assert.equal(P.resolveAgentFilter('c7', o), 'c7');
  // Before /api/agents answers (or while it fails) a container seen only in sessions is not "removed".
  const pending = P.buildAgentOptions([], [row('c1', 'k')], false);
  assert.equal(pending[0].removed, undefined);
  assert.doesNotMatch(pending[0].label, /removed/);
  assert.equal(P.groupAgentOptions(pending)[2].options.length, 0);
  assert.equal(P.resolveAgentFilter('c1', pending), 'c1');
  assert.equal(P.resolveAgentFilter('c7', P.buildAgentOptions(known, [])), 'all');
});

test('uid: parse and make round-trip; keys with colons survive', () => {
  assert.deepEqual(P.parseUid(P.makeUid('c1', 'agent:main:main')), { container: 'c1', key: 'agent:main:main' });
  assert.equal(P.parseUid('nocontainer'), null);
  assert.equal(P.parseUid('c1|'), null);
});

test('events: milliseconds (the *1000 bug), the agent named, container from data', () => {
  const ev = P.decorateEvents([
    adaptEvent({ id: 1, ts: NOW - MIN, session_id: MAIN1, type: 'session_started', data: JSON.stringify({ container: 'c2' }) }),
    adaptEvent({ id: 2, ts: NOW - 2 * MIN, session_id: 'agent:main:subagent:aaaaaa11', type: 'subagent_spawned', container: 'c1' }),
    adaptEvent({ id: 3, ts: NOW - 3 * MIN, session_id: 'system', type: 'system_anomaly' }),
  ], sessions);
  assert.equal(ev[0].ts, NOW - MIN);
  assert.equal(ev[0].agent_name, 'Argus');
  assert.equal(ev[0].container, 'c2');
  assert.equal(ev[1].agent_name, 'Atlas');
  assert.equal(ev[1].session_label, 'Sub-agent aaaaaa');
  assert.equal(ev[2].session_label, 'system');
  const vis = P.filterSessions(sessions, cfg({ agent: 'c1' }), NOW);
  const shown = ev.filter((e) => P.eventMatchesFilter(e, cfg({ agent: 'c1' }), vis, NOW));
  assert.deepEqual(shown.map((e) => e.id), [2]);
  // a one-day period keeps an event from a minute ago (with the old *1000 it was dropped)
  assert.ok(P.eventMatchesFilter(ev[1], cfg({ period: '1d' }), vis, NOW));
  assert.ok(!P.eventMatchesFilter({ ...ev[1], ts: NOW - 2 * DAY }, cfg({ period: '1d' }), vis, NOW));
});

// --- graph layout (LIN-8) ---
const texts = (n) => P.nodeLines(n, n._agentNode ? null : '$0.0012');
const mk = (name, children = []) => ({ uid: name, name, state: 'idle', model: 'vendor/a-very-long-model-name-with-a-date-2026-12-16', children });
const rootOf = (kids) => ({ uid: '__root__', name: '', state: 'idle', _virtualRoot: true, children: kids });
function boxRect(b) {
  return { l: b.x - b.width / 2, r: b.x + b.width / 2, t: b.y - 10, b: b.y + P.LABEL_DY + (texts(b.node).length - 1) * P.LINE_HEIGHT + 3 };
}
function overlaps(boxes) {
  const rs = boxes.filter((b) => !b.node._virtualRoot).map((b) => ({ ...boxRect(b), n: b.node.name }));
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
    const a = rs[i], c = rs[j];
    if (a.l < c.r && c.l < a.r && a.t < c.b && c.t < a.b) return `${a.n} / ${c.n}`;
  }
  return null;
}

test('layout: spacing grows with the number of siblings and 40 siblings never overlap', () => {
  const heightOf = (n) => {
    const kids = Array.from({ length: n }, (_, i) => mk(`Session number ${i}`));
    const boxes = P.layoutTree(rootOf([mk('main', kids)]), texts);
    return { boxes, span: Math.max(...boxes.map((b) => b.y)) - Math.min(...boxes.map((b) => b.y)) };
  };
  assert.ok(heightOf(15).span > heightOf(5).span);
  assert.ok(heightOf(40).span >= 39 * P.NODE_BLOCK_HEIGHT);
  assert.equal(overlaps(heightOf(40).boxes), null);
});

test('layout: a 4-level chain of long labels never overlaps, parent left of child', () => {
  const long = (p) => `${p} ${'very long session label '.repeat(4)}`;
  const chain = mk(long('d3'));
  const tree = rootOf([mk(long('agent'), [mk(long('d1'), [mk(long('d2'), [chain, mk(long('d3b'))])])])]);
  const boxes = P.layoutTree(tree, texts);
  assert.equal(overlaps(boxes), null);
  const byName = (p) => boxes.find((b) => b.node.name.startsWith(p));
  assert.ok(byName('d1').x - byName('d1').width / 2 > byName('agent').x + byName('agent').width / 2);
  assert.ok(byName('d2').x - byName('d2').width / 2 > byName('d1').x + byName('d1').width / 2);
  assert.ok(boxes.every((b) => b.width <= P.LABEL_MAX_CHARS * P.LABEL_CHAR_WIDTH + 1));
});

test('layout: wide tree with grandchildren has no overlap and is deterministic', () => {
  const kids = Array.from({ length: 12 }, (_, i) => mk(`Branch ${i}`, Array.from({ length: i % 4 }, (_, j) => mk(`Leaf ${i}-${j}`))));
  const t = rootOf([mk('main', kids)]);
  const a = P.layoutTree(t, texts);
  assert.equal(overlaps(a), null);
  assert.deepEqual(P.layoutTree(t, texts).map((b) => [b.x, b.y]), a.map((b) => [b.x, b.y]));
});

test('model line: the short name sits between label and cost, and is absent when unknown or on an agent', () => {
  assert.equal(P.shortModelName('gpt-6-luna'), 'gpt-6-luna');
  assert.equal(P.shortModelName('deepseek/deepseek-flash'), 'deepseek-flash');
  assert.equal(P.shortModelName('openrouter/vendor/model:free'), 'model:free');
  for (const none of [null, undefined, '', ' ', '/', 'vendor/']) assert.equal(P.shortModelName(none), null);

  const node = { ...mk('Chat'), model: 'deepseek/deepseek-flash' };
  assert.deepEqual(P.nodeLines(node, '$0.0012'), ['Chat', 'deepseek-flash', '$0.0012']);
  assert.deepEqual(P.nodeLines({ ...node, model: 'claude-sonnet-5-5' }, 'subscription'), ['Chat', 'claude-sonnet-5-5', 'subscription']);
  assert.deepEqual(P.nodeLines({ ...node, model: null }, 'not priced'), ['Chat', 'not priced']);
  assert.deepEqual(P.nodeLines({ ...node, _agentNode: true }, null), ['Chat']);
  assert.equal(P.nodeLines(node, '$12345678901234567890.0000')[2], '$12345678901234567890.0000', 'a cost is never cut');
  const long = P.nodeLines(mk('Chat'), null)[1];
  assert.ok(Array.from(long).length <= P.LABEL_MAX_CHARS && long.endsWith('…'));
});

test('labels: truncation keeps the full text on the node and ends with an ellipsis', () => {
  const full = 'Lineage test with sub-agents and a very long session name';
  const cut = P.truncateLabel(full);
  assert.ok(Array.from(cut).length <= P.LABEL_MAX_CHARS && cut.endsWith('…'));
  assert.equal(P.truncateLabel('short'), 'short');
  const node = mk(full);
  P.layoutTree(rootOf([node]), texts);
  assert.equal(node.name, full);
  assert.equal(P.nodeLabel({ ...mk('Atlas'), _agentNode: true, stopped: true }), 'Atlas (stopped)');
});

test('periods: toolbar order, PERIOD_MS and the cutoff of each', () => {
  assert.deepEqual(P.PERIODS, ['5m', '10m', '15m', '1h', '6h', '1d', '7d', '30d', 'all']);
  assert.deepEqual(P.PERIOD_MS, { '5m': 300_000, '10m': 600_000, '15m': 15 * MIN, '1h': 60 * MIN, '6h': 360 * MIN, '1d': DAY, '7d': 7 * DAY, '30d': 30 * DAY });
  for (const [p, ms] of Object.entries(P.PERIOD_MS)) assert.equal(P.periodCutoff(p, NOW), NOW - ms);
  assert.equal(P.periodCutoff('all', NOW), 0);
});

test('periods: a session just inside / just outside each short period', () => {
  const at = (age) => row('c1', 'agent:main:subagent:p' + age, { kind: 'subagent', started_at: NOW - age, updated_at: NOW - age });
  for (const p of ['5m', '10m', '15m', '1h', '6h']) {
    const ms = P.PERIOD_MS[p];
    assert.equal(P.filterSessions([at(ms - MIN)], cfg({ period: p }), NOW).length, 1, p + ' inside');
    assert.equal(P.filterSessions([at(ms + MIN)], cfg({ period: p }), NOW).length, 0, p + ' outside');
  }
  assert.equal(P.filterSessions([at(10 * MIN)], cfg({ period: '15m' }), NOW).length, 1);
  assert.equal(P.filterSessions([at(20 * MIN)], cfg({ period: '15m' }), NOW).length, 0);
});

test('periods: parsing, old links, garbage, default, remembered value', () => {
  for (const p of P.PERIODS) assert.equal(P.parsePeriod(p), p);
  assert.equal(P.parsePeriod('3d'), '7d');
  assert.equal(P.parsePeriod('15d'), '30d');
  for (const g of ['', null, undefined, 'x', '2h', 'toString', '__proto__']) assert.equal(P.parsePeriod(g), null);
  assert.equal(P.DEFAULT_PERIOD, '1d');
  assert.equal(P.resolvePeriod(null, null), '1d');
  assert.equal(P.resolvePeriod('garbage', 'garbage'), '1d');
  assert.equal(P.resolvePeriod(null, '6h'), '6h');
  assert.equal(P.resolvePeriod('15m', '6h'), '15m');
  assert.equal(P.resolvePeriod('3d', '6h'), '7d');
  assert.equal(P.resolvePeriod('5m', '15d'), '5m');
  assert.equal(P.resolvePeriod(null, '10m'), '10m');
  assert.equal(P.resolvePeriod(null, '15d'), '30d');
  assert.equal(P.resolvePeriod('garbage', '1h'), '1h');
});

test('options: the home 1d options never read the period key; Lineage defaults to 1d and remembers its period', () => {
  assert.deepEqual(P.resolveDashboardOptions(), { defaultPeriod: '7d', rememberPeriod: false, rememberFilter: false, defaultActive: false });
  assert.deepEqual(
    P.resolveDashboardOptions({ defaultPeriod: '1d', rememberFilter: true, defaultActive: true }),
    { defaultPeriod: '1d', rememberPeriod: false, rememberFilter: true, defaultActive: true },
  );
  let reads = 0;
  const spy = () => { reads++; return '6h'; };
  assert.equal(P.startPeriod(null, spy), '7d');
  const home = { defaultPeriod: '1d' };
  assert.equal(P.startPeriod(null, spy, home), '1d');
  assert.equal(P.startPeriod('3d', spy, home), '7d');
  assert.equal(P.startPeriod('30d', spy, home), '30d');
  assert.equal(P.startPeriod('all', spy, home), 'all');
  assert.equal(reads, 0, 'home never reads storage');
  const lin = { defaultPeriod: '1d', rememberPeriod: true };
  assert.equal(P.startPeriod(null, spy, lin), '6h');
  assert.equal(reads, 1);
  assert.equal(P.startPeriod('15m', spy, lin), '15m');
  assert.equal(P.startPeriod(null, () => 'junk', lin), '1d');
  assert.equal(P.startPeriod(null, () => null, lin), '1d');
});

test('options: URLs omit the default period unless a link needs to carry the exact choice', () => {
  assert.equal(P.filterToParams(cfg({ period: '1d' }), '1d').toString(), '');
  assert.equal(P.filterToParams(cfg({ period: '7d' }), '1d').toString(), 'period=7d');
  assert.equal(P.filterToParams(cfg({ period: '7d' })).toString(), '');
  assert.equal(P.filterToParams(cfg({ period: '1d' })).toString(), 'period=1d');
  assert.equal(P.filterToParams(cfg({ period: '1d' }), null).toString(), 'period=1d');
  assert.equal(
    P.filterToParams(cfg({ agent: 'c2', period: '30d', showCron: false, showOnlyActive: true }), null).toString(),
    'agent=c2&period=30d&active=1&cron=0',
  );
  assert.equal(P.filterToParams(cfg({ period: '15m', showCron: false }), '1d').toString(), 'period=15m&cron=0');
  assert.equal(
    P.filterToParams(cfg({ agent: 'c2', period: '5m', showCron: false, showOnlyActive: true }), '1d').toString(),
    'agent=c2&period=5m&active=1&cron=0',
  );
});

test('home filter: what is stored comes back field by field; junk, old shapes and Lineage-only periods fall back', () => {
  const chosen = cfg({ agent: 'c2', period: '7d', showOnlyActive: false, showCron: false });
  assert.deepEqual(P.parseStoredFilter(P.storedFilterValue(chosen)), { agent: 'c2', period: '7d', showOnlyActive: false });
  assert.deepEqual(JSON.parse(P.storedFilterValue({ ...chosen, extra: 1 })), { agent: 'c2', period: '7d', showOnlyActive: false });
  // A hidden showCron saved by an earlier build (BUG-105) is ignored: the home page has no control to undo it.
  assert.deepEqual(P.parseStoredFilter('{"agent":"c2","showCron":false}'), { agent: 'c2' });
  for (const raw of [null, undefined, '', 'junk', '[]', 'null', '42', '"1d"']) assert.deepEqual(P.parseStoredFilter(raw), {}, String(raw));
  assert.deepEqual(P.parseStoredFilter('{"period":"5m","showOnlyActive":"yes","agent":"  ","showCron":0}'), {});
  assert.deepEqual(P.parseStoredFilter('{"period":"3d","showOnlyActive":true}'), { period: '7d', showOnlyActive: true });
  assert.deepEqual(P.parseStoredFilter('{"period":"1h"}'), { period: '1h' });
});

test('home filter: the home page keeps filters out of its URL and drops the filter keys of an old link', () => {
  assert.equal(P.withoutFilterParams(new URLSearchParams('active=0&period=7d&agent=c1&cron=0')), '');
  assert.equal(P.withoutFilterParams(new URLSearchParams('cron=0&session=abc')), 'session=abc');
  assert.equal(P.withoutFilterParams(new URLSearchParams('')), '');
  const hook = readFileSync(new URL('../lib/hooks/useDashboard.ts', import.meta.url), 'utf8');
  assert.match(hook, /rememberFilter \? \{\} : filterFromParams\(searchParams, pathname\)/, 'the initial filter ignores the URL at home');
  assert.match(hook, /dispatch\(\{ type: 'SET_FILTER', patch: stored \}\)/, 'the stored filter is not overridden by the URL');
  assert.match(hook, /getItem\(FILTER_STORAGE_KEY\);\n\s*window\.localStorage\.setItem\(FILTER_STORAGE_KEY, mergedStoredFilterValue\(latest, next, patch\)\);\n\s*\} catch \{\}\n\s*return;/,
    'a home filter change re-reads storage, writes only its own field, and never the URL');
});

test('home filter: two tabs changing different filters keep both changes (BUG-106)', () => {
  const start = cfg({ agent: 'all', period: '1d', showOnlyActive: true });
  const storage = { value: P.storedFilterValue(start) };
  // Both tabs loaded `start`. Tab A picks 7d, then tab B (still holding 1d in memory) turns Active only off.
  const tabA = { ...start, period: '7d' };
  storage.value = P.mergedStoredFilterValue(storage.value, tabA, { period: '7d' });
  const tabB = { ...start, showOnlyActive: false };
  storage.value = P.mergedStoredFilterValue(storage.value, tabB, { showOnlyActive: false });
  assert.deepEqual(P.parseStoredFilter(storage.value), { agent: 'all', period: '7d', showOnlyActive: false });
  // The same filter changed in both tabs: the last change wins.
  storage.value = P.mergedStoredFilterValue(storage.value, { ...tabA, period: '30d' }, { period: '30d' });
  storage.value = P.mergedStoredFilterValue(storage.value, { ...tabB, period: '1h' }, { period: '1h' });
  assert.equal(P.parseStoredFilter(storage.value).period, '1h');
  // Empty, damaged or partial storage: the missing fields come from this tab.
  for (const raw of [null, '', 'junk', '{"period":"5m"}']) {
    assert.deepEqual(JSON.parse(P.mergedStoredFilterValue(raw, tabB, { showOnlyActive: false })), { agent: 'all', period: '1d', showOnlyActive: false }, String(raw));
  }
  // Fields outside the home filters (showCron) are never stored.
  assert.deepEqual(Object.keys(JSON.parse(P.mergedStoredFilterValue(null, start, { showCron: false }))).sort(), ['agent', 'period', 'showOnlyActive']);
});

test('filterToParams: a page where Active only starts on writes active=0 when it is off and nothing when on', () => {
  assert.equal(P.filterToParams(cfg({ period: '1d', showOnlyActive: true }), '1d', true).toString(), '');
  assert.equal(P.filterToParams(cfg({ period: '1d', showOnlyActive: false }), '1d', true).toString(), 'active=0');
  assert.equal(P.filterToParams(cfg({ period: '1h', showOnlyActive: true }), '1d', true).toString(), 'period=1h');
  assert.equal(P.filterToParams(cfg({ showOnlyActive: false }), null).toString(), 'period=7d', 'the Open in Lineage link is unchanged');
});

test('clock: a 10-minute-old session is in 15m at T and out at T+6min with the same data', () => {
  const s = [row('c1', 'agent:main:subagent:old', { kind: 'subagent', started_at: NOW - 10 * MIN, updated_at: NOW - 10 * MIN })];
  const c = cfg({ period: '15m' });
  assert.equal(P.filterSessions(s, c, NOW).length, 1);
  assert.equal(P.filterSessions(s, c, NOW + 6 * MIN).length, 0);
  assert.deepEqual(P.PERIODS.filter(P.isShortPeriod), ['5m', '10m', '15m', '1h', '6h']);
  assert.deepEqual(P.PERIODS.filter(P.isFinePeriod), ['5m', '10m']);
  assert.deepEqual(P.PERIODS.filter(P.isShortPeriod).map(P.windowClockMs), [10_000, 10_000, 30_000, 30_000, 30_000]);
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
