import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function loadModule(path, imports = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports = {};
  compileFunction(compiled, ['exports', 'require'], { filename: path })(
    exports,
    (specifier) => imports[specifier] ?? require(specifier),
  );
  return exports;
}

const clientErrors = loadModule('../lib/client-errors.ts');
const { isStaleBuildError, shouldAutoReload } = clientErrors;

const namedError = Object.assign(new Error('Could not load a script'), { name: 'ChunkLoadError' });
assert.equal(isStaleBuildError(namedError), true);
for (const message of [
  'Loading chunk 432 failed.\n(error: /_next/static/chunks/432.js)',
  'LOADING CSS CHUNK 432 failed.',
  'Failed to fetch dynamically imported module: /_next/static/chunks/page.js',
  'Importing a module script failed.',
  'error loading dynamically imported module',
  'Failed to load chunk /_next/static/chunks/0abc.js from module 123',
]) {
  assert.equal(isStaleBuildError(new TypeError(message)), true, message);
}

for (const value of [
  new Error('Cannot read properties of undefined'),
  new Error('The data chunk is corrupt'),
  new Error('Loading chunk 432'),
  new Error('Failed to fetch'),
  { name: 'ChunkLoadError', message: 'Loading chunk 432 failed' },
  'Loading chunk 432 failed',
  'chunk',
  null,
  undefined,
  42,
]) {
  assert.equal(isStaleBuildError(value), false, String(value));
}
// A thrown value whose getters throw, or a non-string message, is never fatal to the classifier.
const hostile = new Error('x');
Object.defineProperty(hostile, 'message', { get() { throw hostile; } });
Object.defineProperty(hostile, 'name', { get() { throw hostile; } });
assert.equal(isStaleBuildError(hostile), false);
assert.equal(isStaleBuildError(Object.assign(new Error('x'), { message: Symbol('m') })), false);
console.log('Stale-build error classification passed.');

const key = 'rev4a.error.reloadedAt';
const cooldown = 10 * 60 * 1000;
const now = 1_800_000_000_000;
const values = new Map();
const storage = {
  getItem: (name) => values.get(name) ?? null,
  setItem: (name, value) => values.set(name, value),
};

assert.equal(shouldAutoReload(storage, now), true);
assert.equal(values.get(key), String(now));
assert.equal(shouldAutoReload(storage, now), false);
assert.equal(shouldAutoReload(storage, now + cooldown - 1), false);
assert.equal(shouldAutoReload(storage, now + cooldown), false);
assert.equal(values.get(key), String(now));
assert.equal(shouldAutoReload(storage, now + cooldown + 1), true);
assert.equal(values.get(key), String(now + cooldown + 1));
values.set(key, 'invalid timestamp');
assert.equal(shouldAutoReload(storage, now), false);
assert.equal(shouldAutoReload(null, now), false);
// A clock that is not finite never records (it would poison the cooldown).
const clean = new Map();
const cleanStorage = { getItem: (n) => clean.get(n) ?? null, setItem: (n, v) => clean.set(n, v) };
for (const bad of [NaN, Infinity, -Infinity]) assert.equal(shouldAutoReload(cleanStorage, bad), false);
assert.equal(clean.size, 0);
assert.equal(shouldAutoReload(cleanStorage, now), true);

const { mayAutoReload, errorMessageText, errorDigest } = clientErrors;
assert.equal(mayAutoReload({ navigator: { onLine: false }, sessionStorage: { getItem: () => null, setItem() {} } }, now), false);
assert.equal(mayAutoReload({ navigator: { onLine: true }, sessionStorage: { getItem: () => null, setItem() {} } }, now), true);
assert.equal(mayAutoReload({ get sessionStorage() { throw new Error('blocked'); } }, now), false);
assert.equal(mayAutoReload({}, now), false);
assert.equal(errorMessageText(hostile), 'An unexpected error occurred.');
assert.equal(errorMessageText('  '), 'An unexpected error occurred.');
const emoji = errorMessageText('a'.repeat(298) + '😀😀😀');
assert.equal(Array.from(emoji).length, 300);
assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji), 'no lone surrogate');
assert.equal(errorDigest(Object.assign(new Error('x'), { digest: 'd1' })), 'd1');
assert.equal(errorDigest(null), null);

function unavailable() {
  throw new Error('Storage unavailable');
}

assert.equal(shouldAutoReload({ ...storage, getItem: unavailable }, now), false);
assert.equal(shouldAutoReload({ getItem: () => null, setItem: unavailable }, now), false);
console.log('Automatic reload cooldown and storage failures passed.');

const { ErrorPanel } = loadModule('../app/components/ErrorPanel.tsx', {
  '@/lib/client-errors': clientErrors,
  './ui/Button': loadModule('../app/components/ui/Button.tsx'),
  './ui/Surface': loadModule('../app/components/ui/Surface.tsx'),
});

function renderPanel(error, autoReloading = false, extra = {}) {
  return renderToStaticMarkup(createElement(ErrorPanel, { error, autoReloading, reset() {}, ...extra }));
}

const errorWithDigest = Object.assign(new Error('<script>alert(1)</script>'), { digest: 'abc123' });
const panel = renderPanel(errorWithDigest);
assert.match(panel, /role="alert"/);
assert.match(panel, /<h1>Something went wrong<\/h1>/);
assert.match(panel, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.doesNotMatch(panel, /<script\b/);
assert.match(panel, /Reference: abc123/);
assert.match(panel, /<button[^>]*ui-btn--primary[^>]*type="button"[^>]*>Retry<\/button>/);
assert.match(panel, /<button[^>]*ui-btn--secondary[^>]*type="button"[^>]*>Reload page<\/button>/);
assert.doesNotMatch(panel, /A newer version of Rev4a is loading…/);

assert.doesNotMatch(renderPanel(new Error('No digest')), /Reference:/);
assert.match(renderPanel(new Error('x'.repeat(301))), /<p>x{299}…<\/p>/);
assert.match(renderPanel(null), /An unexpected error occurred\./);
assert.match(renderPanel(hostile), /An unexpected error occurred\./);

// Retry prefers Next 16 retry() (refreshes server data) over reset().
const panelSource = readFileSync(new URL('../app/components/ErrorPanel.tsx', import.meta.url), 'utf8');
assert.match(panelSource, /onClick=\{retry \?\? reset\}/);
for (const file of ['../app/error.tsx', '../app/global-error.tsx']) {
  assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /retry=\{retry\}/, file);
}
// The stale-build listener is mounted once in the root layout.
const layout = readFileSync(new URL('../app/layout.tsx', import.meta.url), 'utf8');
assert.equal(layout.match(/<StaleBuildReload \/>/g)?.length, 1);

const reloadingPanel = renderPanel(errorWithDigest, true);
assert.match(reloadingPanel, /A newer version of Rev4a is loading…/);
assert.doesNotMatch(reloadingPanel, /<button\b/);
console.log('Error panel text, reference, actions and reload status passed.');
