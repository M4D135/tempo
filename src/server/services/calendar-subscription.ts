import { requireFeatureEnabled, getFeatureState } from './feature-configuration';
// Abonnement calendrier ICS : UN SEUL calendrier par utilisateur, scope
// automatiquement dérivé des permissions ACL (pas de choix multiple).
//
// Le token en clair n'est stocké nulle part : seul son hash SHA-256 l'est.
// Créer/régénérer remplace l'abonnement actif existant (un seul à la fois).

import { randomBytes, createHash } from 'node:crypto';
import { db } from '@/server/db';
import { audit } from '@/server/services/audit';
import {
  boundCalendarScope,
  scopeForCalendarPermissions,
  type CalendarScope,
} from '@/lib/calendar-scope';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { conflict, forbidden } from '@/server/services/errors';
import { Prisma, type User } from '@/generated/prisma/client';

/** Génère un token opaque base64url (43 caractères, URL-safe). */
export function generateSubscriptionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Hash SHA-256 hexadécimal du token. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Forme publique d'un abonnement, sans jamais exposer tokenHash. */
export interface PublicSubscription {
  id: string;
  label: string | null;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
}

/**
 * Crée (ou régénère) l'abonnement de l'utilisateur. Un seul actif à la fois :
 * tout abonnement actif précédent est révoqué, puis un nouveau token est créé.
 * Le scope est dérivé des droits ACL courants — l'utilisateur n'a rien à choisir.
 */
export async function ensureSubscription(
  user: Pick<User, 'id' | 'organizationId'>,
): Promise<{ subscription: PublicSubscription; token: string }> {
  const permissions = await getFreshEffectivePermissions(user.id);
  if (!permissions) {
    throw forbidden('Un compte inactif ne peut pas créer d’abonnement calendrier.');
  }

  const token = generateSubscriptionToken();
  const scope = scopeForCalendarPermissions(permissions);
  const tokenHash = hashToken(token);
  let created: Awaited<ReturnType<typeof db.calendarSubscription.create>> | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      created = await db.$transaction(async (tx) => {
        // Ne jamais faire confiance au tenant porté par l'objet appelant :
        // l'organisation canonique et l'état du compte sont relus dans la
        // transaction qui révoque puis recrée le flux.
        const canonicalUser = await tx.user.findUnique({
          where: { id: user.id },
          select: { organizationId: true, status: true },
        });
        if (!canonicalUser || canonicalUser.status !== 'ACTIVE') {
          throw forbidden('Un compte inactif ne peut pas créer d’abonnement calendrier.');
        }

        await requireFeatureEnabled(tx, canonicalUser.organizationId, 'calendar_subscriptions');

        await tx.calendarSubscription.updateMany({
          where: {
            userId: user.id,
            organizationId: canonicalUser.organizationId,
            revokedAt: null,
          },
          data: { revokedAt: new Date() },
        });

        const subscription = await tx.calendarSubscription.create({
          data: {
            organizationId: canonicalUser.organizationId,
            userId: user.id,
            tokenHash,
            label: null,
            scope,
          },
        });

        await audit({
          organizationId: canonicalUser.organizationId,
          actorId: user.id,
          action: 'calendar_subscription.create',
          subjectType: 'CalendarSubscription',
          subjectId: subscription.id,
          data: { scope },
        }, tx);

        return subscription;
      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 15_000,
      });
      break;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError
        && error.code === 'P2034'
      ) {
        continue;
      }
      throw error;
    }
  }

  if (!created) {
    throw conflict(
      'calendar_subscription_concurrent',
      'Une autre régénération est en cours. Réessayez dans un instant.',
    );
  }

  const { tokenHash: _omit, ...rest } = created;
  void _omit;
  return {
    subscription: { id: rest.id, label: rest.label, createdAt: rest.createdAt, lastSeenAt: rest.lastSeenAt, revokedAt: rest.revokedAt },
    token,
  };
}

/** Révoque l'abonnement actif de l'utilisateur (idempotent). */
export async function revokeActiveSubscription(
  user: Pick<User, 'id' | 'organizationId'>,
): Promise<void> {
  const result = await db.calendarSubscription.updateMany({
    where: {
      userId: user.id,
      organizationId: user.organizationId,
      revokedAt: null,
    },
    data: { revokedAt: new Date() },
  });
  if (result.count === 0) return;

  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'calendar_subscription.revoke',
    subjectType: 'CalendarSubscription',
  });
}

/**
 * Résout un abonnement depuis le token de l'URL.
 * Met à jour lastSeenAt. Renvoie null si inconnu / révoqué / user désactivé.
 */
export async function resolveSubscription(
  token: string,
): Promise<{ userId: string; organizationId: string; scope: CalendarScope } | null> {
  const row = await db.calendarSubscription.findFirst({
    where: {
      tokenHash: hashToken(token),
      revokedAt: null,
    },
    select: {
      id: true,
      userId: true,
      organizationId: true,
      scope: true,
      user: {
        select: {
          organizationId: true,
          status: true,
        },
      },
    },
  });
  if (!row) return null;
  if (!(await getFeatureState(row.organizationId)).enabled.calendar_subscriptions) return null;

  const permissions = row.user.status === 'ACTIVE'
    && row.user.organizationId === row.organizationId
    ? await getFreshEffectivePermissions(row.userId)
    : null;

  if (!permissions) {
    // Une désactivation rend également l'URL définitivement inutilisable.
    await db.calendarSubscription.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return null;
  }

  const scope = boundCalendarScope(
    row.scope,
    scopeForCalendarPermissions(permissions),
  );

  // Mise à jour lastSeenAt non bloquante.
  void db.calendarSubscription.update({
    where: { id: row.id },
    data: { lastSeenAt: new Date() },
  }).catch(() => {});

  return { userId: row.userId, organizationId: row.organizationId, scope };
}

/** Renvoie l'abonnement actif de l'utilisateur (sans tokenHash), ou null. */
export async function getActiveSubscription(
  user: Pick<User, 'id' | 'organizationId'>,
): Promise<PublicSubscription | null> {
  const sub = await db.calendarSubscription.findFirst({
    where: {
      userId: user.id,
      organizationId: user.organizationId,
      revokedAt: null,
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!sub) return null;
  return { id: sub.id, label: sub.label, createdAt: sub.createdAt, lastSeenAt: sub.lastSeenAt, revokedAt: sub.revokedAt };
}
