import { requireAuthJWT } from '@/lib/rev4a-auth';
import { cloudflareDashboardAction } from '@/lib/credentials/cloudflare-http';
import { withCloudflareProfileLock } from '@/lib/credentials/cloudflare-oauth';
import { disconnectCloudflareAssignments } from '@/lib/credentials/delivery';
import { withCloudflareProfileClosed } from '@/lib/credentials/cloudflare-proxy';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = await requireAuthJWT(request); if (denied) return denied;
  return cloudflareDashboardAction(async () => {
    const { id } = await params;
    const { warning } = await withCloudflareProfileClosed(id, () =>
      withCloudflareProfileLock(id, () => disconnectCloudflareAssignments(id)));
    return { ok: true, warning };
  });
}
