import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionReasons, emptyListMessage, matchesSearch, needsAttention, parseAgentFilter, parseAgentSort, sortAgents } from '../lib/agent-list-order.ts';
import { modelLabel } from '../lib/model-label.ts';

function agent(agentId, name, state = 'running', displayName) {
  return { agentId, name, state, displayName };
}

test('name sort uses display names, numeric and case-insensitive comparison, then agent id', () => {
  const agents = [
    agent('ten', 'container-1', 'running', 'Worker 10'),
    agent('tie-z', 'container-2', 'running', 'worker 2'),
    agent('tie-a', 'container-9', 'running', 'WORKER 2'),
    agent('one', 'Worker 1', 'running', ''),
    agent('emoji-ten', 'container-3', 'running', '🛠️ Team 10'),
    agent('emoji-two', 'container-4', 'running', '🛠️ Team 2'),
  ];
  const ids = sortAgents(agents, 'name', []).others.map((row) => row.agentId);
  assert.deepEqual(ids.filter((id) => !id.startsWith('emoji')), ['one', 'tie-a', 'tie-z', 'ten']);
  assert.deepEqual(ids.filter((id) => id.startsWith('emoji')), ['emoji-two', 'emoji-ten']);
  assert.deepEqual(sortAgents([...agents].reverse(), 'name', []).others.map((row) => row.agentId), ids);
});

test('status ranks running, intermediate states, then created, exited or dead, with name order inside each rank', () => {
  const agents = [
    agent('dead', 'Agent 10', 'dead'),
    agent('exited', 'Agent 2', 'exited'),
    agent('unknown', 'Agent 8', 'unknown'),
    agent('other', 'Agent 7', 'removing'),
    agent('created', 'Agent 6', 'created'),
    agent('paused', 'Agent 5', 'paused'),
    agent('restarting', 'Agent 4', 'restarting'),
    agent('running', 'Agent 9'),
  ];
  assert.deepEqual(sortAgents(agents, 'status', []).others.map((row) => row.agentId), [
    'running', 'restarting', 'paused', 'other', 'unknown', 'exited', 'created', 'dead',
  ]);
});

test('pins keep their pin order in every sort mode, the rest is sorted, inputs untouched', () => {
  const a = Object.freeze(agent('agent_a', 'Worker 2', 'exited'));
  const b = Object.freeze(agent('agent_b', 'Worker 10'));
  const c = Object.freeze(agent('agent_c', 'Worker 1'));
  const d = Object.freeze(agent('agent_d', 'Worker 3'));
  const list = Object.freeze([b, a, d, c]);
  const pins = Object.freeze([b.agentId, 'absent_agent', a.agentId]);
  assert.deepEqual(sortAgents(list, 'name', pins), { pinned: [b, a], others: [c, d] });
  assert.deepEqual(sortAgents(list, 'status', pins), { pinned: [b, a], others: [c, d] });
  // Pinned later comes later, even when its name or state would sort it first; a duplicate keeps its first place.
  assert.deepEqual(sortAgents(list, 'name', [a.agentId, c.agentId, a.agentId]).pinned, [a, c]);
  assert.deepEqual(sortAgents(list, 'status', [d.agentId, a.agentId, b.agentId]).pinned, [d, a, b]);
});

test('search trims the query and matches a substring of each identity field or primary model', () => {
  const row = agent('agent_1a2b3c', 'runner-container', 'running', 'Océan Crew');
  for (const query of [' OCEAN ', 'ner-CON', '1A2B', 'LLM-v2', '', '  ']) {
    assert.equal(matchesSearch(row, query, 'rev4a/vendor/llm-v2'), true, query);
  }
  assert.equal(matchesSearch(row, 'llm-v2', null), false);
  assert.equal(matchesSearch(row, 'absent', 'rev4a/vendor/llm-v2'), false);
  assert.equal(matchesSearch(agent('b', 'worker'), 'WORK'), true);
});

test('search matches the card label and raw id of the primary model', () => {
  const row = agent('agent_a', 'Worker');
  const primary = 'openai/gpt-6.2';
  const label = modelLabel(primary);
  for (const query of ['chatgpt', ' CHÀTgPt ', 'gpt-6.2 · ChatGPT', 'OPENAI/GPT-6.2']) {
    assert.equal(matchesSearch(row, query, primary, label), true, query);
  }
  assert.equal(matchesSearch(row, 'claude', primary, label), false);
  assert.equal(matchesSearch(row, 'chatgpt'), false);
  assert.equal(matchesSearch(row, ''), true);
});

test('an unmatched search takes priority when the active filter has agents', () => {
  const counts = { all: 2, attention: 1, running: 1, stopped: 1 };
  for (const filter of Object.keys(counts)) {
    assert.equal(emptyListMessage({ query: ' worker ', filter, counts, agentsTotal: 2, attentionChecked: false }),
      'No agents match "worker"', filter);
  }
});

test('empty filters describe the active filter or the attention check', () => {
  const input = {
    query: 'worker',
    counts: { all: 0, attention: 0, running: 0, stopped: 0 },
    agentsTotal: 0,
    attentionChecked: false,
  };
  assert.equal(emptyListMessage({ ...input, filter: 'attention' }), 'Still checking which agents need attention…');
  assert.equal(emptyListMessage({ ...input, filter: 'attention', attentionChecked: true }), 'No agents need attention');
  assert.equal(emptyListMessage({ ...input, filter: 'running' }), 'No running agents');
  assert.equal(emptyListMessage({ ...input, filter: 'stopped' }), 'No stopped agents');
  assert.equal(emptyListMessage({ ...input, filter: 'all' }), 'No agents yet');
  assert.equal(emptyListMessage({
    ...input, query: '  ', filter: 'all', counts: { ...input.counts, all: 1, running: 1 }, agentsTotal: 1,
  }), 'No agents found');
});

test('attention includes each actionable issue on its own', () => {
  for (const issue of [
    { modelMissing: true },
    ...['missing', 'disabled', 'out-of-sync'].map((modelHealth) => ({ modelHealth })),
    { gatewayState: 'not_ready' },
    { pendingBrowsers: 1 },
    { portsDiffer: true },
    { state: 'dead' },
    { state: 'restarting' },
    { state: 'exited', pendingBrowsers: 2 },
  ]) {
    const input = { state: 'running', ...issue };
    assert.equal(needsAttention(input), true, JSON.stringify(issue));
    assert.equal(needsAttention(input), attentionReasons(input).length > 0);
  }
});

test('attention omits routine states and notices without an actionable issue', () => {
  for (const info of [
    {},
    { state: 'exited', gatewayState: 'not_ready' },
    { state: 'paused', gatewayState: 'not_ready' },
    { gatewayState: 'starting' },
    { pendingBrowsers: 0, portsDiffer: false, modelMissing: false, versionRetired: false },
    ...['ok', 'unknown', 'deprecated', 'subscription'].map((modelHealth) => ({ modelHealth })),
    { updateAvailable: true },
    { newBuildAvailable: true },
    { fallbackCount: 0 },
  ]) {
    const input = { state: 'running', ...info };
    assert.equal(needsAttention(input), false, JSON.stringify(info));
    assert.equal(needsAttention(input), attentionReasons(input).length > 0);
  }
});

test('Overview reasons link to the relevant tabs with stable keys and plural counts', () => {
  const reasons = attentionReasons({ state: 'running', modelMissing: true, modelHealth: 'disabled', gatewayState: 'not_ready', pendingBrowsers: 2, portsDiffer: true, versionRetired: true });
  assert.deepEqual(reasons.map(({ key, tab }) => [key, tab]), [
    ['no-model', 'model'], ['model-health', 'model'], ['gateway', 'access'], ['browsers', 'access'], ['ports', 'maintenance'], ['version', 'maintenance'],
  ]);
  assert.equal(reasons[3].label, '2 browsers waiting');
});

test('parsers accept the supported choices, migrate exited and default invalid values', () => {
  for (const sort of ['name', 'status']) assert.equal(parseAgentSort(sort), sort);
  for (const filter of ['all', 'running', 'stopped', 'attention']) assert.equal(parseAgentFilter(filter), filter);
  assert.equal(parseAgentFilter('exited'), 'stopped');
  for (const value of [undefined, null, '', 'Status', false, [], {}]) {
    assert.equal(parseAgentSort(value), 'name');
    assert.equal(parseAgentFilter(value), 'all');
  }
});
