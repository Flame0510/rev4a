import { requireAuthJWT } from '@/lib/rev4a-auth';
import { cloudflareDashboardAction } from '@/lib/credentials/cloudflare-http';
import { beginCloudflareSignIn, cloudflareBrowserOrigin } from '@/lib/credentials/cloudflare-oauth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = await requireAuthJWT(request); if (denied) return denied;
  return cloudflareDashboardAction(async () => beginCloudflareSignIn((await params).id, cloudflareBrowserOrigin(request)));
}
