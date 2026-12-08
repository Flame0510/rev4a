#!/usr/bin/env node
/** CONN-10 registry and package-cache regressions. All package commands use local fixtures. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const checker = path.join(root, 'skills/rev4a-credential-service/scripts/service-check.mjs');
const version = '2026.12.3';
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-service-review-'));
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(name) {
  const box = path.join(temporary, name);
  const packages = path.join(box, 'cache');
  const packageDir = path.join(packages, 'openclaw-' + version);
  const work = path.join(box, 'reports');
  const repo = path.join(box, 'repo');
  write(path.join(repo, 'lib/agent-setup.ts'), '');
  write(path.join(repo, 'lib/agent-versions.json'), JSON.stringify({ supported: [{ version }] }));
  write(path.join(repo, 'agent-templates/base-image/Dockerfile'), 'RUN apt-get install -y curl jq\n');
  write(path.join(repo, 'lib/credentials/providers.ts'), [
    'import { CLOUDFLARE_PROVIDER_ID as CLOUD_ID } from "./cloudflare-profile";',
    'export const providers = [{',
    '  id: CLOUD_ID,',
    '}, {',
    '  id: UNRESOLVED,',
    '}];',
  ].join('\n'));
  write(path.join(repo, 'lib/credentials/cloudflare-profile.ts'), [
    'export const CLOUDFLARE_PROVIDER_ID = "cloudflare" as const;',
    'throw new Error("The scanner must read source without evaluating it.");',
  ].join('\n'));
  return { box, packageDir, work, args: [
    checker, '--repo', repo, '--service', 'cloudflare', '--packages', packages, '--work', work,
    '--vendor-mcp', 'https://mcp.cloudflare.com/mcp', '--vendor-mcp-auth', 'oauth',
  ] };
}

const manifest = JSON.stringify({ name: 'openclaw', version });
const policyFile = 'dist/host-env-security-fixture.mjs';
const policy = 'var host_env_security_policy_default={blockedEverywhereKeys:[],blockedOverrideOnlyKeys:[],allowedInheritedOverrideOnlyKeys:[],blockedOverridePrefixes:[],blockedPrefixes:[]};';

test('CONN-10 resolves an imported constant and reports an unresolved ID and the shipped OAuth guidance', () => {
  const { packageDir, work, args } = fixture('scan');
  write(packageDir + '.complete', '');
  write(path.join(packageDir, 'package/package.json'), manifest);
  write(path.join(packageDir, 'package', policyFile), policy);
  write(path.join(packageDir, 'package/docs/cli/mcp/transports.md'), [
    '## Remote MCP server',
    'Use headers with Authorization: Bearer ${SERVICE_TOKEN}.',
  ].join('\n'));
  const check = spawnSync(process.execPath, [...args, '--offline'], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.equal(check.status, 0, check.stderr);
  const facts = JSON.parse(fs.readFileSync(path.join(work, 'service-check-cloudflare.json'), 'utf8'));
  assert.deepEqual(facts.rev4a.providerIds, [{ id: 'cloudflare', line: 3 }]);
  assert.deepEqual(facts.rev4a.undeterminedProviderIds, [{ line: 5 }]);
  const report = fs.readFileSync(path.join(work, 'service-check-cloudflare.md'), 'utf8');
  assert.match(report, /Provider ID could not be determined/);
  assert.match(report, /CONN-9, Rev4a 1\.41\.0.*profile-level OAuth/);
  assert.match(report, /per-assignment bearer for the Rev4a proxy/);
  assert.doesNotMatch(report, /Rev4a needs a Connect flow/);
});

test('CONN-10 moves an incomplete cache entry aside and preserves a nested checkout', () => {
  const { box, packageDir, args } = fixture('replace');
  write(path.join(packageDir, 'nested/.git/HEAD'), 'fixture checkout');
  const preload = path.join(box, 'fixture.cjs');
  write(preload, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    require('node:child_process').execFileSync = (command, args) => {
      if (command === 'npm' && args[0] === 'view') return JSON.stringify(${JSON.stringify(version)});
      if (command === 'npm' && args[0] === 'pack') return '';
      assert.equal(command, 'tar');
      const packageDir = path.join(args[3], 'package');
      fs.mkdirSync(packageDir);
      fs.writeFileSync(path.join(packageDir, 'package.json'), ${JSON.stringify(manifest)});
      fs.mkdirSync(path.join(packageDir, 'dist'));
      fs.writeFileSync(path.join(packageDir, ${JSON.stringify(policyFile)}), ${JSON.stringify(policy)});
      return '';
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const check = spawnSync(process.execPath, ['--require', preload, ...args], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(fs.readFileSync(path.join(packageDir, 'package/package.json'), 'utf8'), manifest);
  const cache = path.dirname(packageDir);
  const preserved = fs.readdirSync(cache).find((name) => /\.incomplete-\d+-/.test(name));
  assert.ok(preserved);
  assert.equal(fs.readFileSync(path.join(cache, preserved, 'nested/.git/HEAD'), 'utf8'), 'fixture checkout');
});
