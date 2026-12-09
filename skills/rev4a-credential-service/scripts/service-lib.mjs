import { compareVersions, Untrustworthy } from '../../rev4a-openclaw-upgrade/scripts/lib.mjs';

export const JQ_MIN_VERSION = '2026.9.9';
const IMAGE_CLI_LIMIT = 20_000_000;

export const slug = (name) => name.trim().toLowerCase().replace(/[-\s]+/g, '-');

export function serviceMatcher(name) {
  const words = slug(name).split('-').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${words.join('[-\\s]+')}(?![\\p{L}\\p{N}])`, 'iu');
  return (value) => typeof value === 'string' && pattern.test(value);
}

// Read the data-literal subset used by the package. Stop at the closing root
// brace so a minified JavaScript module can follow the policy in the same line.
function objectLiteral(source, { whole = false } = {}) {
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,]/gy;
  const tokens = [];
  const stack = [];
  let closed = false;
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match) throw new SyntaxError('Unsupported object literal syntax');
    const value = match[0];
    if (/^\s|^\//.test(value)) continue;
    if (closed || (!tokens.length && value !== '{')) throw new SyntaxError('Expected one object literal');
    tokens.push(value);
    if (value === '{' || value === '[') stack.push(value);
    if (value === '}' || value === ']') {
      if (stack.pop() !== (value === '}' ? '{' : '[')) throw new SyntaxError('Unbalanced object literal');
      if (!stack.length) {
        closed = true;
        if (!whole) break;
      }
    }
  }
  if (!closed) throw new SyntaxError('Unclosed object literal');
  if (!whole && !/^\s*(?:[;,]|$)/.test(source.slice(token.lastIndex))) {
    throw new SyntaxError('Expected a standalone object initializer');
  }
  const json = tokens.map((value, index) => {
    const next = tokens[index + 1];
    if (value === ',' && (next === '}' || next === ']')) return '';
    if (value.startsWith('`') || value.startsWith("'")) {
      const body = value.slice(1, -1);
      if (value.startsWith('`') && body.includes('${')) throw new SyntaxError('Template interpolation is unsupported');
      const escaped = body.replace(/\\([\s\S])|"/g, (match, escapedChar) => {
        if (match === '"') return '\\"';
        return escapedChar === "'" || escapedChar === '`' ? escapedChar : match;
      });
      return JSON.stringify(JSON.parse(`"${escaped}"`));
    }
    if (next === ':' && /^[A-Za-z_$]/.test(value)) return JSON.stringify(value);
    return value;
  }).join(' ');
  return JSON.parse(json);
}

export function lineAt(text, offset) {
  return text.slice(0, offset).split('\n').length;
}

function yamlText(raw) {
  const text = raw.trim();
  if (/^[>|][+-]?\d?(?:\s*#.*)?$/.test(text.split('\n')[0])) {
    return text.split('\n').slice(1).map((line) => line.trim()).join(' ').trim();
  }
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1).replace(/\s*\n\s*/g, ' '); }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  return text.replace(/\s*\n\s*/g, ' ');
}

export function frontmatter(text) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text);
  if (!header || header.index !== 0) return {};
  const keys = [...header[1].matchAll(/^([\w-]+):[ \t]*/gm)];
  return Object.fromEntries(keys.map((match, index) => {
    const raw = header[1].slice(match.index + match[0].length, keys[index + 1]?.index).trim();
    return [match[1], { raw, line: lineAt(header[1], match.index) + 1 }];
  }));
}

export function skillIdentity(fields) {
  return {
    name: yamlText(fields.name?.raw ?? ''),
    description: yamlText(fields.description?.raw ?? ''),
  };
}

export function parseSkill(text, fields = frontmatter(text)) {
  const metadata = fields.metadata?.raw ? objectLiteral(fields.metadata.raw, { whole: true }) : {};
  const openclaw = metadata.openclaw ?? {};
  const { requires = {}, primaryEnv = null, install = [] } = openclaw;
  const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const names = (value, pattern = /\S/) => Array.isArray(value)
    && value.every((item) => typeof item === 'string' && pattern.test(item));
  const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if ((Object.hasOwn(metadata, 'openclaw') && !record(metadata.openclaw)) || !record(requires)) {
    throw new SyntaxError('Expected openclaw and requires to be objects');
  }
  for (const field of ['bins', 'anyBins', 'env', 'config']) {
    if (Object.hasOwn(requires, field) && !names(requires[field], field === 'env' ? envName : undefined)) {
      throw new SyntaxError(`Expected requires.${field} to be an array of names`);
    }
  }
  if (primaryEnv !== null && (typeof primaryEnv !== 'string' || !envName.test(primaryEnv))) {
    throw new SyntaxError('Expected primaryEnv to be an environment variable name');
  }
  if (!Array.isArray(install) || install.some((item) => !record(item) || typeof item.kind !== 'string' || !item.kind
    || (Object.hasOwn(item, 'package') && (typeof item.package !== 'string' || !item.package))
    || (Object.hasOwn(item, 'bins') && !names(item.bins)))) {
    throw new SyntaxError('Expected install to be an array of install options');
  }
  return {
    ...skillIdentity(fields),
    homepage: yamlText(fields.homepage?.raw ?? ''),
    requires, primaryEnv, install,
    line: fields.name?.line ?? 1,
  };
}

export function docHeading(text) {
  const { title, summary } = frontmatter(text);
  const heading = /^# ([^\r\n]+)$/m.exec(text);
  return {
    title: title ? yamlText(title.raw) : heading?.[1].trim() ?? '',
    summary: yamlText(summary?.raw ?? ''),
    line: title?.line ?? (heading ? lineAt(text, heading.index) : summary?.line ?? 1),
  };
}

export function extractEnvPolicy(files) {
  const policies = [];
  for (const { path, text } of files) {
    // Skip literals and comments while looking for the generated variable declaration.
    const source = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/[\\\r\n])+\/[a-z]*|(?<assignment>\b(?:var|let|const)\s+host_env_security_policy_default\s*=)/g;
    for (const match of text.matchAll(source)) {
      if (!match.groups.assignment) continue;
      try {
        const lists = objectLiteral(text.slice(match.index + match[0].length));
        const required = ['blockedEverywhereKeys', 'blockedOverrideOnlyKeys', 'blockedPrefixes'];
        if (required.some((name) => !Array.isArray(lists[name]))
            || Object.values(lists).some((list) => !Array.isArray(list) || list.some((item) => typeof item !== 'string' || !item))) {
          throw new SyntaxError('Unexpected policy list shape');
        }
        policies.push({ path, line: lineAt(text, match.index), lists });
      } catch (error) {
        throw new Untrustworthy(`Cannot parse the exec env policy in ${path}: ${error.message}`);
      }
    }
  }
  if (policies.length === 1) return policies[0];
  if (policies.length > 1) throw new Untrustworthy('Multiple exec env policy declarations found in dist/host-env-security-*.mjs');
  throw new Untrustworthy('Exec env policy assignment is missing from dist/host-env-security-*.mjs');
}

export function envVerdicts(lists, names) {
  return names.map((name) => {
    const upper = name.toUpperCase();
    const matches = [];
    for (const [list, entries] of Object.entries(lists)) {
      const prefix = /prefix/i.test(list);
      for (const entry of entries) {
        const key = entry.toUpperCase();
        if (prefix ? upper.startsWith(key) : upper === key) {
          matches.push({
            list, entry, match: prefix ? 'prefix' : entry === name ? 'exact' : 'case-insensitive',
            blocks: /^blocked/i.test(list),
          });
        }
      }
    }
    const listedAsBlocked = matches.some(({ blocks }) => blocks);
    return { name, listedAsBlocked, matches };
  });
}

export function parseDockerTools(text) {
  const tools = new Map();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    if (!/^\s*RUN\s+/i.test(lines[index])) continue;
    let instruction = lines[index];
    while (/\\\s*$/.test(instruction) && index + 1 < lines.length) {
      instruction = instruction.replace(/\\\s*$/, ' ') + lines[++index];
    }
    // Keep quotes intact while finding shell separators and command arguments.
    const commands = instruction.replace(/^\s*RUN\s+/i, '').matchAll(
      /(?:^|[&|;])\s*((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^"'\\&|;])+)/g,
    );
    for (const [, command] of commands) {
      const args = [...command.matchAll(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+/g)]
        .map(([value]) => value.replace(/^(?:"(.*)"|'(.*)')$/, '$1$2'));
      const apt = args[0] === 'apt-get' && args[1] === 'install';
      const npm = args[0] === 'npm' && args[1] === 'install' && args.includes('-g');
      if (apt || npm) {
        const source = apt ? 'apt-get install' : 'npm install -g';
        for (const arg of args.slice(2)) {
          const name = /^(?!-)((?:@[\w.-]+\/)?[\w.+-]+)(?:[@=][^\s]+)?$/.exec(arg)?.[1];
          if (name) tools.set(name, { name, source, line });
        }
      }
      if (args[0] === 'curl') {
        for (const [index, arg] of args.entries()) {
          if (arg !== '-o' && arg !== '--output') continue;
          const name = /^\/usr\/local\/bin\/(?!\.{1,2}$)([\w.-]+)$/.exec(args[index + 1])?.[1];
          if (name) tools.set(name, { name, source: 'curl to /usr/local/bin', line });
        }
      }
      if (args[0] === 'tar') {
        const dest = args.indexOf('-C');
        if (dest < 0 || !/^\/usr\/local\/bin\/?$/.test(args[dest + 1])) continue;
        for (const member of args.slice(dest + 2)) {
          const name = /^(?:\.\/)?(?!-|\.{1,2}$)([\w.-]+)$/.exec(member)?.[1];
          if (name) tools.set(name, { name, source: 'tar to /usr/local/bin', line });
        }
      }
    }
  }
  return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function imageBins(tools, version, requirements = {}) {
  const available = new Set(tools.map(({ name }) => name).filter((name) =>
    name !== 'jq' || compareVersions(version, JQ_MIN_VERSION) >= 0));
  const status = (names = []) => names.map((name) => ({ name, present: available.has(name) }));
  const bins = status(requirements.bins);
  const anyBins = status(requirements.anyBins);
  return { bins, anyBins, satisfied: bins.every((bin) => bin.present) && (!anyBins.length || anyBins.some((bin) => bin.present)) };
}

export function classifyContracts(contracts) {
  const roles = { providers: 'model provider (Gateway)', storageProviders: 'storage (separate feature)' };
  return Object.entries(contracts).map(([contract, entries]) => ({
    contract, entries, role: Object.hasOwn(roles, contract) ? roles[contract] : contract,
  }));
}

export function parsePluginReference(text) {
  const route = /^- Install route:[ \t]*(\S[^\r\n]*)/m.exec(text);
  if (!route) return null;
  const contracts = Object.fromEntries(
    [...(/^\s*- Contracts:[ \t]*([^\r\n]+)/m.exec(text)?.[1].matchAll(/`([\w-]+)`/g) ?? [])]
      .map(([, name]) => [name, []]),
  );
  const providers = [...(/^- Providers:[ \t]*([^\r\n]+)/m.exec(text)?.[1].matchAll(/`([\w-]+)`/g) ?? [])].map(([, name]) => name);
  if (providers.length) contracts.providers = providers;
  const distribution = /included in OpenClaw/i.test(route[1]) ? 'documented as included'
    : /source checkout only/i.test(route[1]) ? 'source checkout only (not bundled)'
      : 'external (not bundled)';
  return { route: route[1], distribution, contracts, line: lineAt(text, route.index) };
}

export function detectMcpClient(docs) {
  const preferred = 'docs/cli/mcp/transports.md';
  const candidates = [
    ...docs.filter((doc) => doc.path === preferred),
    ...docs.filter((doc) => doc.path !== preferred && /\/[^/]*mcp[^/]*\.md$/i.test(doc.path)),
  ];
  for (const { path, text } of candidates) {
    const remote = /\bremote MCP server\b|\bStreamable HTTP\b|["`]url["`]\s*:\s*["`]https?:\/\//i.test(text);
    if (!remote || !/\bheaders\b/i.test(text)) continue;
    const substitution = [...text.matchAll(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g)].find((match) => {
      const previous = text.lastIndexOf('\n\n', match.index);
      const next = text.indexOf('\n\n', match.index);
      const paragraph = text.slice(previous < 0 ? 0 : previous + 2, next < 0 ? undefined : next);
      return /\bheaders?\b/i.test(paragraph)
        || (/\bsubstitut\w*\b/i.test(paragraph) && /\bBearer\s+\$\{/.test(paragraph));
    });
    if (substitution) return { documented: true, evidence: { path, line: lineAt(text, substitution.index) } };
  }
  return { documented: false };
}

/**
 * MCP OAuth sign-in (`openclaw mcp login`, `auth: "oauth"`). OpenClaw keeps the tokens in its owner-only
 * state database, so neither openclaw.json nor the environment holds them.
 */
export function detectMcpOAuth(docs) {
  for (const { path, text } of docs) {
    if (!/mcp/i.test(path)) continue;
    const login = [...text.matchAll(/^[^\r\n]*openclaw mcp login\b[^\r\n]*/gm)].find(([line]) => !MISSING.test(line));
    const oauth = text.split(/\r?\n/).some((line) => /["`]?auth["`]?\s*:\s*["`]oauth["`]/.test(line) && !MISSING.test(line));
    if (login && oauth) return { documented: true, evidence: { path, line: lineAt(text, login.index) } };
  }
  return { documented: false };
}

/**
 * A line that says a feature is missing does not document it. Narrow on purpose: real OpenClaw lines
 * that document a feature use "never" and "without" (secret-store-and-egress.md:23, :55).
 */
const MISSING = /\b(?:neither|unsupported|unavailable|not (?:supported|available|documented))\b|\bno\s+(?:longer\s+)?(?:support|secret egress|egress)\b/i;

/** The supported part of a page: the SecretRef surface page lists unsupported credentials under their own heading. */
const supportedPart = (text) => text.slice(0, /^#{1,6}[ \t]+[^\r\n]*\b(?:unsupported|not supported)\b/im.exec(text)?.index ?? text.length);

/**
 * Whether `mcp.servers.*.headers.*` is a SecretRef surface. Verified live on 2026.12.3 (2026-12-08): it is
 * not listed there, a SecretRef in an MCP header is rejected ("Invalid"), and `${VAR}` in an MCP header is
 * not resolved from a secret-store env entry (the Gateway sent the placeholder literally).
 */
export function detectMcpHeaderSecretRef(docs) {
  for (const { path, text } of docs) {
    if (!path.endsWith('docs/reference/secretref-credential-surface.md')) continue;
    const match = /^[ \t]*-[ \t]*`mcp\.servers\.\*\.headers(?:\.\*)?`/m.exec(supportedPart(text));
    return match ? { documented: true, evidence: { path, line: lineAt(text, match.index) } } : { documented: false };
  }
  return { documented: false };
}

export function detectSecretEgress(docs) {
  const mentions = [];
  for (const { path, text } of docs) {
    if (!/^docs\/gateway\/secrets\/[^/]+\.md$/i.test(path)) continue;
    const body = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[0].length ?? 0;
    for (const match of text.slice(body).matchAll(/^(?![ \t]*#)[^\r\n]*(?:\begress proxy\b|\bsentinels?\b)[^\r\n]*/gim)) {
      const [line] = match;
      const proxy = /\begress proxy\b/i.test(line);
      const sentinel = /\bsentinels?\b/i.test(line);
      if (MISSING.test(line)) continue;
      if (!proxy && !(sentinel && /\b(?:exec|subprocess|substitution|destination)\b/i.test(line))) continue;
      mentions.push({ path, line: lineAt(text, body + match.index), proxy, sentinel });
    }
  }
  const match = mentions.find(({ path, proxy, sentinel }) => path.endsWith('/secret-store-and-egress.md') && proxy && sentinel)
    ?? mentions.find(({ proxy, sentinel }) => proxy && sentinel) ?? mentions.find(({ proxy }) => proxy) ?? mentions[0];
  return match ? { documented: true, evidence: { path: match.path, line: match.line } } : { documented: false };
}

function skillBinding({ requires, primaryEnv }) {
  const env = [...new Set([...(requires.env ?? []), primaryEnv].filter(Boolean))].sort();
  const via = !env.length ? 'none' : env.length === 1 && primaryEnv ? 'apiKey' : 'env';
  return { via, env };
}

function bundledCandidate(skill, releases, supported) {
  const binding = skillBinding(skill);
  let minVersion = null;
  let gap = false;
  for (const version of [...supported].sort(compareVersions)) {
    const release = releases.find((item) => item.version === version);
    if (!release) {
      gap = true;
      continue;
    }
    const match = release.skills.find((item) => item.name === skill.name);
    // A release that blocks one of the binding's env names cannot deliver it, whatever the image holds.
    const envClear = binding.env.every((name) =>
      !release.env?.some((item) => item.name.toUpperCase() === name.toUpperCase() && item.listedAsBlocked));
    const compatible = match?.image.satisfied && envClear && JSON.stringify(skillBinding(match)) === JSON.stringify(binding);
    minVersion = compatible ? minVersion ?? version : null;
  }
  const reasons = [
    `${skill.name} is bundled on ${releases[0].version} and its binary requirements ${skill.image.satisfied ? 'are met' : 'need additional tools'}.`,
    minVersion
      ? `${minVersion} is the oldest checked supported version from which the same binding and required image tools work across the checked releases.`
      : 'The checked releases do not establish a minimum version for this binding and image requirements.',
  ];
  if (gap) reasons.push('Check the remaining supported versions before setting minVersion.');
  return {
    pattern: binding.via === 'none' ? 'Enable the bundled skill' : 'Env + bundled skill',
    skill: skill.name, ...binding, minVersion, reasons,
  };
}

export function validInstalledBytes(bytes) {
  return Number.isSafeInteger(bytes) && bytes > 0;
}

export function suggestPattern({ service, releases, supported, tools, cli, requestedBins = [], vendorMcp = {}, apiHosts = [] }) {
  const [target] = releases;
  const { skills, plugins, env, version } = target;
  const routes = plugins.flatMap((plugin) => plugin.classification
    .filter(({ contract }) => contract === 'providers' || contract === 'storageProviders')
    .map(({ role }) => `${plugin.id} → ${role}`));
  const models = plugins.filter((plugin) => plugin.classification.some(({ contract }) => contract === 'providers'));
  const modelScope = models.some((plugin) => [plugin.id, plugin.name, ...plugin.classification
    .filter(({ contract }) => contract === 'providers').flatMap(({ entries }) => entries)]
    .some((name) => typeof name === 'string' && slug(name) === service))
    || (models.length > 0 && models.length === plugins.length && !skills.length && !vendorMcp.urls?.length);
  const pluginEnv = new Set(plugins.flatMap((plugin) => plugin.env).map((name) => name.toUpperCase()));
  const hasToolScope = skills.length || cli.package || requestedBins.length || vendorMcp.urls?.length || apiHosts.length
    || env.some(({ name }) => !pluginEnv.has(name.toUpperCase()));
  const storageOnly = !hasToolScope && routes.length > 0 && !models.length && plugins.every((plugin) =>
    plugin.classification.length && plugin.classification.every(({ contract }) => contract === 'storageProviders'));
  const candidates = [];
  const notes = [];
  const secretExposure = releases.map((release) => ({
    version: release.version,
    mode: release.secretEgress?.documented && apiHosts.length ? 'protected-possible' : 'env',
    apiHosts,
    rev4aProtectedImplemented: false,
  }));
  const result = { verifyLive: true, routes, candidates, notes, secretExposure };
  if (modelScope || storageOnly) {
    candidates.push(modelScope
      ? { pattern: 'Gateway page', reasons: ['The scoped plugin declares a model provider.'] }
      : { pattern: 'Separate storage feature', reasons: ['The scoped plugin provides storage for OpenClaw.'] });
    return result;
  }

  if (skills.length) {
    const skill = skills.find((item) => slug(item.name) === service) ?? skills[0];
    candidates.push(bundledCandidate(skill, releases, supported));
  }
  if (vendorMcp.urls?.length && ['oauth', 'both'].includes(vendorMcp.auth)) {
    if (target.mcpClient?.documented) {
      candidates.push({
        pattern: 'Vendor MCP server, OAuth sign-in',
        documentedVersions: releases.filter((release) => release.mcpClient?.documented).map((release) => release.version),
        reasons: [
          'Cloudflare (CONN-9, Rev4a 1.41.0) is the existing profile-level OAuth pattern: Rev4a registers the client, handles sign-in and stores the grant encrypted in its vault.',
          'OpenClaw uses a streamable HTTP MCP server with a per-assignment bearer for the Rev4a proxy. The proxy uses the vendor grant upstream.',
          'Verify vendor registration, consent and revocation, then check OpenClaw MCP transport and static header support on every supported version.',
        ],
      });
    } else if (target.mcpOAuth?.documented) {
      notes.push(`OpenClaw ${version} documents MCP OAuth but not the MCP client headers the Rev4a proxy needs; check the client docs.`);
    } else {
      notes.push(`OpenClaw ${version} does not document the MCP client. Check the next delivery route.`);
    }
  }
  if (vendorMcp.urls?.length && ['token', 'both'].includes(vendorMcp.auth)) {
    if (target.mcpHeaderSecretRef?.documented) {
      candidates.push({
        pattern: 'Vendor MCP server, token from the secret store',
        documentedVersions: releases.filter((release) => release.mcpHeaderSecretRef?.documented).map((release) => release.version),
        reasons: [
          `OpenClaw ${version} lists mcp.servers.*.headers as a SecretRef surface.`,
          'Verify live that the header resolves from a Rev4a secret-store entry on every supported version.',
        ],
      });
    } else {
      notes.push(`Static-token MCP: OpenClaw ${version} does not list mcp.servers.*.headers as a SecretRef surface. `
        + 'Verified live on 2026.12.3 (2026-12-08): ${VAR} in an MCP header is not resolved from a secret-store env entry '
        + '(the Gateway sent the placeholder literally) and a SecretRef there is rejected, so the token would sit in '
        + 'openclaw.json or the container environment. Do not use this route until a release lists the surface.');
    }
  }

  const cliBin = cli.package?.match(/(?:^|\/)([^@/]+)(?:@[^@]+)?$/)?.[1]
    ?? requestedBins.find((name) => slug(name) === service);
  if (cliBin && imageBins(tools, version, { bins: [cliBin, ...requestedBins] }).satisfied) {
    candidates.push({
      pattern: 'Env + CLI already in the image',
      reasons: [`The current image inventory covers ${cliBin} and every requested binary. Verify that the CLI reads the credential.`],
    });
  } else if (cli.package && validInstalledBytes(cli.installedBytes)) {
    const small = cli.installedBytes <= IMAGE_CLI_LIMIT;
    candidates.push({
      pattern: small ? 'CLI candidate for the agent image' : 'Install the CLI on demand',
      reasons: [
        `The measured install is ${small ? 'within' : 'above'} the ~20 MB guideline.`,
        small ? 'Confirm broad usefulness and get owner approval for an image release.'
          : 'Use the MongoDB first switch-on pattern under /root/.local.',
      ],
    });
  } else if (cli.package) {
    notes.push('Measure the CLI install before choosing an image or on-demand CLI delivery.');
  }

  if (imageBins(tools, version, { bins: ['curl', 'jq'] }).satisfied) {
    candidates.push({
      pattern: 'Env + Rev4a shared skill via curl + jq', skill: `rev4a-${service}`, minVersion: JQ_MIN_VERSION,
      reasons: ['The image supplies curl and jq. Verify that the vendor REST API covers the scoped operations.'],
    });
  }
  if (!candidates.length) {
    candidates.push({
      pattern: 'Delivery needs more evidence',
      reasons: ['Verify a supported REST or CLI path and the image tools it needs.'],
    });
  }
  const blocked = [...new Set(releases.flatMap((release) =>
    release.env.filter((item) => item.listedAsBlocked).map((item) => item.name)))];
  if (blocked.length) {
    const prefix = `REV4A_${service.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_*`;
    notes.push(`If exec delivery needs ${blocked.join(', ')}, verify a ${prefix} name the tool can consume or use managed file delivery.`);
  }
  return result;
}
