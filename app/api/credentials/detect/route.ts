import { NextResponse, type NextRequest } from 'next/server';
import { listProfiles, getSecret, StoredCredentialReadError } from '@/lib/credentials/vault';
import {
  listAgentContainers,
  probeContainer,
  profileTokenHash,
  vercelCurrentTeam,
  supabaseProjectRef,
  detectHoldings,
  detectCloudflareCredential,
  resolveCredentials,
  type ContainerProbe,
  type DetectedCredential,
} from '@/lib/credentials/detect';
import { agentUsesCodex } from '@/lib/credentials/runtime';
import { mapWithConcurrency } from '@/lib/docker-exec';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { CLOUDFLARE_PROVIDER_ID } from '@/lib/credentials/cloudflare-profile';
import { detectCloudflareForAgent } from '@/lib/credentials/delivery';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Limits the number of agents probed at once. */
const AGENT_QUERY_CONCURRENCY = 6;

interface DetectedStatus {
  container: string;
  agentId: string;
  displayName?: string;
  githubLoggedIn?: boolean;
  githubUser?: string;
  githubCliInstalled: boolean;
  vercelLoggedIn?: boolean;
  vercelUser?: string;
  vercelTeam?: string;
  vercelCliInstalled: boolean;
  supabaseLoggedIn?: boolean;
  supabaseLinked?: boolean;
  supabaseProjectRef?: string;
  supabaseCliInstalled: boolean;
  trelloLoggedIn: boolean;
  /** Legacy trello-cli probe; false on the 2026.9.9 image, whose bundled skill uses curl and jq. */
  trelloCliInstalled: boolean;
  notionLoggedIn: boolean;
  /** Managed mongosh version in the agent ('' when none); shown on the MongoDB rows. */
  mongoshVersion: string;
  mongoshForeign: boolean;
  /** The default model runs on the ChatGPT (Codex) runtime: env entries reach only OpenClaw-run commands. */
  codex: boolean;
  toolsMdHasMarkers: boolean;
  matchedProfiles: { profileId: string; providerId: string; label: string }[];
  /**
   * Providers with a token present in the container, whether or not it belongs
   * to a stored profile. A provider listed here but absent from
   * `matchedProfiles` holds a credential nobody in the vault accounts for.
   */
  installedProviders: string[];
  /**
   * What the container really holds, per provider, by every delivery method (secret store,
   * managed GitHub identity, Vercel files). The page uses this for stored-token switches.
   * Hashes are compared inside this route; no token value is ever returned. `present` is null
   * where the container could not be read for that provider (never guessed as "holds nothing").
   */
  credentials: DetectedCredential[];
}

interface DetectionError {
  container: string;
  agentId: string;
  error: string;
}

/** Last non-empty line of `vercel whoami` — the rest is header noise. */
function extractUsername(raw: string): string {
  const lines = raw.split('\n').filter((l) => l.trim());
  return lines[lines.length - 1]?.trim() || raw.trim();
}

/**
 * Stored profiles with their token hashes, computed once per request.
 *
 * This used to run inside the per-container loop: `listProfiles()` plus one
 * `getSecret()` per profile, each opening its own SQLite connection, repeated
 * for every agent. Nothing in it depends on the container, so it is hoisted.
 */
interface ProfileMatch {
  profileId: string;
  providerId: string;
  label: string;
}

type HashedProfile = ProfileMatch & { tokenHash: string };

function loadHashedProfiles(profiles: ReturnType<typeof listProfiles>): HashedProfile[] {
  const hashed: HashedProfile[] = [];
  for (const { id, providerId, label } of profiles) {
    if (providerId === CLOUDFLARE_PROVIDER_ID) continue;
    let secret: ReturnType<typeof getSecret>;
    try {
      secret = getSecret(id);
    } catch (error) {
      // Database errors propagate; only an unreadable payload is skipped.
      if (!(error instanceof StoredCredentialReadError)) throw error;
      console.warn(`[credentials] detect skipped profile ${id}: ${error.message}`);
      continue;
    }
    let tokenHash: string;
    try {
      tokenHash = profileTokenHash(secret, providerId);
    } catch {
      // A stored value of the wrong type (a number where a token belongs): fixed text, never the value.
      console.warn(`[credentials] detect skipped profile ${id}: The stored credential could not be read`);
      continue;
    }
    if (tokenHash) hashed.push({ profileId: id, providerId, label, tokenHash });
  }
  return hashed;
}

function shape(
  container: string, agentId: string, probe: ContainerProbe, profiles: HashedProfile[], codex: boolean,
  cloudflare: DetectedCredential, cloudflareProfiles: ProfileMatch[], logins: boolean,
): DetectedStatus {
  const credentials = [...resolveCredentials(detectHoldings(probe), profiles, probe.digests), cloudflare];
  const held = (providerId: string) => credentials.find((c) => c.providerId === providerId);
  // `gh` changed the wording: 2.97 prints "…github.com account <user>", older
  // builds print "…as <user>". The image installs it unpinned from apt, so both
  // are accepted rather than tracking whichever one ships today.
  const ghMatch = /Logged in to github\.com (?:as|account) (\S+)/.exec(probe.ghStatus);
  const githubLoggedIn =
    probe.cli.gh && !probe.ghStatus.includes('not logged into any GitHub hosts') && !!ghMatch;

  const whoami = probe.vercelWhoami.trim();
  const vercelLoggedIn =
    probe.cli.vercel && !!whoami && !whoami.includes('Error:') && !whoami.includes('Not authorized');

  const projects = probe.supabaseProjects.trim();
  // The exit status is the signal, not the wording. Matching on 'Unauthorized'
  // recognised only the one failure whose text happened to say so; a missing
  // token and an unreachable network both printed something else and passed.
  const supabaseLoggedIn = probe.cli.supabase && probe.supabaseRc === 0 && !!projects;
  const projectRef = supabaseLoggedIn ? supabaseProjectRef(probe) : '';
  const github = held('github-pat');

  return {
    container,
    agentId,
    displayName: probe.agentName || undefined,
    ...(logins ? {
      githubLoggedIn: githubLoggedIn || !!github?.present,
      githubUser: ghMatch?.[1] ?? github?.login ?? '',
      vercelLoggedIn,
      vercelUser: vercelLoggedIn ? extractUsername(probe.vercelWhoami) : '',
      vercelTeam: vercelLoggedIn ? vercelCurrentTeam(probe) : '',
      supabaseLoggedIn,
      supabaseLinked: !!projectRef,
      supabaseProjectRef: projectRef,
    } : github?.present ? {
      githubLoggedIn: true,
      ...(github.login ? { githubUser: github.login } : {}),
    } : {}),
    githubCliInstalled: probe.cli.gh,
    vercelCliInstalled: probe.cli.vercel,
    supabaseCliInstalled: probe.cli.supabase,
    // Neither ships a status command, so the flags reflect the secret store.
    trelloLoggedIn: !!held('trello')?.present,
    trelloCliInstalled: probe.cli.trello,
    notionLoggedIn: !!held('notion')?.present,
    mongoshVersion: probe.digests.mongoshVersion,
    mongoshForeign: probe.digests.mongoshForeign,
    codex,
    toolsMdHasMarkers: probe.toolsMdMarkers > 0,
    matchedProfiles: [...profiles, ...cloudflareProfiles]
      .filter((p) => credentials.some((c) => c.profileIds.includes(p.profileId)))
      .map(({ profileId, providerId, label }) => ({ profileId, providerId, label })),
    installedProviders: credentials.filter((c) => c.present === true).map((c) => c.providerId),
    credentials,
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request); if (denied) return denied as any;
  try {
    const url = new URL(request.url);
    const filterAgent = url.searchParams.get('agent');
    const logins = url.searchParams.get('logins') !== '0';

    let containers = await listAgentContainers();
    if (filterAgent) {
      containers = containers.filter((c) => c.name === filterAgent);
      if (containers.length === 0) {
        return NextResponse.json({ error: `Agent "${filterAgent}" not found` }, { status: 404 });
      }
    }

    const stored = listProfiles();
    const profiles = loadHashedProfiles(stored);
    const cloudflareProfiles = stored.filter((p) => p.providerId === CLOUDFLARE_PROVIDER_ID)
      .map(({ id: profileId, providerId, label }) => ({ profileId, providerId, label }));
    const cloudflareProfileIds = cloudflareProfiles.map((p) => p.profileId);

    // The callback swallows its own failures: mapWithConcurrency is fail-fast,
    // so letting one unreachable container reject would discard the results
    // already computed for every other agent.
    const agents = await mapWithConcurrency<{ name: string; agentId: string }, DetectedStatus | DetectionError>(
      containers,
      AGENT_QUERY_CONCURRENCY,
      async ({ name, agentId }) => {
        try {
          const [probe, codex] = await Promise.all([
            probeContainer(name, logins), agentUsesCodex(name),
          ]);
          if (!probe.ok) {
            return { container: name, agentId, error: 'Container did not respond' };
          }
          const oauth = cloudflareProfileIds.length
            ? (probe.digests.digestOk ? probe.digests.cloudflare : null)
              ?? await detectCloudflareForAgent(name, request.signal).catch(() => null)
            : null;
          const cloudflare = detectCloudflareCredential(oauth, cloudflareProfileIds);
          return shape(name, agentId, probe, profiles, codex, cloudflare, cloudflareProfiles, logins);
        } catch (e: unknown) {
          return { container: name, agentId, error: (e as Error).message };
        }
      },
    );

    return NextResponse.json({ agents });
  } catch (e: unknown) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
