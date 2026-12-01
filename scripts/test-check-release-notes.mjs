import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseNotesProblems } from './check-release-notes.mjs';

const ready = `# Rev4a

## Unreleased

## 1.36.0 — Something new

- A change (BUG-1).

## 1.35.0 — Older
`;

test('notes with the version section and an empty Unreleased pass', () => {
  assert.deepEqual(releaseNotesProblems(ready, '1.36.0'), []);
  assert.deepEqual(releaseNotesProblems(ready, 'v1.36.0'), []);
});

test('notes without an Unreleased heading pass when the version section exists', () => {
  assert.deepEqual(releaseNotesProblems(ready.replace('## Unreleased\n\n', ''), '1.36.0'), []);
});

test('a missing version section is reported', () => {
  const problems = releaseNotesProblems(ready, '1.37.0');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no "## 1\.37\.0/);
});

test('a heading that only starts with the version does not count', () => {
  assert.equal(releaseNotesProblems(ready, '1.36').length, 1);
  assert.equal(releaseNotesProblems('## 1.36.10 — x\n', '1.36.1').length, 1);
});

test('lines left under Unreleased are reported, also when the version section exists', () => {
  const stale = ready.replace('## Unreleased\n', '## Unreleased\n\n- Still here (BUG-2).\n- And here.\n');
  const problems = releaseNotesProblems(stale, '1.36.0');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /still has 2 line/);
});

test('Unreleased as the last section is still read', () => {
  const problems = releaseNotesProblems('## 1.36.0 — x\n\n## Unreleased\n\n- Left.\n', '1.36.0');
  assert.equal(problems.length, 1);
});

test('a pre-release version is not checked', () => {
  assert.deepEqual(releaseNotesProblems('## Unreleased\n- x\n', '1.36.0-beta.1'), []);
});

test('the real docs/REV4A.md parses', async () => {
  const { readFileSync } = await import('node:fs');
  const notes = readFileSync(new URL('../docs/REV4A.md', import.meta.url), 'utf8');
  assert.deepEqual(releaseNotesProblems(notes, '1.35.0').filter((p) => /no "## /.test(p)), []);
});

test('a version heading inside a fenced example does not count', () => {
  const fenced = '## Unreleased\n\n## 1.35.0 — Older\n\n```md\n## 1.36.0 — Example\n```\n';
  assert.equal(releaseNotesProblems(fenced, '1.36.0').length, 1);
});

test('every Unreleased section is checked', () => {
  const two = `${ready}\n## Unreleased\n\n- Left in a second section.\n`;
  assert.match(releaseNotesProblems(two, '1.36.0')[0], /still has 1 line/);
});
