import { NextResponse } from 'next/server';
import { getProfile } from '@/lib/credentials/vault';
import { cloudflareAssignmentStatus } from '@/lib/credentials/delivery';
import { CLOUDFLARE_PROVIDER_ID } from '@/lib/credentials/cloudflare-profile';
import { requireAuthJWT } from '@/lib/rev4a-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied as NextResponse;
  const { id } = await params;
  const agentId = new URL(request.url).searchParams.get('agentId');
  if (!agentId || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(agentId)) {
    return NextResponse.json({ error: 'A valid agentId is required.' }, { status: 400 });
  }
  try {
    if (getProfile(id)?.providerId !== CLOUDFLARE_PROVIDER_ID) {
      return NextResponse.json({ error: 'Cloudflare profile not found.' }, { status: 404 });
    }
    const state = await cloudflareAssignmentStatus(id, agentId, request.signal);
    return NextResponse.json({ state }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Could not read Cloudflare sign-in status.' }, { status: 502 });
  }
}
