import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { getEffectivePermissions } from '@/server/acl/engine';
import { buildLeaveRequestWhere, scopeForCalendarPermissions } from '@/lib/calendar-scope';
import { listActiveTeamIdsForUserPeriod } from './team-scope';
import { reconcileExcel, type ExcelMapping, type ExcelSheet } from '@/server/domain/excel-reconciliation';
import { DomainError, forbidden } from './errors';
import { audit } from './audit';
import type { Prisma } from '@/generated/prisma/client';

export async function compareTeamExcel(actor: SafeUser, sheet: ExcelSheet, mapping: ExcelMapping) {
  const permissions = await getEffectivePermissions(actor.id);
  const scope = scopeForCalendarPermissions(permissions);
  if (!permissions.has('export.all') || scope === 'OWN') throw forbidden('Cette vérification nécessite les droits d’export administratif et de consultation du calendrier d’équipe.');
  const period = { start: mapping.from, end: mapping.to };
  const teamIds = scope === 'TEAM' ? await listActiveTeamIdsForUserPeriod({ organizationId: actor.organizationId, userId: actor.id, period }) : [];
  const where = buildLeaveRequestWhere(actor, scope, { teamIds, period });
  const snapshot = await db.$transaction(async (tx) => {
    const users = await tx.user.findMany({
      where: { organizationId: actor.organizationId, status: 'ACTIVE', AND: [where.user as Prisma.UserWhereInput] },
      select: { id: true, email: true, firstName: true, lastName: true }, take: 501,
    });
    if (users.length > 500) throw new DomainError('excel_scope_large', 'Ce rapprochement accepte 500 personnes maximum. Utilisez un périmètre d’équipe plus restreint.', 422);
    const leaves = await tx.leaveRequest.findMany({
      where: { ...where, userId: { in: users.map((user) => user.id) } },
      select: { userId: true, startDate: true, endDate: true, startPart: true, endPart: true }, take: 10_001,
    });
    if (leaves.length > 10_000) throw new DomainError('excel_scope_large', 'Plus de 10 000 absences dans cette période. Réduisez-la avant de comparer.', 422);
    return { users, leaves };
  }, { isolationLevel: 'RepeatableRead' });
  const result = reconcileExcel(sheet, mapping, snapshot.users, snapshot.leaves);
  await audit({
    organizationId: actor.organizationId, actorId: actor.id, action: 'excel.compare', subjectType: 'export',
    data: { from: mapping.from, to: mapping.to, format: mapping.format, people: result.people, differences: result.differences.length, issues: result.issues.length },
  });
  return { ...result, comparedAt: new Date().toISOString() };
}
