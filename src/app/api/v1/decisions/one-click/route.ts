// Décision depuis l'email : le GET ne change JAMAIS l'état (les scanners de
// liens et prévisualisations visitent automatiquement les URLs). Il mène à une
// page de confirmation ; seule une soumission POST explicite peut approuver.

import { NextResponse, type NextRequest } from 'next/server';
import { db } from '@/server/db';
import { readOneClickToken } from '@/server/services/notify-emails';
import { decideRequest } from '@/server/services/leave-requests';
import { publicRouteLimited } from '@/server/api';

// Constat S4 : route publique, budget dédié par adresse IP.
const ONE_CLICK_LIMIT_PER_MINUTE = 30;

function resultRedirect(url: URL, outcome: string, requestId?: string): NextResponse {
  const target = new URL('/decision-email', url.origin);
  target.searchParams.set('result', outcome);
  if (requestId) target.searchParams.set('request', requestId);
  return NextResponse.redirect(target, { status: 303 });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const url = new URL(request.url);
  if (publicRouteLimited(request, 'one-click', ONE_CLICK_LIMIT_PER_MINUTE)) return resultRedirect(url, 'trop-de-tentatives');
  const token = url.searchParams.get('token') ?? '';
  const payload = readOneClickToken(token);

  if (!payload) return resultRedirect(url, 'lien-invalide');
  if (payload.action === 'reject') {
    return NextResponse.redirect(
      new URL(`/login?next=${encodeURIComponent(`/validations/${payload.requestId}?refus=1`)}`, url.origin),
      { status: 303 },
    );
  }
  const confirmation = new URL('/decision-email', url.origin);
  confirmation.searchParams.set('token', token);
  return NextResponse.redirect(confirmation, { status: 303 });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const url = new URL(request.url);
  if (publicRouteLimited(request, 'one-click', ONE_CLICK_LIMIT_PER_MINUTE)) return resultRedirect(url, 'trop-de-tentatives');
  const formData = await request.formData();
  const token = String(formData.get('token') ?? '');
  const payload = readOneClickToken(token);
  if (!payload) return resultRedirect(url, 'lien-invalide');

  const approver = await db.user.findFirst({
    where: { id: payload.approverId, status: 'ACTIVE', deletedAt: null },
    select: { id: true, organizationId: true },
  });
  if (!approver) return resultRedirect(url, 'lien-invalide', payload.requestId);

  if (payload.action === 'reject') {
    // Un refus exige un commentaire : à rédiger dans l'interface.
    return NextResponse.redirect(
      new URL(`/login?next=${encodeURIComponent(`/validations/${payload.requestId}?refus=1`)}`, url.origin),
      { status: 303 },
    );
  }

  try {
    await decideRequest(
      { ...approver } as Parameters<typeof decideRequest>[0],
      payload.requestId,
      payload.version,
      'approve',
    );
    return resultRedirect(url, 'approuvee', payload.requestId);
  } catch {
    // Version périmée, déjà décidée, droits changés : le lien a fait son temps.
    return resultRedirect(url, 'lien-expire', payload.requestId);
  }
}
