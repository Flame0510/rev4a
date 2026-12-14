import { type NextRequest } from "next/server";
/**
 * POST /api/agents/download-image
 *
 * Downloads one OpenClaw version of the agent base image in the background.
 * Body (optional): `{ "version": "2026.12.3" }` — a supported version; without it, the
 * newest supported version the registry publishes. Returns 202 with the version;
 * poll GET /api/agents/image-status for completion, percent and the latest status line.
 *
 * Requires auth. 400 for an unsupported version, 409 if a download is already running,
 * 503 when Docker is not available.
 *
 * DELETE /api/agents/download-image
 *
 * Cancels the running download, if any (kills the docker pull/build process).
 * Requires auth. 404 when nothing is running.
 */
import { NextResponse } from 'next/server';
import { cancelDownload, defaultDownloadVersion, downloadAgentImage, getIsDownloading } from '@/lib/buildAgentImage';
import { isSupportedVersion } from '@/lib/agent-versions';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { dockerAvailable } from '@/lib/docker-socket';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  if (getIsDownloading()) {
    return NextResponse.json(
      { error: 'A download is already in progress' },
      { status: 409 },
    );
  }

  const body = (await request.json().catch(() => null)) as { version?: unknown } | null;
  if (body?.version !== undefined && !isSupportedVersion(body.version)) {
    return NextResponse.json({ error: 'version must be an OpenClaw version this Rev4a supports' }, { status: 400 });
  }
  const version = (body?.version as string | undefined) ?? (await defaultDownloadVersion());

  // Checked again here, next to the start: the first check and this one are separated by
  // awaits, so two requests can pass it together. The loser of the race is refused inside
  // downloadAgentImage, and that rejection would be swallowed by the catch below — the
  // route would answer 202 for a download it never started.
  if (getIsDownloading()) {
    return NextResponse.json({ error: 'A download is already in progress' }, { status: 409 });
  }
  // Refused here rather than inside downloadAgentImage: that check throws before any
  // outcome is recorded, so the banner would get a 202 and then nothing to explain it.
  if (!dockerAvailable()) {
    return NextResponse.json({ error: 'Docker is not available — start Docker and try again' }, { status: 503 });
  }

  // Start download in background — fire and forget. A cancel (DELETE below) makes this
  // reject with 'canceled', not a real failure: skip the log.
  downloadAgentImage({ version }).catch((e: unknown) => {
    if ((e as Error).message !== 'canceled') {
      console.error(`[download-image] OpenClaw ${version}:`, (e as Error).message);
    }
  });

  return NextResponse.json({ started: true, version }, { status: 202 });
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  if (!cancelDownload()) {
    return NextResponse.json({ error: 'No download is running' }, { status: 404 });
  }
  return NextResponse.json({ canceling: true }, { status: 202 });
}
