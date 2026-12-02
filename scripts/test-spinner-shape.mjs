#!/usr/bin/env node
/**
 * Spinners stay round: every spinner class shares one rule that stops flex shrinking
 * (a spinner next to a long label in a narrow modal used to squeeze into an oval), and
 * no component draws its own spinner with an inline `borderRadius: '50%'` + spin animation.
 *
 *   node scripts/test-spinner-shape.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(root, 'app/globals.css'), 'utf8');

// 1. The shared rule covers every spinner class and keeps the box square.
const shared = css.match(/\.ui-spinner,\s*\.ui-btn__spinner,\s*\.ui-switch__spinner\s*\{([^}]*)\}/);
assert.ok(shared, 'globals.css: one shared rule for .ui-spinner, .ui-btn__spinner, .ui-switch__spinner');
assert.match(shared[1], /flex:\s*none/, 'shared spinner rule: flex: none');
assert.match(shared[1], /aspect-ratio:\s*1/, 'shared spinner rule: aspect-ratio: 1');
assert.match(shared[1], /border-radius:\s*50%/, 'shared spinner rule: border-radius: 50%');

// 2. No hand-rolled spinners in components: a round element with a spin animation.
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.tsx')) out.push(p);
  }
  return out;
}
const offenders = [];
for (const file of walk(path.join(root, 'app'))) {
  const src = readFileSync(file, 'utf8');
  if (/animation:\s*['"`][^'"`]*\b(ui-)?spin\b/.test(src) || /@keyframes spin\b/.test(src)) {
    offenders.push(path.relative(root, file));
  }
}
assert.deepEqual(offenders, [], `use the shared spinner classes (or LoadingSpinner) instead of an inline spin: ${offenders.join(', ')}`);

console.log('spinner shape: ok');
