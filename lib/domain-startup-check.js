'use strict';

const { join } = require('node:path');
const { caddyDependencies, readSnapshot } = require('./caddy.js');
const { caddyAdminListen, probeCaddyAdmin, readCaddyAdmin } = require('./caddy-setup.js');
const { domainConfig } = require('./domain.js');
const { parseSetting } = require('./listen-addresses.js');

let checked = false;
async function checkDomainAtStartup({ dataDir, env = process.env, log = console, ...overrides }) {
  try {
    if (checked || !env.REV4A_DOMAIN?.trim() || parseSetting(env.REV4A_LISTEN).kind !== 'local') return;
    checked = true;
    const deps = caddyDependencies(overrides);
    let admin;
    try {
      const config = domainConfig(env);
      if (config) {
        const main = await readSnapshot(deps.io, config.main);
        admin = await readCaddyAdmin(config, main, deps, { env, timeout: 2000 });
      }
    } catch { /* The Caddyfile or CLI may be unavailable. Try the inherited or default address. */ }
    const listen = caddyAdminListen(admin, env);
    try {
      await probeCaddyAdmin(listen, deps);
    } catch {
      log.warn(`[domain] Domain mode is set but no Caddy answers on ${listen || 'its admin endpoint (CADDY_ADMIN is empty)'}; the dashboard listens only on this host. `
        + 'Start Caddy (sudo systemctl enable --now caddy), or remove REV4A_DOMAIN, REV4A_LISTEN and REV4A_AGENT_PORTS_LISTEN '
        + `from ${join(dataDir, '.env')} and restart Rev4a to go back to Direct access.`);
    }
  } catch { /* Startup proceeds even if the check or logger fails. */ }
}

module.exports = { checkDomainAtStartup };
