#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertOutsideGit, baseDir, compareVersions, main, repoRoot, run, Untrustworthy, UsageError,
  versionParts, workDir,
} from '../../rev4a-openclaw-upgrade/scripts/lib.mjs';
import {
  classifyContracts, detectMcpClient, detectMcpHeaderSecretRef, detectMcpOAuth, detectSecretEgress, docHeading, envVerdicts, extractEnvPolicy, frontmatter,
  imageBins, lineAt, parseDockerTools, parsePluginReference, parseSkill, serviceMatcher, skillIdentity, slug,
  suggestPattern, validInstalledBytes, JQ_MIN_VERSION,
} from './service-lib.mjs';
import { publishReport, renderReport } from './service-report.mjs';

const USAGE = `Usage: node service-check.mjs --service <name> [--openclaw <version> | --all-supported]
  [--env A,B] [--bins a,b] [--cli-npm <pkg[@ver]>] [--measure-install]
  [--vendor-mcp <url[,url]>] [--vendor-mcp-auth token|oauth|both] [--api-hosts host1,host2]
  [--offline] [--packages <dir>] [--work <dir>] [--repo <dir>]`;
const SPEC = {
  service: 'string', openclaw: 'string', 'all-supported': 'boolean', env: 'string', bins: 'string',
  'cli-npm': 'string', 'measure-install': 'boolean', offline: 'boolean', packages: 'string',
  'vendor-mcp': 'string', 'vendor-mcp-auth': 'string', 'api-hosts': 'string',
  work: 'string', repo: 'string',
};
const MENTION_LIMIT = 25;
const DOCKERFILE = 'agent-templates/base-image/Dockerfile';
const PROVIDERS = 'lib/credentials/providers.ts';
const VERSIONS = 'lib/agent-versions.json';
const SKILLS = 'rev4a-skills';
const NPM_SPEC = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[a-z0-9][\w.+-]*)?$/i;

function csv(value, pattern, flag) {
  const items = value?.split(',').map((item) => item.trim()) ?? [];
  if (items.some((item) => !pattern.test(item))) throw new UsageError(`--${flag} needs a comma-separated list of names`);
  return [...new Set(items)];
}

function vendorOptions(args) {
  const auth = args['vendor-mcp-auth'] ?? null;
  if (auth && (!args['vendor-mcp'] || !['token', 'oauth', 'both'].includes(auth))) {
    throw new UsageError('--vendor-mcp-auth needs token, oauth or both and a --vendor-mcp URL');
  }
  const urls = [...new Set(args['vendor-mcp']?.split(',').map((item) => item.trim()) ?? [])];
  for (const value of urls) {
    let url;
    try { url = new URL(value); } catch { throw new UsageError('--vendor-mcp needs a comma-separated list of HTTPS URLs'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new UsageError('--vendor-mcp needs HTTPS URLs without embedded credentials, query or fragment');
    }
  }
  const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  const apiHosts = csv(args['api-hosts']?.toLowerCase(), hostname, 'api-hosts');
  return { vendorMcp: { urls, auth }, apiHosts };
}

function checkedPath(file) {
  assertOutsideGit(file);
  const parent = path.dirname(file);
  const canonical = fs.existsSync(file) ? fs.realpathSync(file) : path.join(
    fs.existsSync(parent) ? fs.realpathSync(parent) : checkedPath(parent), path.basename(file),
  );
  assertOutsideGit(canonical);
  return canonical;
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function* files(dir, match) {
  for (const entry of entries(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(file, match);
    else if (entry.isFile() && match(entry.name)) yield file;
  }
}

function regularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function fetchPackage(version, packages, offline) {
  const dir = path.join(packages, `openclaw-${version}`);
  const marker = `${dir}.complete`;
  const pkg = path.join(dir, 'package');
  if (regularFile(marker) && regularFile(path.join(pkg, 'package.json'))) return { dir: pkg };
  if (offline) return { reason: `not in the cache (needs ${path.basename(marker)} and package/package.json)` };

  checkedPath(packages);
  const spec = `openclaw@${version}`;
  const view = run('npm', ['view', spec, 'version', '--json'], { timeoutMs: 60_000 });
  if (view.missing) throw new UsageError('npm is needed to download packages. Use --offline with a filled cache.');
  if (view.rc !== 0) {
    if (/\bE404\b|404 Not Found/i.test(view.out)) return { reason: 'not published' };
    throw new UsageError(`npm view ${spec} failed (status ${view.rc})`);
  }
  if (!view.stdout.trim()) return { reason: 'not published' };

  fs.mkdirSync(packages, { recursive: true });
  const temp = fs.mkdtempSync(path.join(packages, '.credential-service-'));
  try {
    console.error(`Downloading ${spec} …`);
    const pack = run('npm', ['pack', spec, '--ignore-scripts', '--pack-destination', temp, '--silent'], { timeoutMs: 1_800_000 });
    if (pack.rc !== 0) throw new UsageError(`npm pack ${spec} failed (status ${pack.rc})`);
    const archive = path.join(temp, `openclaw-${version}.tgz`);
    const extract = run('tar', ['xzf', archive, '-C', temp], { timeoutMs: 600_000 });
    if (extract.rc !== 0) throw new UsageError(`Extracting ${spec} failed (status ${extract.rc})`);
    const extracted = path.join(temp, 'package');
    if (!regularFile(path.join(extracted, 'package.json'))) throw new Untrustworthy(`${spec} has no package manifest`);
    if (regularFile(marker) && regularFile(path.join(pkg, 'package.json'))) return { dir: pkg };
    assertOutsideGit(dir);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.renameSync(dir, `${dir}.incomplete-${Date.now()}-${path.basename(temp)}`);
    }
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) fs.unlinkSync(marker);
    fs.mkdirSync(dir);
    fs.renameSync(extracted, pkg);
    fs.writeFileSync(marker, new Date().toISOString(), { flag: 'wx' });
    return { dir: pkg };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function cliSize(spec, offline, measure) {
  if (!spec || offline) return { package: spec ?? null, status: 'not checked', reason: offline ? 'offline' : 'no npm package supplied' };
  const view = run('npm', ['view', spec, 'version', 'dist.unpackedSize', 'dependencies', '--json'], { timeoutMs: 60_000 });
  if (view.rc !== 0) throw new UsageError(`npm view ${spec} failed (status ${view.rc})`);
  let metadata;
  try { metadata = JSON.parse(view.stdout); } catch { throw new Untrustworthy(`Invalid npm metadata for ${spec}`); }
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(metadata?.version ?? '')) {
    throw new Untrustworthy(`npm did not return a single version for ${spec}`);
  }
  const unpackedBytes = metadata['dist.unpackedSize'] ?? metadata.dist?.unpackedSize;
  const facts = {
    package: spec,
    status: 'registry metadata',
    version: metadata.version,
    unpackedBytes: validInstalledBytes(unpackedBytes) ? unpackedBytes : null,
    dependencies: metadata.dependencies ?? {},
  };
  if (!measure) return facts;

  const temp = fs.mkdtempSync(path.join(checkedPath(os.tmpdir()), 'rev4a-credential-cli-'));
  try {
    const pinned = spec.replace(/(.+)@[^@]+$/, '$1') + '@' + facts.version;
    const install = run('npm', ['install', '--prefix', temp, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', pinned], { timeoutMs: 600_000 });
    if (install.rc !== 0) throw new UsageError(`npm install ${pinned} failed (status ${install.rc})`);
    const du = run('du', ['-sk', path.join(temp, 'node_modules')]);
    const kib = /^(\d+)\s/.exec(du.stdout)?.[1];
    if (du.rc !== 0) throw new UsageError('Could not measure the node_modules directory with du -sk');
    const installedBytes = Number(kib) * 1024;
    if (!validInstalledBytes(installedBytes)) throw new Untrustworthy('du -sk did not return a positive, safe install size');
    return { ...facts, status: 'measured install', installedBytes, platform: `${process.platform}/${process.arch}` };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function scanSkills(pkg, matches, tools, version) {
  const skills = [];
  const about = new Set();
  const root = path.join(pkg, 'skills');
  for (const entry of entries(root).filter((entry) => entry.isDirectory())) {
    const file = path.join(root, entry.name, 'SKILL.md');
    if (!regularFile(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    // Read metadata only for relevant skills. The name and description are the match criteria.
    const fields = frontmatter(text);
    const { name, description } = skillIdentity(fields);
    if (!matches(name) && !matches(description)) continue;
    try {
      const skill = parseSkill(text, fields);
      skills.push({ ...skill, path: relative(pkg, file), image: imageBins(tools, version, skill.requires) });
      about.add(entry.name);
    } catch (error) {
      throw new Untrustworthy(`Cannot read skill metadata in ${relative(pkg, file)}: ${error.message}`);
    }
  }
  const mentions = [];
  let total = 0;
  for (const file of files(root, () => true)) {
    if (about.has(path.relative(root, file).split(path.sep)[0])) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('\0') || !matches(text)) continue;
    if (mentions.length < MENTION_LIMIT) mentions.push(relative(pkg, file));
    total++;
  }
  return { skills, incidentalMentions: { paths: mentions, total, limit: MENTION_LIMIT } };
}

function envNamesInDocs(text) {
  const names = new Map();
  for (const match of text.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g)) {
    if (!names.has(match[1])) names.set(match[1], { name: match[1], line: lineAt(text, match.index) });
  }
  return [...names.values()];
}

function scanDocs(pkg, matches) {
  const docs = [];
  const references = [];
  const pluginDocs = new Map();
  const capabilityDocs = [];
  for (const file of files(path.join(pkg, 'docs'), (name) => /\.(?:md|mdx)$/i.test(name))) {
    const text = fs.readFileSync(file, 'utf8');
    const heading = docHeading(text);
    const name = relative(pkg, file);
    if (name === 'docs/cli/mcp/transports.md' || /\/[^/]*mcp[^/]*\.md$/i.test(name)
      || /^docs\/gateway\/secrets\/[^/]+\.md$/i.test(name) || name === 'docs/reference/secretref-credential-surface.md') {
      capabilityDocs.push({ path: name, text });
    }
    if (/^docs\/(?:plugins|providers)\/[^/]+\.mdx?$/.test(name)) {
      const id = path.basename(name).replace(/\.mdx?$/, '');
      const names = envNamesInDocs(text);
      if (names.length) pluginDocs.set(id, [...(pluginDocs.get(id) ?? []), { path: name, names }]);
    }
    if (matches(heading.title) || matches(heading.summary)) docs.push({ path: name, ...heading });
    if (!/^docs\/plugins\/reference\/[^/]+\.md$/.test(name)) continue;
    const ref = parsePluginReference(text);
    if (ref) references.push({ id: path.basename(name, '.md'), path: name, ...heading, ...ref });
  }
  return { docs, references, pluginDocs, mcpClient: detectMcpClient(capabilityDocs),
    mcpOAuth: detectMcpOAuth(capabilityDocs), mcpHeaderSecretRef: detectMcpHeaderSecretRef(capabilityDocs),
    secretEgress: detectSecretEgress(capabilityDocs) };
}

function scanPlugins(pkg, matches, references, pluginDocs) {
  const root = path.join(pkg, 'dist', 'extensions');
  const plugins = [];
  const refs = new Map(references.map((ref) => [ref.id, ref]));
  for (const entry of entries(root).filter((entry) => entry.isDirectory())) {
    const file = path.join(root, entry.name, 'openclaw.plugin.json');
    if (!regularFile(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    let plugin;
    try { plugin = JSON.parse(text); } catch { throw new Untrustworthy(`Invalid plugin manifest at ${relative(pkg, file)}`); }
    const ref = refs.get(plugin.id);
    refs.delete(plugin.id);
    const contracts = { ...ref?.contracts, ...plugin.contracts };
    const providers = [...new Set([
      ...(Array.isArray(contracts.providers) ? contracts.providers : []),
      ...(Array.isArray(plugin.providers) ? plugin.providers : []),
      ...(ref?.contracts.providers ?? []),
    ])];
    if (providers.length) contracts.providers = providers;
    if (![plugin.id, plugin.name, plugin.description, ref?.title, ref?.summary, ...Object.values(contracts).flat()].some(matches)) continue;
    const offset = text.indexOf('"id"');
    plugins.push({
      id: plugin.id, name: plugin.name ?? plugin.id, description: plugin.description ?? '',
      path: relative(pkg, file), line: offset < 0 ? 1 : lineAt(text, offset), distribution: 'bundled', contracts,
      ...(ref ? { route: ref.route, reference: { path: ref.path, line: ref.line } } : {}),
    });
  }
  for (const ref of refs.values()) {
    if (![ref.id, ref.title, ref.summary, ...Object.values(ref.contracts).flat()].some(matches)) continue;
    plugins.push({
      id: ref.id, name: ref.title || ref.id, description: ref.summary, path: ref.path, line: ref.line,
      distribution: ref.distribution, route: ref.route, contracts: ref.contracts,
    });
  }
  return plugins.map((plugin) => {
    const envDocs = pluginDocs.get(plugin.id) ?? [];
    return {
      ...plugin, envDocs, env: [...new Set(envDocs.flatMap(({ names }) => names.map(({ name }) => name)))].sort(),
      classification: classifyContracts(plugin.contracts),
    };
  });
}

function scanRelease({ pkg, version, matches, requestedEnv, requestedBins, tools }) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')); }
  catch { throw new Untrustworthy(`Invalid npm package manifest for OpenClaw ${version}`); }
  if (manifest?.name !== 'openclaw' || manifest.version !== version) {
    throw new Untrustworthy(`Cached package manifest does not match openclaw@${version}`);
  }
  const dist = path.join(pkg, 'dist');
  const policy = extractEnvPolicy([...entries(dist)]
    .filter((entry) => entry.isFile() && /^host-env-security-.*\.mjs$/.test(entry.name))
    .map(({ name }) => ({ path: `dist/${name}`, text: fs.readFileSync(path.join(dist, name), 'utf8') })));
  const { docs, references, pluginDocs, mcpClient, mcpOAuth, mcpHeaderSecretRef, secretEgress } = scanDocs(pkg, matches);
  const skillFacts = scanSkills(pkg, matches, tools, version);
  const skillEnv = skillFacts.skills.flatMap(({ requires, primaryEnv }) => [...(requires.env ?? []), primaryEnv]).filter(Boolean);
  return {
    version, package: pkg, ...skillFacts, plugins: scanPlugins(pkg, matches, references, pluginDocs), docs,
    policy, env: envVerdicts(policy.lists, [...new Set([...requestedEnv, ...skillEnv])]), mcpClient, mcpOAuth, mcpHeaderSecretRef, secretEgress,
    image: imageBins(tools, version, { bins: requestedBins }),
  };
}

function scanProviderIds(repo, service) {
  const file = path.join(repo, PROVIDERS);
  const source = fs.readFileSync(file, 'utf8');
  const imports = new Map();
  for (const [, bindings, , specifier] of source.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*(['"])(\.[^'"]+)\2/g)) {
    const modulePath = path.resolve(path.dirname(file), specifier);
    if (!modulePath.startsWith(repo + path.sep)) continue;
    const moduleFile = [modulePath, modulePath + '.ts', modulePath + '.js'].find(regularFile);
    if (!moduleFile) continue;
    for (const binding of bindings.split(',')) {
      const [name, alias = name] = binding.trim().split(/\s+as\s+/);
      imports.set(alias, { name, file: moduleFile });
    }
  }
  const providers = [];
  const undetermined = [];
  // An `id:` property at the start of a line or after `{` or `,`, ending at `,`, `}`, a comment or the line end.
  // TypeScript declarations end with `;` (`id: string;`) and type keywords are never provider ids, so both are skipped.
  const TYPE_KEYWORDS = new Set(['string', 'number', 'boolean', 'unknown', 'any', 'never']);
  for (const match of source.matchAll(/(?:^|[{,])[ \t]*id:[ \t]*('[\w-]+'|"[\w-]+"|[A-Za-z_$][\w$]*)[ \t]*(?=,|\}|\/\/|\r?$)/gm)) {
    const expression = match[1];
    if (TYPE_KEYWORDS.has(expression)) continue;
    const line = lineAt(source, match.index + match[0].indexOf('id:'));
    let id = expression.match(/^(['"])([\w-]+)\1$/)?.[2];
    if (!id && /^[A-Za-z_$][\w$]*$/.test(expression)) {
      const binding = imports.get(expression);
      const declaration = binding ? fs.readFileSync(binding.file, 'utf8') : source;
      const constant = [...declaration.matchAll(/^\s*(?:export\s+)?const\s+([\w$]+)\s*=\s*(['"])([\w-]+)\2(?:\s+as const)?[ \t]*;?[ \t]*(?:\/\/[^\r\n]*)?$/gm)]
        .find(([, name]) => name === (binding?.name ?? expression));
      id = constant?.[3];
    }
    if (!id) undetermined.push({ line });
    else if (slug(id) === service) providers.push({ id, line });
  }
  return { providerIds: providers, undeterminedProviderIds: undetermined };
}

await main(USAGE, SPEC, (args) => {
  // main validates the declared flags through the shared parseArgs helper.
  if (args._.length) throw new UsageError('Unexpected positional arguments. Use --help for options.');
  if (!args.service || !/^[a-z0-9]+(?:[ -]+[a-z0-9]+)*$/i.test(args.service.trim())) {
    throw new UsageError('--service needs a name containing letters or digits, with spaces or hyphens between words');
  }
  if (args.openclaw && args['all-supported']) throw new UsageError('Use --openclaw or --all-supported');
  const selected = args.openclaw?.trim().replace(/^v/, '');
  if (args.openclaw && !versionParts(selected)) throw new UsageError('--openclaw needs a YYYY.M.D or YYYY.M.D-N version');
  const npmSpec = args['cli-npm'];
  if (npmSpec && !NPM_SPEC.test(npmSpec)) throw new UsageError('--cli-npm needs an npm package name with an optional version or tag');
  if (args['measure-install'] && !npmSpec) throw new UsageError('--measure-install needs --cli-npm');
  const service = slug(args.service);
  const matches = serviceMatcher(service);
  const requestedEnv = csv(args.env, /^[A-Za-z_][A-Za-z0-9_]*$/, 'env');
  const requestedBins = csv(args.bins, /^[A-Za-z0-9][\w.+-]*$/, 'bins');
  const { vendorMcp, apiHosts } = vendorOptions(args);
  const repo = repoRoot(args.repo);
  const supported = JSON.parse(fs.readFileSync(path.join(repo, VERSIONS), 'utf8')).supported?.map(({ version }) => version);
  if (!supported?.length || supported.some((version) => !versionParts(version))) {
    throw new UsageError(`${VERSIONS} has no valid supported version list`);
  }
  supported.sort((a, b) => compareVersions(b, a));
  const requested = args['all-supported'] ? supported : [selected ?? supported[0]];
  const work = workDir({ work: checkedPath(path.resolve(args.work ?? baseDir('run'))) });
  const report = path.join(work, `service-check-${service}`);
  const packages = path.resolve(args.packages ?? baseDir('releases'));
  const tools = parseDockerTools(fs.readFileSync(path.join(repo, DOCKERFILE), 'utf8'));
  const providerFacts = scanProviderIds(repo, service);
  const sharedSkills = entries(path.join(repo, SKILLS))
    .filter((entry) => entry.isDirectory() && regularFile(path.join(repo, SKILLS, entry.name, 'SKILL.md')))
    .map(({ name }) => `${SKILLS}/${name}/SKILL.md`);
  const releases = [];
  const skipped = [];
  for (const version of requested) {
    const { dir: pkg, reason } = fetchPackage(version, packages, !!args.offline);
    if (pkg) releases.push(scanRelease({ pkg, version, matches, requestedEnv, requestedBins, tools }));
    else skipped.push({ version, reason });
  }
  if (!releases.length) throw new UsageError(skipped.map(({ version, reason }) => `OpenClaw ${version}: ${reason}`).join('\n'));

  const cli = cliSize(npmSpec, !!args.offline, args['measure-install']);
  const suggestion = suggestPattern({ service, releases, supported, tools, cli, requestedBins, vendorMcp, apiHosts });
  const facts = {
    service, offline: !!args.offline, repo, supported, requested, requestedEnv, requestedBins, releases, skipped,
    image: { path: DOCKERFILE, tools, jqMinVersion: JQ_MIN_VERSION },
    cli, rev4a: { providerSource: PROVIDERS, ...providerFacts, sharedSkills }, vendorMcp, apiHosts,
    ...suggestion,
  };
  publishReport(report, renderReport(facts), facts);
});
