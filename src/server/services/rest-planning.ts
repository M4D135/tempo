import { getFeatureStates } from './feature-configuration';
// Chargement groupé de la vue « Équilibre des pauses ».
//
// Cette couche constitue la frontière de confidentialité du moteur :
// les requêtes SQL ne sélectionnent jamais les motifs, commentaires ou libellés
// d'absence et filtrent les types PUBLICS, ACTIFS et explicitement classés
// comme pauses avant
// de transmettre des périodes anonymes au domaine pur.

import { addDays } from '@/lib/dates';
import { summarize, type BalanceTransactionType } from '@/server/domain/balance';
import { defaultSchedule, type ScheduleDay } from '@/server/domain/duration';
import {
  computeRestPlanning,
  DEFAULT_REST_PLANNING_CONFIG,
  restPlanningChannelsForStatus,
  type PendingRestLeaveInput,
  type RestBalanceInput,
  type RestLeaveInput,
  type RestPlanningResult,
} from '@/server/domain/rest-planning';
import { db } from '@/server/db';
import {
  userBelongsToTeamWhere,
  userInManagerScopeWhere,
} from '@/server/services/team-scope';

const PENDING_PLANNING_STATUSES = [
  'PENDING',
  'CHANGES_REQUESTED',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

export interface RestPlanningViewerScope {
  viewerId: string;
  organizationId: string;
  primaryTeamId: string | null;
  /** Équipe choisie dans le calendrier/accueil ; null peut signifier « toutes ». */
  selectedTeamId?: string | null;
  /** Doit être dérivé d'une permission serveur de portée organisation. */
  organizationWide: boolean;
}

export interface RestPlanningTeamMember {
  id: string;
  firstName: string;
  lastName: string;
  displayName: string | null;
  avatarEmoji: string | null;
  avatarColor: string | null;
  avatarImage: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  planning: RestPlanningResult;
}

function toLeaveInput(request: {
  startDate: string;
  endDate: string;
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
}): RestLeaveInput {
  return {
    startDate: request.startDate,
    endDate: request.endDate,
    startPart: request.startPart,
    endPart: request.endPart,
  };
}

function toPendingLeaveInput(
  request: Parameters<typeof toLeaveInput>[0] & { status: string },
): PendingRestLeaveInput {
  return {
    ...toLeaveInput(request),
    kind: restPlanningChannelsForStatus(request.status).pendingKind ?? 'request',
  };
}

/**
 * Charge toutes les dimensions en un nombre borné de requêtes, puis exécute le
 * moteur pur pour chaque personne. L'autorisation doit être vérifiée par la page
 * avant l'appel ; cette fonction applique ensuite la portée équipe/organisation.
 */
async function loadRestPlanningMembers(
  scope: RestPlanningViewerScope & { subjectUserId?: string },
  today: string,
): Promise<RestPlanningTeamMember[]> {
  const activePeriod = { start: today, end: today };
  const memberScope = scope.subjectUserId
    ? { id: scope.subjectUserId }
    : scope.selectedTeamId
      ? userBelongsToTeamWhere(scope.selectedTeamId, activePeriod)
      : scope.organizationWide
      ? {}
      : {
        OR: [
          // Le manager retrouve ses propres repères dans le même chargement ;
          // la page les retire ensuite de la liste équipe pour éviter un doublon.
          { id: scope.viewerId },
          userInManagerScopeWhere(scope.viewerId, activePeriod),
          ...(scope.primaryTeamId
            ? [userBelongsToTeamWhere(scope.primaryTeamId, activePeriod)]
            : []),
          ],
        };

  const candidates = await db.user.findMany({
    where: {
      organizationId: scope.organizationId,
      status: 'ACTIVE',
      ...memberScope,
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    select: {
      id: true,
      primaryTeamId: true,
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
            orderBy: { weekday: 'asc' },
            select: {
              weekday: true,
              working: true,
              morningWorking: true,
              afternoonWorking: true,
            },
          },
        },
      },
      site: { select: { holidayCalendarId: true } },
    },
  });
  const featureStates = await getFeatureStates(scope.organizationId, [...new Set(candidates.flatMap((member) => member.primaryTeamId ? [member.primaryTeamId] : []))]);
  const members = candidates.filter((member) => (member.primaryTeamId ? featureStates.teams[member.primaryTeamId] : featureStates.organization).enabled.balance_projection);
  if (members.length === 0) return [];

  const memberIds = members.map((member) => member.id);
  const historyStart = addDays(
    today,
    -DEFAULT_REST_PLANNING_CONFIG.lookbackDays
      - DEFAULT_REST_PLANNING_CONFIG.adjacentNonWorkingCapDays,
  );
  const futureEnd = addDays(
    today,
    Math.max(...DEFAULT_REST_PLANNING_CONFIG.horizons)
      + DEFAULT_REST_PLANNING_CONFIG.adjacentNonWorkingCapDays,
  );

  const [defaultCalendar, requests, accounts] = await Promise.all([
    db.holidayCalendar.findFirst({
      where: { organizationId: scope.organizationId },
      orderBy: { name: 'asc' },
      select: { id: true },
    }),
    db.leaveRequest.findMany({
      where: {
        userId: { in: memberIds },
        status: { in: ['APPROVED', ...PENDING_PLANNING_STATUSES] },
        startDate: { lte: futureEnd },
        endDate: { gte: historyStart },
        // Double verrou de confidentialité : la relation n'est pas sélectionnée.
        leaveType: {
          is: {
            active: true,
            countsAsRest: true,
            privacyLevel: 'PUBLIC',
          },
        },
      },
      select: {
        userId: true,
        status: true,
        startDate: true,
        endDate: true,
        startPart: true,
        endPart: true,
      },
    }),
    db.leaveBalanceAccount.findMany({
      where: {
        userId: { in: memberIds },
        periodStart: { lte: today },
        periodEnd: { gte: historyStart },
        leaveType: {
          is: {
            active: true,
            countsAsRest: true,
            privacyLevel: 'PUBLIC',
          },
        },
      },
      select: {
        id: true,
        userId: true,
        periodStart: true,
        periodEnd: true,
      },
    }),
  ]);

  const calendarIds = new Set<string>();
  if (defaultCalendar) calendarIds.add(defaultCalendar.id);
  for (const member of members) {
    if (member.site?.holidayCalendarId) calendarIds.add(member.site.holidayCalendarId);
  }

  const currentAccountIds = accounts
    .filter((account) => account.periodStart <= today && account.periodEnd >= today)
    .map((account) => account.id);
  const [holidays, transactionSums] = await Promise.all([
    calendarIds.size > 0
      ? db.holiday.findMany({
          where: {
            holidayCalendarId: { in: [...calendarIds] },
            date: {
              gte: addDays(historyStart, -DEFAULT_REST_PLANNING_CONFIG.adjacentNonWorkingCapDays),
              lte: addDays(futureEnd, DEFAULT_REST_PLANNING_CONFIG.adjacentNonWorkingCapDays),
            },
          },
          select: { holidayCalendarId: true, date: true },
        })
      : Promise.resolve([]),
    currentAccountIds.length > 0
      ? db.leaveBalanceTransaction.groupBy({
          by: ['accountId', 'type'],
          where: { accountId: { in: currentAccountIds } },
          _sum: { quantity: true },
        })
      : Promise.resolve([]),
  ]);

  const requestsByUser = new Map<string, typeof requests>();
  for (const request of requests) {
    const list = requestsByUser.get(request.userId) ?? [];
    list.push(request);
    requestsByUser.set(request.userId, list);
  }

  const accountsByUser = new Map<string, typeof accounts>();
  const accountOwner = new Map<string, string>();
  for (const account of accounts) {
    const list = accountsByUser.get(account.userId) ?? [];
    list.push(account);
    accountsByUser.set(account.userId, list);
    accountOwner.set(account.id, account.userId);
  }

  const ledgerByUser = new Map<string, Array<{ type: BalanceTransactionType; quantity: number }>>();
  for (const row of transactionSums) {
    const userId = accountOwner.get(row.accountId);
    if (!userId) continue;
    const list = ledgerByUser.get(userId) ?? [];
    list.push({
      type: row.type as BalanceTransactionType,
      quantity: Number(row._sum.quantity ?? 0),
    });
    ledgerByUser.set(userId, list);
  }

  const holidaysByCalendar = new Map<string, Set<string>>();
  for (const holiday of holidays) {
    const set = holidaysByCalendar.get(holiday.holidayCalendarId) ?? new Set<string>();
    set.add(holiday.date);
    holidaysByCalendar.set(holiday.holidayCalendarId, set);
  }

  return members.map((member) => {
    const memberRequests = requestsByUser.get(member.id) ?? [];
    const memberAccounts = accountsByUser.get(member.id) ?? [];
    const currentAccounts = memberAccounts.filter(
      (account) => account.periodStart <= today && account.periodEnd >= today,
    );
    const ledgerSummary = currentAccounts.length > 0
      ? summarize(ledgerByUser.get(member.id) ?? [])
      : null;
    const balance: RestBalanceInput | null = ledgerSummary
      ? {
          entitled: ledgerSummary.entitled,
          consumed: ledgerSummary.consumed,
          reserved: ledgerSummary.reserved,
          available: ledgerSummary.available,
          accountCount: currentAccounts.length,
        }
      : null;
    const sourceDates = [
      ...memberAccounts.map((account) => account.periodStart),
      ...memberRequests
        .filter((request) => request.status === 'APPROVED' && request.startDate <= today)
        .map((request) => request.startDate),
    ].sort((a, b) => a.localeCompare(b));
    const configuredDays = member.workSchedule?.days ?? [];
    const schedule: ScheduleDay[] = configuredDays.length > 0
      ? configuredDays
      : defaultSchedule();
    const calendarId = member.site?.holidayCalendarId ?? defaultCalendar?.id ?? null;

    return {
      id: member.id,
      firstName: member.firstName,
      lastName: member.lastName,
      displayName: member.displayName,
      avatarEmoji: member.avatarEmoji,
      avatarColor: member.avatarColor,
      avatarImage: member.avatarImage,
      avatarZoom: member.avatarZoom,
      avatarOffsetX: member.avatarOffsetX,
      avatarOffsetY: member.avatarOffsetY,
      planning: computeRestPlanning({
        today,
        approvedLeaves: memberRequests
          .filter((request) => restPlanningChannelsForStatus(request.status).approved)
          .map(toLeaveInput),
        pendingLeaves: memberRequests
          .filter((request) => restPlanningChannelsForStatus(request.status).pendingKind)
          .map(toPendingLeaveInput),
        schedule,
        holidays: calendarId
          ? (holidaysByCalendar.get(calendarId) ?? new Set<string>())
          : new Set<string>(),
        balance,
        observedFrom: sourceDates[0] ?? null,
        scheduleSource: configuredDays.length > 0 ? 'configured' : 'default',
      }),
    };
  });
}

export async function getTeamRestPlanning(
  scope: RestPlanningViewerScope,
  today: string,
): Promise<RestPlanningTeamMember[]> {
  return loadRestPlanningMembers(scope, today);
}

/** Lecture individuelle : la portée SQL est verrouillée sur l'utilisateur demandé. */
export async function getUserRestPlanning(
  input: { userId: string; organizationId: string },
  today: string,
): Promise<RestPlanningTeamMember | null> {
  const rows = await loadRestPlanningMembers(
    {
      viewerId: input.userId,
      organizationId: input.organizationId,
      primaryTeamId: null,
      organizationWide: false,
      subjectUserId: input.userId,
    },
    today,
  );
  return rows[0] ?? null;
}
