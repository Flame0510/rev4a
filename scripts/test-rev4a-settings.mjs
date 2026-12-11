import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

// lib/utils/format.ts imports '@/lib/timezone' (Next's alias); this hook gives plain Node the same view.
const root = pathToFileURL(import.meta.dirname + '/../').href;
const hooks = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const root = ${JSON.stringify(root)};
const tryExt = (p) => { for (const e of ['.ts', '.js']) if (existsSync(p + e)) return p + e; return null; };
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    const p = tryExt(new URL(specifier.slice(2), root).pathname);
    if (p) return next(pathToFileURL(p).href, context);
  }
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(import.meta.dirname + '/'));

const s = await import('../lib/rev4a-settings.ts');
const tz = await import('../lib/timezone.ts');
const fmt = await import('../lib/utils/format.ts');
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-settings-'));

test('validation: IANA names pass, everything else fails', () => {
  for (const v of ['Europe/Rome', 'UTC', 'America/New_York', 'Asia/Kolkata']) assert.equal(s.isValidTimezone(v), true, v);
  for (const v of ['', 'Rome', 'Europe/Nowhere', '../etc', null, undefined, 5, {}, ['UTC']]) assert.equal(s.isValidTimezone(v), false, String(v));
});

test('default: nothing saved reads as the server zone', () => {
  const dir = tmp();
  const r = s.readTimezone(dir, path.join(dir, 'no-legacy.json'));
  assert.equal(r.source, 'server');
  assert.equal(r.timezone, s.serverTimezone());
  assert.ok(s.isValidTimezone(r.timezone));
  assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false, 'a read writes nothing');
});

test('write then read, atomic (no temp file left), other keys kept', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ other: 1 }));
  s.writeTimezone(dir, 'Asia/Tokyo');
  assert.deepEqual(s.readTimezone(dir, path.join(dir, 'x')), { timezone: 'Asia/Tokyo', source: 'saved' });
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')).other, 1);
});

test('write creates a missing directory', () => {
  const dir = path.join(tmp(), 'nested', 'data');
  s.writeTimezone(dir, 'UTC');
  assert.equal(s.readSettings(dir, path.join(dir, 'x')).timezone, 'UTC');
});

test('invalid or corrupt file reads as nothing saved', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  for (const content of ['not json', '[]', '{"timezone":"Nowhere/Land"}', '{"timezone":5}']) {
    fs.writeFileSync(file, content);
    assert.deepEqual(s.readSettings(dir, path.join(dir, 'x')), {}, content);
  }
});

test('import from the old file when the new one is absent', () => {
  const dir = tmp();
  const legacy = path.join(tmp(), 'settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ timezone: 'America/Chicago' }));
  assert.deepEqual(s.readTimezone(dir, legacy), { timezone: 'America/Chicago', source: 'saved' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')).timezone, 'America/Chicago');
  assert.equal(JSON.parse(fs.readFileSync(legacy, 'utf-8')).timezone, 'America/Chicago', 'old file untouched');
});

test('import never overrides the new file, and ignores absent or invalid old files', () => {
  const dir = tmp();
  const legacy = path.join(tmp(), 'settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ timezone: 'America/Chicago' }));
  s.writeTimezone(dir, 'Europe/Paris');
  assert.equal(s.readTimezone(dir, legacy).timezone, 'Europe/Paris');
  for (const [i, content] of [null, 'garbage', '{"timezone":"Nope/Nope"}'].entries()) {
    const d = tmp();
    const l = path.join(tmp(), `l${i}.json`);
    if (content !== null) fs.writeFileSync(l, content);
    assert.equal(s.readTimezone(d, l).source, 'server', String(content));
    assert.equal(fs.existsSync(path.join(d, 'settings.json')), false);
  }
});

test('import into an unwritable place does not throw', () => {
  const blocker = path.join(tmp(), 'file');
  fs.writeFileSync(blocker, 'x');
  const legacy = path.join(tmp(), 'settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ timezone: 'Asia/Dubai' }));
  assert.equal(s.readTimezone(path.join(blocker, 'sub'), legacy).source, 'server');
});

test('reset: clearTimezone forgets the zone and keeps other keys', () => {
  const dir = tmp();
  const none = path.join(dir, 'x');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ other: 1 }));
  s.writeTimezone(dir, 'Asia/Tokyo');
  s.clearTimezone(dir);
  assert.equal(s.readTimezone(dir, none, undefined).source, 'server');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')), { other: 1 });
});

test('reset: a cleared zone is not brought back by the legacy import', () => {
  const dir = tmp();
  const legacy = path.join(tmp(), 'settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ timezone: 'America/Chicago' }));
  s.writeTimezone(dir, 'Asia/Tokyo');
  s.clearTimezone(dir);
  assert.equal(s.readTimezone(dir, legacy, undefined).source, 'server');
});

test('resolution order: saved, then REV4A_TIMEZONE, then the server zone', () => {
  const dir = tmp();
  const none = path.join(dir, 'x');
  assert.deepEqual(s.readTimezone(dir, none, 'Asia/Dubai'), { timezone: 'Asia/Dubai', source: 'env' });
  assert.equal(s.readTimezone(dir, none, 'Nope/Nope').source, 'server');
  assert.equal(s.readTimezone(dir, none, '').source, 'server');
  s.writeTimezone(dir, 'Asia/Tokyo');
  assert.deepEqual(s.readTimezone(dir, none, 'Asia/Dubai'), { timezone: 'Asia/Tokyo', source: 'saved' });
});

test('REV4A_TIMEZONE is canonicalised, and ignored when invalid', () => {
  const dir = tmp();
  const none = path.join(dir, 'x');
  assert.deepEqual(s.readTimezone(dir, none, 'europe/rome'), { timezone: 'Europe/Rome', source: 'env' });
  assert.equal(s.readTimezone(dir, none, 'Mars/Base').source, 'server');
});

test('canonical spelling is stored: europe/rome, utc', () => {
  assert.equal(s.canonicalTimezone('europe/rome'), 'Europe/Rome');
  assert.equal(s.canonicalTimezone('utc'), 'UTC');
  assert.equal(s.canonicalTimezone('Mars/Base'), null);
  assert.equal(s.canonicalTimezone('+01:00'), null);
  const dir = tmp();
  assert.equal(s.writeTimezone(dir, 'europe/rome'), 'Europe/Rome');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')).timezone, 'Europe/Rome');
  assert.throws(() => s.writeTimezone(dir, 'Mars/Base'));
});

test('reset before any read: the legacy zone is not imported afterwards', () => {
  const dir = tmp();
  const legacy = path.join(tmp(), 'settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ timezone: 'America/Chicago' }));
  s.clearTimezone(dir); // no new file yet
  assert.equal(fs.existsSync(path.join(dir, 'settings.json')), true);
  assert.equal(s.readTimezone(dir, legacy, undefined).source, 'server');
});

test('agent list defaults for a missing file or invalid preferences', () => {
  const dir = tmp();
  const file = s.settingsFile(dir);
  const defaults = { sort: 'name', pinned: [] };
  assert.deepEqual(s.readAgentListPrefs(dir), defaults);
  s.forgetAgentPin(dir, 'agent_a');
  assert.equal(fs.existsSync(file), false);
  for (const agentList of [undefined, null, 'status', [], { sort: 'unknown', pinned: true }]) {
    fs.writeFileSync(file, JSON.stringify({ timezone: 'UTC', agentList }));
    assert.deepEqual(s.readAgentListPrefs(dir), defaults);
  }
});

test('agent list keeps the first 500 valid unique pins in saved order', () => {
  const dir = tmp();
  const ids = Array.from({ length: 501 }, (_, i) => `agent_${i}`);
  const pinned = [ids[0], ids[0], '../invalid', '', 42, '-invalid', 'a'.repeat(65), ...ids.slice(1)];
  fs.writeFileSync(s.settingsFile(dir), JSON.stringify({ agentList: { sort: 'status', pinned } }));
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'status', pinned: ids.slice(0, 500) });
  const existingIds = new Set([...ids, 'agent_extra']);
  assert.throws(() => s.setAgentPinned(dir, 'agent_extra', true, { existingIds }), s.PinLimitError);
  assert.throws(() => s.setAgentPinned(dir, '../invalid', true), /Invalid agent id/);
  assert.deepEqual(s.readAgentListPrefs(dir).pinned, ids.slice(0, 500));
});

test('agent list pin requires a matching container before creating settings', () => {
  const dir = tmp();
  assert.throws(() => s.setAgentPinned(dir, 'agent_a', true), s.AgentNotFoundError);
  assert.throws(() => s.setAgentPinned(dir, 'agent_a', true, { existingIds: new Set() }), s.AgentNotFoundError);
  assert.equal(fs.existsSync(s.settingsFile(dir)), false);
});

test('agent list pin, unpin and forget are idempotent and preserve append order', () => {
  const dir = tmp();
  const file = s.settingsFile(dir);
  const options = { existingIds: new Set(['agent_a', 'agent_b']) };
  s.setAgentPinned(dir, 'agent_b', true, options);
  s.setAgentPinned(dir, 'agent_a', true, options);
  s.setAgentPinned(dir, 'agent_b', true, options);
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'name', pinned: ['agent_b', 'agent_a'] });
  s.setAgentPinned(dir, 'agent_b', false);
  s.setAgentPinned(dir, 'agent_b', false);
  assert.deepEqual(s.readAgentListPrefs(dir).pinned, ['agent_a']);
  s.forgetAgentPin(dir, 'agent_a');
  assert.deepEqual(s.readAgentListPrefs(dir).pinned, []);
  const saved = fs.readFileSync(file, 'utf-8').trim();
  fs.writeFileSync(file, saved);
  s.forgetAgentPin(dir, 'agent_a');
  assert.equal(fs.readFileSync(file, 'utf-8'), saved, 'an absent pin does not rewrite the file');
});

test('agent list recovers a corrupt file on save and preserves other keys in valid JSON', () => {
  const dir = tmp();
  const file = s.settingsFile(dir);
  fs.writeFileSync(file, '{ corrupt');
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'name', pinned: [] });
  s.writeAgentListSort(dir, 'status');
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'status', pinned: [] });

  fs.writeFileSync(file, JSON.stringify({ timezone: 'Asia/Tokyo', other: { version: 1 }, agentList: [] }));
  s.setAgentPinned(dir, 'agent_a', true, { existingIds: new Set(['agent_a']) });
  s.writeAgentListSort(dir, 'status');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf-8')), {
    timezone: 'Asia/Tokyo',
    other: { version: 1 },
    agentList: { sort: 'status', pinned: ['agent_a'] },
  });
  s.forgetAgentPin(dir, 'agent_a');
  assert.equal(s.readSettings(dir, path.join(dir, 'no-legacy.json')).timezone, 'Asia/Tokyo');
});

test('time zone writes and resets keep agent list preferences', () => {
  const dir = tmp();
  s.writeAgentListSort(dir, 'status');
  s.setAgentPinned(dir, 'agent_a', true, { existingIds: new Set(['agent_a']) });
  s.writeTimezone(dir, 'Asia/Tokyo');
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'status', pinned: ['agent_a'] });
  s.clearTimezone(dir);
  assert.deepEqual(s.readAgentListPrefs(dir), { sort: 'status', pinned: ['agent_a'] });
});

test('client: an unknown zone never reaches Intl, it falls back', () => {
  assert.equal(tz.normalizeRev4aTimezone('Mars/Base'), tz.fallbackRev4aTimezone());
  assert.equal(tz.normalizeRev4aTimezone(''), tz.fallbackRev4aTimezone());
  assert.equal(tz.normalizeRev4aTimezone('Asia/Tokyo'), 'Asia/Tokyo');
  assert.doesNotThrow(() => tz.formatDateTimeInTimezone(0, {}, 'Mars/Base'));
  assert.doesNotThrow(() => fmt.formatTimeFromUnixSeconds(0));
});

await (async () => {
  // A failing /api/settings is asked for once, then not again until the back-off is over.
  const realFetch = globalThis.fetch;
  const realWindow = globalThis.window;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: false, status: 401 }; };
  globalThis.window = {};
  try {
    // cache is null here (the cache tests come after this block)
    for (let i = 0; i < 5; i++) fmt.getTimeZone();
    await tz.fetchRev4aTimezone();
    for (let i = 0; i < 5; i++) { fmt.getTimeZone(); await tz.fetchRev4aTimezone(); }
    test('failed fetch: one request, then back-off (no request per render)', () => assert.equal(calls, 1));
    test('failed fetch: every caller gets the same fallback', () => assert.equal(fmt.getTimeZone(), tz.fallbackRev4aTimezone()));
  } finally {
    globalThis.fetch = realFetch;
    if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
  }
})();

test('client cache: update notifies subscribers until they unsubscribe', () => {
  const seen = [];
  const off = tz.subscribeRev4aTimezone((z) => seen.push(z));
  assert.equal(tz.getCachedRev4aTimezone(), null);
  tz.updateCachedRev4aTimezone('Asia/Tokyo');
  assert.equal(tz.getCachedRev4aTimezone(), 'Asia/Tokyo');
  off();
  tz.updateCachedRev4aTimezone('UTC');
  assert.deepEqual(seen, ['Asia/Tokyo']);
});

test('format.ts follows the cached setting, not a hard-coded zone', () => {
  const ts = Date.UTC(2026, 0, 1, 12, 0, 0) / 1000;
  tz.updateCachedRev4aTimezone('Asia/Tokyo');
  assert.equal(fmt.getTimeZone(), 'Asia/Tokyo');
  assert.equal(fmt.formatTimeFromUnixSeconds(ts), '21:00:00');
  tz.updateCachedRev4aTimezone('America/New_York');
  assert.equal(fmt.formatTimeFromUnixSeconds(ts), '07:00:00');
  fmt.setTimeZone('UTC');
  assert.equal(fmt.formatTimeFromUnixSeconds(ts), '12:00:00');
  fmt.setTimeZone(null);
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall ok');
