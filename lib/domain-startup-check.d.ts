import type { caddyDependencies } from './caddy.js';
import type { CaddyAdminProbeOptions } from './caddy-setup.js';
import type { DomainEnv } from './domain.js';

export function checkDomainAtStartup(options: CaddyAdminProbeOptions & Partial<ReturnType<typeof caddyDependencies>> & {
  dataDir: string;
  env?: DomainEnv;
  log?: Pick<Console, 'warn'>;
}): Promise<void>;
