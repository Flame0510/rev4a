export const CLOUDFLARE_PROVIDER_ID = 'cloudflare';
export const CLOUDFLARE_SCOPE_LIMIT = 16_384;

const BASE_SCOPES = ['offline_access', 'user:read', 'account:read'] as const;
const READ_SCOPES = [
  ...BASE_SCOPES, 'zone.read', 'dns.read', 'workers-scripts.read', 'workers-routes.read', 'page.read',
  'workers-r2.read', 'd1.read', 'workers-kv-storage.read', 'analytics.read',
] as const;
// Scope names advertised by https://mcp.cloudflare.com/.well-known/oauth-authorization-server.
export const CLOUDFLARE_SCOPE_PRESETS = {
  Read: READ_SCOPES,
  Edit: [
    ...READ_SCOPES, 'dns.write', 'workers-scripts.write', 'workers-routes.write', 'page.write',
    'workers-r2.write', 'd1.write', 'workers-kv-storage.write', 'cache.purge',
  ],
  Custom: BASE_SCOPES,
} as const;

export type CloudflarePreset = keyof typeof CLOUDFLARE_SCOPE_PRESETS;
export type CloudflareProfile = { preset: CloudflarePreset; scope: string };
export type CloudflareOAuthState = 'authorized' | 'pending-authorization' | 'unauthenticated';
export type CloudflareSignIn = { authorizeUrl: string; pasteBack: boolean };

export function cloudflareProfile(preset: unknown, customScopes?: unknown): CloudflareProfile {
  if (preset !== 'Read' && preset !== 'Edit' && preset !== 'Custom') {
    throw new Error('Choose a Cloudflare permissions preset.');
  }
  const scopes = new Set<string>(CLOUDFLARE_SCOPE_PRESETS[preset]);
  if (preset === 'Custom') {
    if (typeof customScopes !== 'string' || customScopes.length > CLOUDFLARE_SCOPE_LIMIT) {
      throw new Error('Enter a Cloudflare scope list of at most 16,384 characters.');
    }
    for (const name of customScopes.split(/[\s,]+/).filter(Boolean)) {
      if (!/^[a-z0-9_.:-]+$/.test(name)) {
        throw new Error('Use lowercase letters, digits, periods, underscores, colons or hyphens in scope names.');
      }
      scopes.add(name);
    }
  }
  const scope = [...scopes].join(' ');
  if (scope.length > CLOUDFLARE_SCOPE_LIMIT) {
    throw new Error('Use at most 16,384 characters after adding the required Cloudflare scopes.');
  }
  return { preset, scope };
}

/** Read only the OAuth metadata the vault writes, and reject malformed stored options. */
export function storedCloudflareProfile(payload: Record<string, unknown>): CloudflareProfile {
  const options = cloudflareProfile(payload.preset, payload.scope);
  if (options.scope !== payload.scope) throw new Error('The saved Cloudflare permissions are invalid.');
  return options;
}
