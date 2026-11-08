import { publishedScheduledHalf } from '@/server/domain/published-presence';
import { loadPublishedPresence } from './published-presence';
import { db } from '@/server/db';
import type { SessionUser } from '@/server/auth';
import {
  classifyPresenceHalf,
  type CalendarPresenceState,
} from '@/server/domain/presence';
import { mergeUniqueTeamMembers } from '@/server/domain/team-membership';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';
import { loadCalendarTeamAccess } from '@/server/services/calendar-page-access';

export type ActivityPresenceState =
  | 'present'
  | 'tentative'
  | 'away'
  | 'not_scheduled';

export interface ActivityPresenceMember {
  id: string;
  name: string;
  firstName: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  imageUrl: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  morning: ActivityPresenceState;
  afternoon: ActivityPresenceState;
}

export interface ActivityPresenceGroup {
  id: string;
  name: string;
  color: string;
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailable: number;
  minimumAvailablePercent: number;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  members: ActivityPresenceMember[];
}

function publicPresenceState(state: CalendarPresenceState): ActivityPresenceState {
  // Le tableau transversal ne révèle ni le motif ni les bornes de rattachement.
  // Une demande en attente reste une présence, mais elle est signalée comme
  // provisoire pour ne pas fausser la lecture opérationnelle.
  if (state === 'tentative') return 'tentative';
  if (state === 'away') return 'away';
  if (state === 'present') return 'present';
  return 'not_scheduled';
}

/**
 * Vue de présence transversale, volontairement bornée à une seule journée.
 * Son périmètre est recalculé côté serveur depuis les permissions effectives ;
 * aucun identifiant d'équipe fourni par le client ne peut l'élargir. Elle ne
 * sélectionne aucun type, motif, commentaire ou champ privé d'absence.
 */
export async function listActivityPresence(
  actor: Pick<SessionUser, 'id' | 'organizationId' | 'primaryTeamId'>,
  date: string,
): Promise<ActivityPresenceGroup[]> {
  const access = await loadCalendarTeamAccess(actor, {
    start: date,
    end: date,
  });
  if (access.access === 'NONE' || access.teams.length === 0) return [];
  const teamIds = access.teams.map((team) => team.id);

  const publishedPlanning = await loadPublishedPresence(actor.organizationId, teamIds, { start: date, end: date });
  const teams = await db.team.findMany({
    where: {
      id: { in: teamIds },
      organizationId: actor.organizationId,
      active: true,
    },
    orderBy: [{ name: 'asc' }],
    select: {
      id: true,
      name: true,
      color: true,
      coverageThresholdType: true,
      minimumAvailable: true,
      minimumAvailablePercent: true,
      coverageMode: true,
      primaryMembers: {
        where: {
          organizationId: actor.organizationId,
          status: 'ACTIVE',
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
          avatarEmoji: true,
          avatarColor: true,
          avatarImage: true,
          avatarZoom: true,
          avatarOffsetX: true,
          avatarOffsetY: true,
          workSchedule: {
            select: {
              days: {
                select: {
                  weekday: true,
                  working: true,
                  morningWorking: true,
                  afternoonWorking: true,
                },
              },
            },
          },
          site: {
            select: {
              holidayCalendar: {
                select: {
                  holidays: {
                    where: { date },
                    select: { id: true },
                  },
                },
              },
            },
          },
          leaveRequests: {
            where: {
              status: {
                in: [
                  'PENDING',
                  'CHANGES_REQUESTED',
                  'APPROVED',
                  'CANCELLATION_PENDING',
                  'SHORTEN_PENDING',
                ],
              },
              startDate: { lte: date },
              endDate: { gte: date },
            },
            select: {
              startDate: true,
              endDate: true,
              startPart: true,
              endPart: true,
              status: true,
            },
          },
        },
      },
      memberships: {
        where: {
          ...membershipOverlapsPeriodWhere({ start: date, end: date }),
          user: {
            organizationId: actor.organizationId,
            status: 'ACTIVE',
          },
        },
        select: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              avatarEmoji: true,
              avatarColor: true,
              avatarImage: true,
              avatarZoom: true,
              avatarOffsetX: true,
              avatarOffsetY: true,
              workSchedule: {
                select: {
                  days: {
                    select: {
                      weekday: true,
                      working: true,
                      morningWorking: true,
                      afternoonWorking: true,
                    },
                  },
                },
              },
              site: {
                select: {
                  holidayCalendar: {
                    select: {
                      holidays: {
                        where: { date },
                        select: { id: true },
                      },
                    },
                  },
                },
              },
              leaveRequests: {
                where: {
                  status: {
                    in: [
                      'PENDING',
                      'CHANGES_REQUESTED',
                      'APPROVED',
                      'CANCELLATION_PENDING',
                      'SHORTEN_PENDING',
                    ],
                  },
                  startDate: { lte: date },
                  endDate: { gte: date },
                },
                select: {
                  startDate: true,
                  endDate: true,
                  startPart: true,
                  endPart: true,
                  status: true,
                },
              },
            },
          },
        },
      },
    },
  });

  return teams.map((team) => {
    const members = mergeUniqueTeamMembers(
      team.primaryMembers,
      team.memberships.map((membership) => membership.user),
    ).sort((left, right) => (
      left.firstName.localeCompare(right.firstName, 'fr')
      || left.lastName.localeCompare(right.lastName, 'fr')
    ));
    return {
      id: team.id,
      name: team.name,
      color: team.color,
      coverageThresholdType: team.coverageThresholdType,
      minimumAvailable: team.minimumAvailable,
      minimumAvailablePercent: team.minimumAvailablePercent,
      coverageMode: team.coverageMode,
      members: members.map((member) => {
      const nonWorking = !!member.site?.holidayCalendar?.holidays.length;
      const classify = (half: 'MORNING' | 'AFTERNOON') => publicPresenceState(
        classifyPresenceHalf({
          schedule: member.workSchedule?.days,
          requests: member.leaveRequests,
          date,
          half,
          nonWorking,
          scheduled: publishedScheduledHalf(publishedPlanning, new Set([team.id]), member.id, date, half),
        }),
      );
      return {
        id: member.id,
        name: member.displayName ?? `${member.firstName} ${member.lastName}`,
        firstName: member.firstName,
        avatarEmoji: member.avatarEmoji,
        avatarColor: member.avatarColor,
        imageUrl: member.avatarImage ? `/avatars/${member.id}` : null,
        avatarZoom: member.avatarZoom,
        avatarOffsetX: member.avatarOffsetX,
        avatarOffsetY: member.avatarOffsetY,
        morning: classify('MORNING'),
        afternoon: classify('AFTERNOON'),
      };
      }),
    };
  });
}
