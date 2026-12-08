export const CLOUDFLARE_PROVIDER_ID = 'cloudflare';

// https://mcp.cloudflare.com/.well-known/oauth-authorization-server, verified 2026-12-08.
export const CLOUDFLARE_ENDPOINTS = {
  issuer: 'https://mcp.cloudflare.com',
  authorize: 'https://mcp.cloudflare.com/authorize',
  register: 'https://mcp.cloudflare.com/register',
  token: 'https://mcp.cloudflare.com/token',
  revoke: 'https://mcp.cloudflare.com/token',
  mcp: 'https://mcp.cloudflare.com/mcp',
} as const;

export const CLOUDFLARE_BASE_SCOPES = ['offline_access', 'user:read', 'account:read'];
export const CLOUDFLARE_PENDING_MS = 10 * 60_000;
export const CLOUDFLARE_REMOVED_NOTICE = 'Rev4a removed its access to Cloudflare. Cloudflare still lists "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications; revoke it there if no other tool of yours uses Cloudflare\'s MCP server.';
export const CLOUDFLARE_REVOKE_WARNING = 'Rev4a could not reach Cloudflare to revoke its access. Revoke "Cloudflare MCP Server" under My Profile → Access Management → Connected Applications in Cloudflare.';

export type CloudflareState = 'not-connected' | 'connected' | 'needs-reconnect';
export type CloudflareStatus = { state: CloudflareState; summary: string; scopes: string[]; pending: boolean; message?: string };
export type CloudflareProfile = CloudflareStatus & {
  connectedAt?: number;
  attempt?: string;
  pendingUntil?: number;
  pasteBack?: boolean;
  revokeWarning?: string;
};
export type CloudflareSignIn = { authorizeUrl: string; pasteBack: boolean; attempt: string };

export interface CloudflarePending {
  stateHash: string;
  verifier: string;
  clientId: string;
  redirectUri: string;
  expiresAt: number;
  pasteBack?: boolean;
}

export interface CloudflarePayload {
  state: CloudflareState;
  agents: Record<string, string>;
  pending?: CloudflarePending;
  clientId?: string;
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  grantedScope?: string;
  connectedAt?: number;
  completedAttempt?: string;
}

export function cloudflareAttempt(pending: CloudflarePending): string {
  return pending.stateHash.slice(0, 16);
}

export function cloudflareGrantSummary(scopes: string[]): string {
  const permissions = scopes.filter((scope) => !CLOUDFLARE_BASE_SCOPES.includes(scope));
  if (permissions.length === 0) return 'Minimal (identity only)';
  if (permissions.every((scope) => /\.(?:read|metadata_read|report|monitoring)$/.test(scope))) return 'Read only';
  return `Can make changes (${permissions.length} ${permissions.length === 1 ? 'permission' : 'permissions'})`;
}

export function cloudflareStatus(payload: CloudflarePayload, now = Date.now()): CloudflareStatus {
  const scopes = [...new Set((payload.grantedScope ?? '').split(/\s+/).filter(Boolean))];
  return {
    state: payload.state,
    summary: payload.grantedScope === undefined ? 'Not connected' : cloudflareGrantSummary(scopes),
    scopes,
    pending: !!payload.pending && payload.pending.expiresAt > now,
  };
}
