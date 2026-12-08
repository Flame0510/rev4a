import { CloudflareError } from './cloudflare-oauth';

export async function cloudflareDashboardAction(action: () => unknown): Promise<Response> {
  const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
  try {
    return Response.json(await action(), { headers });
  } catch (error) {
    return Response.json({
      error: error instanceof CloudflareError ? error.message : 'Could not update the Cloudflare profile.',
    }, { status: error instanceof CloudflareError ? error.status : 500, headers });
  }
}
