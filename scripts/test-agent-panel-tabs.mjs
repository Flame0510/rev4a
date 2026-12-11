import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_PANEL_TABS, agentPanelUrl, hasLegacyModelLink, parseAgentPanelTab, visitAgentPanelTab } from '../lib/agent-panel-tabs.ts';

test('tab order, valid keys, and default for missing or invalid values', () => {
  const keys = ['overview', 'model', 'access', 'resources', 'maintenance', 'info'];
  assert.deepEqual(AGENT_PANEL_TABS.map(({ key }) => key), keys);
  for (const key of keys) assert.equal(parseAgentPanelTab(key), key);
  for (const value of [null, undefined, '', 'Model', 'constructor', ['info']]) {
    assert.equal(parseAgentPanelTab(value), 'overview');
  }
});

test('selection and tab updates keep other parameters and unrelated anchors', () => {
  assert.equal(
    agentPanelUrl('https://dashboard.example/agents?tag=a&tag=b&agent=old&tab=overview#keep', 'a + b', 'resources'),
    '/agents?tag=a&tag=b&agent=a+%2B+b&tab=resources#keep',
  );
});

test('a panel retains visits across tab switches, with first visits added only once', () => {
  const initial = new Set(['maintenance']);
  const withModel = visitAgentPanelTab(initial, 'model');
  const withAccess = visitAgentPanelTab(withModel, 'access');
  assert.deepEqual([...initial], ['maintenance']);
  assert.deepEqual([...withAccess], ['maintenance', 'model', 'access']);
  assert.equal(visitAgentPanelTab(withAccess, 'maintenance'), withAccess);
});

test('mobile Back clears agent and tab and keeps other URL state', () => {
  assert.equal(agentPanelUrl('/agents?agent=old&tab=info&tag=keep#keep', null, null), '/agents?tag=keep#keep');
  assert.equal(agentPanelUrl('/agents?agent=old&tab=info', null, null), '/agents');
});

test('legacy model links override the tab and the handled anchor is removed', () => {
  const hashLink = new URL('https://dashboard.example/agents?agent=a&tab=info#model-section');
  assert.ok(hasLegacyModelLink(hashLink));
  assert.equal(agentPanelUrl(hashLink.href, 'a', 'model'), '/agents?agent=a&tab=model');
  const setupLink = new URL('https://dashboard.example/agents?agent=a&setup=1');
  assert.ok(hasLegacyModelLink(setupLink));
  assert.equal(agentPanelUrl(setupLink.href, 'a', 'model'), '/agents?agent=a&setup=1&tab=model');
  assert.equal(hasLegacyModelLink(new URL('https://dashboard.example/agents?setup=0#unrelated')), false);
});
