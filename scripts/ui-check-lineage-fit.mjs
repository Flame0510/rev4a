#!/usr/bin/env node
/**
 * Browser check for the Lineage graph (BUG-92): the whole tree fits the view on every page load and
 * every return to the Graph tab, on touch and desktop screens, and a pan by the user is kept when
 * the graph redraws, also a pan made while a fit is still waiting to run. Sessions are fixtures, so any RUNNING Rev4a instance works (it starts none).
 *
 *   REV4A_BASE_URL=http://localhost:3750 REV4A_COOKIE=<value of the rev4a_token cookie> \
 *     node scripts/ui-check-lineage-fit.mjs
 *
 * REV4A_ROUNDS is the number of loads per screen (default 8: the defect was intermittent).
 * PW_CHANNEL defaults to chrome. Use chromium for the Playwright browser.
 */
import { chromium } from '@playwright/test';

const base = process.env.REV4A_BASE_URL || 'http://localhost:3750';
const cookie = process.env.REV4A_COOKIE;
const rounds = Math.min(100, Math.max(1, Math.trunc(Number(process.env.REV4A_ROUNDS)) || 8));
const channel = process.env.PW_CHANNEL || 'chrome';
if (!cookie) { console.error('REV4A_COOKIE is required (the rev4a_token cookie value).'); process.exit(2); }

const screens = [
  { name: 'phone', options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  { name: 'tablet', options: { viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true } },
  { name: 'desktop', options: { viewport: { width: 1400, height: 900 } } },
];

const now = Date.now();
const main = 'agent:main:main';
const session = (key, extra) => ({
  uid: `fit-fixture|${key}`, container: 'fit-fixture', agent_name: 'Fit fixture', session_key: key, kind: 'explicit',
  status: 'done', model: 'fixture/model-name', provider: 'rev4a', cost_usd: 0.01, uses_subscription: false,
  started_at: now - 60_000, updated_at: now - 30_000, ...extra,
});
const sessions = [
  session(main, { kind: 'main' }),
  ...Array.from({ length: 40 }, (_, i) => session(`agent:main:explicit:${i}`, { label: `Fixture session ${i}` })),
];

/** One session with a long model name: the fit enlarges a tree this small, so any offset shows. */
const smallTree = [session(main, { kind: 'main', model: 'fixture/long-model-name-2025' })];

/** True when the drawn tree lies inside the graph area. */
const fitted = (page) => page.evaluate(() => {
  const svg = document.querySelector('#graph-svg');
  const area = svg.getBoundingClientRect();
  const tree = svg.querySelector('g > g').getBoundingClientRect();
  return tree.width > 0 && tree.left >= area.left - 1 && tree.right <= area.right + 1
    && tree.top >= area.top - 1 && tree.bottom <= area.bottom + 1;
});
const view = (page) => page.evaluate(() => document.querySelector('#graph-svg > g').getAttribute('transform'));
const settle = async (page) => { await page.locator('#graph-svg .node').first().waitFor(); await page.waitForTimeout(1000); };

let failures = 0;
const report = (good, text) => { if (!good) failures += 1; console.log(`  ${good ? 'PASS' : 'FAIL'}  ${text}`); };

const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel });
try {
  for (const { name, options } of screens) {
    console.log(name);
    const context = await browser.newContext(options);
    await context.addCookies([{ name: 'rev4a_token', value: cookie, url: new URL('/', base).href }]);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    // The "all" period reads this endpoint instead of the live stream.
    let served = sessions;
    await page.route('**/api/sessions?since=*', (route) => route.fulfill({ json: { sessions: served, total: served.length, version: 1 } }));

    let loads = 0;
    let returns = 0;
    const tabs = name === 'phone';
    for (let i = 0; i < rounds; i += 1) {
      await page.goto(new URL('/lineage?period=all', base).href);
      await settle(page);
      if (await fitted(page)) loads += 1;
      if (!tabs) continue;
      await page.getByRole('button', { name: 'Feed', exact: true }).click();
      await page.locator('#graph-svg').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: 'Graph', exact: true }).click();
      await settle(page);
      if (await fitted(page)) returns += 1;
    }
    report(loads === rounds, `fitted on ${loads} of ${rounds} loads`);
    if (tabs) report(returns === rounds, `fitted on ${returns} of ${rounds} returns to the Graph tab`);

    served = smallTree;
    await page.goto(new URL('/lineage?period=all', base).href);
    await settle(page);
    await page.locator('#graph-svg .node text', { hasText: 'long-model-name-2025' }).waitFor();
    const nodes = await page.locator('#graph-svg .node').count();
    report(nodes <= 3 && await fitted(page), `a tree with a single session is fitted (${nodes} nodes; needs an instance without live sessions)`);
    served = sessions;
    await page.goto(new URL('/lineage?period=all', base).href);
    await settle(page);

    if (name === 'desktop') {
      const box = await page.locator('#graph-svg').boundingBox();
      const before = await view(page);
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 140, box.y + 90, { steps: 5 });
      await page.mouse.up();
      const panned = await view(page);
      report(panned !== before, 'a drag pans the graph');
      await page.setViewportSize({ width: 1300, height: 850 }); // a resize redraws the graph
      await page.waitForTimeout(1000);
      report(await view(page) === panned, 'a pan is kept when the graph redraws');

      // Hold the animation frames, so a fit that a resize interrupted stays queued, then zoom by hand.
      await page.evaluate(() => {
        const real = { request: window.requestAnimationFrame, cancel: window.cancelAnimationFrame };
        const held = new Map();
        let id = 1e9;
        window.holdFrames = () => {
          window.requestAnimationFrame = (run) => { id += 1; held.set(id, run); return id; };
          window.cancelAnimationFrame = (frame) => { if (!held.delete(frame)) real.cancel.call(window, frame); };
        };
        window.releaseFrames = () => {
          window.requestAnimationFrame = real.request;
          window.cancelAnimationFrame = real.cancel;
          const waiting = [...held.values()];
          held.clear();
          for (const run of waiting) real.request.call(window, run);
          return waiting.length;
        };
      });
      for (const gesture of [false, true]) {
        await page.getByRole('button', { name: 'Reset graph view' }).click();
        await page.waitForTimeout(600);
        const result = await page.evaluate(async (gesture) => {
          const svg = document.querySelector('#graph-svg');
          const transform = () => document.querySelector('#graph-svg > g').getAttribute('transform');
          const redrawn = new Promise((resolve) => new MutationObserver((_, seen) => { seen.disconnect(); resolve(); }).observe(svg, { childList: true }));
          document.querySelector('.lineage-reset-view').click();
          window.holdFrames();
          svg.parentElement.style.maxHeight = `${svg.clientHeight - 40}px`;
          await redrawn;
          const area = svg.getBoundingClientRect();
          if (gesture) svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: area.left + 50, clientY: area.top + 50, bubbles: true, cancelable: true }));
          const chosen = transform();
          const queued = window.releaseFrames();
          await new Promise((resolve) => setTimeout(resolve, 800));
          svg.parentElement.style.maxHeight = '';
          return { queued, kept: transform() === chosen };
        }, gesture);
        if (gesture) report(result.kept, 'a zoom made while a fit is queued is kept');
        else report(result.queued > 0 && !result.kept, 'a fit interrupted by a resize is queued and runs again');
      }
    }
    await context.close();
  }
} finally {
  await browser.close();
}
process.exitCode = failures ? 1 : 0;
