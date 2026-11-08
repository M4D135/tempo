// Abonnement calendrier ICS : UN seul flux par utilisateur, scope auto par rôle.
// POST crée/régénère le flux actif et renvoie le token (clair, une fois).
// GET renvoie l'état du flux actif (jamais le tokenHash).
// DELETE révoque le flux actif (idempotent).

import { handleApi } from '@/server/api';
import { requireUser } from '@/server/auth';
import {
  ensureSubscription,
  getActiveSubscription,
  revokeActiveSubscription,
} from '@/server/services/calendar-subscription';

export const POST = handleApi(async () => {
  const user = await requireUser();
  // ensureSubscription audite déjà. Scope dérivé du rôle, pas de body.
  const { subscription, token } = await ensureSubscription(user);
  return Response.json(
    {
      id: subscription.id,
      token, // clair, une seule fois
      createdAt: subscription.createdAt,
    },
    { status: 201 },
  );
});

export const GET = handleApi(async () => {
  const user = await requireUser();
  const sub = await getActiveSubscription(user);
  if (!sub) return Response.json(null);
  return Response.json({
    id: sub.id,
    createdAt: sub.createdAt,
    lastSeenAt: sub.lastSeenAt,
    revokedAt: sub.revokedAt,
  });
});

export const DELETE = handleApi(async () => {
  const user = await requireUser();
  // revokeActiveSubscription audite déjà et est idempotent.
  await revokeActiveSubscription(user);
  return new Response(null, { status: 204 });
});
