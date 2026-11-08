import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import { forbidden } from './errors';
import { getFeatureState, lockFeatureConfiguration, requireFeatureEnabled } from './feature-configuration';

type Tx = Prisma.TransactionClient;
async function personalScope(organizationId: string, userId: string, tx: Tx) {
  const person = await tx.user.findFirst({ where: { id: userId, organizationId, status: 'ACTIVE', deletedAt: null }, select: { primaryTeamId: true } });
  if (!person) throw forbidden('Ce compte ne permet plus de nouvelle action.');
  return { teamId: person.primaryTeamId ?? undefined };
}

/** Les demandes personnelles suivent l’équipe principale relue en base.
 * Le navigateur et un ancien objet de session ne choisissent jamais ce périmètre. */
export async function getPersonalFeatureState(organizationId: string, userId: string, tx: Tx = db) {
  return getFeatureState(organizationId, await personalScope(organizationId, userId, tx), tx);
}

export async function requirePersonalFeatureEnabled(tx: Tx, organizationId: string, userId: string, key: Parameters<typeof requireFeatureEnabled>[2]) {
  await lockFeatureConfiguration(tx, organizationId);
  return requireFeatureEnabled(tx, organizationId, key, await personalScope(organizationId, userId, tx));
}
