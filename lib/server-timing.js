'use strict';

const { monitorEventLoopDelay } = require('node:perf_hooks');

// Keep this list in sync with app/api/**/route.ts. The timing test checks both directions.
const API_ROUTE_PATTERNS = Object.freeze([
  '/api/agent-defaults',
  '/api/agents/[id]/backup',
  '/api/agents/[id]/channels/pairing',
  '/api/agents/[id]/channels',
  '/api/agents/[id]/channels/telegram',
  '/api/agents/[id]/cold-backup',
  '/api/agents/[id]/cpu-limit',
  '/api/agents/[id]/devices',
  '/api/agents/[id]/invite-link',
  '/api/agents/[id]/lifecycle',
  '/api/agents/[id]/memory-limit',
  '/api/agents/[id]/model',
  '/api/agents/[id]/open-control-ui',
  '/api/agents/[id]/packages',
  '/api/agents/[id]/ports',
  '/api/agents/[id]/recreate',
  '/api/agents/[id]/restart',
  '/api/agents/[id]/restore/resolve',
  '/api/agents/[id]/restore',
  '/api/agents/[id]',
  '/api/agents/[id]/update/rollback',
  '/api/agents/[id]/update',
  '/api/agents/activity-summary',
  '/api/agents/channels-summary',
  '/api/agents/config-json',
  '/api/agents/create/resources',
  '/api/agents/create',
  '/api/agents/devices-summary',
  '/api/agents/download-image',
  '/api/agents/gateway',
  '/api/agents/image-status',
  '/api/agents/live-summary',
  '/api/agents/models-summary',
  '/api/agents/ports',
  '/api/agents',
  '/api/agents/token',
  '/api/alerts/smoke',
  '/api/alerts/snooze',
  '/api/assistant',
  '/api/auth/check',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/refresh-cookie',
  '/api/auth/status',
  '/api/config/env',
  '/api/config/restart',
  '/api/containers',
  '/api/costs/agent',
  '/api/costs',
  '/api/costs/usage',
  '/api/credentials/[id]/assignments',
  '/api/credentials/[id]/cloudflare/cancel',
  '/api/credentials/[id]/cloudflare/connect',
  '/api/credentials/[id]/cloudflare/disconnect',
  '/api/credentials/[id]/cloudflare/finish',
  '/api/credentials/[id]/cloudflare/status',
  '/api/credentials/[id]/reveal',
  '/api/credentials/[id]',
  '/api/credentials/[id]/sync',
  '/api/credentials/assignments',
  '/api/credentials/cloudflare/callback',
  '/api/credentials/detect',
  '/api/credentials',
  '/api/crons/[id]',
  '/api/crons',
  '/api/crons/runs',
  '/api/debug',
  '/api/domain/ask',
  '/api/domain/credential',
  '/api/domain/dns',
  '/api/domain/status',
  '/api/envcheck',
  '/api/events',
  '/api/gateway/agent',
  '/api/gateway/provider/balance',
  '/api/gateway/provider',
  '/api/memory-context',
  '/api/metrics/alerts',
  '/api/metrics/containers',
  '/api/metrics',
  '/api/models/details',
  '/api/models',
  '/api/plugins',
  '/api/provider/mcp/cloudflare/[profileId]',
  '/api/provider/v1/chat/completions',
  '/api/provider/v1/models',
  '/api/session',
  '/api/sessions/[id]',
  '/api/sessions',
  '/api/settings/agent-list',
  '/api/settings',
  '/api/setup/agent-image',
  '/api/setup/password',
  '/api/setup/restart',
  '/api/stream',
  '/api/subscriptions/anthropic/login/code',
  '/api/subscriptions/anthropic/login',
  '/api/subscriptions/anthropic/context',
  '/api/subscriptions/anthropic/logout',
  '/api/subscriptions/models',
  '/api/subscriptions/openai/login',
  '/api/subscriptions/openai/logout',
  '/api/subscriptions',
  '/api/subscriptions/usage',
  '/api/system-health',
  '/api/system/backups-migration',
  '/api/system/listen',
  '/api/system/orphan-volumes/[name]',
  '/api/system/orphan-volumes',
  '/api/system/remote-access',
  '/api/update-check',
  '/api/update-status',
  '/api/version',
  '/api/wizard/complete',
  '/api/wizard/reset',
  '/api/wizard/status',
  '/api/workspace',
]);

const DYNAMIC = Symbol('dynamic route segment');
const routes = { children: new Map() };
for (const pattern of API_ROUTE_PATTERNS) {
  let node = routes;
  for (const segment of pattern.slice(1).split('/')) {
    const key = segment.startsWith('[') ? DYNAMIC : segment;
    if (!node.children.has(key)) node.children.set(key, { children: new Map() });
    node = node.children.get(key);
  }
  node.pattern = pattern;
}

function decodeSegment(segment) {
  if (!segment.includes('%')) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function requestSegments(url) {
  let pathname;
  try {
    pathname = new URL(url, 'http://localhost').pathname;
  } catch {
    return [];
  }
  // Split first so an encoded slash stays inside its segment.
  return pathname.startsWith('/') ? pathname.slice(1).split('/').map(decodeSegment) : [];
}

function matchRoute(node, segments, index) {
  const segment = segments[index];
  if (segment === undefined || (segment === '' && index === segments.length - 1)) return node.pattern;
  if (!segment) return undefined;
  const literal = node.children.get(segment);
  const match = literal && matchRoute(literal, segments, index + 1);
  if (match) return match;
  const dynamic = node.children.get(DYNAMIC);
  return dynamic && matchRoute(dynamic, segments, index + 1);
}

function routeLabel(segments) {
  return matchRoute(routes, segments, 0) ?? '/api/(unknown)';
}

/** Return a fixed route label without exposing any request path values. */
function routePattern(url) {
  return routeLabel(requestSegments(url));
}

const NS_PER_MS = 1_000_000;
const MINUTE_NS = 60_000_000_000n;
const SLOW_REQUEST_LIMIT = 20;
const CHECK_INTERVAL_MS = 10_000;

function thresholdMs(value, fallback) {
  const digits = value?.trim() ?? '';
  if (!/^\d+$/.test(digits)) return fallback;
  const threshold = Number(digits);
  return Number.isFinite(threshold) ? threshold : fallback;
}

/** One instance per dashboard process, shared by every HTTP listener. */
function createServerTiming({
  env = process.env,
  now = process.hrtime.bigint,
  warn = console.warn,
  createHistogram = monitorEventLoopDelay,
  scheduleCheck = setInterval,
} = {}) {
  const slowRequestMs = thresholdMs(env.REV4A_SLOW_REQUEST_MS, 1000);
  const eventLoopWarnMs = thresholdMs(env.REV4A_EVENT_LOOP_WARN_MS, 200);
  const warningTimes = [];
  let suppressed = 0;
  let nextSummaryAt;
  let checkTimer;

  function reportSuppressed(at) {
    if (!suppressed || at < nextSummaryAt) return;
    warn(`[rev4a] slow request: ${suppressed} more in the last minute`);
    suppressed = 0;
    nextSummaryAt = at + MINUTE_NS;
  }

  function timeRequest(req, res) {
    if (!slowRequestMs || !req.url) return;
    const segments = requestSegments(req.url);
    const [root, section, version] = segments;
    if (root !== 'api' || segments.length < 2) return;
    if (section === 'stream' && (segments.length === 2 || (segments.length === 3 && version === ''))) return;
    if (section === 'provider' && version === 'v1' && segments.length > 3) return;

    const started = now();
    res.once('close', () => {
      const closed = now();
      const elapsedMs = Number(closed - started) / NS_PER_MS;
      if (elapsedMs < slowRequestMs) return;
      const contentType = res.getHeader('content-type');
      if (/^\s*text\/event-stream\s*(?:;|$)/i.test(String(contentType ?? ''))) return;

      if (warningTimes.length === SLOW_REQUEST_LIMIT) {
        const oldestExpiresAt = warningTimes[0] + MINUTE_NS;
        if (closed < oldestExpiresAt) {
          // A summary is due when capacity first returns, subject to its own minute cap.
          if (!suppressed && (nextSummaryAt === undefined || nextSummaryAt < oldestExpiresAt)) {
            nextSummaryAt = oldestExpiresAt;
          }
          suppressed++;
          return;
        }
        warningTimes.shift();
      }
      reportSuppressed(closed);
      warningTimes.push(closed);
      const clientClosed = res.writableFinished ? '' : ' (client closed)';
      warn(`[rev4a] slow request: ${req.method ?? 'UNKNOWN'} ${routeLabel(segments)} ${res.statusCode} ${Math.round(elapsedMs)} ms${clientClosed}`);
    });
  }

  function startEventLoopMonitor() {
    if (checkTimer || (!slowRequestMs && !eventLoopWarnMs)) return;
    const histogram = eventLoopWarnMs ? createHistogram({ resolution: 20 }) : undefined;
    histogram?.enable();
    checkTimer = scheduleCheck(() => {
      if (suppressed) reportSuppressed(now());
      if (!histogram) return;

      const max = histogram.max / NS_PER_MS;
      if (max >= eventLoopWarnMs) {
        const p99 = histogram.percentile(99) / NS_PER_MS;
        warn(`[rev4a] event loop blocked: max ${Math.round(max)} ms, p99 ${Math.round(p99)} ms in the last 10 s`);
      }
      histogram.reset();
    }, CHECK_INTERVAL_MS);
    checkTimer.unref();
  }

  return { timeRequest, startEventLoopMonitor };
}

module.exports = { API_ROUTE_PATTERNS, routePattern, createServerTiming };
