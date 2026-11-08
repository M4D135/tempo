import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays } from '@/lib/dates';
import { indexPublishedPresence, type PublishedPresence } from '@/server/domain/published-presence';

/** Charge uniquement des identifiants et horaires pour les projections internes.
 * Les appelants ont déjà résolu les équipes et membres visibles côté serveur.
 * Ne pas exposer directement ce contexte dans une action ou une API.
 */
export async function loadPublishedPresence(
  organizationId: string, teamIds: readonly string[], period: { start: string; end: string }, tx: Prisma.TransactionClient = db,
): Promise<PublishedPresence> {
  if (!teamIds.length) return { windows: [], shifts: [] };
  const scope = { organizationId, teamId: { in: [...teamIds] }, team: { organizationId, active: true } };
  const [windows, shifts] = await Promise.all([
    tx.teamPlanningDraft.findMany({ where: { ...scope, status: 'PUBLISHED', startDate: { lte: period.end }, endDate: { gte: period.start } },
      select: { teamId: true, startDate: true, endDate: true } }),
    tx.teamShift.findMany({ where: { ...scope, active: true, draft: { status: 'PUBLISHED' },
      user: { organizationId, status: 'ACTIVE', deletedAt: null }, date: { gte: addDays(period.start, -1), lte: period.end } },
      select: { teamId: true, userId: true, date: true, startMinute: true, endMinute: true, endDayOffset: true } }),
  ]);
  return indexPublishedPresence({ windows, shifts });
}
