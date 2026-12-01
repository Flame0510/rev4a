#!/usr/bin/env node
/**
 * Check every shell route on a running Rev4a instance and exercise a two-pane surface fixture.
 *
 *   REV4A_BASE_URL=http://localhost:3750 REV4A_COOKIE=<rev4a_token value> \
 *     node scripts/ui-check-shell-scroll.mjs
 *
 * Set REV4A_TERMINAL_ID to a running container name to include its terminal route.
 * PW_CHANNEL defaults to chrome. Use chromium for the Playwright browser.
 * Pass --fixture-only to run the CSS fixture without an instance.
 */
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { shellPolicies } from '../lib/shell-policy.js';

const base = process.env.REV4A_BASE_URL || 'http://localhost:3750';
const cookie = process.env.REV4A_COOKIE;
const terminal = process.env.REV4A_TERMINAL_ID;
const channel = process.env.PW_CHANNEL || 'chrome';
const fixtureOnly = process.argv.includes('--fixture-only');
const viewports = [
  { width: 390, height: 844, mobile: true },
  { width: 1400, height: 900, mobile: false },
];
const rows = [];

// Route fallbacks often have the same title as the page. Use content that identifies
// the rendered route, and wait for initial data when it changes the controls being checked.
const readySelectors = {
  '/': '.cockpit[aria-busy="false"]',
  '/agents': 'button:text-is("+ NEW"), button:text-is("RETRY")',
  '/agents/create': '.create-agent-page h1, .ui-page-title:text-is("Create agent")',
  '/config': '.ui-page button:text-is("Save & Restart")',
  '/containers': '.containers-page:not(:has(p:text-is("Loading..."))) h1',
  '/containers/terminal/[id]': '.terminal-page__actions',
  '/costs': '.costs-cards:not([aria-busy="true"])',
  '/credentials': '.ui-page button:text-is("Configure"), .ui-page button:text-is("+ Add another")',
  '/crons': '.crons-page :text-matches("^SCHEDULED JOBS [(][0-9]+[)]$")',
  '/gateway': '.ui-page :text-is("Active models"), .ui-page-description:text-is("Error")',
  '/lineage': '.graph-panel:not(:has(.empty-state-msg:text-is("Loading lineage…")))',
  '/login': 'form input[type="password"]',
  '/memory': '.cx-body:not(:empty, :has(.ui-spinner))',
  '/plugins': '.pl-body:not(:empty, :has(.ui-spinner))',
  '/remote-access': '.ui-page[aria-busy="false"] #access-presets',
  '/setup': '.setup-body h2',
  '/skills': 'input[placeholder="Search skills…"]',
  '/subscriptions': '.ui-page button.ui-accordion__header[aria-expanded]',
  '/system': '.ui-page:has(.system-cards:not([aria-busy="true"])):not(:has([aria-label="Loading containers"])) .system-section-heading',
  '/wizard': '.wizard-title',
  '/workspace': 'select[aria-label="Agent workspace"], :text-is("Could not load the agent list"), :text-is("Docker is not running"), :text-is("No agents yet")',
};

assert.deepEqual(Object.keys(readySelectors).sort(), Object.keys(shellPolicies).sort(), 'Each shell route needs a readiness selector');

export async function waitForRouteReady(page, pattern) {
  await page.locator(readySelectors[pattern]).first().waitFor({ state: 'visible' });
  // Data that arrives after the ready marker (lists, editors) still changes the height: wait until the
  // content height has been stable for three samples 250 ms apart (at most 6 s) before measuring.
  await page.evaluate(async () => {
    const root = document.querySelector('.app-shell__content') ?? document.body;
    const height = () => [root, ...root.querySelectorAll('*')].reduce((sum, el) => sum + el.scrollHeight, 0);
    let last = -1;
    let stable = 0;
    for (let i = 0; i < 24 && stable < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const now = height();
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
  });
}

export async function measure(page, layout) {
  return page.evaluate(async (layout) => {
    // The legacy terminal deliberately covers the dashboard with a fixed screen.
    const terminalScreen = document.querySelector('.terminal-page');
    const main = document.querySelector('.app-shell__content');
    const root = terminalScreen ?? main ?? document.body;
    const focusable = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]';
    const hasScroll = (el) => el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
      && ['auto', 'scroll'].includes(getComputedStyle(el).overflowY);
    const scrollers = new Set([root, ...root.querySelectorAll('*')].filter(hasScroll));

    const documentScroller = document.scrollingElement;
    const documentBefore = [documentScroller.scrollTop, documentScroller.scrollLeft];
    // Scroll every owner to its end until their heights stop changing (late content can grow them).
    for (let pass = 0; pass < 5; pass++) {
      const before = [...scrollers].map((owner) => owner.scrollHeight);
      for (const owner of scrollers) owner.scrollTo({ top: owner.scrollHeight, behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if ([...scrollers].every((owner, i) => owner.scrollHeight === before[i])) break;
    }

    const tolerance = 1;
    const issues = [];
    const blockers = terminalScreen ? [] : [...document.querySelectorAll('.mobile-bottom-nav, .floating-actions .ochat__trigger')]
      .filter((el) => el.checkVisibility({ visibilityProperty: true }));
    const clearanceLine = Math.min(innerHeight, ...blockers.map((el) => el.getBoundingClientRect().top));
    const docMoved = documentScroller.scrollTop !== documentBefore[0] || documentScroller.scrollLeft !== documentBefore[1];
    window.scrollTo({ top: documentScroller.scrollHeight, left: documentScroller.scrollWidth, behavior: 'instant' });
    if (docMoved || documentScroller.scrollTop !== 0 || documentScroller.scrollLeft !== 0) {
      issues.push('document can scroll');
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    const overflow = getComputedStyle(root).overflowY;
    if (layout === 'flow' && (root !== main || overflow !== 'auto' || getComputedStyle(root).overscrollBehaviorY !== 'contain')) {
      issues.push('main does not own flow scrolling');
    }
    if (layout === 'flow' && [...scrollers].some((el) => el !== root && !el.hasAttribute('data-flow-scroll-region'))) {
      issues.push('flow has an unexpected nested scroll region');
    }
    if (layout === 'surface' && (overflow !== 'hidden' || root.scrollHeight > root.clientHeight + tolerance)) {
      issues.push('surface main is not bounded');
    }

    // Measure after every scroll owner has settled at its end. Visual order can differ from DOM order.
    const lowestByOwner = new Map();
    for (const el of root.querySelectorAll(focusable)) {
      if (el.tabIndex < 0 || el.matches(':disabled') || el.closest('[inert], [aria-hidden="true"]')
        || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const ancestors = [];
      for (let parent = el; parent && parent !== root; parent = parent.parentElement) ancestors.push(parent);
      if (ancestors.some((ancestor) => ['fixed', 'sticky'].includes(getComputedStyle(ancestor).position))) continue;
      const owner = ancestors.find((ancestor) => scrollers.has(ancestor)) ?? root;
      const rect = el.getBoundingClientRect();
      const lowest = lowestByOwner.get(owner);
      if (!lowest || rect.bottom > lowest.rect.bottom) lowestByOwner.set(owner, { el, rect });
    }

    const controls = [];
    const scrollTop = root.scrollTop;
    const rootTop = root.getBoundingClientRect().top + root.clientTop;
    const flowTop = rootTop + (parseFloat(getComputedStyle(root).scrollPaddingTop) || 0);
    for (const [owner, { el: last, rect: endRect }] of lowestByOwner) {
      const label = (last.getAttribute('aria-label') || last.textContent || last.getAttribute('placeholder') || last.tagName)
        .trim().replace(/\s+/g, ' ').slice(0, 40);
      let rect = endRect;
      // Trailing passive content can put the last control above the viewport at page end.
      // A capped list is also tested where it sits on the page, with its own scroll still at the end.
      if (layout === 'flow' && scrollers.has(root) && (
        rect.top < flowTop - tolerance || (owner !== root && rect.bottom > clearanceLine + tolerance)
      )) {
        const target = (flowTop + clearanceLine - (rect.bottom - rect.top)) / 2;
        root.scrollTo({ top: scrollTop + rect.top - target, behavior: 'instant' });
        rect = last.getBoundingClientRect();
      }
      controls.push(`${label} @ ${Math.round(rect.bottom)}`);
      const ownerScrollTop = owner === root ? scrollTop : owner.scrollTop;
      if (scrollers.has(owner) && ownerScrollTop + owner.clientHeight < owner.scrollHeight - tolerance) {
        issues.push(`${label}: scroll owner did not reach its end`);
      }
      if (rect.bottom > clearanceLine + tolerance) {
        issues.push(`${label}: bottom ${Math.round(rect.bottom)} is below clearance line ${Math.round(clearanceLine)}`);
      }
      if (rect.top < -tolerance || rect.left < -tolerance || rect.right > innerWidth + tolerance) {
        issues.push(`${label}: outside the viewport`);
      }
      if (layout === 'flow' && flowTop > rootTop && rect.top < flowTop - tolerance) {
        issues.push(`${label}: above the flow scroll padding`);
      }
      const clipBoundary = terminalScreen ?? documentScroller;
      for (let parent = last.parentElement; parent && parent !== clipBoundary; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowY === 'visible') continue;
        const bounds = parent.getBoundingClientRect();
        const top = bounds.top + parent.clientTop;
        if (rect.top < top - tolerance || rect.bottom > top + parent.clientHeight + tolerance) {
          issues.push(`${label}: clipped by its scroll region`);
          break;
        }
      }
      if (root.scrollTop !== scrollTop) root.scrollTo({ top: scrollTop, behavior: 'instant' });
    }
    if (layout !== 'legacy' && controls.length === 0) issues.push('nothing measured');
    return {
      owners: scrollers.size,
      scrollTop,
      controls,
      clearanceLine: Math.round(clearanceLine),
      issues,
    };
  }, layout);
}

async function checkBanner(page, checkActions = false) {
  const banner = page.locator('.update-banner');
  if (!await banner.isVisible()) return;
  const topbar = page.locator('.mobile-topbar');
  if (await topbar.isVisible()) {
    const [bar, update] = await Promise.all([topbar.boundingBox(), banner.boundingBox()]);
    assert.ok(update.y >= bar.y + bar.height - 1, 'Version Banner overlaps the top bar');
  }
  if (checkActions) {
    for (const button of await banner.getByRole('button').all()) {
      if (await button.isEnabled()) await button.click({ trial: true, timeout: 5000 });
    }
  }
}

async function checkRoute(page, pathname, policy, mobile, pattern = pathname) {
  const response = await page.goto(new URL(pathname, base).href, { waitUntil: 'domcontentloaded', timeout: 20000 });
  assert.ok(response?.ok(), `Page returned HTTP ${response?.status()}`);
  const shell = page.locator('.app-shell');
  const dashboard = policy.chrome === 'dashboard';
  const shellExpected = dashboard || policy.layout !== 'legacy' || policy.wizard || policy.pulse;
  if (shellExpected) {
    await shell.waitFor();
    for (const [key, value] of Object.entries(policy)) {
      if (key !== 'guarded') assert.equal(await shell.getAttribute(`data-${key}`), String(value));
    }
  }
  await waitForRouteReady(page, pattern);
  assert.equal(new URL(page.url()).pathname, pathname, 'Unexpected route redirect');
  assert.equal(await shell.count(), Number(shellExpected), 'Incorrect shell presence');
  assert.equal(await page.locator('.mobile-topbar').isVisible(), mobile && dashboard);
  assert.equal(await page.locator('.mobile-bottom-nav').isVisible(), mobile && dashboard);
  assert.equal(await page.locator('.floating-actions__left .ochat__trigger').isVisible(), mobile && policy.wizard);
  assert.equal(await page.locator('.floating-actions__right .ochat__trigger').isVisible(), policy.pulse);
}

async function checkLongContainers(page, mobile) {
  const containers = Array.from({ length: 32 }, (_, index) => ({
    id: String(index), name: `shell-fixture-${index}`, image: 'fixture', status: 'Up', state: 'running',
    ports: '', ip: null, agentId: null,
  }));
  await page.route('**/api/containers', (route) => route.fulfill({ json: containers }));
  await page.route('**/api/update-check?check=1', (route) => route.fulfill({
    json: { installed: '1.0.0', latest: '1.0.1', updateAvailable: true },
  }));
  await checkRoute(page, '/containers', shellPolicies['/containers'], mobile);
  const banner = page.locator('.update-banner');
  await banner.getByRole('button', { name: 'Update now' }).waitFor();
  await banner.getByRole('button', { name: 'Dismiss' }).waitFor();
  await checkBanner(page, true);
  const result = await measure(page, 'flow');
  assert.ok(result.scrollTop > 0 && result.owners === 1, 'Long list must scroll in main only');
  await page.locator('a[href="/containers/terminal/shell-fixture-31"]').click({ trial: true });
  return result;
}

async function checkSurface(page) {
  const panel = '<section style="flex:1; min-height:0; overflow:auto"><div style="height:1000px"></div><button>Last control</button></section>';
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <div class="app-shell" data-layout="surface" data-chrome="dashboard" data-wizard="true" data-pulse="true">
      <header class="mobile-topbar"><div class="mobile-topbar__row">Top bar</div></header>
      <div class="app-shell__body"><main class="app-shell__content"><div style="display:flex; flex:1; min-height:0">
        ${panel}${panel}
      </div></main></div>
      <nav class="mobile-bottom-nav">Bottom nav</nav>
      <div class="floating-actions">
        <div class="floating-actions__left"><button class="ochat__trigger">Wizard</button></div>
        <div class="floating-actions__right"><button class="ochat__trigger">PULSE</button></div>
      </div>
    </div>`);
  await page.addStyleTag({ path: fileURLToPath(new URL('../app/globals.css', import.meta.url)) });
  const { width, height } = page.viewportSize();
  const launcher = await page.locator('.floating-actions__right button').boundingBox();
  assert.equal(launcher.y, height - (width < 768 ? 114 : 68), 'Launcher top on the viewport');
  const result = await measure(page, 'surface');
  assert.equal(result.owners, 2, 'Each surface pane must scroll independently');
  assert.equal(result.controls.length, 2, 'Each pane must have a checked control');
  return result;
}

function record(viewport, route, layout, result, error) {
  const issues = error ? [error.message.split('\n')[0]] : result.issues;
  const waiting = error?.message.match(/waiting for .*/)?.[0];
  if (waiting) issues.push(waiting);
  let status = layout === 'legacy' ? 'LEGACY' : 'PASS';
  if (issues.length) status = layout === 'legacy' && !error ? 'WARN' : 'FAIL';
  rows.push({
    viewport, route, layout,
    status,
    scrollers: result?.owners ?? '',
    'last bottom': result?.controls.join(' / ') || '',
    clearance: result?.clearanceLine ?? '',
    notes: issues.join(' / ') || (result?.controls.length === 0 ? 'No visible focusable controls' : ''),
  });
}

async function run() {
  if (!fixtureOnly && !cookie) {
    console.error('Set REV4A_COOKIE to the value of the rev4a_token cookie.');
    process.exitCode = 2;
    return;
  }
  const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel });
  try {
    for (const { width, height, mobile } of viewports) {
      const viewport = `${width}x${height}`;
      const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      if (!fixtureOnly) {
        await context.addCookies([{ name: 'rev4a_token', value: cookie, url: new URL('/', base).href }]);
        for (const [pattern, policy] of Object.entries(shellPolicies)) {
          if (pattern.includes('[id]') && !terminal) {
            rows.push({ viewport, route: pattern, layout: policy.layout, status: 'SKIP', notes: 'Set REV4A_TERMINAL_ID' });
            continue;
          }
          const pathname = pattern.replace('[id]', encodeURIComponent(terminal ?? ''));
          const setupStatus = '**/api/auth/status';
          const unconfigured = (route) => route.fulfill({ json: { configured: false } });
          if (pathname === '/setup') await page.route(setupStatus, unconfigured);
          try {
            await checkRoute(page, pathname, policy, mobile, pattern);
            await checkBanner(page);
            record(viewport, pathname, policy.layout, await measure(page, policy.layout));
          } catch (error) {
            record(viewport, pathname, policy.layout, null, error);
          } finally {
            if (pathname === '/setup') await page.unroute(setupStatus, unconfigured);
          }
        }
        try { record(viewport, '/containers (long list + update banner)', 'flow', await checkLongContainers(page, mobile)); }
        catch (error) { record(viewport, '/containers (long list + update banner)', 'flow', null, error); }
      }
      // A blank page keeps live route state and request interception out of the fixture.
      const fixture = await context.newPage();
      try { record(viewport, 'Two-pane fixture', 'surface', await checkSurface(fixture)); }
      catch (error) { record(viewport, 'Two-pane fixture', 'surface', null, error); }
      if (!mobile) {
        await fixture.setViewportSize({ width: 820, height });
        try { record('820x' + height, 'Two-pane fixture', 'surface', await checkSurface(fixture)); }
        catch (error) { record('820x' + height, 'Two-pane fixture', 'surface', null, error); }
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.table(rows);
  process.exitCode = Number(rows.some((row) => row.status === 'FAIL'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
