import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const source = readFileSync(new URL('../app/components/ui/Tabs.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  fileName: 'Tabs.tsx',
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const exports = {};
runInNewContext(compiled, { exports, require: createRequire(import.meta.url) });
const { Tabs } = exports;

const items = ['Today', '7 days', '30 days'].map((label, index) => ({
  label,
  active: index === 1,
  onClick() {},
  'aria-controls': `panel-${index}`,
}));

const tabs = renderToStaticMarkup(createElement(Tabs, { items }));
assert.match(tabs, /role="tablist"/);
assert.equal(tabs.match(/role="tab"/g)?.length, items.length);
assert.deepEqual(tabs.match(/aria-selected="(?:true|false)"/g), [
  'aria-selected="false"', 'aria-selected="true"', 'aria-selected="false"',
]);
assert.match(tabs, /aria-controls="panel-1"/);
assert.deepEqual(tabs.match(/tabindex="-?\d+"/g), ['tabindex="-1"', 'tabindex="0"', 'tabindex="-1"']);
assert.doesNotMatch(tabs, /aria-pressed=/);

const toggle = renderToStaticMarkup(createElement(Tabs, { items, semantics: 'toggle', ariaLabel: 'Time range' }));
assert.match(toggle, /role="group"/);
assert.match(toggle, /aria-label="Time range"/);
assert.deepEqual(toggle.match(/aria-pressed="(?:true|false)"/g), [
  'aria-pressed="false"', 'aria-pressed="true"', 'aria-pressed="false"',
]);
assert.deepEqual(toggle.match(/tabindex="-?\d+"/g), ['tabindex="0"', 'tabindex="0"', 'tabindex="0"']);
assert.doesNotMatch(toggle, /role="(?:tab|tablist)"|aria-selected=|aria-controls=/);

for (const page of ['costs', 'system']) {
  // Comments removed, so a commented-out example cannot satisfy the check; attribute order does not matter.
  const pageSource = ts.transpileModule(readFileSync(new URL(`../app/${page}/PageClient.tsx`, import.meta.url), 'utf8'), {
    fileName: 'page.tsx', compilerOptions: { jsx: ts.JsxEmit.Preserve, removeComments: true, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const uses = pageSource.split('<Tabs').slice(1).map((rest) => rest.slice(0, 400));
  assert.equal(uses.length, 1, `${page} renders one Tabs`);
  assert.match(uses[0], /\bsemantics="toggle"/, `${page} uses toggle semantics`);
  assert.match(uses[0], /\bariaLabel="Time range"/, `${page} labels the time range selector`);
}

console.log('Tabs semantics and range selector checks passed.');
