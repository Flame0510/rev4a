import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideGit, UsageError, writeReport } from '../../rev4a-openclaw-upgrade/scripts/lib.mjs';

export function publishReport(report, markdown, facts) {
  const work = path.dirname(report);
  const base = path.basename(report);
  const pointer = `.${base}.current`;
  const current = path.join(work, pointer);
  const prefix = `.${base}.run-`;
  const lock = path.join(work, `.${base}.lock`);
  const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
  assertOutsideGit(work);
  try { fs.mkdirSync(lock); } catch (error) {
    if (error.code === 'EEXIST') throw new UsageError(`Another writer holds the report lock ${lock}. Retry after it completes; if no other run is active, an interrupted run left it: remove that empty directory and retry.`);
    throw error;
  }
  let staged;
  let previous;
  const created = [];
  const switchTo = (directory) => {
    const next = path.join(lock, 'next');
    fs.symlinkSync(path.basename(directory), next);
    fs.renameSync(next, current);
  };
  try {
    if (stat(current)) {
      const target = fs.readlinkSync(current);
      previous = path.join(work, target);
      if (target !== path.basename(target) || !target.startsWith(prefix) || !stat(previous)?.isDirectory()) {
        throw new UsageError(`Invalid report snapshot pointer ${current}`);
      }
    }
    const outputs = ['md', 'json'].map((extension) => {
      const name = `${base}.${extension}`;
      const file = path.join(work, name);
      const alias = `${pointer}/${name}`;
      const existing = stat(file);
      if (existing?.isSymbolicLink() && fs.readlinkSync(file) === alias) return { name, file, alias, linked: true };
      if (existing && (!existing.isFile() || existing.nlink > 1)) {
        throw new UsageError(`Report path is not a standalone file or report alias: ${file}`);
      }
      return { name, file, alias, legacy: !!existing };
    });

    // Both writes must succeed before any published path is changed.
    staged = fs.mkdtempSync(path.join(work, prefix));
    writeReport(path.join(staged, `${base}.md`), markdown, facts);

    if (!previous && outputs.some(({ legacy }) => legacy)) {
      const legacy = fs.mkdtempSync(path.join(work, prefix));
      try {
        for (const output of outputs.filter((item) => item.legacy)) {
          fs.copyFileSync(output.file, path.join(legacy, output.name));
        }
        switchTo(legacy);
        previous = legacy;
      } finally {
        if (previous !== legacy) fs.rmSync(legacy, { recursive: true, force: true });
      }
    }
    for (const output of outputs.filter((item) => !item.linked)) {
      const alias = path.join(lock, output.name);
      fs.symlinkSync(output.alias, alias);
      fs.renameSync(alias, output.file);
      if (!output.legacy) created.push(output.file);
    }
    // The stable Markdown and JSON aliases now resolve through one atomic rename.
    switchTo(staged);
    staged = undefined;
    if (previous) {
      try { fs.rmSync(previous, { recursive: true, force: true }); }
      catch (error) { console.error(`Could not clean up the previous report snapshot: ${error.message}`); }
    }
    console.log(`Published ${report}.md and ${report}.json`);
  } finally {
    if (staged) {
      for (const file of created) fs.unlinkSync(file);
      fs.rmSync(staged, { recursive: true, force: true });
    }
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

const code = (value) => {
  const text = String(value).replace(/[\r\n]+/g, ' ');
  const fence = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
  return fence.length > 1 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
};
const listed = (items) => items.map(code).join(', ') || 'none';
const evidence = ({ path, line }) => code(`${path}:${line}`);
const bins = (items) => items.map(({ name, present }) => `${code(name)} ${present ? 'present' : 'absent'}`).join(', ') || 'none';
const mb = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;
const envStatus = (item) => item.listedAsBlocked ? 'listed as blocked' : 'no blocking list match';
const docStatus = (item) => item.documented ? `documented at ${evidence(item.evidence)}` : 'not documented in this version';
const exposure = (item) => item.mode === 'protected-possible'
  ? `protected mode possible for ${listed(item.apiHosts)} (Rev4a has yet to implement it, owner decision)`
  : 'the agent can read the token with env delivery';

function pluginDescription(plugin) {
  const roles = plugin.classification.map(({ role, entries }) => entries.length ? `${role} (${listed(entries)})` : role);
  return `${code(plugin.id)} — ${[plugin.distribution, ...roles].join(', ')}`;
}

function versionSection(release, service) {
  const { version, package: directory, skills, incidentalMentions, plugins, docs, policy, env, image } = release;
  const lines = [`## OpenClaw ${version}`, '', `Package ${code(directory)}`, '', '### Bundled skills about the service', ''];
  for (const skill of skills) {
    lines.push(
      `- ${code(skill.name)} — ${code(skill.description)}. ${evidence(skill)}`,
      `  - Homepage ${skill.homepage ? code(skill.homepage) : 'none'}`,
      `  - Requirements ${code(JSON.stringify(skill.requires))}`,
      `  - Primary env ${skill.primaryEnv ? code(skill.primaryEnv) : 'none'}`,
      `  - Install options ${code(JSON.stringify(skill.install))}`,
      `  - Image bins ${bins(skill.image.bins)}. Image anyBins ${bins(skill.image.anyBins)}.`,
    );
  }
  if (!skills.length) lines.push(`No bundled skill about ${service}.`);
  lines.push('', '### Incidental skill mentions', '', `${incidentalMentions.total} matching paths, capped at ${incidentalMentions.limit}.`);
  if (incidentalMentions.paths.length) lines.push('', ...incidentalMentions.paths.map((file) => `- ${code(file)}`));

  lines.push('', '### Plugins', '');
  if (!plugins.length) lines.push('No matching plugin manifests or references.');
  for (const plugin of plugins) {
    lines.push(`- ${pluginDescription(plugin)}. ${evidence(plugin)}`);
    if (plugin.description) lines.push(`  - ${code(plugin.description)}`);
    if (plugin.route) lines.push(`  - Install route ${code(plugin.route)}${plugin.reference ? ` (${evidence(plugin.reference)})` : ''}`);
    for (const doc of plugin.envDocs) {
      const names = doc.names.map(({ name, line }) => `${code(name)} (${evidence({ path: doc.path, line })})`);
      lines.push(`  - Documented env names ${names.join(', ')}`);
    }
  }
  lines.push('', '### Docs matching by title or summary', '');
  if (!docs.length) lines.push('No matching docs.');
  for (const doc of docs) lines.push(`- ${code(doc.title || '(untitled)')} — ${evidence(doc)}`);

  lines.push('', '### Exec env policy', '', `Source ${evidence(policy)}`, '');
  for (const item of env) {
    const matches = item.matches.map(({ list, entry, match }) => `${code(list)} ${code(entry)} (${match})`);
    lines.push(`- ${code(item.name)} — ${envStatus(item)}${matches.length ? ` (${matches.join(', ')})` : ''}`);
  }
  if (!env.length) lines.push('No requested or skill-declared environment names.');
  lines.push('', 'These verdicts cover the extracted lists. Exec also applies runtime guards, such as the default PATH override guard and Cargo override patterns in 2026.12.3. Verify effective delivery live.',
    '', 'Policy lists for inherited and overridden environment variables', '');
  for (const [name, entries] of Object.entries(policy.lists)) lines.push(`- ${code(name)} — ${listed(entries)}`);
  lines.push('', '### Documented OpenClaw capabilities', '',
    `- MCP client remote headers and variable substitution — ${docStatus(release.mcpClient)}.`,
    `- MCP OAuth sign-in (openclaw mcp login) — ${docStatus(release.mcpOAuth ?? {})}.`,
    `- SecretRef in MCP headers (mcp.servers.*.headers) — ${docStatus(release.mcpHeaderSecretRef ?? {})}.`,
    `- Secret egress proxy — ${docStatus(release.secretEgress)}.`,
    '', '### Requested image binaries', '', bins(image.bins) + '.');
  return lines;
}

export function renderReport(facts) {
  const { service, releases, skipped, supported, image, cli, rev4a, vendorMcp, candidates, routes, notes, secretExposure } = facts;
  const [target] = releases;
  const lines = [
    `# Credential service check — ${service}`, '',
    '## Summary', '',
    `- OpenClaw checked ${listed(releases.map(({ version }) => version))}.`,
    target.skills.length
      ? `- Bundled skills about ${service} on ${target.version} — ${listed(target.skills.map(({ name }) => name))}.`
      : `- No bundled skill about ${service} on ${target.version}.`,
    ...target.plugins.map((plugin) => `- ${pluginDescription(plugin)}.`),
    ...target.env.map((item) => `- ${code(item.name)} — ${envStatus(item)}.`),
    ...(target.image.bins.length ? [`- Image tools — ${bins(target.image.bins)}.`] : []),
    ...(cli.status === 'not checked' ? [`- CLI size not checked (${cli.reason}).`] : []),
    `- MCP client header substitution — ${docStatus(target.mcpClient)}.`,
    `- MCP OAuth sign-in — ${docStatus(target.mcpOAuth ?? {})}; SecretRef in MCP headers — ${docStatus(target.mcpHeaderSecretRef ?? {})}.`,
    `- Secret exposure on ${target.version} — ${exposure(secretExposure[0])}.`,
    `- Ranked candidates — ${candidates.map(({ pattern }, index) => `${index + 1}. ${pattern}`).join(' → ')}. Verify live (step 3).`,
    '', `Rev4a lists ${listed(supported)}.`,
  ];
  if (skipped.length) {
    lines.push('', 'Versions unavailable for this check', '',
      ...skipped.map(({ version, reason }) => `- ${code(version)} — ${reason}`));
  }
  for (const release of releases) lines.push('', ...versionSection(release, service));

  lines.push(
    '', '## Image tool inventory', '',
    ...image.tools.map((tool) => `- ${code(tool.name)} — ${tool.source}. ${evidence({ ...tool, path: image.path })}`),
    '',
    `Binary checks use the current Dockerfile and the known ${code('jq')} floor at ${image.jqMinVersion}. Verify historical image contents live. ${code('lib/credentials/native.ts:44')}`,
    '', '## CLI size', '',
  );
  if (cli.status === 'not checked') lines.push(`CLI size not checked (${cli.reason}).`);
  else {
    lines.push(
      `- Package ${code(cli.package)} at ${code(cli.version)}`,
      `- Registry unpacked size ${cli.unpackedBytes == null ? 'unavailable' : mb(cli.unpackedBytes)}`,
      `- Dependencies ${code(JSON.stringify(cli.dependencies))}`,
      `- Installed tree ${cli.installedBytes == null ? 'not measured' : `${mb(cli.installedBytes)} on ${cli.platform}, measured by du -sk with lifecycle scripts disabled`}`,
      '',
      'Registry unpacked size covers the package itself. Use the installed tree for delivery sizing.',
    );
  }
  lines.push('', '## Rev4a today', '');
  if (rev4a.providerIds.length) {
    lines.push(...rev4a.providerIds.map(({ id, line }) => `- Provider ID ${code(id)}. ${evidence({ path: rev4a.providerSource, line })}`));
  } else if (!rev4a.undeterminedProviderIds?.length) {
    lines.push(`- No Credentials provider ID matches ${code(service)} in ${code(rev4a.providerSource)}.`);
  }
  for (const { line } of rev4a.undeterminedProviderIds ?? []) {
    lines.push(`- Provider ID could not be determined. ${evidence({ path: rev4a.providerSource, line })}`);
  }
  lines.push(`- Shared skills ${listed(rev4a.sharedSkills)}.`, '', '## Suggested delivery candidates', '',
    vendorMcp.urls.length
      ? `Vendor MCP server — ${listed(vendorMcp.urls)}. Auth recorded by the evaluator: ${vendorMcp.auth ?? 'unspecified'}. Verify against vendor docs and live.`
      : 'Vendor MCP server: not recorded — check the vendor docs (step 0).', '');
  for (const [index, candidate] of candidates.entries()) {
    lines.push(`${index + 1}. **${candidate.pattern}**`, ...candidate.reasons.map((reason) => `   - ${reason}`));
    if (candidate.skill) lines.push(`   - Skill ${code(candidate.skill)}`);
    if (candidate.via) lines.push(`   - Skill binding ${code(candidate.via)}. Env names ${listed(candidate.env)}.`);
    if (candidate.minVersion) lines.push(`   - Proposed minVersion ${code(candidate.minVersion)}`);
    if (candidate.documentedVersions) lines.push(`   - Header substitution documented on ${listed(candidate.documentedVersions)}.`);
  }
  if (routes.length || notes.length) lines.push('', ...routes.map((route) => `- Plugin route ${route}.`), ...notes.map((note) => `- ${note}`));
  lines.push('', '### Secret exposure', '', ...secretExposure.map((item) => `- OpenClaw ${item.version} — ${exposure(item)}.`), '',
    'A certificate-pinned client may require `bypassHosts`, which prevents substitution on those connections.',
    '', 'Verify live (step 3).');
  return lines.join('\n');
}
