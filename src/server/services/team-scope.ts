import type { Prisma } from '@/generated/prisma/client';
import { assertISODate } from '@/lib/dates';
import { db } from '@/server/db';
import { uniqueTeamIdsForPeriod } from '@/server/domain/team-membership';
import { cache } from 'react';

type Tx = Prisma.TransactionClient;

export interface CivilPeriod {
  start: string;
  end: string;
}

function validatePeriod(period: CivilPeriod): CivilPeriod {
  assertISODate(period.start);
  assertISODate(period.end);
  if (period.end < period.start) throw new Error('Période civile inversée.');
  return period;
}

export function civilDateToStorage(date: string): Date {
  assertISODate(date);
  return new Date(`${date}T00:00:00.000Z`);
}

export function storageDateToCivil(date: Date | null): string | null {
  return date?.toISOString().slice(0, 10) ?? null;
}

/** Filtre Prisma d'un rattachement secondaire actif sur une période inclusive. */
export function membershipOverlapsPeriodWhere(
  rawPeriod: CivilPeriod,
): Prisma.TeamMembershipWhereInput {
  const period = validatePeriod(rawPeriod);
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

/** La saisie pour autrui exige une responsabilité couvrant toute la période. */
export function membershipCoversPeriodWhere(
  rawPeriod: CivilPeriod,
): Prisma.TeamMembershipWhereInput {
  const period = validatePeriod(rawPeriod);
  return {
    AND: [
      { OR: [{ startDate: null }, { startDate: { lte: new Date(`${period.start}T23:59:59.999Z`) } }] },
      { OR: [{ endDate: null }, { endDate: { gte: new Date(`${period.end}T00:00:00.000Z`) } }] },
    ],
  };
}

/**
 * Périmètre de saisie pour autrui (request.record.team) : manager direct,
 * responsable de l'équipe principale active, ou d'une équipe secondaire active
 * dont le rattachement couvre toute la période. Le même filtre sert à
 * enregistrer, annuler et consulter une absence saisie pour autrui : on ne
 * peut pas créer ce que l'on ne pourrait pas relire. Les suppléants de règle
 * de continuité (TeamRuleEditor) n'en font pas partie : ils ne pré-valident
 * pas et n'éditent que la règle de continuité.
 */
export function userInRecordingScopeWhere(
  actorId: string,
  organizationId: string,
  period: CivilPeriod,
): Prisma.UserWhereInput {
  const managedTeam = { organizationId, active: true, managerId: actorId } satisfies Prisma.TeamWhereInput;
  return {
    OR: [
      { managerId: actorId },
      { primaryTeam: managedTeam },
      { memberships: { some: { ...membershipCoversPeriodWhere(period), team: managedTeam } } },
    ],
  };
}

/** Principal ou secondaire actif, utilisé pour des effectifs sans doublon. */
export function userBelongsToTeamWhere(
  teamId: string,
  period: CivilPeriod,
): Prisma.UserWhereInput {
  return {
    OR: [
      { primaryTeamId: teamId },
      {
        memberships: {
          some: {
            teamId,
            ...membershipOverlapsPeriodWhere(period),
          },
        },
      },
    ],
  };
}

/**
 * Périmètre d'un manager : rattachement hiérarchique, équipe principale
 * managée ou rattachement secondaire actif sur la période.
 */
export function userInManagerScopeWhere(
  managerId: string,
  period: CivilPeriod,
): Prisma.UserWhereInput {
  return {
    OR: [
      { managerId },
      { primaryTeam: { managerId } },
      {
        memberships: {
          some: {
            team: { managerId },
            ...membershipOverlapsPeriodWhere(period),
          },
        },
      },
    ],
  };
}

/** Constat U9 : hors transaction, mémoïsé par rendu sur des arguments primitifs. */
const cachedActiveTeamIds = cache((organizationId: string, userId: string, start: string, end: string) =>
  loadActiveTeamIds({ organizationId, userId, period: { start, end } }));

export async function listActiveTeamIdsForUserPeriod(input: {
  organizationId: string;
  userId: string;
  period: CivilPeriod;
  tx?: Tx;
}): Promise<string[]> {
  if (!input.tx) return cachedActiveTeamIds(input.organizationId, input.userId, input.period.start, input.period.end);
  return loadActiveTeamIds(input);
}

async function loadActiveTeamIds(input: {
  organizationId: string;
  userId: string;
  period: CivilPeriod;
  tx?: Tx;
}): Promise<string[]> {
  const client = input.tx ?? db;
  const user = await client.user.findFirst({
    where: {
      id: input.userId,
      organizationId: input.organizationId,
    },
    select: {
      primaryTeamId: true,
      primaryTeam: {
        select: {
          active: true,
          organizationId: true,
        },
      },
      memberships: {
        where: membershipOverlapsPeriodWhere(input.period),
        select: {
          teamId: true,
          startDate: true,
          endDate: true,
          team: {
            select: {
              active: true,
              organizationId: true,
            },
          },
        },
      },
    },
  });
  if (!user) return [];

  return uniqueTeamIdsForPeriod({
    primaryTeamId:
      user.primaryTeam?.active
      && user.primaryTeam.organizationId === input.organizationId
        ? user.primaryTeamId
        : null,
    memberships: user.memberships
      .filter((membership) => (
        membership.team.active
        && membership.team.organizationId === input.organizationId
      ))
      .map((membership) => ({
        teamId: membership.teamId,
        startDate: storageDateToCivil(membership.startDate),
        endDate: storageDateToCivil(membership.endDate),
      })),
    period: input.period,
  });
}

export async function listTeamManagerIdsForUserPeriod(input: {
  organizationId: string;
  userId: string;
  period: CivilPeriod;
  tx?: Tx;
}): Promise<string[]> {
  const client = input.tx ?? db;
  const teamIds = await listActiveTeamIdsForUserPeriod(input);
  if (teamIds.length === 0) return [];
  const teams = await client.team.findMany({
    where: {
      id: { in: teamIds },
      organizationId: input.organizationId,
      active: true,
      manager: {
        organizationId: input.organizationId,
        status: 'ACTIVE',
      },
    },
    select: { managerId: true },
    orderBy: { name: 'asc' },
  });
  return [...new Set(
    teams.map((team) => team.managerId).filter((id): id is string => !!id),
  )];
}
