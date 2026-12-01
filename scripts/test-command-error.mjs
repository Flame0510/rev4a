import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STORED_ERROR_MAX, TOKEN_MISMATCH, legacyStoredErrorText, storedErrorText, withoutCommandOutput, withoutInputCommandOutput } from '../lib/command-error.ts';

const cases = [
  ['docker exec agent-x: exit 1 — openclaw.json included a foreign credential',
    'docker exec agent-x: exit 1 — command output hidden'],
  ['Removal failed: a: docker exec agent-x: failed — config dump; b: more data\nsecond line',
    'Removal failed: a: docker exec agent-x: failed — command output hidden'],
  ['docker exec agent-x: exit ENOENT — a reason',
    'docker exec agent-x: exit ENOENT — command output hidden'],
  ['docker exec agent-x: exit null — interrupted process output',
    'docker exec agent-x: exit null — command output hidden'],
  ['docker exec agent-x: exit 1 — openclaw.json\nunauthorized: Gateway TOKEN mismatch; more data',
    'docker exec agent-x: exit 1 — gateway token mismatch'],
  ['docker exec agent-x: exit 1 — command output hidden; still untrusted',
    'docker exec agent-x: exit 1 — command output hidden'],
  ['docker exec agent-x: exit 1', 'docker exec agent-x: exit 1'],
  ['Gateway not ready — credentials not re-applied', 'Gateway not ready — credentials not re-applied'],
];

test('hide the whole stderr tail and keep the result stable across passes', () => {
  for (const [message, expected] of cases) {
    const clean = withoutCommandOutput(message);
    assert.equal(clean, expected);
    assert.equal(withoutCommandOutput(clean), clean);
  }
  assert.match(withoutCommandOutput('docker exec agent-x: failed — Gateway TOKEN mismatch'), TOKEN_MISMATCH);
});

test('keep timeout causes available to delivery and startup', () => {
  for (const cause of ['timed out', 'timed out or was killed (exit 137)', 'exit 137']) {
    const clean = withoutCommandOutput(`docker exec agent-x: ${cause} — foreign data\nnext line`);
    assert.equal(clean, `docker exec agent-x: ${cause} — command output hidden`);
    if (cause.startsWith('timed out')) assert.match(clean, /timed out/i);
    if (cause.includes('137')) assert.match(clean, /timed out or was killed|exit 137/i);
  }
});

test('stdin failures retain only fixed helper text and classifications', () => {
  const timeout = 'docker exec timed out or was killed (exit 137) after 150000ms';
  assert.equal(withoutInputCommandOutput('agent-x', timeout), timeout);
  assert.equal(withoutInputCommandOutput('agent-x', 'docker exec agent-x: exit FOREIGNKEY — config dump'),
    'docker exec agent-x: failed — command output hidden');
  assert.equal(withoutInputCommandOutput('agent-x', 'Gateway token mismatch\nconfig dump'),
    'docker exec agent-x: failed — gateway token mismatch');
});

test('a long error keeps the markers the startup repair selects on', () => {
  const name = 'a'.repeat(80);
  const step = (what) => `${what}: docker exec ${name}: exit 1 — command output hidden`;
  const long = `Removal failed: ${['one', 'two', 'three', 'four'].map(step).join('; ')}; five: docker exec ${name}: exit 1 — gateway token mismatch`;
  assert.ok(long.length > STORED_ERROR_MAX);
  const stored = storedErrorText(long);
  assert.equal(stored.length, STORED_ERROR_MAX);
  assert.match(stored, TOKEN_MISMATCH);
  const killed = storedErrorText(`${'x'.repeat(600)} docker exec ${name}: timed out or was killed (exit 137) — command output hidden`);
  assert.match(killed, /timed out or was killed|exit 137/i);
  assert.equal(storedErrorText('short'), 'short');
  assert.equal(storedErrorText('y'.repeat(600)).length, STORED_ERROR_MAX);
});

test('a legacy stored error keeps nothing but the repair markers', () => {
  const bare = legacyStoredErrorText('Error: invalid config {"apiKey":"sk-other"}');
  assert.ok(!bare.includes('sk-other'));
  assert.doesNotMatch(bare, TOKEN_MISMATCH);
  assert.match(legacyStoredErrorText('Gateway TOKEN mismatch sk-other'), TOKEN_MISMATCH);
  assert.match(legacyStoredErrorText('exit 137 sk-other'), /timed out or was killed|exit 137/i);
  const once = legacyStoredErrorText('gateway token mismatch, exit 137');
  assert.equal(legacyStoredErrorText(once), once);
});

test('a CLI that reports its own timeout stays a timeout for the read-back, not a kill', () => {
  const cli = withoutCommandOutput('docker exec agent-x: exit 1 — Error: Gateway call timed out after 10000ms {"apiKey":"sk-other"}');
  assert.equal(cli, 'docker exec agent-x: exit 1 — command timed out');
  assert.match(cli, /timed out/i); // lib/credentials/native.ts and mongodb.ts isTimeout
  assert.doesNotMatch(cli, /timed out or was killed|exit 137/i); // the startup repair's kill selector
  assert.equal(withoutCommandOutput(cli), cli);
  assert.equal(withoutInputCommandOutput('agent-x', 'gateway request timed out sk-other'), 'docker exec agent-x: failed — command timed out');
  assert.equal(withoutCommandOutput('docker exec agent-x: exit 1 — timed out; gateway token mismatch'),
    'docker exec agent-x: exit 1 — gateway token mismatch');
});

test('the stored cut never splits a surrogate pair', () => {
  for (const pad of [489, 490, 491]) {
    const cut = storedErrorText('x'.repeat(pad) + '😀'.repeat(20));
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), `lone surrogate at pad ${pad}`);
    assert.ok(cut.length <= STORED_ERROR_MAX);
  }
});
