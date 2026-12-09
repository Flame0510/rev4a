#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Fixture checkout for the CONN-11 scanner fixes; the main suite is test-credential-service-scripts.mjs.
const check = fileURLToPath(new URL('../skills/rev4a-credential-service/scripts/service-check.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-credential-scanner-'));
const repo = path.join(tmp, 'checkout');
const packages = path.join(tmp, 'packages');
const clientVersion = '2026.12.3';
const oauthVersion = '2026.10.10';
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

write(path.join(repo, 'lib/agent-setup.ts'), '');
write(path.join(repo, 'lib/agent-versions.json'), JSON.stringify({
  supported: [clientVersion, oauthVersion].map((version) => ({ version })),
}));
write(path.join(repo, 'agent-templates/base-image/Dockerfile'), 'FROM scratch\n');
write(path.join(repo, 'lib/credentials/cloudflare-profile.ts'), "export const CLOUDFLARE_PROVIDER_ID = 'cloudflare';\n");
write(path.join(repo, 'lib/credentials/providers.ts'), [
  "import { CLOUDFLARE_PROVIDER_ID } from './cloudflare-profile';",
  'interface Provider {',
  '  id: string;',
  '}',
  'type ProviderWithKnownId = {',
  "  id: 'notion' | 'cloudflare';",
  '};',
  'export const providers: Provider[] = [{',
  "  id: 'notion',",
  '}, {',
  '  id: CLOUDFLARE_PROVIDER_ID,',
  "}, { id: 'github', label: 'GitHub' }, {",
  "  label: 'Linear',",
  "  id: 'linear'",
  '}];',
].join('\n'));

for (const [version, docs] of [
  [clientVersion, '## Streamable HTTP\nUse headers with Authorization: Bearer ${SERVICE_TOKEN}.\n'],
  [oauthVersion, '## OAuth sign-in\nSave `"auth": "oauth"`, then run `openclaw mcp login docs`.\n'],
]) {
  const release = path.join(packages, `openclaw-${version}`);
  const pkg = path.join(release, 'package');
  write(path.join(pkg, 'package.json'), JSON.stringify({ name: 'openclaw', version }));
  write(path.join(pkg, 'dist/host-env-security-fixture.mjs'),
    'const host_env_security_policy_default = { blockedEverywhereKeys: [], blockedOverrideOnlyKeys: [], blockedPrefixes: [] };\n');
  write(path.join(pkg, 'docs/cli/mcp/transports.md'), docs);
  write(`${release}.complete`, '');
}

function report(service, ...options) {
  const work = fs.mkdtempSync(path.join(tmp, 'results-'));
  const result = spawnSync(process.execPath, [check, '--offline', '--repo', repo, '--packages', packages,
    '--work', work, '--service', service, ...options], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(fs.readFileSync(path.join(work, `service-check-${service}.json`), 'utf8'));
}

test('finds quoted, imported, inline and last-property provider IDs while skipping type annotations', () => {
  for (const id of ['notion', 'cloudflare', 'github', 'linear']) {
    const { rev4a } = report(id);
    assert.deepEqual(rev4a.undeterminedProviderIds, []);
    assert.deepEqual(rev4a.providerIds.map((provider) => provider.id), [id]);
  }
});

const oauthPattern = 'Vendor MCP server, OAuth sign-in';
const vendor = ['--vendor-mcp', 'https://mcp.example.invalid/mcp', '--vendor-mcp-auth', 'oauth'];

test('documents the missing proxy headers when OpenClaw only documents MCP OAuth', () => {
  const { candidates, notes } = report('cloudflare', '--openclaw', oauthVersion, ...vendor);
  assert.equal(candidates.some(({ pattern }) => pattern === oauthPattern), false);
  assert.ok(notes.includes(`OpenClaw ${oauthVersion} documents MCP OAuth but not the MCP client headers the Rev4a proxy needs; check the client docs.`));
});

test('offers the OAuth proxy pattern and lists only releases that document MCP client headers', () => {
  const { candidates } = report('cloudflare', '--all-supported', ...vendor);
  const candidate = candidates.find(({ pattern }) => pattern === oauthPattern);
  assert.deepEqual(candidate?.documentedVersions, [clientVersion]);
});
