/**
 * GET /api/agents/image-status
 *
 * Which OpenClaw versions of the agent base image are downloaded, whether the
 * registry publishes a newer supported version, whether a downloaded version is an older
 * build than the one this release pins (`revisions`), and whether a download is running.
 *
 * The visible tab shares one read across all image banners every 2 s during a download
 * or for 30 s after a download action, and every 60 s while idle. Hidden tabs pause polling.
 * The local part is one Docker image list, up to 30 s old and forgotten as soon as Rev4a pulls, tags or
 * removes an image (lib/docker-snapshot.ts). The registry lookup is cached for ten minutes
 * and shared by concurrent requests (lib/agent-images.ts).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getDownloadProgress, getDownloadingVersion, getIsDownloading, getLastDownloadResult, wasDownloadCanceled } from '@/lib/buildAgentImage';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { dockerAvailable } from '@/lib/docker-socket';
import { snapshotImages } from '@/lib/docker-snapshot';
import { describeAgentImages, localSupportedVersions, remoteSupportedVersions, type LocalAgentImage } from '@/lib/agent-images';
import { SUPPORTED_VERSIONS, compareVersions, imageRevisionStatus, localImageRevision, pinnedImageRevision } from '@/lib/agent-versions';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;

  const progress = getDownloadProgress();
  const base = {
    downloading: getIsDownloading(),
    downloadingVersion: getDownloadingVersion(),
    downloadPercent: progress.percent,
    downloadMessage: progress.message,
    /** Whether the last finished download ended as cancelled (derived from `lastResult`). */
    canceled: wasDownloadCanceled(),
    /**
     * The last download's outcome, whether or not anyone was watching it finish —
     * covers a page reload or a late-opened tab. Overwritten by the next download.
     */
    lastResult: getLastDownloadResult(),
    /** The server's clock, so the client can age `lastResult.at` without trusting its own. */
    serverTime: Date.now(),
  };

  if (!dockerAvailable()) {
    return NextResponse.json({
      ...base, exists: false, needsUpdate: true, localVersions: [], newestLocal: null, available: null, registryReachable: false, revisions: [], outdatedVersions: [],
    });
  }

  let images: LocalAgentImage[] = [];
  let listed = true;
  try {
    images = describeAgentImages(await snapshotImages(), []);
  } catch {
    // Docker answered nothing usable: report no local image, and no revision verdict.
    listed = false;
  }
  const localVersions = localSupportedVersions(images);
  const newestLocal = localVersions[0] ?? null;

  // Per supported version: the pinned image revision against the local one.
  const revisions = !listed ? [] : SUPPORTED_VERSIONS.map((v) => ({
    version: v.version,
    status: imageRevisionStatus(v.version, images),
    expected: pinnedImageRevision(v.version),
    local: localImageRevision(v.version, images),
  }));
  const outdatedVersions = revisions.filter((r) => r.status === 'outdated').map((r) => r.version);

  const remote = await remoteSupportedVersions();
  const available = remote?.find(
    (v) => !localVersions.includes(v) && (!newestLocal || compareVersions(v, newestLocal) > 0),
  ) ?? null;

  return NextResponse.json({
    ...base,
    exists: newestLocal !== null,
    needsUpdate: newestLocal === null || available !== null,
    localVersions,
    newestLocal,
    available,
    registryReachable: remote !== null,
    revisions,
    outdatedVersions,
  });
}
