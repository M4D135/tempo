import { Prisma } from '@/generated/prisma/client';
import { notFound } from './errors';

/** Ordre unique pour publication, échanges et pointage. Le verrou User protège
 * également les affectations simultanées d'une personne dans deux équipes.
 * Toujours appeler depuis une transaction withSerializable.
 *
 * NO KEY UPDATE : exclusion mutuelle entre opérations d'équipe, sans bloquer
 * les insertions qui référencent seulement l'équipe ou la personne (session de
 * connexion, notification, audit) pendant un calcul long. */
export async function lockTeamOperations(
  tx: Prisma.TransactionClient, organizationId: string, teamId: string, userIds: readonly string[],
): Promise<void> {
  const teams = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM "Team" WHERE id = ${teamId} AND "organizationId" = ${organizationId} FOR NO KEY UPDATE
  `);
  if (!teams.length) throw notFound('Équipe');
  const ids = [...new Set(userIds)].sort();
  if (!ids.length) return;
  const users = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM "User" WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(ids)})
    ORDER BY id FOR NO KEY UPDATE
  `);
  if (users.length !== ids.length) throw notFound('Collaborateur');
}
