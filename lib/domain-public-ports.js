'use strict';

const fs = require('node:fs/promises');
const { join } = require('node:path');

const PUBLIC_PORTS_FILE = 'domain-public-ports.json';
const warned = new Map();
const defaultWarn = message => console.warn(`[domain] ${message}`);

function isDevContainerPort(value) {
  return Number.isInteger(value) && value >= 3001 && value <= 3009;
}

function invalidSettings(file, reason, message, warn) {
  if (warned.get(file) !== reason) {
    warned.set(file, reason);
    warn(message);
  }
  return Object.assign(new Map(), { reason });
}

async function load(file, io, warn) {
  let settings;
  try {
    const stat = await io.lstat(file);
    if (!stat.isFile() || (stat.mode & 0o022)) {
      return invalidSettings(file, 'unsafe',
        `Ignoring ${file}: it must be a regular file writable only by its owner (chmod 600). Dev ports require sign-in until then.`, warn);
    }
    const text = await io.readFile(file, 'utf8');
    try { settings = JSON.parse(text); } catch { /* Handled by the shape check. */ }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    warned.delete(file);
    return new Map();
  }
  const entries = settings?.public && typeof settings.public === 'object' && !Array.isArray(settings.public)
    ? Object.entries(settings.public) : null;
  if (settings?.version !== 1 || !entries || entries.some(([, ports]) => !Array.isArray(ports))) {
    return invalidSettings(file, 'malformed', `Ignoring malformed ${PUBLIC_PORTS_FILE}. Dev ports require sign-in by default.`, warn);
  }
  warned.delete(file);
  const result = new Map();
  for (const [agentId, ports] of entries) {
    const valid = new Set(ports.filter(isDevContainerPort));
    if (valid.size) result.set(agentId, valid);
  }
  return result;
}

async function readDomainPublicPorts(dataDir, io = fs, warn = defaultWarn) {
  return load(join(dataDir, PUBLIC_PORTS_FILE), io, warn).then(settings => new Map(settings), () => new Map());
}

async function save(file, settings, { io, atomicWrite }) {
  const entries = [...settings].map(([id, ports]) => [id, [...ports].sort((a, b) => a - b)]);
  await atomicWrite(io, file, JSON.stringify({ version: 1, public: Object.fromEntries(entries) }) + '\n', 0o600);
}

async function setDomainPortSignIn(dataDir, lockFile, agentId, containerPort, requireSignIn, deps) {
  if (!isDevContainerPort(containerPort) || typeof requireSignIn !== 'boolean') throw new Error('Invalid dev port sign-in setting.');
  const { io, withLock, warn = defaultWarn } = deps;
  const file = join(dataDir, PUBLIC_PORTS_FILE);
  return withLock(lockFile, async () => {
    const settings = await load(file, io, warn);
    if (settings.reason === 'unsafe') {
      throw new Error(`${file} is not a regular file writable only by its owner. Run chmod 600 on it (or move it away), then try again.`);
    }
    // Never replace a file that is not ours (e.g. a Caddy path pointed at it): nothing in it is public, so a
    // close is already true and an open is refused.
    if (settings.reason === 'malformed') {
      if (requireSignIn) return true;
      throw new Error(`${file} is not a Rev4a dev port settings file. Nothing was changed. Move it away and try again.`);
    }
    const ports = settings.get(agentId) ?? new Set();
    const previous = !ports.has(containerPort);
    if (previous !== requireSignIn) {
      if (requireSignIn) ports.delete(containerPort);
      else ports.add(containerPort);
      if (ports.size) settings.set(agentId, ports);
      else settings.delete(agentId);
      await save(file, settings, deps);
    }
    return previous;
  }, { io });
}

async function removeDomainPublicPorts(dataDir, lockFile, agentId, deps, domainEnabled) {
  const { io, withLock, warn = defaultWarn } = deps;
  const file = join(dataDir, PUBLIC_PORTS_FILE);
  // A direct-only install may have neither settings nor a Caddy directory.
  if (!domainEnabled && !(await load(file, io, warn)).has(agentId)) return;
  const remove = async () => {
    const settings = await load(file, io, warn);
    if (settings.delete(agentId)) await save(file, settings, deps);
  };
  await withLock(lockFile, remove, { io }).catch(error => {
    // Domain mode may have been removed together with its Caddy directory.
    if (domainEnabled || error.code !== 'ENOENT') throw error;
    return withLock(file, remove, { io });
  });
}

module.exports = { PUBLIC_PORTS_FILE, isDevContainerPort, readDomainPublicPorts, setDomainPortSignIn, removeDomainPublicPorts };
