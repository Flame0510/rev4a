'use strict';

const { randomUUID } = require('node:crypto');
const { get } = require('node:http');
const { isIP, SocketAddress } = require('node:net');
const { networkInterfaces, tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { ASK_PATH, domainConfig, normalizeDomain } = require('./domain.js');
const { DEFAULT_CADDY_FILE, DEFAULT_CADDY_MAIN } = require('./domain-name.js');
const { hasCaddyImport, onDemandOptions, scanCaddyfile } = require('./caddyfile.js');
const { applyEnvEdits, parseEnvValues } = require('./env-file.js');
const { CaddyRollbackUnconfirmedError, applyCaddyfile, atomicWrite, caddyAvailable, caddyDependencies,
  readSnapshot, restoreFile } = require('./caddy.js');
const { PUBLIC_PORTS_FILE } = require('./domain-public-ports.js');
const SETUP_OVERRIDES = new Set(['PORT', 'REV4A_CADDY_MAIN', 'REV4A_CADDY_FILE']);

function planCaddyfile(text, config) {
  const { domain, file, askUrl } = config;
  const newline = text.match(/\r\n|\n/)?.[0] ?? '\n';
  const { blocks, imports } = scanCaddyfile(text, { requireBlocks: true });
  const global = blocks.find(block => block.header.length === 0);
  const edits = [];
  const actions = [];
  const onDemand = ['\ton_demand_tls {', `\t\task ${askUrl}`, '\t}'].join(newline);
  if (!global) {
    edits.push({ start: 0, end: 0, text: ['{', onDemand, '}', '', ''].join(newline) });
    actions.push('Add the global on-demand TLS ask endpoint');
  } else {
    const options = onDemandOptions(text, global);
    if (!options) {
      edits.push({ start: global.open.end, end: global.open.end, text: newline + onDemand + newline });
      actions.push('Merge the on-demand TLS endpoint into the existing global options');
    } else {
      const { ask } = options;
      if (options.permission) throw new Error('Caddy already uses a global on-demand TLS permission module.');
      if (!ask) {
        edits.push({ start: options.start.end, end: options.start.end, text: newline + `\t\task ${askUrl}` + newline });
        actions.push('Add the ask endpoint to the existing on-demand TLS options');
      } else if (ask.value !== askUrl) {
        if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/domain\/ask$/.test(ask.value)) {
          throw new Error('Caddy already uses a different global on-demand TLS ask endpoint.');
        }
        edits.push({ start: ask.start, end: ask.end, text: askUrl });
        actions.push('Set the Rev4a ask endpoint to the current dashboard port');
      }
    }
  }

  const isDashboard = address => {
    const host = address.toLowerCase().replace(/,$/, '');
    return host === domain || host === `https://${domain}` || host === `${domain}:443` || host === `https://${domain}:443`;
  };
  for (const block of blocks) {
    if (!block.header.some(token => token.value.split(',').some(isDashboard))) continue;
    if (block.header.length !== 1 || !isDashboard(block.header[0].value) || block.header[0].value.endsWith(',')) {
      throw new Error('The dashboard hostname shares a Caddy site with other addresses. Move it to its own block before setup.');
    }
    const start = text.lastIndexOf('\n', block.header[0].start - 1) + 1;
    const eol = text.indexOf('\n', block.close.end);
    const end = eol === -1 ? text.length : eol;
    const original = text.slice(start, end);
    const trailing = text.slice(block.close.end, end);
    if (text.slice(start, block.header[0].start).trim() || (trailing.trim() && !trailing.trimStart().startsWith('#'))) {
      throw new Error('Put the existing dashboard site on its own lines before setup.');
    }
    edits.push({ start, end, text: `# Rev4a adopted ${domain}. Its previous site is preserved below.` + newline
      + original.replace(/^(?!\r?$)/gm, '# ') });
    actions.push(`Comment out and preserve the previous ${domain} site`);
  }

  // Apply source edits backwards. At offset zero the site edit precedes the global insertion.
  let content = text;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const edit of edits) content = content.slice(0, edit.start) + edit.text + content.slice(edit.end);
  if (!hasCaddyImport(imports, config)) {
    if (content && !content.endsWith('\n')) content += newline;
    content += `${newline}import ${file}${newline}`;
    actions.push(`Import ${file}`);
  }
  return { content, actions };
}

function planDomainEnvironment(text, domain, inherited) {
  const current = parseEnvValues(text);
  const proxies = (current.REV4A_TRUSTED_PROXIES || inherited.REV4A_TRUSTED_PROXIES || '')
    .split(',').map(entry => entry.trim()).filter(Boolean);
  const values = {
    REV4A_DOMAIN: domain,
    REV4A_LISTEN: 'local',
    REV4A_AGENT_PORTS_LISTEN: 'local',
    REV4A_TRUSTED_PROXIES: [...new Set([...proxies, '127.0.0.1', '::1'])].join(','),
  };
  return applyEnvEdits(text, Object.entries(values).filter(([key, value]) => current[key] !== value));
}

const REPO = 'https://dl.cloudsmith.io/public/caddy/stable';
async function installCaddy(io, run) {
  const apt = args => run('apt-get', args, { timeout: 300_000 });
  await apt(['update']);
  await apt(['install', '-y', 'debian-keyring', 'debian-archive-keyring', 'apt-transport-https', 'curl', 'gnupg']);
  const tempDir = await io.mkdtemp(join(tmpdir(), 'rev4a-caddy-'));
  const key = join(tempDir, 'caddy.asc');
  const keyring = join(tempDir, 'caddy.gpg');
  const sources = join(tempDir, 'caddy.list');
  try {
    await run('curl', ['-fsSL', '--proto', '=https', `${REPO}/gpg.key`, '-o', key]);
    await run('gpg', ['--batch', '--dearmor', '--output', keyring, key]);
    await run('curl', ['-fsSL', '--proto', '=https', `${REPO}/debian.deb.txt`, '-o', sources]);
    await atomicWrite(io, '/usr/share/keyrings/caddy-stable-archive-keyring.gpg', await io.readFile(keyring), 0o644);
    await atomicWrite(io, '/etc/apt/sources.list.d/caddy-stable.list', await io.readFile(sources), 0o644);
  } finally {
    for (const file of [key, keyring, sources]) await io.unlink(file).catch(() => {});
    await io.rmdir(tempDir);
  }
  await apt(['update']);
  await apt(['install', '-y', 'caddy']);
}

// Caddy resolves imports relative to the filename supplied to the adapter.
function withoutManagedImport(text, { main, file }) {
  const { blocks, imports } = scanCaddyfile(text);
  const directory = dirname(main);
  if (!imports.some(target => resolve(directory, target) === file)) return text;
  // Go's unicode.IsSpace treats Unicode separators as whitespace on the same line.
  return text.replace(/(?<=^|\n)(?:(?<=^)\uFEFF)?[\p{White_Space}--[\r\n]]*(?:import|"import"|`import`)[\p{White_Space}--[\r\n]]+(?:"([^"\r\n]+)"|`([^`\r\n]+)`|([^\p{White_Space}"]+))(?=[\p{White_Space}#]|$)[^\r\n]*/gv,
    (line, quoted, raw, bare, offset) => {
      if (resolve(directory, quoted ?? raw ?? bare) !== file) return line;
      return blocks.some(block => offset >= (block.header[0] ?? block.open).start && offset < block.close.end) ? line : '';
    });
}

async function readCaddyAdmin(config, mainBefore, { io, run }, { allowTemporaryFile = false, ...options } = {}) {
  if (!mainBefore) return undefined;
  const adapt = async (file, commandOptions) =>
    JSON.parse(await run('caddy', ['adapt', '--config', file, '--adapter', 'caddyfile'], {
      ...commandOptions, maxBuffer: 64 * 1024 * 1024,
    }))?.admin;
  try {
    return await adapt(config.main, options);
  } catch (error) {
    const filtered = withoutManagedImport(mainBefore.text, config);
    if (filtered === mainBefore.text) throw error;
    const managedExists = await io.lstat(config.file).then(() => true, statError => {
      if (statError.code !== 'ENOENT') throw statError;
      return false;
    });
    if (managedExists) throw error;
    if (/^\uFEFF?\p{White_Space}*$/u.test(filtered)) return undefined;
    const directory = dirname(config.main);
    try {
      return await adapt('-', { ...options, cwd: directory, input: filtered });
    } catch (stdinError) {
      // Older Caddy releases try to open "-" as a file. Keep relative imports
      // working by using a private sibling file only for CLI setup.
      if (!allowTemporaryFile || !stdinError.message.includes('reading input file: open -:')) throw stdinError;
      const temp = join(directory, `.rev4a-caddy-preflight-${randomUUID()}.tmp`);
      const handle = await io.open(temp, 'wx', 0o600);
      try {
        try { await handle.writeFile(filtered, 'utf8'); }
        finally { await handle.close(); }
        return await adapt(temp, options);
      } finally {
        await io.unlink(temp);
      }
    }
  }
}

function caddyAdminListen(admin, env) {
  return admin?.listen || (env.CADDY_ADMIN ?? 'localhost:2019');
}

function loopbackLookup(_hostname, { all, family }, callback) {
  const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  const candidates = family ? addresses.filter(entry => entry.family === family) : addresses;
  if (all) callback(null, candidates);
  else callback(null, candidates[0].address, candidates[0].family);
}

function caddyAdminTarget(listen, interfaces) {
  if (!listen) throw new Error('CADDY_ADMIN is empty. Unset it or configure an explicit Caddy admin address');
  if (listen.startsWith('unix/')) {
    const socketPath = listen.slice('unix/'.length).replace(/\|[0-7]+$/, '');
    if (!socketPath || /[\0|]/.test(socketPath)) throw new Error('invalid Unix socket address');
    // Older Caddy releases require an empty Host on Unix sockets.
    return { socketPath, setHost: false, headers: { Host: '' }, reloadAddress: `unix/${socketPath}` };
  }
  const [, network, ipv6, hostname, startPort, endPort] =
    /^(?:(tcp[46]?)\/)?(?:\[([^\]]+)\]|([^:[\]/]*)):(\d+)(?:-(\d+))?$/.exec(listen) ?? [];
  const port = Number(startPort);
  if (!startPort || port < 1 || port > 65535) throw new Error('invalid TCP listen address');
  if (endPort !== undefined && Number(endPort) !== port) throw new Error('the Caddy admin address must select exactly one TCP port');
  if (ipv6?.includes('%')) throw new Error('Caddy reload requires an IPv6 address without a zone (scoped IPv6 is unsupported)');
  const family = network === 'tcp4' ? 4 : network === 'tcp6' ? 6 : 0;
  const name = ipv6 ?? hostname;
  const ipVersion = isIP(name);
  const ip = ipVersion === 6 ? new SocketAddress({ address: name, family: 'ipv6' }).address : name;
  const localName = !name || name.toLowerCase() === 'localhost';
  const loopback = ip === '::1' || (ipVersion === 4 && ip.startsWith('127.'));
  const wildcard = ip === '::' || ip === '0.0.0.0';
  if (!localName && !loopback && !wildcard) {
    const localAddress = ipVersion && Object.values(interfaces()).some(entries =>
      entries?.some(entry => {
        const [value] = entry.address.split('%');
        return isIP(value) === ipVersion
          && ip === (ipVersion === 6 ? new SocketAddress({ address: value, family: 'ipv6' }).address : value);
      }));
    if (!localAddress) throw new Error("Rev4a needs Caddy's admin endpoint on this host");
  }
  if ((ipv6 && ipVersion !== 6) || (family && ipVersion && family !== ipVersion)) {
    throw new Error('invalid TCP listen address');
  }

  const host = `${ipv6 ? `[${ipv6}]` : hostname}:${port}`;
  return {
    hostname: localName ? 'localhost' : ip === '::' ? '::1' : ip === '0.0.0.0' ? '127.0.0.1' : name,
    port, family, lookup: localName ? loopbackLookup : undefined,
    headers: { Host: host, Origin: `http://${host}` },
    reloadAddress: network ? `${network}/${host}` : host,
  };
}

async function probeCaddyAdmin(listen, { httpGet = get, interfaces = networkInterfaces } = {}) {
  const { reloadAddress, ...target } = caddyAdminTarget(listen, interfaces);
  const invalidResponse = () => new Error(`the service on ${listen} is not a Caddy admin API`);
  const limit = 1024 * 1024;
  const signal = AbortSignal.timeout(2000);
  const readConfig = path => new Promise((resolve, reject) => {
    httpGet({ ...target, path, agent: false, signal }, response => {
      const { statusCode } = response;
      const ok = statusCode >= 200 && statusCode < 300;
      const httpError = () => new Error(`HTTP ${statusCode}`);
      response.once('error', error => reject(ok ? error : httpError()));
      if (!ok && !(path === '/config/admin' && statusCode === 400)) {
        reject(httpError());
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size <= limit) chunks.push(chunk);
        else {
          reject(ok ? invalidResponse() : httpError());
          response.destroy();
        }
      });
      response.once('end', () => {
        let body;
        try {
          body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch { /* Invalid JSON or UTF-8. */ }
        // Caddy trims the slashes before building this message ("config/admin"); accept both forms.
        if (ok || /^invalid traversal path at: \/?config\/admin$/.test(body?.error ?? '')) resolve({ ok, body });
        else reject(httpError());
      });
    }).once('error', reject);
  });
  const { ok, body } = await readConfig('/config/admin');
  if (!ok) {
    // Caddy with no active config returns a traversal error for a child of the null root.
    // Preserve the first HTTP error if the fallback fails, even if a later connection is refused.
    const root = await readConfig('/config/').catch(() => undefined);
    if (root?.body !== null) throw new Error('HTTP 400');
  } else if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    throw invalidResponse();
  }
  return reloadAddress;
}

// An address family the host cannot use at all (IPv6 disabled) holds no listener either.
const FAMILY_UNAVAILABLE = new Set(['EADDRNOTAVAIL', 'ENETUNREACH', 'EAFNOSUPPORT']);

function adminEndpointNotListening(error, unixSocket) {
  // A dual-stack request must be refused on every attempted address: at least one refusal, and every
  // other attempt either refused or on an address family this host cannot use. A timeout never counts.
  if (error instanceof AggregateError && error.errors.length) {
    const refused = error.errors.filter(member => adminEndpointNotListening(member, unixSocket));
    return refused.length > 0
      && error.errors.every(member => refused.includes(member) || FAMILY_UNAVAILABLE.has(member?.code));
  }
  if (error?.code === 'ECONNREFUSED' || (unixSocket && error?.code === 'ENOENT')) return true;
  return error?.cause ? adminEndpointNotListening(error.cause, unixSocket) : false;
}

async function checkCaddyAdmin(config, mainBefore, deps, env, installedNow) {
  const { main } = config;
  const unchanged = installedNow ? 'Rev4a installed Caddy but changed no Caddy or Rev4a settings.' : 'Nothing was changed.';
  let admin;
  try {
    admin = await readCaddyAdmin(config, mainBefore, deps, { allowTemporaryFile: true });
  } catch (error) {
    throw new Error(`Could not read the Caddy admin address from ${main} (${error.message || error.code || 'caddy adapt failed'}). `
      + `${unchanged} Fix the main Caddyfile (sudo caddy validate --config ${main} --adapter caddyfile) and run setup again.`, { cause: error });
  }
  if (admin?.disabled === true) {
    throw new Error(`The Caddy admin API is disabled in ${main}; Rev4a needs it to reload routes. ${unchanged} `
      + 'Enable the local Caddy admin API, apply the Caddyfile and run setup again.');
  }

  const listen = caddyAdminListen(admin, env);
  try {
    return await probeCaddyAdmin(listen, deps);
  } catch (error) {
    // Node reports a refused localhost connection as an AggregateError with an empty message and a code.
    const reason = error.name === 'AbortError' ? 'timed out after 2 seconds'
      : error.message || (error.code === 'ECONNREFUSED' ? 'connection refused' : error.code) || 'no response';
    throw new Error(`Caddy is installed but not answering on its admin endpoint ${listen || '(empty)'} (${reason}). ${unchanged} `
      + 'If this host should serve Rev4a through Caddy, start it: sudo systemctl enable --now caddy '
      + '(check sudo journalctl -u caddy if it does not start). If another proxy serves ports 80/443, '
      + 'choose Domain (your own proxy) on the Remote access page instead.', { cause: error });
  }
}

async function setupDomain({ args, dataDir, env = process.env, platform = process.platform, uid = process.getuid?.(), ...overrides }) {
  if (platform !== 'linux') throw new Error('rev4a domain setup requires Linux.');
  if (uid !== 0) throw new Error('rev4a domain setup requires root. Run it with sudo on the Rev4a host.');
  const [subcommand, value, ...flags] = args;
  if (subcommand !== 'setup' || !value || (flags.length && (flags.length !== 1 || flags[0] !== '--dry-run'))) {
    throw new Error('Usage: rev4a domain setup <domain> [--dry-run]');
  }
  const domain = normalizeDomain(value);
  if (!domain) throw new Error('A dashboard domain is required.');
  const log = overrides.log ?? console;
  const deps = caddyDependencies({ warn: message => log.warn(`[domain] ${message}`), ...overrides });
  const { io, run: inheritedRun } = deps;
  const run = (file, args, options) => inheritedRun(file, args, file === 'caddy' ? { ...options, env } : options);
  deps.run = run;
  const envFile = resolve(dataDir, '.env');

  async function plan() {
    const envBefore = await readSnapshot(io, envFile);
    const text = envBefore?.text ?? '';
    const saved = parseEnvValues(text);
    const settings = { ...env };
    for (const [key, val] of Object.entries(saved)) {
      if (SETUP_OVERRIDES.has(key) && settings[key]) continue;
      if (val || !settings[key]) settings[key] = val;
    }
    const config = domainConfig({ ...settings, REV4A_DOMAIN: domain });
    const reserved = [envFile, resolve(dataDir, 'domain-auth.json'), resolve(dataDir, PUBLIC_PORTS_FILE)];
    if (reserved.includes(config.main) || reserved.includes(config.file)) {
      throw new Error('Caddyfile paths must be separate from Rev4a data files.');
    }
    const mainBefore = await readSnapshot(io, config.main);
    const environment = planDomainEnvironment(text, domain, env);
    // Keep the managed import discoverable after restart, including after an unconfirmed rollback
    // with paths passed only to the root setup process.
    const paths = [
      ['REV4A_CADDY_MAIN', config.main, DEFAULT_CADDY_MAIN],
      ['REV4A_CADDY_FILE', config.file, DEFAULT_CADDY_FILE],
    ].filter(([key, value, fallback]) => (saved[key] || fallback) !== value)
      .map(([key, value]) => [key, value]);
    const updatedPaths = applyEnvEdits(environment.content, paths);
    return { config, envBefore, mainBefore, main: planCaddyfile(mainBefore?.text ?? '', config),
      environment: { content: updatedPaths.content, updated: [...environment.updated, ...updatedPaths.updated] } };
  }

  const initial = await plan();
  const printRestart = () => log.info('Restart Rev4a and Recreate running agents to apply the local listen settings.');
  const dryRun = flags.length > 0;
  const available = await caddyAvailable(run);
  const installed = !available && !dryRun;
  if (installed) {
    await installCaddy(io, run);
    log.info('Installed Caddy from its official apt repository.');
  }
  const currentMain = installed ? await readSnapshot(io, initial.config.main) : initial.mainBefore;
  const address = available || installed ? await checkCaddyAdmin(initial.config, currentMain, deps, env, installed) : undefined;
  if (dryRun) {
    if (!available) log.info('Install Caddy from its official apt repository if missing.');
    else log.info(`Caddy answered on its admin endpoint ${address}.`);
    for (const action of initial.main.actions) log.info(action);
    if (initial.main.actions.length && initial.mainBefore) log.info(`Back up ${initial.config.main} before editing it.`);
    for (const key of initial.environment.updated) log.info(`Set ${key} in ${envFile}.`);
    log.info(`Sync ${initial.config.file} and validate ${initial.config.main} before any reload.`);
    printRestart();
    return { changed: false };
  }

  return deps.withLock(initial.config.file, async () => {
    const lockedMain = await readSnapshot(io, initial.config.main);
    const reloadAddress = await checkCaddyAdmin(initial.config, lockedMain, deps, env, installed);
    const { config, envBefore, mainBefore, main, environment } = await plan();
    if (config.file !== initial.config.file || config.main !== initial.config.main) {
      throw new Error('The Caddyfile paths changed during setup. Run setup again.');
    }
    if (mainBefore?.text !== lockedMain?.text) {
      throw new Error(`The main Caddyfile changed during the admin endpoint check. ${installed ? 'Rev4a installed Caddy but changed no Caddy or Rev4a settings.' : 'Nothing was changed.'} Run setup again.`);
    }
    const mainChanged = main.content !== (mainBefore?.text ?? '');
    const envChanged = environment.content !== (envBefore?.text ?? '') || envBefore?.mode !== 0o600;
    let backup;
    let wroteMain = false;
    let wroteEnv = false;
    const mainMode = mainBefore?.mode ?? 0o644;
    const editEnv = async operation => {
      // A custom import can share the environment directory, which is already locked.
      const [envParent, caddyParent] = await Promise.all(
        [dirname(envFile), dirname(config.file)].map(directory => io.realpath(directory)),
      );
      return envParent === caddyParent ? operation() : deps.withLock(envFile, operation, { io });
    };
    const restoreMain = async () => {
      if (!wroteMain) return true;
      const latest = await readSnapshot(io, config.main);
      if (latest?.text === main.content && latest.mode === mainMode
          && (!mainBefore || (latest.uid === mainBefore.uid && latest.gid === mainBefore.gid))) {
        await restoreFile(io, config.main, mainBefore);
        wroteMain = false;
        return true;
      }
      wroteMain = false;
      log.warn(`The main Caddyfile changed during setup. Kept the current ${config.main}.`);
      return false;
    };
    try {
      if (mainChanged) {
        if (mainBefore) {
          const now = (overrides.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
          backup = `${config.main}.bak-${now}`;
          await io.copyFile(config.main, backup, require('node:fs').constants.COPYFILE_EXCL);
        }
        await atomicWrite(io, config.main, main.content, mainMode, mainBefore);
        wroteMain = true;
      }
      if (envChanged && !envBefore) await io.mkdir(dataDir, { recursive: true, mode: 0o700 });
      const result = await applyCaddyfile(config, dataDir, deps, {
        mainChanged,
        forceReload: environment.updated.length > 0,
        reloadAddress,
        restoreMain,
        beforeReload: envChanged ? () => editEnv(async () => {
          const latest = await readSnapshot(io, envFile);
          if (latest?.text !== envBefore?.text || latest?.mode !== envBefore?.mode
              || latest?.uid !== envBefore?.uid || latest?.gid !== envBefore?.gid) {
            throw new Error('The Rev4a environment changed during setup. Run setup again to preserve the latest settings.');
          }
          await atomicWrite(io, envFile, environment.content, 0o600, envBefore);
          wroteEnv = true;
        }) : undefined,
      });
      if (backup) log.info(`Backed up ${config.main} to ${backup}.`);
      for (const action of main.actions) log.info(action);
      if (envChanged) log.info(`Updated the domain and local listen settings in ${envFile}.`);
      if (result.changed) log.info(`Validated and reloaded Caddy with ${result.routes} agent route(s) for ${domain}.`);
      const changed = installed || envChanged || result.changed;
      if (!changed) log.info(`Domain mode for ${domain} is already configured.`);
      else printRestart();
      return { changed };
    } catch (error) {
      const restoreEnv = () => editEnv(async () => {
        const latest = await readSnapshot(io, envFile);
        if (!latest) return;
        if (latest.text === environment.content && latest.mode === 0o600) {
          await restoreFile(io, envFile, envBefore);
          return;
        }
        const current = parseEnvValues(latest.text);
        const setup = parseEnvValues(environment.content);
        const original = parseEnvValues(envBefore?.text ?? '');
        const edits = environment.updated.filter(key => current[key] === setup[key]).map(key => [key, original[key]]);
        if (!edits.length) return;
        try {
          const { content } = applyEnvEdits(latest.text, edits, { keepEmpty: true });
          await atomicWrite(io, envFile, content, 0o600, latest);
        } catch (mergeError) {
          throw new Error(`${mergeError.message.replace(/\.?$/, '.')} Remove ${edits.map(([key]) => key).join(', ')} from ${envFile} or restore their previous values by hand.`,
            { cause: mergeError });
        }
      });
      if (error instanceof CaddyRollbackUnconfirmedError) {
        if (wroteEnv && environment.updated.length) {
          // A timeout or bad response can leave the candidate live. Check the same endpoint used for reloads.
          let notListening = false;
          try {
            await probeCaddyAdmin(reloadAddress, deps);
          } catch (probeError) {
            notListening = adminEndpointNotListening(probeError, reloadAddress.startsWith('unix/'));
          }
          if (notListening) {
            try {
              await restoreEnv();
            } catch (restoreError) {
              throw new Error(`${error.message} No Caddy answers on its admin endpoint any more, and restoring ${envFile} failed: ${restoreError.message.replace(/\.?$/, '.')} `
                + `Remove the Domain settings from ${envFile} before restarting Rev4a.`, { cause: error });
            }
            throw new Error(`${error.message} No Caddy answers on its admin endpoint any more, so the Domain settings were withdrawn from ${envFile}. `
              + 'Start Caddy (sudo systemctl enable --now caddy) and run setup again.', { cause: error });
          }
        }
        throw new Error(`${error.message} Domain settings were kept in ${envFile}. `
          + `To recover, run sudo caddy reload --config ${config.main} --adapter caddyfile. `
          + `To withdraw the managed routes, remove the import of ${config.file} from ${config.main} and reload Caddy.`, { cause: error });
      }
      const rollbacks = [];
      if (wroteMain) rollbacks.push(restoreMain());
      if (wroteEnv) rollbacks.push(restoreEnv());
      const failures = (await Promise.allSettled(rollbacks)).filter(result => result.status === 'rejected');
      if (failures.length) throw new Error(`${error.message} Setup rollback failed: ${failures.map(result => result.reason.message).join(', ')}`);
      throw error;
    }
  }, { io });
}

module.exports = { caddyAdminListen, planCaddyfile, planDomainEnvironment, probeCaddyAdmin, readCaddyAdmin, setupDomain };
