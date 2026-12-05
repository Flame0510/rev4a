import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { paceFor, windowLengthMs } from '../lib/subscription-pace.js';

const require = createRequire(import.meta.url);
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-03T14:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const lengthMs = windowLengthMs('5h');
const reset = NOW + 2.5 * HOUR;
const atMidpoint = (usedPercent, samples = []) => paceFor({
  usedPercent, samples, resetAt: iso(reset), lengthMs, now: NOW,
});
const sample = (usedPercent, ago, resetAt = reset) => ({ usedPercent, ts: NOW - ago, resetAt });

test('recognizes five-hour and weekly windows, including weekly windows for individual models', () => {
  for (const label of ['5h', '5 hours']) assert.equal(windowLengthMs(label), 5 * HOUR);
  for (const label of ['Week', 'Weekly', 'Week · Sonnet']) assert.equal(windowLengthMs(label), 7 * 24 * HOUR);
  for (const label of ['Month', 'Weekly usage', 'Week · ', '5 hours ago']) assert.equal(windowLengthMs(label), null);
});

test('suppresses an early verdict for a new window or usage below 5%', () => {
  const pace = paceFor({ usedPercent: 10, resetAt: iso(NOW + lengthMs), lengthMs, now: NOW });
  assert.deepEqual(pace, {
    state: 'early', expectedPercent: 0, reservePercent: -10, runsOutAt: null, basis: 'linear',
  });
  assert.equal(paceFor({ usedPercent: 10, resetAt: iso(NOW + 4.5 * HOUR), lengthMs, now: NOW }).state, 'on-pace');
  assert.equal(atMidpoint(4.99).state, 'early');
  assert.equal(atMidpoint(5).state, 'reserve');
});

test('mid-window reserve and on-pace boundaries', () => {
  assert.deepEqual(atMidpoint(38), {
    state: 'reserve', expectedPercent: 50, reservePercent: 12, runsOutAt: null, basis: 'linear',
  });
  assert.equal(atMidpoint(45).state, 'on-pace');
  assert.equal(atMidpoint(55, [sample(55, HOUR)]).state, 'on-pace');
  const atReset = atMidpoint(50);
  assert.equal(atReset.state, 'on-pace');
  assert.equal(atReset.runsOutAt, null);
});

test('above the expected usage with a flat or falling recent rate has no run-out', () => {
  for (const usedBefore of [58, 60]) {
    assert.deepEqual(atMidpoint(58, [sample(usedBefore, HOUR)]), {
      state: 'above', expectedPercent: 50, reservePercent: -8, runsOutAt: null, basis: 'recent',
    });
  }
});

test('linear projection forecasts a run-out before reset', () => {
  assert.deepEqual(atMidpoint(80), {
    state: 'runs-out', expectedPercent: 50, reservePercent: -30,
    runsOutAt: iso(NOW + 37.5 * MIN), basis: 'linear',
  });
});

test('a busy last hour turns a reserve into a run-out, using the oldest eligible sample', () => {
  const pace = atMidpoint(38, [sample(37, 30 * MIN), sample(0, 3 * HOUR + 1), sample(7, HOUR)]);
  assert.deepEqual(pace, {
    state: 'runs-out', expectedPercent: 50, reservePercent: 12,
    runsOutAt: iso(NOW + 2 * HOUR), basis: 'recent',
  });
});

test('matches reset times within one minute and ignores old windows, unknown resets and short spans', () => {
  const ignored = [sample(0, HOUR, reset - lengthMs), sample(0, HOUR, null), sample(0, 30 * MIN - 1)];
  assert.deepEqual(atMidpoint(38, ignored), atMidpoint(38));
  assert.equal(atMidpoint(38, [sample(0, 30 * MIN, reset + MIN)]).basis, 'recent');
  assert.equal(atMidpoint(38, [sample(0, 3 * HOUR, reset - MIN)]).basis, 'recent');
  assert.equal(atMidpoint(38, [sample(0, HOUR, reset + MIN + 1)]).basis, 'linear');
});

test('cached observations use the same recent span and linear rate as the original read', () => {
  const held = (usedPercent, samples, now) => paceFor({
    usedPercent, resetAt: iso(reset), lengthMs, now, observedAt: NOW, samples,
  });
  const tooRecent = [sample(5, 28 * MIN)];
  assert.equal(held(38, tooRecent, NOW).basis, 'linear');
  assert.equal(held(38, tooRecent, NOW + 2 * MIN).basis, 'linear');
  assert.equal(held(38, [sample(5, 3 * HOUR)], NOW + 2 * MIN).basis, 'recent');
  assert.equal(held(80, [], NOW + 3 * MIN).expectedPercent, 51);
  assert.equal(held(80, [], NOW + 3 * MIN).runsOutAt, iso(NOW + 40.5 * MIN));
  assert.equal(held(38, [sample(7, HOUR)], NOW + 3 * MIN).runsOutAt, iso(NOW + 2 * HOUR + 3 * MIN));
});

test('invalid windows have no pace and the reset can include five minutes of clock skew', () => {
  const calc = (resetAt, length = lengthMs) => paceFor({ usedPercent: 38, resetAt, lengthMs: length, now: NOW });
  for (const missing of [null, 'unreadable', iso(NOW - 1), iso(NOW), iso(NOW + lengthMs + 5 * MIN + 1)]) {
    assert.equal(calc(missing), null);
  }
  for (const length of [windowLengthMs('Month'), 0, -1, NaN, Infinity]) assert.equal(calc(iso(reset), length), null);
  for (const usage of [NaN, Infinity, -Infinity]) assert.equal(atMidpoint(usage), null);
  assert.deepEqual(calc(iso(NOW + lengthMs + 5 * MIN)), {
    state: 'early', expectedPercent: 0, reservePercent: -38, runsOutAt: null, basis: 'linear',
  });
});

function loadUi(file, dependencies = {}) {
  const module = { exports: {} };
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  runInNewContext(outputText, {
    module, exports: module.exports,
    require: (name) => {
      if (name === 'react/jsx-runtime') return require(name);
      assert.ok(name in dependencies, `Unexpected UI dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

const { UsageWindowRow } = loadUi('app/components/ui/UsageWindowRow.tsx', {
  '@/app/subscriptions/usage-format': loadUi('app/subscriptions/usage-format.ts'),
  './Meter': loadUi('app/components/ui/Meter.tsx'),
  './Pill': loadUi('app/components/ui/Pill.tsx'),
});

test('both usage rows show a warning Pill starting at exactly 80%', () => {
  const verdicts = [
    ['reserve', 'Reserve 12%'], ['on-pace', 'On pace'], ['above', 'Above pace by 12%'],
    ['runs-out', 'Runs out '], ['early', 'High usage'], [null, 'High usage'],
  ];
  for (const compact of [false, true]) {
    for (const [state, label] of verdicts) {
      const pace = state && { state, reservePercent: state === 'above' ? -12 : 12, runsOutAt: iso(NOW + HOUR) };
      const window = { label: '5h', usedPercent: 80, resetAt: pace ? iso(reset) : null, pace };
      const html = renderToStaticMarkup(createElement(UsageWindowRow, { window, compact }));
      assert.ok(html.includes(`class="ui-pill ui-tone--warning">${label}`), html);
      assert.ok(html.includes(state === 'runs-out' ? 'before the reset.' : '80% warning threshold.'), html);
      const below = renderToStaticMarkup(createElement(UsageWindowRow, { window: { ...window, usedPercent: 79.999 }, compact }));
      if (state === 'reserve' || state === 'on-pace') assert.match(below, /ui-pill ui-tone--neutral/);
      if (!state || state === 'early') assert.doesNotMatch(below, /ui-pill/);
    }
  }
});

test('both usage rows show Limit reached per window, including a model window with no reset', () => {
  for (const compact of [false, true]) {
    for (const label of ['5 hours', 'Week · Opus']) {
      const window = { label, usedPercent: 100, resetAt: null, pace: null };
      const html = renderToStaticMarkup(createElement(UsageWindowRow, { window, compact }));
      assert.match(html, /Limit reached/);
      assert.doesNotMatch(html, /ui-pill/);
    }
  }
});

test('the accessible meter uses the same floored percentage as the text', () => {
  for (const compact of [false, true]) {
    const window = { label: '5 hours', usedPercent: 99.5, resetAt: null, pace: null };
    const html = renderToStaticMarkup(createElement(UsageWindowRow, { window, compact }));
    assert.match(html, /aria-valuenow="99"/);
    assert.match(html, compact ? /1% left/ : /99% used/);
    assert.doesNotMatch(html, /Limit reached/);
  }
});

test('the usage limit takes precedence over both early and run-out states', () => {
  assert.equal(atMidpoint(100).state, 'limit');
  assert.equal(paceFor({ usedPercent: 100, resetAt: iso(NOW + lengthMs), lengthMs, now: NOW }).state, 'limit');
});
