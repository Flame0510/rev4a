#!/usr/bin/env node
/**
 * Release gate: every supported OpenClaw version must name its published image build
 * (`imageRevision` in lib/agent-versions.json). A version is added before its image exists (the
 * image is built when the Dockerfile reaches main) and pinned in a follow-up change; releasing in
 * between would make installs pull a moving tag, or build the image locally on start.
 */
import { readFileSync } from 'node:fs';

const table = JSON.parse(readFileSync(new URL('../lib/agent-versions.json', import.meta.url), 'utf8'));
const unpinned = [...table.supported, ...table.retired].filter((entry) => !/^[0-9a-f]{7,40}$/.test(entry.imageRevision ?? '')).map((entry) => entry.version);
if (unpinned.length) {
  console.error(`✗ Not pinned to a published image build: ${unpinned.join(', ')}. Publish the image, then set imageRevision.`);
  process.exit(1);
}
console.log(`✓ All ${table.supported.length} supported and ${table.retired.length} retired OpenClaw versions are pinned to a published image build.`);
