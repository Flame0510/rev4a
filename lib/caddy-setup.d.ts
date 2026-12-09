import type { get } from 'node:http';
import type { networkInterfaces } from 'node:os';
import type { caddyDependencies } from './caddy.js';
import type { DomainConfig, DomainEnv } from './domain.js';

interface CaddyAdmin { listen?: string; disabled?: boolean }
type CaddyDependencies = ReturnType<typeof caddyDependencies>;
export interface CaddyAdminProbeOptions {
  httpGet?: typeof get;
  interfaces?: typeof networkInterfaces;
}

export function readCaddyAdmin(
  config: DomainConfig, mainBefore: { text: string } | null,
  deps: CaddyDependencies, options?: NonNullable<Parameters<CaddyDependencies['run']>[2]> & { allowTemporaryFile?: boolean },
): Promise<CaddyAdmin | undefined>;
export function caddyAdminListen(admin: CaddyAdmin | undefined, env: DomainEnv): string;
export function probeCaddyAdmin(listen: string, options?: CaddyAdminProbeOptions): Promise<string>;
export function planCaddyfile(text: string, config: DomainConfig): { content: string; actions: string[] };
export function planDomainEnvironment(text: string, domain: string, inherited: DomainEnv): { content: string; updated: string[] };
export function setupDomain(options: CaddyAdminProbeOptions & { args: string[]; dataDir: string; env?: DomainEnv }): Promise<{ changed: boolean }>;
