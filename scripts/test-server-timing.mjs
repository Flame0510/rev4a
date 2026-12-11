#!/usr/bin/env node
/** PERF-10: exercise timing with a fake clock and read server.js as source. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { API_ROUTE_PATTERNS, createServerTiming, routePattern } = require('../lib/server-timing.js');
let passed = 0;

function test(name, run) {
  run();
  passed++;
  console.log(`ok   ${name}`);
}

function fixture(env = {}) {
  let time = 0n;
  let clockReads = 0;
  const warnings = [];
  const checks = [];
  const histogram = {
    max: 0,
    max99: 0,
    enabled: 0,
    resets: 0,
    percentile(value) {
      assert.equal(value, 99);
      return this.max99;
    },
    enable() { this.enabled++; },
    reset() {
      this.resets++;
      this.max = 0;
      this.max99 = 0;
    },
  };
  const timing = createServerTiming({
    env,
    now: () => { clockReads++; return time; },
    warn: message => warnings.push(message),
    createHistogram(options) {
      assert.deepEqual(options, { resolution: 20 });
      return histogram;
    },
    scheduleCheck(run, intervalMs) {
      const check = { run, intervalMs, unrefed: false, unref() { this.unrefed = true; } };
      checks.push(check);
      return check;
    },
  });
  function advance(ms) {
    time += BigInt(Math.round(ms * 1_000_000));
  }
  function request(url, { method = 'GET', statusCode = 200, contentType, writableFinished = true } = {}) {
    const res = Object.assign(new EventEmitter(), {
      statusCode,
      writableFinished,
      getHeader(name) {
        assert.equal(name, 'content-type');
        return contentType;
      },
    });
    timing.timeRequest({ method, url }, res);
    return res;
  }
  function closeAfter(ms, url = '/api/version', options) {
    const res = request(url, options);
    advance(ms);
    res.emit('close');
  }
  return {
    timing, warnings, checks, histogram, request, advance, closeAfter,
    get clockReads() { return clockReads; },
  };
}

test('the pattern list covers every route file in both directions', () => {
  const api = fileURLToPath(new URL('../app/api/', import.meta.url));
  const patterns = readdirSync(api, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name === 'route.ts')
    .map(entry => ['/api', ...relative(api, entry.parentPath).split(sep).filter(Boolean)].join('/'));
  assert.deepEqual([...API_ROUTE_PATTERNS].sort(), patterns.sort());
  for (const pattern of patterns) {
    const sample = pattern.replace(/\[\w+\]/g, segment => {
      if (pattern.startsWith('/api/sessions/')) return 'a%3Ab';
      if (segment === '[name]') return 'agent-example-data';
      if (segment === '[profileId]') return 'profile_example';
      return 'agent_x';
    });
    assert.equal(routePattern(sample), pattern, sample);
  }
});

test('static siblings take precedence over dynamic routes', () => {
  for (const path of [
    '/api/agents/create', '/api/agents/token', '/api/agents/live-summary', '/api/agents/image-status',
    '/api/credentials/assignments', '/api/credentials/detect', '/api/credentials/cloudflare/callback',
    '/api/crons/runs',
  ]) {
    assert.equal(routePattern(path), path);
  }
});

test('labels discard queries and fragments and never echo unmatched paths', () => {
  assert.equal(routePattern('/api/credentials/cloudflare/callback?code=example&state=example'),
    '/api/credentials/cloudflare/callback');
  assert.equal(routePattern('/api/workspace#fragment?file=example'), '/api/workspace');
  assert.equal(routePattern('/api/sessions/a%3Ab/?file=example#fragment'), '/api/sessions/[id]');
  assert.equal(routePattern('/api/sessions/a%2Fb'), '/api/sessions/[id]');
  assert.equal(routePattern('/api/sessions/%ZZ'), '/api/sessions/[id]');
  for (const url of ['/api/unknown-value?code=example', '/api/agents/agent_x/private-value',
    '/api/agents//channels', '/api/', 'http://[invalid', '/agents']) {
    assert.equal(routePattern(url), '/api/(unknown)');
  }
});

test('normalized paths determine request timing, route labels and exclusions', () => {
  const h = fixture({ REV4A_SLOW_REQUEST_MS: '1' });
  assert.equal(routePattern('/page/../api/version'), '/api/version');
  assert.equal(routePattern('/api/agents/%74oken'), '/api/agents/token');
  assert.equal(routePattern('/api/./provider/v1/models'), '/api/provider/v1/models');
  h.closeAfter(1, '/page/../api/version');
  h.closeAfter(1, '/api/agents/%74oken');
  for (const url of ['/api/./provider/v1/models', '/api/provider/%761/models', '/api/%73tream/',
    '/api/../agents', 'http://[invalid']) {
    assert.equal(h.request(url).listenerCount('close'), 0, url);
  }
  assert.deepEqual(h.warnings, [
    '[rev4a] slow request: GET /api/version 200 1 ms',
    '[rev4a] slow request: GET /api/agents/token 200 1 ms',
  ]);
});

test('the default threshold is inclusive and only the response close logs', () => {
  const h = fixture();
  h.closeAfter(999.99);
  const res = h.request('/api/agents/agent_x/channels/pairing?file=example');
  assert.equal(res.listenerCount('close'), 1);
  h.advance(1000);
  res.emit('finish');
  assert.deepEqual(h.warnings, []);
  res.emit('close');
  res.emit('close');
  assert.deepEqual(h.warnings, ['[rev4a] slow request: GET /api/agents/[id]/channels/pairing 200 1000 ms']);
  assert.equal(h.clockReads, 4);
});

test('the request threshold can be overridden and the warning marks a client disconnect', () => {
  const h = fixture({ REV4A_SLOW_REQUEST_MS: '50' });
  h.closeAfter(49.99);
  h.closeAfter(50, '/api/sessions/a%3Ab?file=example', {
    method: 'DELETE', statusCode: 404, writableFinished: false,
  });
  h.closeAfter(51, '/api/private-value?code=example', { statusCode: 404 });
  assert.deepEqual(h.warnings, [
    '[rev4a] slow request: DELETE /api/sessions/[id] 404 50 ms (client closed)',
    '[rev4a] slow request: GET /api/(unknown) 404 51 ms',
  ]);
});

test('pages, Next assets, the stream and provider paths skip timing, and SSE is excluded at close', () => {
  const h = fixture({ REV4A_SLOW_REQUEST_MS: '1' });
  for (const url of [undefined, '/agents', '/_next/static/file.js', '/api/stream?example',
    '/api/stream/#example', '/api/provider/v1/chat/completions', '/api/provider/v1/models?example',
    '/api/provider/v1/unknown']) {
    assert.equal(h.request(url).listenerCount('close'), 0, url);
  }
  assert.equal(h.clockReads, 0);
  h.closeAfter(20, '/api/assistant', { contentType: 'text/event-stream' });
  h.closeAfter(20, '/api/setup/agent-image', { contentType: 'Text/Event-Stream; charset=utf-8' });
  assert.deepEqual(h.warnings, []);
  h.closeAfter(20, '/api/agents/agent_x/backup', { contentType: 'application/gzip' });
  assert.deepEqual(h.warnings, ['[rev4a] slow request: GET /api/agents/[id]/backup 200 20 ms']);
});

test('zero disables both features without reading the clock or starting a timer', () => {
  for (const zero of ['0', ' 00 ']) {
    const h = fixture({ REV4A_SLOW_REQUEST_MS: zero, REV4A_EVENT_LOOP_WARN_MS: zero });
    const res = h.request('/api/version');
    h.timing.startEventLoopMonitor();
    h.advance(10_000);
    res.emit('close');
    assert.equal(res.listenerCount('close'), 0);
    assert.equal(h.clockReads, 0);
    assert.equal(h.histogram.enabled, 0);
    assert.deepEqual(h.checks, []);
    assert.deepEqual(h.warnings, []);
  }
});

test('slow requests are capped at 20 per minute, with one summary on either rollover path', () => {
  for (const rollover of ['request', 'check']) {
    const h = fixture({ REV4A_SLOW_REQUEST_MS: '1', REV4A_EVENT_LOOP_WARN_MS: '0' });
    h.timing.startEventLoopMonitor();
    assert.equal(h.histogram.enabled, 0);
    assert.equal(h.checks[0].unrefed, true);
    for (let i = 0; i < 25; i++) h.closeAfter(1);
    assert.deepEqual(h.warnings, Array(20).fill('[rev4a] slow request: GET /api/version 200 1 ms'));
    h.advance(59_975);
    h.checks[0].run();
    assert.equal(h.warnings.length, 20);
    if (rollover === 'request') {
      h.closeAfter(1);
    } else {
      h.advance(1);
      h.checks[0].run();
    }
    assert.equal(h.warnings[20], '[rev4a] slow request: 5 more in the last minute');
    assert.equal(h.warnings.length, rollover === 'request' ? 22 : 21);
    h.checks[0].run();
    assert.equal(h.warnings.length, rollover === 'request' ? 22 : 21);
    h.closeAfter(1);
    assert.equal(h.warnings.at(-1), '[rev4a] slow request: GET /api/version 200 1 ms');
  }
});

test('staggered warnings expire individually and summaries stay a minute apart', () => {
  const h = fixture({ REV4A_SLOW_REQUEST_MS: '1', REV4A_EVENT_LOOP_WARN_MS: '0' });
  h.timing.startEventLoopMonitor();
  const [check] = h.checks;
  const line = '[rev4a] slow request: GET /api/version 200 60000 ms';
  const queue = count => Array.from({ length: count }, () => h.request('/api/version'));
  const close = batch => batch.forEach(res => res.emit('close'));

  h.advance(4999);
  h.closeAfter(1); // First warning at 5 s.
  const first = queue(24);
  const second = queue(20);
  h.advance(59_999.999999); // 64.999999999 s.
  close(first);
  assert.deepEqual(h.warnings.slice(1), Array(19).fill(line));
  h.advance(0.000001); // 65 s, when only the first warning expires.
  close(second);
  assert.deepEqual(h.warnings.slice(20), [
    '[rev4a] slow request: 5 more in the last minute',
    line,
  ]);
  check.run();
  assert.equal(h.warnings.length, 22);

  const third = queue(20);
  h.advance(59_999.999999); // The earlier burst expires 1 ns before the summary is due.
  close(third);
  check.run();
  assert.deepEqual(h.warnings.slice(22), Array(19).fill(line));
  h.advance(0.000001);
  check.run();
  check.run();
  assert.deepEqual(h.warnings.slice(41), ['[rev4a] slow request: 20 more in the last minute']);
});

test('one unrefed event-loop check reports every qualifying window and resets every window', () => {
  const h = fixture({ REV4A_SLOW_REQUEST_MS: '0' });
  h.timing.startEventLoopMonitor();
  h.timing.startEventLoopMonitor();
  assert.equal(h.histogram.enabled, 1);
  assert.equal(h.checks.length, 1);
  const [check] = h.checks;
  assert.equal(check.intervalMs, 10_000);
  assert.equal(check.unrefed, true);

  h.histogram.max = 199_999_999;
  check.run();
  assert.deepEqual(h.warnings, []);
  assert.equal(h.histogram.resets, 1);
  h.histogram.max = 812_000_000;
  h.histogram.max99 = 640_000_000;
  check.run();
  check.run();
  assert.deepEqual(h.warnings, ['[rev4a] event loop blocked: max 812 ms, p99 640 ms in the last 10 s']);
  assert.equal(h.histogram.resets, 3);

  h.histogram.max = 200_000_000;
  h.histogram.max99 = 20_000_000;
  check.run();
  assert.equal(h.warnings.at(-1), '[rev4a] event loop blocked: max 200 ms, p99 20 ms in the last 10 s');
  assert.equal(h.histogram.resets, 4);
});

test('decimal thresholds accept surrounding whitespace and leading zeroes', () => {
  const h = fixture({ REV4A_EVENT_LOOP_WARN_MS: ' 0500 ', REV4A_SLOW_REQUEST_MS: ' 01000 ' });
  h.timing.startEventLoopMonitor();
  h.closeAfter(999);
  h.histogram.max = 499_000_000;
  h.checks[0].run();
  assert.deepEqual(h.warnings, []);
  h.closeAfter(1000);
  h.histogram.max = 500_000_000;
  h.histogram.max99 = 100_000_000;
  h.checks[0].run();
  assert.deepEqual(h.warnings, [
    '[rev4a] slow request: GET /api/version 200 1000 ms',
    '[rev4a] event loop blocked: max 500 ms, p99 100 ms in the last 10 s',
  ]);
});

test('invalid thresholds use defaults, including exponents that round to zero', () => {
  for (const value of ['invalid', '', '  ', '-1', '-0', '50.5', '0.0', '1e3', '-1e-9999', '1e-9999',
    '+1', '0x10', 'Infinity', '9'.repeat(310)]) {
    const h = fixture({ REV4A_SLOW_REQUEST_MS: value, REV4A_EVENT_LOOP_WARN_MS: value });
    h.timing.startEventLoopMonitor();
    assert.equal(h.histogram.enabled, 1, value);
    h.closeAfter(999.999999);
    h.histogram.max = 199_999_999;
    h.checks[0].run();
    assert.deepEqual(h.warnings, [], value);
    h.closeAfter(1000);
    h.histogram.max = 200_000_000;
    h.histogram.max99 = 20_000_000;
    h.checks[0].run();
    assert.deepEqual(h.warnings, [
      '[rev4a] slow request: GET /api/version 200 1000 ms',
      '[rev4a] event loop blocked: max 200 ms, p99 20 ms in the last 10 s',
    ], value);
  }
});

test('server starts timing once after preparation and times requests before passing them to Next', () => {
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const setup = source.match(/function startServerTiming\(\) \{\n([\s\S]*?)\n\}/)?.[1];
  assert.ok(setup);
  assert.match(setup, /try \{\s+const \{ createServerTiming \} = require\('\.\/lib\/server-timing\.js'\);/);
  assert.match(setup, /\.startEventLoopMonitor\(\);\s+return timing;/);
  assert.match(setup, /\} catch \{\s+console\.warn\('\[rev4a\] Server timing is unavailable'\);/);
  assert.equal([...source.matchAll(/\.startEventLoopMonitor\(\)/g)].length, 1);
  assert.match(source, /main\(startServerTiming\)\.then\(/);
  assert.match(source, /async function main\(startTiming\) \{[\s\S]*?await app\.prepare\(\);[\s\S]*?const timing = startTiming\?\.\(\);\s+const handle/);
  const callback = source.match(/http\.createServer\(\(req, res\) => \{([^}]+)\}\)/)?.[1];
  assert.ok(callback);
  assert.match(callback, /timing\?\.timeRequest\(req, res\);[\s\S]*?handle\(req, res\);/);
});

console.log(`\n${passed} tests passed`);
