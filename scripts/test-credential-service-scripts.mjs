#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyContracts, detectMcpClient, detectMcpHeaderSecretRef, detectMcpOAuth, detectSecretEgress, envVerdicts, extractEnvPolicy, imageBins, parseDockerTools,
  parsePluginReference, parseSkill,
  serviceMatcher, suggestPattern,
} from '../skills/rev4a-credential-service/scripts/service-lib.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CHECK = path.join(ROOT, 'skills/rev4a-credential-service/scripts/service-check.mjs');
const DOCKERFILE = 'agent-templates/base-image/Dockerfile';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-credential-service-test-'));
const tools = parseDockerTools(fs.readFileSync(path.join(ROOT, DOCKERFILE), 'utf8'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const notion = [
  '---',
  'name: notion',
  'description: >-',
  '  Notion CLI and API for pages,',
  '  data sources and comments.',
  'homepage: https://developers.notion.com/cli/',
  'metadata:',
  '  { openclaw: {',
  '    requires: { anyBins: ["ntn", "curl"], config: ["mode"], },',
  '    primaryEnv: "NOTION_API_TOKEN",',
  "    install: [{ kind: 'node', package: 'ntn', bins: ['ntn'], },],",
  '  }, }',
  '---',
  '# Skill body',
].join('\n');

const policyFile = 'host-env-security-Z.mjs';
const policy = [
  '// Policy fixture with other code before and after the assignment.',
  'var host_env_security_policy_default={',
  'blockedEverywhereKeys:[`NODE_OPTIONS`,`GIT_DIR`], blockedOverrideOnlyKeys:[`GH_TOKEN`,`GIT_DIR`,`HOME`],',
  'allowedInheritedOverrideOnlyKeys:[`HOME`,`FIXTURE_EXCEPTION`], blockedOverridePrefixes:[`NPM_CONFIG_`],',
  'blockedPrefixes:[`LD_`,`DYLD_`],}; throw Error("this module must never run");',
].join('\n');
const fakeAssignment = 'var host_env_security_policy_default={blockedEverywhereKeys:[],blockedOverrideOnlyKeys:[],blockedPrefixes:[]};';
const decoy = [
  'export const other = { blockedPrefixes: [] };',
  `// ${fakeAssignment}`,
  `/* ${fakeAssignment} */`,
  `const example = '${fakeAssignment}';`,
  `const examplePattern = /${fakeAssignment}/;`,
].join('\n');

test('reads nested Notion metadata and matches service words across hyphens and spaces', () => {
  assert.deepEqual(parseSkill(notion), {
    name: 'notion', description: 'Notion CLI and API for pages, data sources and comments.',
    homepage: 'https://developers.notion.com/cli/',
    requires: { anyBins: ['ntn', 'curl'], config: ['mode'] },
    primaryEnv: 'NOTION_API_TOKEN', install: [{ kind: 'node', package: 'ntn', bins: ['ntn'] }], line: 2,
  });
  assert.equal(serviceMatcher('  Cloudflare AI-Gateway  ')('Cloudflare-ai Gateway plugin'), true);
  assert.equal(serviceMatcher('notion')('notional or denotion'), false);
  assert.equal(serviceMatcher('notion')('Official Notion CLI'), true);
});

test('ignores policy decoys and labels exact, case-insensitive, prefix, and inherited matches', (t) => {
  const found = extractEnvPolicy([{ path: 'host-env-security-A.mjs', text: decoy }, { path: policyFile, text: policy }]);
  assert.equal(found.path, policyFile);
  assert.equal(found.line, 2);
  assert.deepEqual(Object.keys(found.lists), [
    'blockedEverywhereKeys', 'blockedOverrideOnlyKeys', 'allowedInheritedOverrideOnlyKeys',
    'blockedOverridePrefixes', 'blockedPrefixes',
  ]);
  const verdicts = envVerdicts(found.lists, ['NODE_OPTIONS', 'gh_token', 'ld_PRELOAD', 'NPM_CONFIG_USERCONFIG',
    'GIT_DIR', 'HOME', 'FIXTURE_EXCEPTION', 'CLOUDFLARE_API_TOKEN']);
  assert.deepEqual(verdicts.map(({ listedAsBlocked }) => listedAsBlocked), [true, true, true, true, true, true, false, false]);
  assert.deepEqual(verdicts.slice(0, 4).map(({ matches }) => [matches[0].match, matches[0].list]), [
    ['exact', 'blockedEverywhereKeys'], ['case-insensitive', 'blockedOverrideOnlyKeys'],
    ['prefix', 'blockedPrefixes'], ['prefix', 'blockedOverridePrefixes'],
  ]);
  assert.equal(verdicts[4].matches.length, 2);
  assert.equal(verdicts[5].matches[1].blocks, false);
  assert.throws(() => extractEnvPolicy([{ path: policyFile, text: policy.replace('`GH_TOKEN`', 'process.env.GH_TOKEN') }]),
    /Cannot parse the exec env policy/);
  assert.throws(() => extractEnvPolicy([{ path: policyFile, text: policy.replace('}; throw', '} || other; throw') }]),
    /Expected a standalone object initializer/);
  assert.throws(() => extractEnvPolicy([{ path: 'a', text: policy }, { path: 'b', text: fakeAssignment }]),
    /Multiple exec env policy declarations/);
  t.diagnostic(`${found.path} gh_token listedAsBlocked=${verdicts[1].listedAsBlocked}`);
});

test('reads image tools and ignores quoted command text and nested downloads', (t) => {
  assert.deepEqual(tools.map(({ name }) => name), [
    'ca-certificates', 'curl', 'gh', 'gpg', 'jq', 'openclaw', 'openssl', 'supabase', 'vercel',
  ]);
  assert.equal(imageBins(tools, '2026.9.9', { bins: ['jq'], anyBins: ['ntn', 'curl'] }).satisfied, true);
  assert.equal(imageBins(tools, '2026.9.3', { bins: ['jq'], anyBins: ['ntn', 'curl'] }).satisfied, false);
  assert.equal(imageBins(tools, '2026.9.9', { anyBins: ['ntn'] }).satisfied, false);
  const download = parseDockerTools([
    'RUN curl -fsSL https://example.invalid/tool -o /usr/local/bin/tool',
    'RUN echo "apt-get install phantom && npm install -g phantom"',
    'RUN curl -fsSL https://example.invalid/foo -o "/usr/local/bin/foo/bar"',
    'RUN tar xzf /tmp/foo.tgz -C /usr/local/bin foo/bar',
  ].join('\n'));
  assert.deepEqual(download.map(({ name }) => name), ['tool']);
  const jq = ['2026.9.8', '2026.9.9', '2026.9.10'].map((version) => imageBins(tools, version, { bins: ['jq'] }).satisfied);
  assert.deepEqual(jq, [false, true, true]);
  t.diagnostic(`jq availability: ${jq.join(', ')}. Dockerfile fixture tools: ${download.map(({ name }) => name).join(', ')}`);
});

const mcpText = '## Remote MCP server\nUse headers with Authorization: Bearer ${SERVICE_TOKEN}.\n\nSave `"auth": "oauth"`, then run `openclaw mcp login docs`.';
const egressText = '## Secret egress proxy\nExec receives a sentinel that the egress proxy can substitute.';

test('finds documentation in preferred and fallback files and leaves missing evidence explicit', (t) => {
  const preferred = { path: 'docs/cli/mcp/transports.md', text: mcpText };
  const fallback = { path: 'docs/guide/remote-mcp.md', text: mcpText };
  const egress = { path: 'docs/gateway/secrets/execution.md', text: egressText };
  assert.deepEqual(detectMcpClient([fallback, preferred]), { documented: true, evidence: { path: preferred.path, line: 2 } });
  assert.deepEqual(detectMcpClient([fallback, { ...preferred, text: 'Remote MCP server accepts headers.' }]),
    { documented: true, evidence: { path: fallback.path, line: 2 } });
  assert.deepEqual(detectMcpClient([{ ...fallback, text: 'Remote MCP server accepts headers.\n\nFor stdio use ${STDIO_ENV}.' }]), { documented: false });
  const redaction = { path: 'docs/gateway/secrets/operations.md', text: 'The redaction sentinel is reserved for config restore.' };
  assert.deepEqual(detectSecretEgress([redaction, egress]), { documented: true, evidence: { path: egress.path, line: 2 } });
  assert.deepEqual(detectSecretEgress([redaction]), { documented: false });
  assert.deepEqual(detectSecretEgress([{ path: 'docs/guide/secrets.md', text: egressText }]), { documented: false });
  assert.deepEqual(detectSecretEgress([]), { documented: false });
  assert.equal(parsePluginReference('- Install route:   \n- Providers: `example`'), null);
  t.diagnostic(`MCP fallback ${fallback.path}:2. Egress ${egress.path}:2. Blank install route: null`);
});

const supported = ['2026.12.3', '2026.10.10', '2026.9.9', '2026.9.3'];
const fixtureRepo = path.join(TMP, 'checkout');
fs.mkdirSync(path.join(fixtureRepo, 'lib/credentials'), { recursive: true });
fs.writeFileSync(path.join(fixtureRepo, 'lib/agent-setup.ts'), '');
fs.writeFileSync(path.join(fixtureRepo, 'lib/agent-versions.json'), JSON.stringify({
  supported: [...supported].reverse().map((version) => ({ version })),
}));
fs.writeFileSync(path.join(fixtureRepo, 'lib/credentials/providers.ts'), "export const providers = [{\n  id: 'notion',\n}];\n");
fs.mkdirSync(path.dirname(path.join(fixtureRepo, DOCKERFILE)), { recursive: true });
fs.copyFileSync(path.join(ROOT, DOCKERFILE), path.join(fixtureRepo, DOCKERFILE));
const release = (version = supported[0], skills = []) => ({ version, skills, env: [], plugins: [] });
const suggest = (releases, options = {}) => suggestPattern({ service: 'notion', supported, tools, releases, cli: {}, ...options });

test('suggests the right bundled-skill binding and earliest eligible supported image', () => {
  for (const [requires, primaryEnv, via] of [
    [{ bins: ['jq'] }, 'NOTION_API_TOKEN', 'apiKey'],
    [{ bins: ['jq'], env: ['NOTION_API_TOKEN', 'NOTION_TEAM'] }, 'NOTION_API_TOKEN', 'env'],
    [{ bins: ['jq'], env: ['NOTION_API_TOKEN'] }, null, 'env'],
    [{ bins: ['jq'] }, null, 'none'],
  ]) {
    const releases = supported.map((version) => release(version, [
      { name: 'notion', requires, primaryEnv, image: imageBins(tools, version, requires) },
    ]));
    const suggestion = suggest(releases);
    const [result] = suggestion.candidates;
    assert.equal(result.skill, 'notion');
    assert.equal(result.via, via);
    assert.equal(result.minVersion, '2026.9.9');
    assert.equal(suggestion.verifyLive, true);
  }
});

test('uses positive safe installed CLI sizes and distinguishes REST fallback and blocked variables', (t) => {
  const newest = release();
  const cli = { package: 'example-cli', unpackedBytes: 1_000_000 };
  const rest = 'Env + Rev4a shared skill via curl + jq';
  const small = 'CLI candidate for the agent image';
  const large = 'Install the CLI on demand';
  for (const [size, expected] of [[-1, rest], [0, rest], [19_999_999, small], [20_000_000, small],
    [20_000_001, large], [295_000_000, large], [NaN, rest]]) {
    const result = suggest([newest], { cli: { ...cli, installedBytes: size } });
    assert.equal(result.candidates[0].pattern, expected);
    t.diagnostic(`${size} bytes → ${result.candidates[0].pattern}`);
  }
  assert.equal(suggest([newest], { cli: { package: 'vercel' }, requestedBins: ['vercel'] }).candidates[0].pattern, 'Env + CLI already in the image');
  assert.equal(suggest([newest], { service: 'supabase', requestedBins: ['supabase'] }).candidates[0].pattern, 'Env + CLI already in the image');
  assert.equal(suggest([newest], { cli }).candidates[0].pattern, rest);
  assert.equal(suggest([newest], { tools: [] }).candidates[0].pattern, 'Delivery needs more evidence');
  newest.env = [{ name: 'GH_TOKEN', listedAsBlocked: true }];
  const result = suggest([newest]);
  assert.equal(result.candidates[0].skill, 'rev4a-notion');
  assert.equal(result.candidates[0].minVersion, '2026.9.9');
  assert.ok(result.notes.some((reason) => /GH_TOKEN.*REV4A_NOTION_.*managed file delivery/.test(reason)));
});

test('routes model and storage contracts for plugin-only scope and preserves other contract labels', () => {
  const newest = release();
  for (const [contract, role, pattern] of [['providers', 'Gateway', 'Gateway page'], ['storageProviders', 'separate feature', 'Separate storage feature']]) {
    newest.plugins = [{ id: 'notion', classification: classifyContracts({ [contract]: ['notion'] }), env: ['NOTION_PLUGIN_TOKEN'] }];
    newest.env = [{ name: 'NOTION_PLUGIN_TOKEN', listedAsBlocked: false }];
    const result = suggest([newest]);
    assert.equal(result.candidates[0].pattern, pattern);
    assert.ok(result.routes[0].includes(role));
    assert.equal(suggest([newest], { requestedBins: ['curl', 'jq'] }).candidates[0].pattern,
      contract === 'providers' ? pattern : 'Env + Rev4a shared skill via curl + jq');
  }
  assert.deepEqual(classifyContracts({ tools: ['search'] }), [{ contract: 'tools', role: 'tools', entries: ['search'] }]);
});

test('ranks bundled skill, documented static-token MCP, CLI and REST and reports exposure by release', (t) => {
  const newest = { ...release(supported[0], [{ name: 'notion', requires: {}, primaryEnv: null, image: { satisfied: true } }]),
    mcpClient: { documented: true }, mcpOAuth: { documented: true }, secretEgress: { documented: true } };
  const older = release(supported[1]);
  const vendorMcp = { urls: ['https://mcp.example.invalid/mcp'], auth: 'both' };
  const options = { vendorMcp, apiHosts: ['api.example.invalid'], cli: { package: 'notion-cli', installedBytes: 30_000_000 } };
  const result = suggest([newest, older], options);
  const patterns = result.candidates.map(({ pattern }) => pattern);
  assert.deepEqual(patterns, ['Enable the bundled skill', 'Vendor MCP server, OAuth sign-in',
    'Install the CLI on demand', 'Env + Rev4a shared skill via curl + jq']);
  assert.deepEqual(result.candidates[1].documentedVersions, [supported[0]]);
  assert.deepEqual(result.secretExposure.map(({ mode }) => mode), ['protected-possible', 'env']);
  assert.equal(suggest([newest], { ...options, apiHosts: [] }).secretExposure[0].mode, 'env');
  for (const fallback of [suggest([older], options), suggest([newest], { ...options, vendorMcp: { ...vendorMcp, auth: 'token' } })]) {
    assert.equal(fallback.candidates.some(({ pattern }) => pattern.startsWith('Vendor MCP')), false);
  }
  const tokenOnly = { ...options, vendorMcp: { ...vendorMcp, auth: 'token' } };
  const withSurface = suggest([{ ...newest, mcpHeaderSecretRef: { documented: true } }], tokenOnly);
  assert.ok(withSurface.candidates.some(({ pattern }) => pattern === 'Vendor MCP server, token from the secret store'));
  assert.ok(suggest([newest], tokenOnly).notes.some((note) => note.startsWith('Static-token MCP')));
  t.diagnostic(`${patterns.join(' → ')}. Exposure: ${result.secretExposure.map(({ mode }) => mode).join(', ')}`);
});

test('detects MCP OAuth sign-in and the MCP header SecretRef surface', () => {
  const transports = { path: 'docs/cli/mcp/transports.md', text: mcpText };
  assert.deepEqual(detectMcpOAuth([transports]), { documented: true, evidence: { path: transports.path, line: 4 } });
  assert.deepEqual(detectMcpOAuth([{ ...transports, text: 'Run `openclaw mcp login docs`.' }]), { documented: false });
  assert.deepEqual(detectMcpOAuth([{ path: 'docs/cli/agent.md', text: mcpText }]), { documented: false });
  const surface = 'docs/reference/secretref-credential-surface.md';
  const listed = '# Surface\n- `models.providers.*.headers.*`\n- `mcp.servers.*.headers.*`\n';
  assert.deepEqual(detectMcpHeaderSecretRef([{ path: surface, text: listed }]), { documented: true, evidence: { path: surface, line: 3 } });
  assert.deepEqual(detectMcpHeaderSecretRef([{ path: surface, text: '- `plugins.entries.acpx.config.mcpServers.*.env.*`\n' }]),
    { documented: false });
  assert.deepEqual(detectMcpHeaderSecretRef([]), { documented: false });
  const unsupported = '## Supported credentials\n- `models.providers.*.headers.*`\n\n## Unsupported credentials\n- `mcp.servers.*.headers.*`\n';
  assert.deepEqual(detectMcpHeaderSecretRef([{ path: surface, text: unsupported }]), { documented: false });
  assert.deepEqual(detectMcpOAuth([{ ...transports, text: 'Neither `openclaw mcp login` nor `"auth": "oauth"` is available.' }]),
    { documented: false });
  const egressPath = 'docs/gateway/secrets/secret-store-and-egress.md';
  assert.deepEqual(detectSecretEgress([{ path: egressPath, text: 'This release has no egress proxy; exec sentinel substitution is unsupported.' }]),
    { documented: false });
  const real = 'By default, `secret` entries are never injected. When the secret egress proxy is enabled, exec receives sentinels.';
  assert.equal(detectSecretEgress([{ path: egressPath, text: real }]).documented, true);
});

test('a release that blocks a binding env name is not a minVersion', () => {
  const skill = { name: 'svc', requires: { env: ['GH_TOKEN'] }, primaryEnv: 'GH_TOKEN', image: { satisfied: true } };
  const blockedOld = { ...release(supported[1], [skill]), env: [{ name: 'GH_TOKEN', listedAsBlocked: true }] };
  const clearNew = { ...release(supported[0], [skill]), env: [{ name: 'GH_TOKEN', listedAsBlocked: false }] };
  const result = suggest([clearNew, blockedOld], {});
  assert.equal(result.candidates[0].minVersion, supported[0]);
});

function fixture(name, { version = supported[0], withPolicy = true, withMarker = true, manifestVersion = version,
  skill = notion, extra = {} } = {}) {
  const packages = path.join(TMP, name);
  const prefix = path.join(packages, `openclaw-${version}`);
  const pkg = path.join(prefix, 'package');
  const write = (file, content) => {
    const dest = path.join(pkg, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  write('package.json', JSON.stringify({ name: 'openclaw', version: manifestVersion }));
  write('skills/notion/SKILL.md', skill);
  write('skills/sample/SKILL.md', '---\nname: sample\ndescription: A different service.\n---\nNotion is mentioned only here.\n');
  write('skills/sample/sample.json', '{"service":"notion"}');
  write('docs/plugins/reference/notion-ai.md', [
    '---', 'title: "Notion AI plugin reference"', 'summary: Notion model access.', '---',
    '- Install route: npm or ClawHub: `@fixture/notion-ai`', '- Providers: `notion-ai`',
  ].join('\n'));
  write('dist/extensions/notion/openclaw.plugin.json', JSON.stringify({
    id: 'notion', description: 'Notion artifact storage.', contracts: { storageProviders: ['archive'] },
  }));
  write('dist/host-env-security-A.mjs', decoy);
  if (withPolicy) write(`dist/${policyFile}`, policy);
  for (const [file, text] of Object.entries(extra)) write(file, text);
  if (withMarker) fs.writeFileSync(`${prefix}.complete`, 'fixture');
  return packages;
}

function checkArgs(packages, work, extra = [], offline = true) {
  return [CHECK, '--service', 'NoTiOn', ...(offline ? ['--offline'] : []),
    '--packages', packages, '--work', work, '--repo', fixtureRepo, ...extra];
}

function check(packages, work, extra = []) {
  return spawnSync(process.execPath, checkArgs(packages, work, extra), { encoding: 'utf8', env: { ...process.env, PATH: '' } });
}

const readReport = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'service-check-notion.json'), 'utf8'));

test('writes reports with per-version capability evidence, capped mentions and summary matches', (t) => {
  const extra = {
    'docs/cli/mcp/transports.md': mcpText,
    'docs/gateway/secrets/execution.md': egressText,
    'docs/guide/example.md': '---\ntitle: Other\nsummary: Notion appears in the summary.\n---\n',
    ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`skills/sample/ref-${i}.md`, 'Notion mention'])),
  };
  const packages = fixture('packages', { extra });
  const work = path.join(TMP, 'results');
  const result = check(packages, work, ['--all-supported', '--env', 'GH_TOKEN', '--cli-npm', 'ntn', '--measure-install',
    '--vendor-mcp', 'https://mcp.example.invalid/mcp,https://mcp.example.invalid/other', '--vendor-mcp-auth', 'both',
    '--api-hosts', 'API.EXAMPLE.INVALID']);
  assert.equal(result.status, 0, result.stderr);
  const facts = readReport(work);
  assert.ok(fs.existsSync(path.join(work, 'service-check-notion.md')));
  assert.deepEqual(facts.releases.map(({ version }) => version), [supported[0]]);
  assert.deepEqual(facts.skipped.map(({ version }) => version), supported.slice(1));
  const [newest] = facts.releases;
  assert.equal(newest.skills[0].primaryEnv, 'NOTION_API_TOKEN');
  assert.equal(newest.incidentalMentions.total, 26);
  assert.equal(newest.incidentalMentions.paths.length, 25);
  assert.deepEqual(newest.plugins.map(({ distribution }) => distribution), ['bundled', 'external (not bundled)']);
  assert.ok(newest.docs.some(({ title }) => title === 'Notion AI plugin reference'));
  assert.ok(newest.docs.some(({ title }) => title === 'Other'));
  assert.deepEqual(newest.env.map(({ name, listedAsBlocked }) => [name, listedAsBlocked]), [['GH_TOKEN', true], ['NOTION_API_TOKEN', false]]);
  assert.equal(facts.vendorMcp.urls.length, 2);
  assert.equal(newest.mcpClient.documented, true);
  assert.equal(newest.secretEgress.documented, true);
  assert.deepEqual(facts.secretExposure[0].apiHosts, ['api.example.invalid']);
  assert.equal(facts.secretExposure[0].mode, 'protected-possible');
  assert.equal(facts.candidates[1].pattern, 'Vendor MCP server, OAuth sign-in');
  assert.equal(newest.mcpOAuth.documented, true);
  assert.equal(newest.mcpHeaderSecretRef.documented, false);
  assert.ok(facts.notes.some((note) => note.startsWith('Static-token MCP')));
  assert.equal(facts.candidates.some(({ pattern }) => pattern === 'Vendor MCP server, token from the secret store'), false);
  assert.deepEqual(facts.rev4a.providerIds.map(({ id }) => id), ['notion']);
  assert.equal(facts.cli.status, 'not checked');
  t.diagnostic(`status=${result.status}, incidental paths=${newest.incidentalMentions.paths.length}/${newest.incidentalMentions.total}, summary-only title=Other`);
});

test('defaults to the newest supported version and requires the completion marker', () => {
  const packages = fixture('incomplete', { withMarker: false });
  const work = path.join(TMP, 'incomplete-results');
  const result = check(packages, work);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /OpenClaw 2026\.12\.3: not in the cache/);
  assert.deepEqual(fs.readdirSync(work), []);
});

test('exits 2 for a missing exec policy without writing either report', () => {
  const packages = fixture('missing-policy', { withPolicy: false });
  const work = path.join(TMP, 'missing-policy-results');
  const result = check(packages, work);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /Exec env policy assignment is missing/);
  assert.deepEqual(fs.readdirSync(work), []);
});

test('rejects malformed matching skill metadata and a malformed policy before publication', (t) => {
  for (const [name, options, expected] of [
    ['malformed-skill', { skill: notion.replace('config: ["mode"]', "env: 'TOKEN'") }, /Expected requires\.env to be an array of names/],
    ['malformed-policy', { extra: { [`dist/${policyFile}`]: policy.replace('`GH_TOKEN`', 'process.env.GH_TOKEN') } }, /Cannot parse the exec env policy/],
  ]) {
    const packages = fixture(name, options);
    const work = path.join(TMP, `${name}-results`);
    const result = check(packages, work);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, expected);
    assert.deepEqual(fs.readdirSync(work), []);
    t.diagnostic(`status=${result.status} ${result.stderr.trim()}`);
  }
});

test('selects the first release with the same binding and available binaries', (t) => {
  for (const [index, version] of supported.entries()) {
    let skill = notion;
    if (index === 2) skill = notion.replace('["ntn", "curl"]', '["missing-cli"]');
    if (index === 3) skill = notion.replace('config: ["mode"]', 'env: ["LEGACY_ONE", "LEGACY_TWO"]').replace('    primaryEnv: "NOTION_API_TOKEN",\n', '');
    fixture('all', { version, skill });
  }
  const work = path.join(TMP, 'all-results');
  const result = check(path.join(TMP, 'all'), work, ['--all-supported']);
  assert.equal(result.status, 0, result.stderr);
  const [candidate] = readReport(work).candidates;
  assert.equal(candidate.minVersion, '2026.10.10');
  assert.equal(candidate.via, 'apiKey');
  t.diagnostic(`status=${result.status} minVersion=${candidate.minVersion} via=${candidate.via}`);
});

test('routes bundled top-level provider IDs and merges their matching references', (t) => {
  const packages = fixture('model-provider', { extra: {
    'dist/extensions/vendor/openclaw.plugin.json': JSON.stringify({ id: 'vendor', providers: ['example-model'], contracts: { usageProviders: ['vendor'] } }),
    'docs/plugins/reference/vendor.md': '- Install route: included in OpenClaw\n- Providers: `example-model`, `vendor`\n',
  } });
  const work = path.join(TMP, 'model-provider-results');
  const result = check(packages, work, ['--service', 'example model', '--bins', 'curl']);
  assert.equal(result.status, 0, result.stderr);
  const facts = JSON.parse(fs.readFileSync(path.join(work, 'service-check-example-model.json'), 'utf8'));
  assert.deepEqual(facts.routes, ['vendor → model provider (Gateway)']);
  assert.deepEqual(facts.releases[0].plugins[0].contracts.providers, ['example-model', 'vendor']);
  assert.equal(facts.releases[0].plugins[0].reference.path, 'docs/plugins/reference/vendor.md');
  assert.deepEqual(facts.candidates.map(({ pattern }) => pattern), ['Gateway page']);
  t.diagnostic(`status=${result.status} ${facts.candidates[0].pattern}, ${facts.routes.join(', ')}`);
});

test('exits 2 if the cache directory contains a different OpenClaw version', () => {
  const packages = fixture('wrong-version', { manifestVersion: supported[1] });
  const work = path.join(TMP, 'wrong-version-results');
  const result = check(packages, work);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /Cached package manifest does not match/);
  assert.deepEqual(fs.readdirSync(work), []);
});

test('refuses work paths inside Git, including symlinks into a Git tree', () => {
  const packages = fixture('forbidden');
  const git = path.join(TMP, 'repo');
  fs.mkdirSync(path.join(git, '.git'), { recursive: true });
  const link = path.join(TMP, 'link-to-repo');
  fs.symlinkSync(git, link);
  for (const root of [git, link]) {
    const work = path.join(root, 'reports');
    const result = check(packages, work);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /inside the git tree/);
    assert.equal(fs.existsSync(work), false);
  }
});

test('preserves a matching report pair during an interleaved run and a failed JSON write', (t) => {
  const packages = fixture('report-pair');
  const work = path.join(TMP, 'report-pair-results');
  fs.mkdirSync(work);
  const markdown = path.join(work, 'service-check-notion.md');
  const json = path.join(work, 'service-check-notion.json');
  fs.writeFileSync(markdown, 'LEGACY_TOKEN');
  fs.writeFileSync(json, JSON.stringify({ requestedEnv: ['LEGACY_TOKEN'] }));

  const preload = path.join(TMP, 'inject-report-write.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, contents, ...options) => {
      if (process.env.FIXTURE_REPORT === 'fail' && file.endsWith('service-check-notion.json')) {
        throw Object.assign(new Error('ENOSPC simulated on JSON write'), { code: 'ENOSPC' });
      }
      const result = write(file, contents, ...options);
      if (process.env.FIXTURE_REPORT === 'overlap' && file.endsWith('service-check-notion.md')) {
        const args = process.argv.slice(1).map((arg) => arg === 'OUTER_TOKEN' ? 'OTHER_TOKEN' : arg);
        const other = spawnSync(process.execPath, args, { encoding: 'utf8' });
        console.log('Overlapping status=' + other.status + ' ' + other.stderr.trim());
      }
      return result;
    };
  `);
  const injected = (mode, envName) => spawnSync(process.execPath, ['--require', preload, ...checkArgs(packages, work, ['--env', envName])], {
    encoding: 'utf8', env: { ...process.env, FIXTURE_REPORT: mode },
  });
  const pair = (token) => {
    assert.ok(fs.readFileSync(markdown, 'utf8').includes(token));
    assert.deepEqual(readReport(work).requestedEnv, [token]);
  };

  const overlap = injected('overlap', 'OUTER_TOKEN');
  assert.equal(overlap.status, 0, overlap.stdout + overlap.stderr);
  assert.match(overlap.stdout, /Overlapping status=1 .*Another writer holds the report lock/);
  pair('OUTER_TOKEN');
  const failed = injected('fail', 'FAILED_TOKEN');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /ENOSPC simulated on JSON write/);
  pair('OUTER_TOKEN');
  assert.equal(check(packages, work, ['--env', 'OTHER_TOKEN']).status, 0);
  pair('OTHER_TOKEN');
  assert.equal(fs.readdirSync(work).filter((name) => name.includes('.run-')).length, 1);
  t.diagnostic('overlap: outer exit 0, competing writer exit 1, Markdown and JSON both OUTER_TOKEN');
  t.diagnostic('ENOSPC simulated on JSON write: exit 1, both OUTER_TOKEN. Retry: exit 0, both OTHER_TOKEN');
});

test('measures a mocked scoped CLI and rejects overflowing du output', (t) => {
  const packages = fixture('cli-measure');
  const preload = path.join(TMP, 'mock-cli-measure.cjs');
  fs.writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const cp = require('node:child_process');
    cp.execFileSync = (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'view') {
        assert.deepEqual(args, ['view', '@scope/tool', 'version', 'dist.unpackedSize', 'dependencies', '--json']);
        return JSON.stringify({version: '1.2.3', 'dist.unpackedSize': 123, dependencies: { example: '1.0.0' }});
      }
      if (cmd === 'npm' && args[0] === 'install') {
        assert.deepEqual(args.slice(3), ['--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '@scope/tool@1.2.3']);
        return '';
      }
      assert.equal(cmd, 'du');
      assert.equal(args[0], '-sk');
      return process.env.FIXTURE_KIB + '\\t' + args[1] + '\\n';
    };
    require('node:module').syncBuiltinESMExports();
  `);
  for (const [kib, expectedBytes, pattern] of [
    ['19531', 19_999_744, 'CLI candidate for the agent image'],
    ['19532', 20_000_768, 'Install the CLI on demand'],
    ['9'.repeat(340), null, null],
  ]) {
    const work = path.join(TMP, `cli-measure-${kib.length > 10 ? 'overflow' : kib}`);
    const args = checkArgs(packages, work, ['--cli-npm', '@scope/tool', '--measure-install'], false);
    const result = spawnSync(process.execPath, ['--require', preload, ...args], {
      encoding: 'utf8', env: { ...process.env, PATH: '', FIXTURE_KIB: kib },
    });
    if (expectedBytes === null) {
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /du -sk did not return a positive, safe install size/);
      assert.deepEqual(fs.readdirSync(work), []);
      t.diagnostic(`340-digit du count: exit=${result.status} ${result.stderr.trim()}`);
      continue;
    }
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const facts = readReport(work);
    assert.equal(facts.cli.installedBytes, expectedBytes);
    assert.equal(facts.candidates[1].pattern, pattern);
    t.diagnostic(`${kib} KiB → ${facts.cli.installedBytes} bytes → ${facts.candidates[1].pattern}`);
  }
});

test('a mocked package download publishes the shared cache layout for offline reuse', (t) => {
  const source = fixture('download-source');
  const packages = path.join(TMP, 'download-cache');
  const work = path.join(TMP, 'download-results');
  const preload = path.join(TMP, 'mock-package-download.cjs');
  fs.writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const cp = require('node:child_process');
    cp.execFileSync = (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'view') {
        assert.deepEqual(args, ['view', 'openclaw@2026.12.3', 'version', '--json']);
        return '"2026.12.3"';
      }
      if (cmd === 'npm' && args[0] === 'pack') {
        assert.deepEqual(args.slice(1, 4), ['openclaw@2026.12.3', '--ignore-scripts', '--pack-destination']);
        fs.writeFileSync(path.join(args[4], 'openclaw-2026.12.3.tgz'), 'fixture tarball');
        return 'openclaw-2026.12.3.tgz';
      }
      assert.equal(cmd, 'tar');
      assert.equal(args[0], 'xzf');
      assert.equal(args[2], '-C');
      assert.equal(fs.readFileSync(args[1], 'utf8'), 'fixture tarball');
      fs.cpSync(process.env.FIXTURE_PACKAGE, path.join(args[3], 'package'), { recursive: true });
      return '';
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const args = checkArgs(packages, work, [], false);
  const online = spawnSync(process.execPath, ['--require', preload, ...args], { encoding: 'utf8', env: {
    ...process.env, PATH: '', FIXTURE_PACKAGE: path.join(source, 'openclaw-2026.12.3/package'),
  } });
  assert.equal(online.status, 0, online.stdout + online.stderr);
  assert.deepEqual(fs.readdirSync(packages).sort(), ['openclaw-2026.12.3', 'openclaw-2026.12.3.complete']);
  assert.ok(fs.existsSync(path.join(packages, 'openclaw-2026.12.3/package/package.json')));
  const offline = check(packages, work);
  assert.equal(offline.status, 0, offline.stdout + offline.stderr);
  t.diagnostic('mocked npm/tar: exit 0, openclaw-2026.12.3.complete and openclaw-2026.12.3/package. Offline reuse: exit 0');
});
