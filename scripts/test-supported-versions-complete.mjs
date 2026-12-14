#!/usr/bin/env node
/**
 * Every OpenClaw version Rev4a lists must have the per-version data the lifecycle
 * needs, or a feature silently refuses it: the resource policy (Create and Update answer 409
 * "unknown-version" without it) and the verified restore schema ceilings (Restore refuses every
 * archive on that version without them). Both were missed once for a new version (OC-11).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const table = JSON.parse(readFileSync(new URL('../lib/agent-versions.json', import.meta.url), 'utf8'));
const { resourcePolicyFor } = require('../lib/agent-resource-policy.js');
const compatibility = readFileSync(new URL('../lib/backup-compatibility.ts', import.meta.url), 'utf8');
const ceilings = compatibility.slice(compatibility.indexOf('const CEILINGS'), compatibility.indexOf('};', compatibility.indexOf('const CEILINGS')));

let passed = 0;
// A retired version still needs both: agents run on it, and a rollback returns to it.
for (const { version } of [...table.supported, ...table.retired]) {
  assert.equal(resourcePolicyFor(version).known, true, `lib/agent-resource-policy.js has no policy for ${version}`);
  passed++;
  assert.match(ceilings, new RegExp(`'${version.replace(/\./g, '\\.')}': \\{ state: \\d+, agent: \\d+ \\}`),
    `lib/backup-compatibility.ts has no verified restore schema ceilings for ${version}`);
  passed++;
}
console.log(`ok   ${table.supported.length} supported and ${table.retired.length} retired versions have a resource policy and restore schema ceilings`);
console.log(`\n${passed} passed`);
