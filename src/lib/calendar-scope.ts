// Construction du filtre Prisma Where pour les demandes de congés exportées,
// en fonction du scope et de l'utilisateur. Partagé entre la route ICS
// authentifiée (exports/calendrier) et le flux d'abonnement par token.
//
// Cohérence garantie : un MANAGER voit la même chose via l'ICS authentifié
// et via son flux d'abonnement (rapports directs + équipes managées + sa team).

import { addDays, todayISO } from '@/lib/dates';
import type { Prisma } from '@/generated/prisma/client';

export type CalendarScope = 'OWN' | 'TEAM' | 'FULL';
export const CALENDAR_EXPORT_ACTIVE_STATUSES = [
  'APPROVED',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

/** Scope maximal autorisé par les permissions ACL effectives. */
export function scopeForCalendarPermissions(
  permissions: ReadonlySet<string>,
): CalendarScope {
  if (permissions.has('calendar.view.all')) return 'FULL';
  if (permissions.has('calendar.view.team')) return 'TEAM';
  return 'OWN';
}

/**
 * Un abonnement ne peut jamais devenir plus permissif que lors de sa création,
 * ni conserver un ancien droit après une rétrogradation.
 */
export function boundCalendarScope(
  storedScope: CalendarScope,
  currentlyAllowedScope: CalendarScope,
): CalendarScope {
  const rank: Record<CalendarScope, number> = { OWN: 0, TEAM: 1, FULL: 2 };
  return rank[storedScope] <= rank[currentlyAllowedScope]
    ? storedScope
    : currentlyAllowedScope;
}

interface ScopeUser {
  id: string;
  primaryTeamId: string | null;
  organizationId: string;
}

export interface CalendarScopePeriod {
  start: string;
  end: string;
}

interface CalendarScopeOptions {
  teamIds?: readonly string[];
  period?: CalendarScopePeriod;
}

function membershipOverlaps(period: CalendarScopePeriod): Prisma.TeamMembershipWhereInput {
  return {
    AND: [
      {
        OR: [
          { startDate: null },
          { startDate: { lte: new Date(`${period.end}T23:59:59.999Z`) } },
        ],
      },
      {
        OR: [
          { endDate: null },
          { endDate: { gte: new Date(`${period.start}T00:00:00.000Z`) } },
        ],
      },
    ],
  };
}

/**
 * Construit le where Prisma pour les LeaveRequest d'un calendrier.
 * Statuts exportés : absence approuvée, y compris annulation/raccourcissement
 * en attente. Fenêtre : 60 derniers jours et futur produit par défaut.
 *
 * - FULL : toute l'organisation.
 * - TEAM : rapports directs (managerId), membres des
 *   équipes (primaryTeam.managerId) et sa propre équipe.
 * - OWN : uniquement ses propres absences.
 */
export function buildLeaveRequestWhere(
  user: ScopeUser,
  scope: CalendarScope,
  options: CalendarScopeOptions = {},
): Prisma.LeaveRequestWhereInput {
  const period = options.period ?? {
    start: addDays(todayISO(), -60),
    end: '2100-12-31',
  };
  const teamIds = [...new Set([
    ...(user.primaryTeamId ? [user.primaryTeamId] : []),
    ...(options.teamIds ?? []),
  ])];
  const base: Prisma.LeaveRequestWhereInput = {
    organizationId: user.organizationId,
    status: { in: [...CALENDAR_EXPORT_ACTIVE_STATUSES] },
    startDate: { lte: period.end },
    endDate: { gte: period.start },
  };

  if (scope === 'FULL') {
    return {
      ...base,
      user: {
        organizationId: user.organizationId,
        status: 'ACTIVE',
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
                ...membershipOverlaps(period),
              },
            },
          },
        ],
      },
    };
  }

  if (scope === 'TEAM') {
    // MANAGER : périmètre étendu identique à la route ICS authentifiée.
    return {
      ...base,
      user: {
        organizationId: user.organizationId,
        status: 'ACTIVE',
        OR: [
          { id: user.id },
          { managerId: user.id },
          { primaryTeam: { managerId: user.id } },
          ...(teamIds.length > 0 ? [{ primaryTeamId: { in: teamIds } }] : []),
          {
            memberships: {
              some: {
                ...membershipOverlaps(period),
                OR: [
                  { team: { managerId: user.id } },
                  ...(teamIds.length > 0 ? [{ teamId: { in: teamIds } }] : []),
                ],
              },
            },
          },
        ],
      },
    };
  }

  // OWN
  return { ...base, userId: user.id };
}
