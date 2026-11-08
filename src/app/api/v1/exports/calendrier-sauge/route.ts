import { requireFeatureEnabled } from '@/server/services/feature-configuration';
// Export Excel miroir du calendrier source SAUGE (.xlsx).
// Périmètre par permissions identique à l'ICS authentifié (cohérence).

import { handleApi, problem } from '@/server/api';
import { requireUser } from '@/server/auth';
import { db } from '@/server/db';
import { audit } from '@/server/services/audit';
import {
  CALENDAR_EXPORT_ACTIVE_STATUSES,
  scopeForCalendarPermissions,
  type CalendarScope,
} from '@/lib/calendar-scope';
import { buildSaugeWorkbook } from '@/server/services/export-sauge-xlsx';
import { z } from 'zod';
import { getEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import type { Prisma } from '@/generated/prisma/client';
import {
  listActiveTeamIdsForUserPeriod,
  membershipOverlapsPeriodWhere,
} from '@/server/services/team-scope';

const querySchema = z.object({
  annee: z.coerce.number().int().min(2000).max(2100).optional(),
});

// Construit le filtre utilisateur selon le scope ACL (cohérent avec buildLeaveRequestWhere,
// mais on a besoin des userIds pour remonter ensuite les LeaveRequest + les User).
function userWhereForScope(
  user: { id: string; primaryTeamId: string | null; organizationId: string },
  scope: CalendarScope,
  teamIds: readonly string[],
  period: { start: string; end: string },
): Prisma.UserWhereInput {
  if (scope === 'FULL') {
    return {
      OR: [
        {
          primaryTeam: {
            organizationId: user.organizationId,
            active: true,
          },
        },
        {
          memberships: {
            some: {
              team: {
                organizationId: user.organizationId,
                active: true,
              },
              ...membershipOverlapsPeriodWhere(period),
            },
          },
        },
      ],
    };
  }
  if (scope === 'TEAM') {
    return {
      OR: [
        { id: user.id },
        { managerId: user.id },
        { primaryTeam: { managerId: user.id } },
        ...(teamIds.length > 0 ? [{ primaryTeamId: { in: [...teamIds] } }] : []),
        {
          memberships: {
            some: {
              ...membershipOverlapsPeriodWhere(period),
              OR: [
                { team: { managerId: user.id } },
                ...(teamIds.length > 0 ? [{ teamId: { in: [...teamIds] } }] : []),
              ],
            },
          },
        },
      ],
    };
  }
  // OWN
  return { id: user.id };
}

export const GET = handleApi(async (req) => {
  const user = await requireUser();
  await requireFeatureEnabled(db, user.organizationId, 'exports');
  const permissions = await getEffectivePermissions(user.id);
  const scope = scopeForCalendarPermissions(permissions);

  const url = new URL(req.url);
  const parsed = querySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) {
    return problem(400, 'Requête invalide', parsed.error.message, 'validation');
  }
  const annee = parsed.data.annee ?? Number(todayISO(user.timezone).slice(0, 4));
  const period = {
    start: `${annee}-01-01`,
    end: `${annee}-12-31`,
  };
  const teamIds = scope === 'TEAM'
    ? await listActiveTeamIdsForUserPeriod({
        organizationId: user.organizationId,
        userId: user.id,
        period,
      })
    : [];

  const users = await db.user.findMany({
    where: {
      organizationId: user.organizationId,
      status: 'ACTIVE',
      ...userWhereForScope(user, scope, teamIds, period),
    },
    select: { id: true, firstName: true, lastName: true, avatarColor: true },
    orderBy: [{ firstName: 'asc' }],
  });
  const userIds = users.map((u) => u.id);

  const leaves = await db.leaveRequest.findMany({
    where: {
      organizationId: user.organizationId,
      userId: { in: userIds },
      status: { in: [...CALENDAR_EXPORT_ACTIVE_STATUSES] },
      startDate: { lte: period.end },
      endDate: { gte: period.start },
    },
    select: { userId: true, startDate: true, endDate: true, startPart: true, endPart: true },
  });

  const workbook = await buildSaugeWorkbook({ year: annee, users, leaves });
  const buffer = await workbook.xlsx.writeBuffer();

  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'export.calendar_sauge_xlsx',
    subjectType: 'export',
    data: { annee, users: users.length, absences: leaves.length, scope },
  });

  return new Response(buffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="conges-service-sauge-${annee}.xlsx"`,
      'Cache-Control': 'no-store',
    },
  });
});
