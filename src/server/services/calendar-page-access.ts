import type { Prisma } from '@/generated/prisma/client';
import type { SessionUser } from '@/server/auth';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { addDays } from '@/lib/dates';
import {
  calendarPageAccess,
  type CalendarPageAccess,
} from '@/server/domain/calendar-access';

type CalendarUser = Pick<
  SessionUser,
  'id' | 'organizationId' | 'primaryTeamId'
>;

export interface CalendarPeriod {
  start: string;
  end: string;
}

export interface CalendarTeamOption {
  id: string;
  name: string;
  color: string;
  minimumAvailable: number;
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailablePercent: number;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
}

export interface CalendarTeamAccess {
  access: CalendarPageAccess;
  teams: CalendarTeamOption[];
}

export interface CalendarMemberVisibility {
  userId: string;
  period: CalendarPeriod;
}

interface CalendarMembershipLite {
  teamId: string;
  startDate: Date | null;
  endDate: Date | null;
}

function membershipOverlap(period: CalendarPeriod) {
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
 * Borne exactement la visibilité d'un membre à son rattachement à l'équipe
 * sélectionnée. Une équipe principale (ou la vue globale) couvre toute la
 * fenêtre ; un rattachement secondaire ne couvre que son intersection civile.
 */
export function calendarMemberVisiblePeriod(input: {
  userId: string;
  primaryTeamId: string | null;
  memberships: readonly CalendarMembershipLite[];
  selectedTeamId: string | null;
  period: CalendarPeriod;
}): CalendarMemberVisibility | null {
  if (
    !input.selectedTeamId
    || input.primaryTeamId === input.selectedTeamId
  ) {
    return { userId: input.userId, period: input.period };
  }

  const membership = input.memberships.find(
    (candidate) => candidate.teamId === input.selectedTeamId,
  );
  if (!membership) return null;

  const membershipStart = membership.startDate?.toISOString().slice(0, 10);
  const membershipEnd = membership.endDate?.toISOString().slice(0, 10);
  const start = membershipStart && membershipStart > input.period.start
    ? membershipStart
    : input.period.start;
  const end = membershipEnd && membershipEnd < input.period.end
    ? membershipEnd
    : input.period.end;

  return start <= end
    ? { userId: input.userId, period: { start, end } }
    : null;
}

/** Fusionne des périodes civiles qui se chevauchent ou se touchent. */
export function mergeCalendarPeriods(periods: readonly CalendarPeriod[]): CalendarPeriod[] {
  const sorted = [...periods].sort((a, b) => a.start.localeCompare(b.start));
  const merged: CalendarPeriod[] = [];
  for (const period of sorted) {
    const last = merged.at(-1);
    if (last && period.start <= addDays(last.end, 1)) {
      if (period.end > last.end) last.end = period.end;
    } else {
      merged.push({ ...period });
    }
  }
  return merged;
}

/**
 * Visibilité d'un membre dans « Mes équipes » : l'union, sans doublon, des
 * périodes où il appartient à l'une des équipes autorisées. Hors de ces
 * périodes, ses absences ne sont ni chargées ni affichées.
 */
export function calendarMemberVisiblePeriods(input: {
  userId: string;
  primaryTeamId: string | null;
  memberships: readonly CalendarMembershipLite[];
  teamIds: readonly string[];
  period: CalendarPeriod;
}): CalendarMemberVisibility[] {
  const periods = input.teamIds.flatMap((teamId) => {
    const visibility = calendarMemberVisiblePeriod({ ...input, selectedTeamId: teamId });
    return visibility ? [visibility.period] : [];
  });
  return mergeCalendarPeriods(periods).map((period) => ({ userId: input.userId, period }));
}

/** Filtre les demandes par utilisateur ET par intersection de visibilité. */
export function buildCalendarRequestVisibilityWhere(
  members: readonly CalendarMemberVisibility[],
): Prisma.LeaveRequestWhereInput {
  if (members.length === 0) return { id: { in: [] } };
  return {
    OR: members.map((member) => ({
      userId: member.userId,
      startDate: { lte: member.period.end },
      endDate: { gte: member.period.start },
    })),
  };
}

export function buildAccessibleCalendarTeamsWhere(
  user: CalendarUser,
  access: Exclude<CalendarPageAccess, 'NONE'>,
  period: CalendarPeriod,
): Prisma.TeamWhereInput {
  const base: Prisma.TeamWhereInput = {
    active: true,
    organizationId: user.organizationId,
  };
  if (access === 'ALL') return base;

  return {
    ...base,
    OR: [
      ...(user.primaryTeamId ? [{ id: user.primaryTeamId }] : []),
      { managerId: user.id },
      { ruleEditors: { some: { userId: user.id } } },
      {
        memberships: {
          some: {
            userId: user.id,
            ...membershipOverlap(period),
          },
        },
      },
    ],
  };
}

export function buildCalendarMembersWhere(input: {
  user: Pick<SessionUser, 'id' | 'organizationId'>;
  access: Exclude<CalendarPageAccess, 'NONE'>;
  teamId: string | null;
  period: CalendarPeriod;
}): Prisma.UserWhereInput {
  const base: Prisma.UserWhereInput = {
    status: 'ACTIVE',
    organizationId: input.user.organizationId,
  };

  if (input.teamId) {
    return {
      ...base,
      OR: [
        { primaryTeamId: input.teamId },
        {
          memberships: {
            some: {
              teamId: input.teamId,
              ...membershipOverlap(input.period),
            },
          },
        },
      ],
    };
  }

  // `null` n'élargit vers l'organisation entière que pour calendar.view.all.
  return input.access === 'ALL'
    ? {
        ...base,
        OR: [
          {
            primaryTeam: {
              organizationId: input.user.organizationId,
              active: true,
            },
          },
          {
            memberships: {
              some: {
                team: {
                  organizationId: input.user.organizationId,
                  active: true,
                },
                ...membershipOverlap(input.period),
              },
            },
          },
        ],
      }
    : { ...base, id: input.user.id };
}

/**
 * « Mes équipes » (accès équipe) : membres actifs de l'une des équipes déjà
 * autorisées par le serveur, toujours bornés à l'organisation de l'acteur.
 * Sans équipe, la vue retombe sur la personne seule.
 */
export function buildCalendarMyTeamsMembersWhere(input: {
  user: Pick<SessionUser, 'id' | 'organizationId'>;
  teamIds: readonly string[];
  period: CalendarPeriod;
}): Prisma.UserWhereInput {
  const base: Prisma.UserWhereInput = {
    status: 'ACTIVE',
    organizationId: input.user.organizationId,
  };
  if (input.teamIds.length === 0) return { ...base, id: input.user.id };
  return {
    ...base,
    OR: [
      { primaryTeamId: { in: [...input.teamIds] } },
      {
        memberships: {
          some: {
            teamId: { in: [...input.teamIds] },
            ...membershipOverlap(input.period),
          },
        },
      },
    ],
  };
}

export async function loadCalendarTeamAccess(
  user: CalendarUser,
  period: CalendarPeriod,
): Promise<CalendarTeamAccess> {
  const [canViewAll, canViewTeam] = await Promise.all([
    checkPermission(user.id, 'calendar.view.all'),
    checkPermission(user.id, 'calendar.view.team'),
  ]);
  const access = calendarPageAccess(canViewAll, canViewTeam);
  if (access === 'NONE') return { access, teams: [] };

  const teams = await db.team.findMany({
    where: buildAccessibleCalendarTeamsWhere(user, access, period),
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      color: true,
      minimumAvailable: true,
      coverageThresholdType: true,
      minimumAvailablePercent: true,
      coverageMode: true,
    },
  });
  return { access, teams };
}
