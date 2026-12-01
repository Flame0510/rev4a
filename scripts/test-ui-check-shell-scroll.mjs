#!/usr/bin/env node
import assert from 'node:assert/strict';
import { measure } from './ui-check-shell-scroll.mjs';

const viewportHeight = 844;

function scrollRegion({ parentElement, top = 48, clientHeight = 742, range = 0 } = {}) {
  return {
    parentElement,
    clientTop: 0,
    clientHeight,
    scrollHeight: clientHeight + range,
    scrollTop: 0,
    style: { overflowY: 'auto', overscrollBehaviorY: 'contain' },
    getBoundingClientRect: () => ({ top, bottom: top + clientHeight }),
    scrollTo({ top }) { this.scrollTop = Math.min(top, range); },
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
      const bottom = endBottom + parentElement.scrollHeight - parentElement.clientHeight - parentElement.scrollTop;
      return { top: bottom - 30, bottom, left: 20, right: 200 };
    },
  };
}

async function measureFlow(main, panes, buttons) {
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
    return await measure({ evaluate: (fn, layout) => fn(layout) }, 'flow');
  } finally {
    for (const name of Object.keys(globals)) delete globalThis[name];
  }
}

const main = scrollRegion({ range: 210 });
const lowest = await measureFlow(main, [], [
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
const nested = await measureFlow(shortMain, [pane], [button(pane, 'nested control', 630)]);
assert.deepEqual(nested, {
  owners: 1,
  scrollTop: 0,
  controls: ['nested control @ 630'],
  clearanceLine: 730,
  issues: ['flow scrolls in a nested pane while main has no scroll range'],
});
console.log('nested-only flow:', JSON.stringify(nested));

const short = await measureFlow(shortMain, [], [button(shortMain, 'short page control', 100)]);
assert.equal(short.owners, 0);
assert.deepEqual(short.issues, []);
console.log('short flow:', JSON.stringify(short));
