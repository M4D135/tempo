// Prépare les entrées de la simulation de couverture depuis la base.

import { simulatePublishedAbsenceImpact } from './team-planning';
import { eachDay } from '@/lib/dates';
import { loadPublishedPresence } from './published-presence';
import { publishedScheduledHalf } from '@/server/domain/published-presence';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';
import { db } from '@/server/db';
import { defaultSchedule } from '@/server/domain/duration';
import {
  mergeCoverageResults,
  simulateCoverage,
  type CoverageInput,
  type CoverageMember,
  type CoverageResult,
} from '@/server/domain/coverage';
import { uniqueTeamIdsForPeriod } from '@/server/domain/team-membership';
import {
  membershipOverlapsPeriodWhere,
  storageDateToCivil,
  userBelongsToTeamWhere,
} from '@/server/services/team-scope';
import type { Prisma } from '@/generated/prisma/client';

type Tx = Prisma.TransactionClient;

const ACTIVE_STATUSES = [
  'PENDING',
  'APPROVED',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

/**
 * Construit et exécute la simulation pour toutes les équipes du demandeur qui
 * sont actives sur la période. Une contrainte bloquante dans une seule équipe
 * bloque la demande entière.
 */
export async function simulateForUser(
  userId: string,
  startDate: string,
  endDate: string,
  excludeRequestId?: string,
  tx?: Tx,
  requesterStartPart: 'FULL' | 'MORNING' | 'AFTERNOON' = 'FULL',
  requesterEndPart: 'FULL' | 'MORNING' | 'AFTERNOON' = 'FULL',
): Promise<CoverageResult> {
  const client = tx ?? db;
  const user = await client.user.findUnique({
    where: { id: userId },
    include: {
      primaryTeam: true,
      memberships: { include: { team: true } },
      workSchedule: { include: { days: true } },
      site: {
        select: {
          organizationId: true,
          holidayCalendar: {
            select: {
              organizationId: true,
              holidays: {
                where: {
                  date: { gte: startDate, lte: endDate },
                },
                select: { date: true },
              },
            },
          },
        },
      },
      skills: {
        include: {
          skill: {
            include: {
              holders: { select: { userId: true, validity: true } },
            },
          },
        },
      },
    },
  });
  if (!user) {
    return mergeCoverageResults([]);
  }

  const period = { start: startDate, end: endDate };
  const requestedTeamIds = uniqueTeamIdsForPeriod({
    primaryTeamId:
      user.primaryTeam?.active
      && user.primaryTeam.organizationId === user.organizationId
        ? user.primaryTeamId
        : null,
    memberships: user.memberships
      .filter((membership) => (
        membership.team.active
        && membership.team.organizationId === user.organizationId
      ))
      .map((membership) => ({
        teamId: membership.teamId,
        startDate: storageDateToCivil(membership.startDate),
        endDate: storageDateToCivil(membership.endDate),
      })),
    period,
  });
  const teams = requestedTeamIds.length > 0
    ? await client.team.findMany({
        where: {
          id: { in: requestedTeamIds },
          organizationId: user.organizationId,
          active: true,
        },
        orderBy: { name: 'asc' },
      })
    : [];
  const teamIds = teams.map((team) => team.id);

  const teamMembers = teamIds.length > 0
    ? await client.user.findMany({
        where: {
          organizationId: user.organizationId,
          status: 'ACTIVE',
          OR: teamIds.map((teamId) => userBelongsToTeamWhere(teamId, period)),
        },
        include: {
          workSchedule: { include: { days: true } },
          site: {
            select: {
              organizationId: true,
              holidayCalendar: {
                select: {
                  organizationId: true,
                  holidays: {
                    where: {
                      date: { gte: startDate, lte: endDate },
                    },
                    select: { date: true },
                  },
                },
              },
            },
          },
          memberships: {
            where: {
              teamId: { in: teamIds },
              ...membershipOverlapsPeriodWhere(period),
            },
          },
        },
      })
    : [];

  // Même sans équipe, le demandeur est requis pour les règles globales.
  const members = teamMembers.some((member) => member.id === user.id)
    ? teamMembers
    : [
        ...teamMembers,
        {
          ...user,
          memberships: [],
        },
      ];
  const memberIds = members.map((member) => member.id);
  const absences = await client.leaveRequest.findMany({
    where: {
      organizationId: user.organizationId,
      userId: { in: memberIds },
      status: { in: [...ACTIVE_STATUSES] },
      startDate: { lte: endDate },
      endDate: { gte: startDate },
      ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
    },
    select: {
      userId: true,
      startDate: true,
      endDate: true,
      startPart: true,
      endPart: true,
      status: true,
    },
  });

  const absencesByUser = new Map<string, Array<{
    startDate: string;
    endDate: string;
    startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
    endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
    status: 'PENDING' | 'APPROVED' | 'CANCELLATION_PENDING' | 'SHORTEN_PENDING';
  }>>();
  for (const absence of absences) {
    const list = absencesByUser.get(absence.userId) ?? [];
    list.push({
      startDate: absence.startDate,
      endDate: absence.endDate,
      startPart: absence.startPart,
      endPart: absence.endPart,
      status: absence.status as 'PENDING' | 'APPROVED' | 'CANCELLATION_PENDING' | 'SHORTEN_PENDING',
    });
    absencesByUser.set(absence.userId, list);
  }

  const sensitive = await client.sensitivePeriod.findMany({
    where: {
      organizationId: user.organizationId,
      active: true,
      startDate: { lte: endDate },
      endDate: { gte: startDate },
    },
    include: { teams: true },
  });

  const publishedPlanning = await loadPublishedPresence(user.organizationId, teamIds, period, client);
  const dates = eachDay(startDate, endDate);
  const toCoverageMember = (
    member: (typeof members)[number],
    teamId?: string,
  ): CoverageMember => {
    const secondary = teamId && member.primaryTeamId !== teamId
      ? member.memberships.find((membership) => membership.teamId === teamId)
      : null;
    return {
      id: member.id,
      displayName: member.displayName ?? `${member.firstName} ${member.lastName}`,
      schedule:
        member.workSchedule && member.workSchedule.days.length > 0
          ? member.workSchedule.days.map((day) => ({
              weekday: day.weekday,
              working: day.working,
              morningWorking: day.morningWorking,
              afternoonWorking: day.afternoonWorking,
            }))
          : defaultSchedule(),
      holidays:
        member.site?.organizationId === user.organizationId
        && member.site.holidayCalendar?.organizationId === user.organizationId
          ? member.site.holidayCalendar.holidays.map((holiday) => holiday.date)
          : [],
      plannedHalves: Object.fromEntries(dates.map((date) => {
        const scope = new Set((teamId ? [teamId] : teamIds).filter((id) => member.primaryTeamId === id || member.memberships.some((membership) => membership.teamId === id && teamMembershipOverlaps({ startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate) }, { start: date, end: date }))));
        if (teamIds.length > 0 && scope.size === 0) return [date, { MORNING: false, AFTERNOON: false }];
        return [date, { MORNING: publishedScheduledHalf(publishedPlanning, scope, member.id, date, 'MORNING'), AFTERNOON: publishedScheduledHalf(publishedPlanning, scope, member.id, date, 'AFTERNOON') }];
      })),
      absences: absencesByUser.get(member.id) ?? [],
      activeFrom: secondary ? storageDateToCivil(secondary.startDate) : null,
      activeUntil: secondary ? storageDateToCivil(secondary.endDate) : null,
    };
  };

  const common: Pick<
    CoverageInput,
    'startDate' | 'endDate' | 'requesterId' | 'requesterStartPart' | 'requesterEndPart'
  > = {
    startDate,
    endDate,
    requesterId: userId,
    requesterStartPart,
    requesterEndPart,
  };

  const teamResults = teams.map((team) => {
    const scopedMembers = members
      .filter((member) => (
        member.primaryTeamId === team.id
        || member.memberships.some((membership) => membership.teamId === team.id)
      ))
      .map((member) => toCoverageMember(member, team.id));
    return simulateCoverage({
      ...common,
      members: scopedMembers,
      team: {
        name: team.name,
        minimumAvailable: team.minimumAvailable,
        thresholdType: team.coverageThresholdType,
        minimumAvailablePercent: team.minimumAvailablePercent,
        mode: team.coverageMode,
      },
      skills: [],
      sensitivePeriods: sensitive
        .filter((item) => item.teams.some((entry) => entry.teamId === team.id))
        .map((item) => ({
          title: item.title,
          startDate: item.startDate,
          endDate: item.endDate,
          mode: item.mode,
        })),
    });
  });

  // Compétences et périodes sans équipe sont contrôlées une seule fois sur
  // l'union des membres, afin d'éviter les alertes en double.
  const sharedResult = simulateCoverage({
    ...common,
    members: members.map((member) => toCoverageMember(member)),
    team: null,
    skills: user.skills
      .filter((assignment) => (
        assignment.skill.organizationId === user.organizationId
        && assignment.skill.active
        && assignment.skill.mode !== 'OFF'
      ))
      .map((assignment) => ({
        name: assignment.skill.name,
        minimumAvailable: assignment.skill.minimumAvailable,
        mode: assignment.skill.mode,
        requesterValidity: assignment.validity,
        holderValidity: Object.fromEntries(assignment.skill.holders.filter((holder) => memberIds.includes(holder.userId)).map((holder) => [holder.userId, holder.validity])),
        holderIds: assignment.skill.holders
          .filter((holder) => memberIds.includes(holder.userId))
          .map((holder) => holder.userId),
      })),
    sensitivePeriods: sensitive
      .filter((item) => item.teams.length === 0)
      .map((item) => ({
        title: item.title,
        startDate: item.startDate,
        endDate: item.endDate,
        mode: item.mode,
      })),
  });

  const result = mergeCoverageResults([...teamResults, sharedResult]);
  const planningAlerts = await simulatePublishedAbsenceImpact({ organizationId: user.organizationId, userId,
    startDate, endDate, startPart: requesterStartPart, endPart: requesterEndPart, excludeRequestId }, client);
  if (!planningAlerts.length) return result;
  return { ...result, alerts: [...result.alerts.filter((alert) => alert.code !== 'coverage_ok'), ...planningAlerts],
    blocked: result.blocked || planningAlerts.some((alert) => alert.level === 'block') };

}
