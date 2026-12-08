import { CloudflareError, cloudflareCallback } from '@/lib/credentials/cloudflare-oauth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  let message = 'Cloudflare is connected to Rev4a. You can close this tab.';
  let status = 200;
  let warning = '';
  try {
    const result = await cloudflareCallback(new URL(request.url).searchParams);
    if (result.previousRevokeFailed) warning = '<p>Rev4a could not revoke the previous Cloudflare grant. See the Credentials page for manual revocation instructions.</p>';
  } catch (error) {
    message = error instanceof CloudflareError ? error.message : 'Cloudflare sign-in could not be completed. Start again from Rev4a.';
    status = error instanceof CloudflareError ? error.status : 500;
  }
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Cloudflare · Rev4a</title><p>${message}</p>${warning}</html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    },
  });
}
