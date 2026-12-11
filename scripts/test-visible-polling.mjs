#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function loadModule(path, globals = {}, extraExports = '') {
  const source = fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source + extraExports, {
    fileName: path,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { exports: module.exports, require: () => ({}), ...globals }, { filename: path });
  return module.exports;
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function fakeBrowser(initiallyHidden = false) {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const listeners = new Set();
  const document = {
    hidden: initiallyHidden,
    addEventListener(event, listener) {
      assert.equal(event, 'visibilitychange');
      listeners.add(listener);
    },
    removeEventListener(event, listener) {
      assert.equal(event, 'visibilitychange');
      listeners.delete(listener);
    },
  };
  return {
    document, timers, listeners,
    now: () => now,
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    setHidden(hidden) {
      document.hidden = hidden;
      listeners.forEach(listener => listener());
    },
    async advance(delay) {
      const end = now + delay;
      await settle();
      for (;;) {
        const next = [...timers.entries()].sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next || next[1].at > end) break;
        const [id, { at, callback }] = next;
        timers.delete(id);
        now = at;
        callback();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

const { createVisiblePoller } = loadModule('lib/hooks/useVisiblePolling.ts');
function start(browser, callback, options) {
  return createVisiblePoller({
    callback,
    intervalMs: 100,
    isHidden: () => browser.document.hidden,
    onVisibilityChange(listener) {
      browser.document.addEventListener('visibilitychange', listener);
      return () => browser.document.removeEventListener('visibilitychange', listener);
    },
    setTimer: browser.setTimer,
    clearTimer: browser.clearTimer,
    now: browser.now,
    ...options,
  });
}

{
  const browser = fakeBrowser();
  const calls = [];
  const poller = start(browser, () => { calls.push(browser.now()); });
  assert.deepEqual(calls, [0], 'Run immediately on a visible mount');
  await browser.advance(100);
  browser.setHidden(true);
  assert.equal(browser.timers.size, 0, 'Clear the timer when hidden');
  await browser.advance(300);
  assert.deepEqual(calls, [0, 100]);
  browser.setHidden(false);
  assert.deepEqual(calls, [0, 100, 400], 'Refresh once on return');
  browser.setHidden(false);
  await browser.advance(100);
  assert.deepEqual(calls, [0, 100, 400, 500]);
  poller.stop();
  assert.equal(browser.timers.size + browser.listeners.size, 0);
  browser.setHidden(true);
  browser.setHidden(false);
  await browser.advance(300);
  assert.deepEqual(calls, [0, 100, 400, 500]);
}

{
  const browser = fakeBrowser(true);
  const calls = [];
  let release;
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
  });
  await browser.advance(300);
  assert.deepEqual(calls, [], 'A hidden mount performs no work');
  assert.equal(browser.timers.size, 0);
  browser.setHidden(false);
  await browser.advance(300);
  assert.deepEqual(calls, [300], 'Timer ticks skip pending callbacks');
  browser.setHidden(true);
  browser.setHidden(false);
  assert.deepEqual(calls, [300], 'Returning never overlaps a pending callback');
  release();
  await settle();
  assert.deepEqual(calls, [300, 600], 'A skipped visibility refresh runs once after the callback settles');
  poller.stop();
}

{
  const browser = fakeBrowser();
  let release;
  const poller = start(browser, () => new Promise(resolve => { release = resolve; }));
  const previousRun = poller.stop();
  let calls = 0;
  const replacement = start(browser, () => { calls++; }, { intervalMs: 200, previousRun });
  assert.equal(calls, 0, 'A cadence change waits for the previous callback');
  release();
  await settle();
  assert.equal(calls, 1);
  replacement.stop();
}

{
  const browser = fakeBrowser(true);
  const calls = [];
  const poller = start(browser, () => { calls.push(browser.now()); }, { immediate: false, pauseWhenHidden: false });
  assert.deepEqual(calls, []);
  await browser.advance(200);
  assert.deepEqual(calls, [100, 200], 'Job polling continues while hidden');
  assert.equal(browser.listeners.size, 0);
  poller.stop();
}
console.log('ok - visibility, cadence, pending callbacks, cleanup and hidden job polling');

{
  const browser = fakeBrowser();
  const calls = [];
  let releaseOld;
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(resolve => { releaseOld = resolve; });
    if (calls.length === 2) return new Promise(() => {});
  }, { intervalMs: 20_000 });
  await browser.advance(79_999);
  assert.deepEqual(calls, [0], 'The default deadline is four intervals when that exceeds 60 seconds');
  await browser.advance(1);
  assert.deepEqual(calls, [0, 80_000], 'The next tick replaces a stalled callback');
  releaseOld();
  await settle();
  poller.refresh();
  assert.deepEqual(calls, [0, 80_000], 'Settling a superseded run does not release the current run');
  poller.stop();
}

{
  const browser = fakeBrowser();
  const calls = [];
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(() => {});
  }, { maxPendingMs: 250 });
  await browser.advance(150);
  poller.refresh();
  assert.deepEqual(calls, [0], 'Manual refresh waits for a pending callback within its deadline');
  browser.setHidden(true);
  await browser.advance(150);
  assert.equal(browser.timers.size, 0, 'No deadline timer runs in the hidden tab');
  browser.setHidden(false);
  assert.deepEqual(calls, [0, 300], 'Returning after the deadline skips the stalled callback');
  await browser.advance(100);
  assert.deepEqual(calls, [0, 300, 400]);
  poller.stop();
}

{
  const browser = fakeBrowser();
  let calls = 0;
  let release;
  const poller = start(browser, () => {
    if (++calls !== 1) return;
    poller.refresh();
    return new Promise(resolve => { release = resolve; });
  }, { immediate: false });
  poller.refresh();
  assert.equal(calls, 1, 'Re-entry during the synchronous part of a callback never overlaps it');
  release();
  await settle();
  assert.equal(calls, 2, 'The queued manual refresh runs after settlement');
  poller.stop();
}

{
  const browser = fakeBrowser();
  const calls = [];
  let release;
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
  }, { intervalMs: 10_000, gapAfterSettle: true });
  await browser.advance(8_000);
  browser.setHidden(true);
  await browser.advance(500);
  browser.setHidden(false);
  await browser.advance(500);
  release();
  await settle();
  assert.deepEqual(calls, [0], 'Returning while pending does not queue a read in post-response mode');
  await browser.advance(9_999);
  assert.deepEqual(calls, [0], 'A slow response gets the full gap');
  await browser.advance(1);
  assert.deepEqual(calls, [0, 19_000]);
  poller.stop();
}

{
  const browser = fakeBrowser();
  const calls = [];
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(() => {});
  }, { gapAfterSettle: true });
  await browser.advance(59_999);
  assert.deepEqual(calls, [0], 'The default deadline is at least 60 seconds');
  await browser.advance(101);
  assert.deepEqual(calls, [0, 60_000, 60_100], 'Post-response polling also recovers from a stalled read');
  poller.stop();
}

{
  // A range change cancels its own read and must not wait for the stalled-read deadline.
  const browser = fakeBrowser();
  const calls = [];
  const poller = start(browser, () => {
    calls.push(browser.now());
    if (calls.length === 1) return new Promise(() => {});
  }, { intervalMs: 60_000 });
  await browser.advance(1_000);
  poller.refresh();
  assert.deepEqual(calls, [0], 'A plain refresh waits behind a pending read');
  poller.refresh({ replacePending: true });
  assert.deepEqual(calls, [0, 1_000], 'A replacing refresh reads at once');
  await browser.advance(60_000);
  assert.deepEqual(calls, [0, 1_000, 61_000], 'The cadence continues from the replacing read');
  poller.stop();
}

for (const maxPendingMs of [2_147_483_647, Number.MAX_VALUE]) {
  const browser = fakeBrowser();
  const poller = start(browser, () => new Promise(() => {}), { intervalMs: 1_000, gapAfterSettle: true, maxPendingMs });
  const delays = [...browser.timers.values()].map(timer => timer.at - browser.now());
  assert.ok(delays.every(delay => delay <= 2_147_483_647), `Timer delays stay in the native range (${maxPendingMs})`);
  poller.stop();
}
{
  const browser = fakeBrowser();
  const poller = start(browser, () => {}, { intervalMs: 2 ** 31 });
  assert.equal(browser.timers.size, 0, 'An interval beyond the native timer range never schedules');
  poller.stop();
}

for (const intervalMs of [0, -5, NaN, Infinity, '100']) {
  for (const gapAfterSettle of [false, true]) {
    const browser = fakeBrowser();
    const poller = start(browser, () => new Promise(() => {}), { intervalMs, gapAfterSettle });
    poller.refresh();
    assert.equal(browser.timers.size, 0, `Invalid interval ${intervalMs} never schedules a timer`);
    poller.stop();
  }
}
console.log('ok - stalled reads, synchronous re-entry, post-response cadence and invalid intervals');

{
  const browser = fakeBrowser(true);
  const calls = [];
  let downloading = false;
  let holdNext = false;
  let release;
  const image = loadModule('app/agents/ImageDownloadBanner.tsx', {
    document: browser.document,
    Date: { now: browser.now },
    setTimeout: browser.setTimer,
    clearTimeout: browser.clearTimer,
    AbortController,
    async fetch(path, { signal }) {
      assert.equal(path, '/api/agents/image-status');
      calls.push({ at: browser.now(), signal });
      if (holdNext) {
        holdNext = false;
        await new Promise(resolve => { release = resolve; });
      }
      return { ok: true, json: async () => ({ downloading }) };
    },
  }, '\nexport { subscribeImageBanner, subscribeImageStatus, getImageSnapshot };');
  assert.equal(image.imageStatusPollInterval(0, false, 0, 0), null);
  assert.equal(image.imageStatusPollInterval(30_000, false, 30_000, 1), 60_000);
  assert.equal(image.imageStatusPollInterval(29_999, false, 30_000, 1), 2_000);
  assert.equal(image.imageStatusPollInterval(90_000, true, 30_000, 1), 2_000);

  const unsubscribePage = image.subscribeImageStatus(() => {});
  const snapshots = [[], [], []];
  const subscribers = snapshots.map(values => image.subscribeImageBanner(() => { values.push(image.getImageSnapshot()); }));
  assert.equal(browser.timers.size + calls.length, 0, 'Mounted banners do nothing while hidden');
  browser.setHidden(false);
  await browser.advance(59_999);
  assert.deepEqual(calls.map(call => call.at), [0], 'Three banners share one immediate status read');
  assert.equal(snapshots[0][0], snapshots[1][0]);
  assert.equal(snapshots[1][0], snapshots[2][0]);
  await browser.advance(1);
  assert.equal(calls.at(-1).at, 60_000, 'Idle cadence is 60 seconds');

  image.requestImageStatusRefresh();
  await browser.advance(30_000);
  assert.equal(calls.at(-1).at, 90_000, 'An action triggers immediate and fast reads');
  assert.equal([...browser.timers.values()][0].at, 150_000, 'The fast window expires after 30 seconds');
  downloading = true;
  await browser.advance(60_000);
  assert.equal([...browser.timers.values()][0].at, 152_000, 'Fast reads continue during a download');

  holdNext = true;
  await browser.advance(2_000);
  const inFlight = calls.at(-1);
  browser.setHidden(true);
  assert.equal(inFlight.signal.aborted, true);
  await browser.advance(60_000);
  browser.setHidden(false);
  assert.notEqual(calls.at(-1), inFlight, 'Return starts a new read without waiting for the aborted one');
  assert.equal(calls.at(-1).at, 212_000);
  release();
  await settle();
  assert.equal(calls.at(-1).at, 212_000, "The aborted read settling late starts nothing");

  holdNext = true;
  await browser.advance(2_000);
  const stuck = calls.at(-1);
  assert.equal(stuck.at, 214_000);
  await browser.advance(29_999);
  assert.equal(stuck.signal.aborted, false);
  await browser.advance(1);
  assert.equal(stuck.signal.aborted, true, 'A read with no answer is dropped after 30 seconds');
  await browser.advance(2_000);
  assert.equal(calls.at(-1).at, 246_000, 'The poll continues after a dropped read');
  release();
  await settle();
  assert.equal(calls.at(-1).at, 246_000);

  downloading = false;
  await browser.advance(2_000);
  subscribers.forEach(unsubscribe => unsubscribe());
  await browser.advance(0);
  assert.equal(browser.timers.size + browser.listeners.size, 0, 'The last banner stops the poll even with a page observer');
  const count = calls.length;
  const unsubscribeFresh = image.subscribeImageBanner(() => {});
  assert.equal(calls.length, count, 'A recent snapshot is reused on remount');
  unsubscribeFresh();
  await browser.advance(2_001);
  image.requestImageStatusRefresh();
  assert.equal(calls.length, count, 'An explicit request with no banner does not fetch');
  const unsubscribeStale = image.subscribeImageBanner(() => {});
  assert.equal(calls.length, count + 1, 'A stale snapshot triggers an immediate read on remount');
  unsubscribeStale();
  unsubscribePage();
  await browser.advance(0);
  assert.equal(browser.timers.size + browser.listeners.size, 0);

  // A banner that leaves and one that arrives in the same commit keep the poll running.
  const swapOut = image.subscribeImageBanner(() => {});
  await settle();
  const before = calls.length;
  const nextAt = [...browser.timers.values()][0].at;
  swapOut();
  const swapIn = image.subscribeImageBanner(() => {});
  await browser.advance(0);
  assert.equal(calls.length, before, 'A same-commit swap reads nothing extra');
  assert.deepEqual([...browser.timers.values()].map(timer => timer.at), [nextAt], 'A same-commit swap keeps the scheduled read');
  assert.equal(browser.listeners.size, 1, 'A same-commit swap keeps one visibility listener');
  swapIn();
  await browser.advance(0);
  assert.equal(browser.timers.size + browser.listeners.size, 0);
}
console.log('ok - shared image polling, idle and fast cadence, visibility, freshness and subscriber cleanup');

function imageHarness({ latency = 0 } = {}) {
  const browser = fakeBrowser();
  const status = {
    exists: true, needsUpdate: false, downloading: false, downloadingVersion: '1.2.3',
    downloadPercent: 42, downloadMessage: 'Pulling', lastResult: null,
  };
  let current;
  const react = {
    useState(initial) {
      const { hooks } = current;
      const slot = current.index++;
      if (!(slot in hooks)) hooks[slot] = initial;
      return [hooks[slot], (value) => { hooks[slot] = value; }];
    },
    useRef(initial) {
      return current.hooks[current.index++] ??= { current: initial };
    },
    useCallback(callback) { return callback; },
    useEffect(effect, deps) {
      const instance = current;
      const slot = instance.index++;
      const previous = instance.hooks[slot];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      instance.effects.push(() => {
        previous?.cleanup?.();
        instance.hooks[slot] = { deps, cleanup: effect() };
      });
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      react.useEffect(() => subscribe(() => {}), [subscribe]);
      return getSnapshot();
    },
  };
  const jsx = (type, props) => ({ type, props });
  const image = loadModule('app/agents/ImageDownloadBanner.tsx', {
    require: (name) => ({
      react, 'react/jsx-runtime': { jsx, jsxs: jsx }, '../components/ui': { Button: 'button' },
    })[name],
    document: browser.document,
    Date: { now: browser.now },
    setTimeout: browser.setTimer,
    clearTimeout: browser.clearTimer,
    AbortController,
    async fetch() {
      if (latency) await new Promise(resolve => browser.setTimer(resolve, latency));
      const data = { ...status, serverTime: browser.now() };
      return { ok: true, json: async () => data };
    },
  }, '\nexport { getImageSnapshot };');
  // `beforeEffects` runs between the first render and its effects, where React runs the
  // cleanup of a banner this one replaces in the same commit.
  function mount(onImageReady, { beforeEffects } = {}) {
    const instance = { hooks: [], effects: [], index: 0 };
    function render() {
      current = instance;
      instance.index = 0;
      const banner = image.default({ onImageReady });
      beforeEffects?.();
      beforeEffects = undefined;
      instance.effects.splice(0).forEach(effect => effect());
      return JSON.stringify(banner);
    }
    return {
      initial: render(),
      render,
      unmount() { instance.hooks.forEach(hook => hook?.cleanup?.()); },
    };
  }
  return { browser, status, image, mount };
}

for (const result of ['succeeded', 'failed']) {
  const { browser, status, image, mount } = imageHarness();
  let ready = 0;
  status.downloading = true;
  const first = mount(() => { ready++; });
  await settle();
  assert.match(first.render(), /"children":"Cancel"/, 'Fresh progress can be canceled');

  const alongside = mount(() => { ready++; });
  assert.match(alongside.initial, /"children":"Cancel"/, 'A banner mounted beside a live one trusts the recent shared read');
  alongside.unmount();
  first.unmount();
  await browser.advance(0);
  assert.equal(image.getImageSnapshot().receivedAt, null, 'The last unsubscribe marks cached progress unconfirmed');
  await browser.advance(10 * 60_000);
  status.downloading = false;
  status.lastResult = { version: '1.2.3', result, message: 'Old failure', at: 1 };
  const later = mount(() => { ready++; });
  assert.equal(later.initial, 'null', 'The remount does not show stale progress or a Cancel button');
  await settle();
  later.render();
  assert.equal(later.render(), 'null', 'An old download outcome is not shown on remount');
  assert.equal(ready, 0, 'An old success does not trigger onImageReady');
  later.unmount();
}

{
  const { browser, status, mount } = imageHarness();
  let ready = 0;
  status.downloading = true;
  const first = mount(() => { ready++; });
  const second = mount(() => { ready++; });
  await settle();
  assert.match(first.render(), /"children":"Cancel"/);
  assert.match(second.render(), /"children":"Cancel"/);

  browser.setHidden(true);
  await browser.advance(9_999);
  assert.match(first.render(), /"children":"Cancel"/, 'Progress stays live for 10 seconds without a read');
  await browser.advance(2);
  assert.doesNotMatch(first.render(), /Cancel/, 'A mounted banner stops offering Cancel when its progress expires');
  await browser.advance(40_000);
  status.downloading = false;
  status.lastResult = { version: '1.2.3', result: 'succeeded', message: '', at: 1_000 };
  browser.setHidden(false);
  await settle();
  first.render();
  second.render();
  assert.match(first.render(), /agent image ready/, 'A banner that followed fresh progress announces live success');
  assert.doesNotMatch(second.render(), /agent image ready/, 'One outcome is shown across all banners');
  assert.equal(ready, 1);
  first.unmount();
  second.unmount();
}

for (const age of [29_999, 30_000]) {
  const { browser, status, mount } = imageHarness();
  let ready = 0;
  await browser.advance(60_000);
  status.lastResult = { version: '1.2.3', result: 'succeeded', message: '', at: browser.now() - age };
  const banner = mount(() => { ready++; });
  await settle();
  banner.render();
  assert.equal(ready, age < 30_000 ? 1 : 0, 'A late result is announced only inside the 30-second window');
  if (ready) assert.match(banner.render(), /agent image ready/);
  banner.unmount();
}
{
  // Production image-status reads take about a second: progress must not blink between them.
  const { browser, status, mount } = imageHarness({ latency: 1_100 });
  status.downloading = true;
  const banner = mount(() => {});
  await browser.advance(1_100);
  for (let t = 0; t < 20_000; t += 250) {
    const html = banner.render();
    assert.match(html, /"children":"Cancel"/, `Cancel stays visible between slow reads (${t} ms)`);
    assert.match(html, /42%/, `The percent stays visible between slow reads (${t} ms)`);
    await browser.advance(250);
  }
  banner.unmount();
}

{
  // Mobile list -> detail: the new banner renders before the old one unsubscribes.
  const { browser, status, image, mount } = imageHarness({ latency: 1_100 });
  Object.assign(status, { downloading: true, needsUpdate: true, available: '1.2.4' });
  const list = mount(() => {});
  await browser.advance(1_100);
  assert.match(list.render(), /"children":"Cancel"/);
  const detail = mount(() => {}, { beforeEffects: () => list.unmount() });
  assert.match(detail.initial, /"children":"Cancel"/, 'A banner swapped in mid-download keeps the live progress');
  await browser.advance(0);
  assert.match(detail.render(), /"children":"Cancel"/, 'The swap does not stop the shared poll');
  assert.notEqual(image.getImageSnapshot().receivedAt, null);
  detail.unmount();

  // Unmounted first, then mounted again: nothing is trusted until a read of its own.
  await browser.advance(500);
  const again = mount(() => {});
  assert.equal(again.initial, 'null', 'A remount mid-download offers no Download before its read');
  await browser.advance(1_099);
  assert.equal(again.render(), 'null');
  await browser.advance(1);
  assert.match(again.render(), /"children":"Cancel"/);
  again.unmount();
}
console.log('ok - image download freshness, slow reads, remounts, live success and late-result deduplication');
