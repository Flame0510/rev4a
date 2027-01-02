'use strict';

const fs = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFile } = require('node:child_process');
const { parseEnvValues } = require('./env-file.js');
const { withFileDirectoryLock } = require('./file-lock.js');
const { dockerRequestJson } = require('./docker-socket-path.js');
const { hasCaddyImport, onDemandOptions, scanCaddyfile } = require('./caddyfile.js');
const { BCRYPT, DEV_USER, RELOAD_UNCONFIRMED, emptyCaddyfile, agentBase, agentHostPort, buildNameTable, caddyFilePath, canRouteAgent,
  clearReloadMarker, domainConfig, isGenerated, readAssignments, readManagedRouteAuth, readRetiredLabels, renderCaddyfile, supportsStreamCloseDelay } = require('./domain.js');
const { PUBLIC_PORTS_FILE, readDomainPublicPorts, setDomainPortSignIn, removeDomainPublicPorts } = require('./domain-public-ports.js');

class CaddyRollbackUnconfirmedError extends AggregateError {}

function runCommand(file, args, { input, timeout = 15_000, cwd, env, maxBuffer } = {}) {
  return new Promise((resolve, reject) => {
    const options = { encoding: 'utf8', timeout, cwd, env };
    if (maxBuffer !== undefined) options.maxBuffer = maxBuffer;
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        // execFile also kills the child for maxBuffer; that error carries a string code.
        if (error.killed && typeof error.code !== 'string') {
          const tail = stderr.trimEnd().split(/\r?\n/).slice(-5).join('\n').slice(-500).trimStart();
          error.message = `${file} ${args[0]} timed out after ${timeout / 1000} s${tail ? `\n${tail}` : ''}`;
        } else if (input === undefined && stderr.trim()) {
          // Node's own message already ends with stderr; keep it only when it names a distinct reason (maxBuffer).
          const reason = typeof error.code === 'string' ? `\n${error.message.trim()}` : '';
          error.message = `${file} ${args[0]}: ${stderr.trim()}${reason}`;
        }
        reject(error);
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin.on('error', () => {}); // The exit callback reports early command failures.
    child.stdin.end(input);
  });
}

async function readSnapshot(io, file) {
  let stat;
  try {
    stat = await io.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${file}.`);
  return { text: await io.readFile(file, 'utf8'), mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
}

async function atomicWrite(io, file, text, mode, owner) {
  const temp = join(dirname(file), `.rev4a-${randomBytes(12).toString('hex')}.tmp`);
  const handle = await io.open(temp, 'wx', mode);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      if (owner) await handle.chown(owner.uid, owner.gid);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await io.rename(temp, file);
  } catch (error) {
    await io.unlink(temp).catch(() => {});
    throw error;
  }
}

async function restoreFile(io, file, previous) {
  if (previous) await atomicWrite(io, file, previous.text, previous.mode, previous);
  else await io.unlink(file);
}

async function caddyAvailable(run) {
  try {
    await run('caddy', ['version']);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function agentFromInspect(inspect) {
  const containerName = (inspect.Name || '').replace(/^\//, '');
  if (!/^[A-Za-z0-9][\w.-]*$/.test(containerName)) throw new Error('Docker returned an invalid agent container name.');
  return {
    id: inspect.Id,
    agentId: inspect.Config?.Labels?.AGENT_ID,
    containerName,
    displayName: inspect.Config?.Env?.find(entry => entry.startsWith('AGENT_NAME='))?.slice('AGENT_NAME='.length),
    created: inspect.Created,
    running: canRouteAgent(inspect.State),
    activeBindings: inspect.NetworkSettings?.Ports,
  };
}

async function checkAgentRoute({ container, base, containerPort, hostPort }, dockerFetch = dockerRequestJson) {
  const inspect = await dockerFetch('GET', `/containers/${encodeURIComponent(container)}/json`, 2000, AbortSignal.timeout(2000));
  if (!inspect.Config?.Labels?.AGENT_ID) return false;
  const agent = agentFromInspect(inspect);
  return agent.containerName === container && agentBase(agent) === base
    && agentHostPort(agent, containerPort) === hostPort;
}

async function readAgents(dockerFetch) {
  const signal = AbortSignal.timeout(15_000);
  const filters = encodeURIComponent(JSON.stringify({ label: ['AGENT_ID'] }));
  const containers = await dockerFetch('GET', `/containers/json?all=true&filters=${filters}`, 5000, signal);
  if (!Array.isArray(containers)) throw new Error('Docker returned an invalid container list (expected an array).');
  const agents = [];
  // Bound concurrent Docker requests without letting a failed inspect silently remove a route.
  for (let start = 0; start < containers.length; start += 8) {
    const batch = await Promise.all(containers.slice(start, start + 8).map(async container => {
      const inspect = await dockerFetch('GET', `/containers/${encodeURIComponent(container.Id)}/json`, 5000, signal);
      return agentFromInspect(inspect);
    }));
    agents.push(...batch);
  }
  return agents;
}

function validCredential(snapshot) {
  if (snapshot?.mode !== 0o600) return null;
  let credential;
  try { credential = JSON.parse(snapshot.text); } catch { return null; }
  return credential?.user === DEV_USER && typeof credential.password === 'string'
    && /^[A-Za-z0-9_-]{32}$/.test(credential.password)
    && typeof credential.hash === 'string' && BCRYPT.test(credential.hash) ? credential : null;
}

async function readDomainCredential(dataDir, io = fs) {
  try {
    const credential = validCredential(await readSnapshot(io, join(dataDir, 'domain-auth.json')));
    return credential ? { user: credential.user, password: credential.password } : null;
  } catch {
    return null;
  }
}

async function devHash(dataDir, { io, run, warn }) {
  const file = join(dataDir, 'domain-auth.json');
  const previous = await readSnapshot(io, file);
  const credential = validCredential(previous);
  if (credential) return { hash: credential.hash, save: null };

  const password = randomBytes(24).toString('base64url');
  let hash;
  try {
    hash = await run('caddy', ['hash-password', '--algorithm', 'bcrypt'], { input: password });
  } catch {
    throw new Error('Caddy could not hash the dev port password.');
  }
  if (!BCRYPT.test(hash)) throw new Error('Caddy returned an invalid bcrypt hash.');
  // Persist the password before Caddy can serve the matching hash. A retry can reuse it if reload fails.
  const save = async () => {
    await atomicWrite(io, file, JSON.stringify({ user: DEV_USER, password, hash }) + '\n', 0o600, previous);
    if (previous) warn?.('Regenerated the invalid domain credential file with mode 0600.');
  };
  return { hash, save };
}

function caddyDependencies(overrides) {
  return { io: fs, run: runCommand, dockerFetch: dockerRequestJson, withLock: withFileDirectoryLock, ...overrides };
}

async function caddyMain(io, config) {
  const text = (await readSnapshot(io, config.main))?.text ?? '';
  const { blocks, imports } = scanCaddyfile(text);
  const options = onDemandOptions(text, blocks.find(block => block.header.length === 0));
  return { imports, askUrl: options?.ask?.value, permission: Boolean(options?.permission) };
}

async function verifyCaddyImport(io, config) {
  const { imports } = await caddyMain(io, config);
  if (!hasCaddyImport(imports, config)) {
    throw new Error(`${config.file} is not imported by ${config.main}. Run rev4a domain setup on the host.`);
  }
}

/**
 * Sync keeps the pre-NET-2 list so an install whose Caddy path already used the settings file name keeps syncing
 * after the update (that file then reads as malformed: nothing public). Setup and the dev port switch also refuse
 * the settings file, and the switch never overwrites a file that is not a settings file.
 */
function checkCaddyPaths(config, dataDir, { includePublicPorts = false } = {}) {
  const names = ['.env', 'domain-auth.json', ...(includePublicPorts ? [PUBLIC_PORTS_FILE] : [])];
  const reserved = names.map(name => resolve(dataDir, name));
  if (reserved.includes(config.file) || reserved.includes(config.main)) throw new Error('Caddyfile paths must be separate from Rev4a data files.');
}

/** Caller holds the directory lock. Setup can include its main-file edit in the same validation. */
async function applyCaddyfile(config, dataDir, deps, {
  mainChanged = false, forceReload = false, reloadAddress, beforeReload, restoreMain, forgetContainer,
} = {}) {
  const { io, run, dockerFetch } = deps;
  checkCaddyPaths(config, dataDir);
  const previous = await readSnapshot(io, config.file);
  if (previous && !isGenerated(previous.text)) throw new Error(`Refusing to replace an unmanaged file at ${config.file}.`);
  const agents = await readAgents(dockerFetch);
  const assignments = readAssignments(previous?.text, config.domain);
  const retired = readRetiredLabels(previous?.text, config.domain);
  if (forgetContainer) {
    const name = assignments.get(forgetContainer)?.name;
    if (name) retired.add(name);
    assignments.delete(forgetContainer);
  }
  const publicPorts = await readDomainPublicPorts(dataDir, io, deps.warn);
  const table = buildNameTable(agents, assignments, config.port, retired, publicPorts);
  let streamCloseDelay;
  try {
    streamCloseDelay = supportsStreamCloseDelay(await run('caddy', ['version']));
  } catch {
    // A failed probe keeps the previous file's choice, so a transient error does not rewrite and reload every route.
    streamCloseDelay = /^\t\t\tstream_close_delay 5m$/m.test(previous?.text ?? '');
  }
  const credential = table.routes.some(route => route.dev && !route.public) ? await devHash(dataDir, deps) : undefined;
  const hash = credential?.hash;
  const next = renderCaddyfile(config, table, hash, { streamCloseDelay });
  const fileChanged = previous?.text !== next || previous?.mode !== 0o644;
  const configChanged = fileChanged || mainChanged;
  const needsReload = configChanged || forceReload;
  if (!needsReload && !beforeReload && !credential?.save) {
    await verifyCaddyImport(io, config);
    return { changed: false, routes: table.routes.length };
  }

  // The renderer ends with a newline. Keep its generated header first for older Rev4a builds.
  const candidate = next + RELOAD_UNCONFIRMED;
  if (fileChanged) await atomicWrite(io, config.file, candidate, 0o644, previous);
  const args = ['--config', config.main, '--adapter', 'caddyfile'];
  const reloadArgs = reloadAddress ? [...args, '--address', reloadAddress] : args;
  // Caddy normally skips loading a config identical to the one already active.
  const applyArgs = forceReload && !configChanged ? [...reloadArgs, '--force'] : reloadArgs;
  let reloadTried = false;
  try {
    await run('caddy', ['validate', ...args]);
    await verifyCaddyImport(io, config);
    await beforeReload?.();
    await credential?.save?.();
    if (needsReload) {
      reloadTried = true;
      await run('caddy', ['reload', ...applyArgs]);
    }
  } catch (error) {
    // Keep an empty import target when the first sync fails. Both files must be restored
    // before reloading so a site adopted during setup is live again after a confirmed rollback.
    const restored = previous?.text ?? emptyCaddyfile();
    const writeRestored = text => atomicWrite(io, config.file, text, previous?.mode ?? 0o644, previous);
    const restorations = await Promise.allSettled([
      fileChanged ? writeRestored(restored) : undefined,
      restoreMain?.(),
    ]);
    const failures = restorations.flatMap(result => {
      if (result.status === 'rejected') return [result.reason];
      if (result.value === false) return [new Error(`The main Caddyfile at ${config.main} changed during setup.`)];
      return [];
    });
    if (!reloadTried && failures.length) {
      throw new AggregateError([error, ...failures], `${error.message} Caddyfile restoration failed: ${failures.map(failure => failure.message).join('; ')}`);
    }
    if (reloadTried) {
      if (!failures.length) {
        try { await run('caddy', ['reload', ...reloadArgs]); }
        catch (rollbackError) { failures.push(rollbackError); }
      }
      if (failures.length) {
        const reason = failures.map(failure => failure.message).join('; ');
        // A settings-only reload has no changed Caddyfile or route reservation to preserve.
        if (!configChanged) {
          throw new AggregateError([error, ...failures], `${error.message.replace(/\.?$/, '.')} Caddy reload retry failed: ${reason}`);
        }
        const warning = `CADDY ROLLBACK UNCONFIRMED. Live routes are unknown. ${reason}`;
        deps.warn?.(warning);
        try {
          await atomicWrite(io, config.file, candidate, 0o644, previous);
        } catch (writeError) {
          failures.push(writeError);
          deps.warn?.(`Could not keep the unconfirmed Caddy candidate at ${config.file}: ${writeError.message}`);
        }
        throw new CaddyRollbackUnconfirmedError([error, ...failures], `${error.message} ${warning}`);
      }
      const confirmed = clearReloadMarker(restored);
      if (confirmed !== restored) {
        await writeRestored(confirmed).catch(markerError => deps.warn?.(`Could not clear the Caddy reload marker: ${markerError.message}`));
      }
    }
    throw error;
  }
  if (fileChanged) {
    // Leave the marker on a failed final write so the next sync retries the transaction.
    try {
      await atomicWrite(io, config.file, next, 0o644, previous);
    } catch (error) {
      deps.warn?.(`Could not clear the Caddy reload marker: ${error.message}`);
    }
  }
  return { changed: needsReload, routes: table.routes.length };
}

async function readDomainSettings(env, dataDir, io) {
  const content = await io.readFile(join(dataDir, '.env'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const saved = parseEnvValues(content);
  const fromFile = new Set((env.REV4A_DOTENV_KEYS || '').split(','));
  const settings = { ...env };
  for (const key of ['REV4A_DOMAIN', 'REV4A_CADDY_FILE', 'REV4A_CADDY_MAIN',
    'REV4A_LISTEN', 'REV4A_TRUSTED_PROXIES', 'REV4A_AGENT_PORTS_LISTEN']) {
    if (saved[key] || fromFile.has(key)) settings[key] = saved[key] || undefined;
  }
  return { settings, saved };
}

async function awaitingRestart(config, env, dataDir, io) {
  const { settings, saved } = await readDomainSettings(env, dataDir, io);
  const next = domainConfig(settings);
  if (!next || ['domain', 'file', 'main'].some(key => next[key] !== config[key])) return true;

  // The CLI can set a custom port through its own environment without writing PORT to .env.
  const installedAsk = (await caddyMain(io, config)).askUrl;
  return installedAsk ? installedAsk !== config.askUrl
    : Boolean(saved.PORT && domainConfig({ ...settings, PORT: saved.PORT }).port !== config.port);
}

let lastError;
let restartPending = false;
async function syncCaddy({ env = process.env, dataDir, forgetContainer, ...overrides }) {
  if (!env.REV4A_DOMAIN?.trim()) return { ok: true, changed: false };
  const log = overrides.log ?? console;
  const deps = caddyDependencies({ warn: message => log.warn(`[domain] ${message}`), ...overrides });
  try {
    const config = domainConfig(env);
    if (!await caddyAvailable(deps.run)) throw new Error('Caddy is missing. Run rev4a domain setup on the host.');
    const result = await deps.withLock(config.file, async () => {
      if (await awaitingRestart(config, env, dataDir, deps.io)) {
        if (!restartPending) log.info('[domain] Saved Caddy settings differ from the running Rev4a configuration. Sync is paused until restart.');
        restartPending = true;
        return { changed: false, paused: true };
      }
      restartPending = false;
      return applyCaddyfile(config, dataDir, deps, { forgetContainer });
    }, { io: deps.io });
    lastError = undefined;
    if (result.changed) log.info(`[domain] Reloaded Caddy with ${result.routes} agent route(s) for ${config.domain}.`);
    return { ok: true, ...result };
  } catch (error) {
    if (lastError !== error.message) log.warn(`[domain] Caddy sync failed: ${error.message}`);
    lastError = error.message;
    return { ok: false, changed: false, error: error.message };
  }
}

// Keep dashboard mutations in order across the gap between the settings lock and the sync lock.
const portChanges = new Map();
async function queuePortChange(dataDir, operation) {
  const job = (portChanges.get(dataDir) ?? Promise.resolve()).then(operation);
  const settled = job.catch(() => {});
  portChanges.set(dataDir, settled);
  try {
    return await job;
  } finally {
    if (portChanges.get(dataDir) === settled) portChanges.delete(dataDir);
  }
}

async function matchesLivePortAuth({ file, domain }, io, agentId, containerPort, requireSignIn) {
  const content = await io.readFile(file, 'utf8').catch(() => null);
  const auth = content === null ? null : readManagedRouteAuth(content, domain);
  if (!auth) return false;
  const expected = requireSignIn ? 'basic' : 'public';
  // Remembered assignments can share an ID after a rename. Check every route that is still live.
  for (const { id, name } of readAssignments(content, domain).values()) {
    if (id !== agentId) continue;
    const liveAuth = auth.get(`${name}-${containerPort}`);
    if (liveAuth !== undefined && liveAuth !== expected) return false;
  }
  return true;
}

async function updateDomainPortSignIn({ env = process.env, dataDir, agentId, containerPort, requireSignIn, agentExists }, overrides = {}) {
  const config = domainConfig(env);
  if (!config) throw new Error('Domain mode is not configured');
  checkCaddyPaths(config, dataDir, { includePublicPorts: true });
  const log = overrides.log ?? console;
  const deps = caddyDependencies({ warn: message => log.warn(`[domain] ${message}`), ...overrides, atomicWrite });
  const syncRoutes = overrides.sync ?? (() => syncCaddy({ ...overrides, env, dataDir }));
  async function runSync() {
    try { return await syncRoutes(); }
    catch (error) { return { ok: false, changed: false, error: error.message }; }
  }
  return queuePortChange(dataDir, async () => {
    if (agentExists && !await agentExists()) return null;
    const save = value => setDomainPortSignIn(dataDir, config.file, agentId, containerPort, value, deps);
    await save(requireSignIn);
    let result = await runSync();
    const matchesLive = () => matchesLivePortAuth(config, deps.io, agentId, containerPort, requireSignIn);
    if (!result.paused && (result.ok ? !await matchesLive() : requireSignIn)) {
      const { changed } = result;
      result = await runSync();
      if (!result.paused && (!result.ok || !await matchesLive())) {
        // Caddy command output may contain configuration details. Keep it out of the close response.
        const reason = result.ok ? 'live route authentication did not match' : 'Caddy sync failed';
        const error = requireSignIn
          ? `Sign-in is saved, but Rev4a could not confirm that the port is protected: Caddy could not apply it (${reason}). The port may still be public: use Retry sign-in in the Ports section, or check Caddy.`
          : 'The change was saved but is not live yet. Refresh in a moment.';
        result = { ok: false, changed, error };
      }
    }
    if ((!result.ok || result.paused) && !requireSignIn) {
      try {
        await save(true).catch(() => save(true));
      } catch {
        const message = `Could not restore sign-in for agent ${agentId} port ${containerPort}. The port may become public on the next sync. Turn the Requires sign-in switch on again in the agent's Ports section.`;
        log.error(`[domain] ${message}`);
        return { ok: false, changed: false, restoreFailed: true, error: message };
      }
      // The daemon may have applied the open setting before our sync acquired the lock.
      let unconfirmed = false;
      if (!result.paused) {
        const reconciliation = await runSync();
        unconfirmed = !reconciliation.ok && !reconciliation.paused;
        if (!reconciliation.ok || reconciliation.paused) {
          log.warn(`[domain] Could not reapply sign-in for agent ${agentId} port ${containerPort}: ${reconciliation.error ?? (reconciliation.paused ? 'Caddy sync is paused' : 'Caddy sync failed')}.`);
        }
        if (reconciliation.paused) result = reconciliation;
      }
      // The open did not take: sign-in was restored. Keep Caddy command output (it may quote
      // configuration) in the server log, never in the response.
      if (!result.ok) {
        if (result.error) log.warn(`[domain] Could not make agent ${agentId} port ${containerPort} public: ${result.error}`);
        // When the reconciliation failed too, another sync may already have published the route:
        // never claim a state Rev4a could not confirm.
        result = { ...result, error: unconfirmed
          ? 'Could not make this port public, and Caddy could not confirm that sign-in is back on. The port may be public: use Retry sign-in in the Ports section, or check Caddy.'
          : 'Could not make this port public: Caddy could not apply the change. Sign-in stays on.' };
      }
    }
    return result;
  });
}

async function removeAgentDomainPublicPorts({ env = process.env, dataDir, agentId }, overrides = {}) {
  const domainEnabled = Boolean(env.REV4A_DOMAIN?.trim());
  const file = caddyFilePath(env);
  const deps = caddyDependencies({ ...overrides, atomicWrite });
  await queuePortChange(dataDir, () => removeDomainPublicPorts(dataDir, file, agentId, deps, domainEnabled));
}

module.exports = { CaddyRollbackUnconfirmedError, applyCaddyfile, atomicWrite, caddyAvailable, caddyDependencies, caddyMain, checkAgentRoute,
  readDomainCredential, readDomainSettings, readSnapshot, removeAgentDomainPublicPorts, restoreFile, syncCaddy, updateDomainPortSignIn };
