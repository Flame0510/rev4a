#!/usr/bin/env node
import assert from 'node:assert/strict';
import { measure, waitForRouteReady } from './ui-check-shell-scroll.mjs';

const viewportHeight = 844;

function scrollRegion({ parentElement, top = 48, clientHeight = 742, range = 0, capped = false } = {}) {
  return {
    parentElement,
    clientTop: 0,
    clientHeight,
    scrollHeight: clientHeight + range,
    scrollTop: 0,
    style: { overflowY: 'auto', overscrollBehaviorY: 'contain' },
    getBoundingClientRect() {
      const visibleTop = top - (parentElement?.scrollTop ?? 0);
      return { top: visibleTop, bottom: visibleTop + clientHeight };
    },
    hasAttribute: (name) => capped && name === 'data-flow-scroll-region',
    scrollTo({ top }) { this.scrollTop = Math.max(0, Math.min(top, range)); },
  };
}

function button(parentElement, label, endBottom, visible = true) {
  return {
    parentElement,
    tabIndex: 0,
    style: {},
    matches: () => false,
    closest: () => null,
    checkVisibility: () => visible,
    getAttribute: () => label,
    getBoundingClientRect() {
      const parentOffset = parentElement.parentElement?.scrollTop ?? 0;
      const bottom = endBottom + parentElement.scrollHeight - parentElement.clientHeight - parentElement.scrollTop - parentOffset;
      return { top: bottom - 30, bottom, left: 20, right: 200 };
    },
  };
}

async function measureShell(main, panes, buttons, layout = 'flow') {
  main.querySelectorAll = (selector) => selector === '*' ? [...panes, ...buttons] : buttons;
  const documentScroller = { scrollTop: 0, scrollLeft: 0, scrollHeight: viewportHeight, scrollWidth: 390 };
  const blockers = [790, 730, 730].map((top) => ({
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ top }),
  }));
  const globals = {
    document: {
      scrollingElement: documentScroller,
      querySelector: (selector) => selector === '.app-shell__content' ? main : null,
      querySelectorAll: () => blockers,
    },
    window: { scrollTo() {} },
    innerWidth: 390,
    innerHeight: viewportHeight,
    getComputedStyle: (el) => el.style,
    requestAnimationFrame: (fn) => queueMicrotask(fn),
  };
  Object.assign(globalThis, globals);
  try {
    return await measure({ evaluate: (fn, layout) => fn(layout) }, layout);
  } finally {
    for (const name of Object.keys(globals)) delete globalThis[name];
  }
}

const main = scrollRegion({ range: 210 });
const lowest = await measureShell(main, [], [
  button(main, 'covered control', 760),
  button(main, 'later DOM control', 100),
  button(main, 'hidden control', 780, false),
]);
assert.deepEqual(lowest, {
  owners: 1,
  scrollTop: 210,
  controls: ['covered control @ 760'],
  clearanceLine: 730,
  issues: ['covered control: bottom 760 is below clearance line 730'],
});
console.log('lowest control:', JSON.stringify(lowest));

const shortMain = scrollRegion();
const pane = scrollRegion({ parentElement: shortMain, clientHeight: 600, range: 210 });
const nested = await measureShell(shortMain, [pane], [button(pane, 'nested control', 630)]);
assert.deepEqual(nested, {
  owners: 1,
  scrollTop: 0,
  controls: ['nested control @ 630'],
  clearanceLine: 730,
  issues: ['flow has an unexpected nested scroll region'],
});
console.log('nested-only flow:', JSON.stringify(nested));

const short = await measureShell(shortMain, [], [button(shortMain, 'short page control', 100)]);
assert.equal(short.owners, 0);
assert.deepEqual(short.issues, []);
console.log('short flow:', JSON.stringify(short));

const longMain = scrollRegion({ range: 1200 });
const trailing = await measureShell(longMain, [], [button(longMain, 'reachable earlier control', -90)]);
assert.equal(trailing.scrollTop, 1200);
assert.deepEqual(trailing.controls, ['reachable earlier control @ 404']);
assert.deepEqual(trailing.issues, []);

const cappedPane = scrollRegion({ parentElement: longMain, top: 100, clientHeight: 360, range: 210, capped: true });
const capped = await measureShell(longMain, [cappedPane], [
  button(cappedPane, 'capped list control', 455),
  button(longMain, 'last page control', 690),
]);
assert.equal(capped.owners, 2);
assert.deepEqual(capped.controls, ['capped list control @ 404', 'last page control @ 690']);
assert.deepEqual(capped.issues, []);

const shortCappedPane = scrollRegion({ parentElement: shortMain, top: 100, clientHeight: 360, range: 210, capped: true });
const cappedOnly = await measureShell(shortMain, [shortCappedPane], [button(shortCappedPane, 'capped list control', 455)]);
assert.equal(cappedOnly.scrollTop, 0);
assert.deepEqual(cappedOnly.issues, []);

const emptyFlow = await measureShell(shortMain, [], []);
const surfaceMain = scrollRegion();
surfaceMain.style.overflowY = 'hidden';
const emptySurface = await measureShell(surfaceMain, [], [], 'surface');
for (const result of [emptyFlow, emptySurface]) {
  assert.deepEqual(result.controls, []);
  assert.deepEqual(result.issues, ['nothing measured']);
}
assert.deepEqual((await measureShell(shortMain, [], [], 'legacy')).issues, []);
console.log('no controls:', JSON.stringify({ flow: emptyFlow.issues, surface: emptySurface.issues }));

const dashboardMain = scrollRegion({ range: 1000000 });
dashboardMain.style.scrollPaddingTop = '48px';
const stickyHeader = scrollRegion({ parentElement: dashboardMain });
stickyHeader.style.position = 'sticky';
const screenshot = button(stickyHeader, 'Sticky Screenshot', 90);
screenshot.getBoundingClientRect = () => ({ top: 60, bottom: 90, left: 20, right: 200 });
const fixed = button(dashboardMain, 'Fixed action', 780);
fixed.style.position = 'fixed';
const sticky = await measureShell(dashboardMain, [stickyHeader], [
  screenshot, fixed, button(dashboardMain, 'last normal-flow action', 84),
]);
assert.deepEqual(sticky.controls, ['last normal-flow action @ 428']);
assert.deepEqual(sticky.issues, []);
assert.equal(dashboardMain.scrollTop, 1000000);
console.log('sticky and fixed exclusions:', JSON.stringify(sticky));

for (const [bottom, issues] of [
  [731, []],
  [732, ['last action: bottom 732 is below clearance line 730']],
]) {
  const result = await measureShell(main, [], [button(main, 'last action', bottom)]);
  assert.deepEqual(result.issues, issues);
  console.log('clearance boundary:', JSON.stringify(result));
}

let markConfigReady;
const configReady = new Promise((resolve) => { markConfigReady = resolve; });
let measured = false;
const measurement = waitForRouteReady({
  locator(selector) {
    assert.equal(selector, '.ui-page button:text-is("Save & Restart")');
    return { first: () => ({ waitFor(options) {
      assert.deepEqual(options, { state: 'visible' });
      return configReady;
    } }) };
  },
  // The stability wait after the marker runs in the page; the fake page resolves it at once.
  evaluate: async () => {},
}, '/config').then(() => { measured = true; });
await Promise.resolve();
assert.equal(measured, false);
markConfigReady();
await measurement;
assert.equal(measured, true);
console.log('Config readiness: measurement waited for visible Save & Restart');
