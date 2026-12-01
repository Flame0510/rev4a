#!/usr/bin/env node
// check-release-notes.mjs — docs/REV4A.md is ready for the version being released.
// What to do and why: CONTRIBUTING.md → Release process. Run by release-publish.yml.
//
//   node scripts/check-release-notes.mjs 1.36.0      (or: npm run check:release-notes -- 1.36.0)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Problems found in `notes` for `version`; an empty list means the notes are ready. */
export function releaseNotesProblems(notes, version) {
  const v = String(version).replace(/^v/, '');
  if (v.includes('-')) return [];
  const problems = [];
  // Lines inside a fenced code block are examples, not headings.
  let fenced = false;
  const lines = notes.split(/\r?\n/).map((l) => {
    if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return ''; }
    return fenced ? '' : l;
  });
  const heading = new RegExp(`^## ${escape(v)}(?:\\s|$)`);
  if (!lines.some((l) => heading.test(l))) {
    problems.push(`docs/REV4A.md has no "## ${v} — <title>" section. Move the Unreleased lines under it.`);
  }
  let left = 0;
  lines.forEach((l, start) => {
    if (!/^## Unreleased\s*$/.test(l)) return;
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((x) => /^## /.test(x));
    left += (end === -1 ? rest : rest.slice(0, end)).filter((x) => x.trim() !== '').length;
  });
  if (left > 0) {
    problems.push(`"## Unreleased" in docs/REV4A.md still has ${left} line(s). Move them under "## ${v}".`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const version = process.argv[2];
  if (!version) {
    console.error('usage: check-release-notes.mjs <version>');
    process.exit(2);
  }
  const notes = readFileSync(new URL('../docs/REV4A.md', import.meta.url), 'utf8');
  const problems = releaseNotesProblems(notes, version);
  for (const p of problems) console.error(`✗ ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`✓ Release notes ready for ${version.replace(/^v/, '')}.`);
}
