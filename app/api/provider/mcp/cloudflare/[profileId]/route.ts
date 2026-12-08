import { proxyCloudflare } from '@/lib/credentials/cloudflare-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ profileId: string }> }): Promise<Response> {
  return proxyCloudflare(request, (await params).profileId);
}

export { handle as POST, handle as GET, handle as DELETE };
