import { NextResponse } from 'next/server';
import { getProfile } from '@/lib/credentials/vault';
import { completeCloudflareAssignment } from '@/lib/credentials/delivery';
import { CLOUDFLARE_PROVIDER_ID } from '@/lib/credentials/cloudflare-profile';
import { requireAuthJWT } from '@/lib/rev4a-auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied as NextResponse;
  const { id } = await params;
  try {
    if (getProfile(id)?.providerId !== CLOUDFLARE_PROVIDER_ID) {
      return NextResponse.json({ error: 'Cloudflare profile not found.' }, { status: 404 });
    }
    const body = await request.json().catch(() => null) as { agentId?: unknown; url?: unknown } | null;
    if (typeof body?.agentId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(body.agentId)
      || typeof body.url !== 'string' || Buffer.byteLength(body.url) > 4096) {
      return NextResponse.json({ error: 'Enter the full Cloudflare callback address for this agent.' }, { status: 400 });
    }
    const state = await completeCloudflareAssignment(id, body.agentId, body.url);
    if (!state) return NextResponse.json({ error: 'Enter the full callback address for an active Cloudflare connection on this agent.' }, { status: 400 });
    return NextResponse.json({ state }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    // Never return or log the request body or a downstream error from this route.
    return NextResponse.json({ error: 'Cloudflare sign-in could not be completed. Check the address or connect again.' }, { status: 502 });
  }
}
