// Chargement unique des données du calendrier, quelle que soit la forme
// d'affichage. Toutes les lectures restent bornées par l'organisation de
// l'acteur, l'accès calculé côté serveur et la période affichée ; les formes
// (planning, frise, calendrier, liste, carte de chaleur) ne font que rendre.

import type { SessionUser } from '@/server/auth';
import { db } from '@/server/db';
import { eachDay } from '@/lib/dates';
import { loadPublishedPresence } from '@/server/services/published-presence';
import { publishedScheduledHalf } from '@/server/domain/published-presence';
import { storageDateToCivil } from '@/server/services/team-scope';
import { listCalendarBirthdays, type PublicBirthdayEvent } from '@/server/services/birthdays';
import { canRevealCalendarAbsenceType } from '@/server/domain/calendar-access';
import {
  buildCalendarMembersWhere,
  buildCalendarMyTeamsMembersWhere,
  buildCalendarRequestVisibilityWhere,
  calendarMemberVisiblePeriod,
  calendarMemberVisiblePeriods,
  type CalendarMemberVisibility,
  type CalendarPeriod,
  type CalendarTeamOption,
} from '@/server/services/calendar-page-access';
import { schoolHolidayDaysInWindow, schoolHolidayPeriodsInWindow } from '@/server/domain/school-holidays';
import { listSchoolHolidayPeriodsInWindow } from '@/server/services/school-holidays';
import { classifyPresenceHalf, summarizePresenceHalf, type CalendarPresenceState, type PresenceHalf, type PresenceMember } from '@/server/domain/presence';
import { listVisibleTeamEventOccurrences } from '@/server/services/team-events';
import type { TeamEventRecurrence } from '@/lib/team-event-presentation';
import { loadCalendarHolidayIndex } from '@/server/services/calendar-holidays';
import type { CalendarHolidayMarker } from '@/server/domain/calendar-holidays';
import { CALENDAR_UNGROUPED, groupCalendarMembersByTeams } from '@/server/domain/calendar-grouping';
import {
  CALENDAR_REQUEST_STATUSES,
  isPendingLeaveStatus,
  pickHalfRequest,
} from '@/server/domain/calendar-cells';
import { visibleTemporaryContract } from '@/server/domain/temporary-contract';
import type { CalendarPeriodWindow } from '@/server/domain/calendar-display';
import type { VisibleSchoolHolidayPeriod } from './calendar-markers';

export type CalendarScope =
  | { kind: 'team'; team: CalendarTeamOption }
  | { kind: 'all' }
  | { kind: 'mine' }
  | { kind: 'self' };

export interface CalendarMemberInfo {
  id: string;
  name: string;
  firstName: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  imageUrl: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  primaryTeamId: string | null;
  /** Déjà filtré par les permissions du lecteur : jamais vrai pour un lecteur non autorisé. */
  temporaryContract: boolean;
}

export interface CalendarAbsence {
  userId: string;
  userName: string;
  startDate: string;
  endDate: string;
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  status: string;
  /** En attente de pré-validation (y compris renvoyée pour modification). */
  pending: boolean;
  label: string;
  /** Couleur personnelle, sinon couleur du type public ; null si masqué. */
  color: string | null;
}

export interface CalendarRow {
  key: string;
  member: CalendarMemberInfo;
  /** Périodes où la ligne appartient au groupe affiché ; hors de ces dates, « hors équipe ». */
  periods: CalendarPeriod[];
  alsoIn: string[];
  secondary: boolean;
}

export interface CalendarGroup {
  id: string;
  /** null : une seule équipe ou soi seul, sans en-tête de groupe. */
  name: string | null;
  rows: CalendarRow[];
}

export interface CalendarHalfCell {
  state: CalendarPresenceState;
  absence?: CalendarAbsence;
  holiday?: string;
}

export interface CalendarPresenceSummary {
  scheduled: number;
  away: number;
  tentative: number;
  present: number;
  minimumRequired: number;
  belowMinimum: boolean;
}

export interface CalendarTeamEventOccurrence {
  key: string;
  eventId: string;
  occurrenceIndex: number;
  teamId: string;
  teamName: string;
  teamColor: string;
  eventTypeId: string;
  typeLabel: string;
  typeEmoji: string;
  typeColor: string;
  reminderLabel: string | null;
  title: string;
  description: string | null;
  startDate: string;
  endDate: string;
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  recurrence: TeamEventRecurrence;
  recurrenceInterval: number;
  recurrenceUntil: string | null;
}

export interface CalendarData {
  today: string;
  window: CalendarPeriodWindow;
  scope: CalendarScope;
  team: CalendarTeamOption | null;
  members: CalendarMemberInfo[];
  filteredMembers: CalendarMemberInfo[];
  groups: CalendarGroup[];
  /** Une ligne par personne filtrée (détail du jour, liste). */
  memberRows: CalendarRow[];
  absences: CalendarAbsence[];
  absencesByUser: Map<string, CalendarAbsence[]>;
  /** Absences des personnes filtrées, par jour de la fenêtre. */
  absencesByDate: Map<string, CalendarAbsence[]>;
  holidayByDate: Map<string, CalendarHolidayMarker>;
  holidayMarkers: CalendarHolidayMarker[];
  memberHoliday: (userId: string, date: string) => string | undefined;
  schoolHolidayByDate: Map<string, string>;
  schoolPeriods: VisibleSchoolHolidayPeriod[];
  birthdays: PublicBirthdayEvent[];
  birthdaysByDate: Map<string, PublicBirthdayEvent[]>;
  teamEvents: CalendarTeamEventOccurrence[];
  teamEventsByDate: Map<string, CalendarTeamEventOccurrence[]>;
  presenceByDate: Map<string, Record<PresenceHalf, CalendarPresenceSummary>>;
  cell: (row: CalendarRow, date: string, half: PresenceHalf) => CalendarHalfCell;
  /** Couleur du nom selon la présence du jour (vert présent, corail absent). */
  todayTone: (row: CalendarRow) => string;
  recordable: ReadonlySet<string>;
  canSeeContract: boolean;
}

const inPeriods = (date: string, periods: readonly CalendarPeriod[]) =>
  periods.some((period) => period.start <= date && date <= period.end);

export async function loadCalendarData(input: {
  user: SessionUser;
  today: string;
  window: CalendarPeriodWindow;
  scope: CalendarScope;
  teams: readonly CalendarTeamOption[];
  searchQuery: string;
  pendingPeopleOnly: boolean;
  canViewPrivateAbsenceTypes: boolean;
  canSeeContract: boolean;
  recordable: ReadonlySet<string>;
  teamEventConfiguration: {
    types: readonly { id: string; label: string; emoji: string; color: string }[];
    reminderOptions: readonly { id: string; label: string }[];
  };
  extraEventTeams: readonly { id: string; name: string; color: string }[];
}): Promise<CalendarData> {
  const { user, window, scope, teams } = input;
  const period: CalendarPeriod = { start: window.start, end: window.end };
  const scopeTeamIds = scope.kind === 'team'
    ? [scope.team.id]
    : scope.kind === 'self' ? [] : teams.map((team) => team.id);

  const candidateMembers = await db.user.findMany({
    where: scope.kind === 'mine'
      ? buildCalendarMyTeamsMembersWhere({ user, teamIds: scopeTeamIds, period })
      : buildCalendarMembersWhere({
          user,
          access: scope.kind === 'all' ? 'ALL' : 'TEAM',
          teamId: scope.kind === 'team' ? scope.team.id : null,
          period,
        }),
    orderBy: { firstName: 'asc' },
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
      primaryTeamId: true,
      temporaryContract: true,
      site: { select: { holidayCalendarId: true } },
      memberships: { select: { teamId: true, startDate: true, endDate: true } },
      workSchedule: {
        select: {
          days: { select: { weekday: true, working: true, morningWorking: true, afternoonWorking: true } },
        },
      },
    },
  });

  // Visibilité par personne : une ou plusieurs périodes civiles.
  const visibilityByMember = new Map<string, CalendarPeriod[]>();
  const memberVisibility: CalendarMemberVisibility[] = [];
  for (const member of candidateMembers) {
    const visibilities = scope.kind === 'mine'
      ? calendarMemberVisiblePeriods({ userId: member.id, primaryTeamId: member.primaryTeamId, memberships: member.memberships, teamIds: scopeTeamIds, period })
      : [calendarMemberVisiblePeriod({
          userId: member.id,
          primaryTeamId: member.primaryTeamId,
          memberships: member.memberships,
          selectedTeamId: scope.kind === 'team' ? scope.team.id : null,
          period,
        })].filter((visibility): visibility is CalendarMemberVisibility => visibility !== null);
    if (visibilities.length === 0) continue;
    visibilityByMember.set(member.id, visibilities.map((visibility) => visibility.period));
    memberVisibility.push(...visibilities);
  }
  const rawMembers = candidateMembers.filter((member) => visibilityByMember.has(member.id));
  const nameOf = (member: (typeof rawMembers)[number]) => member.displayName ?? `${member.firstName} ${member.lastName}`;
  const members: CalendarMemberInfo[] = rawMembers.map((member) => ({
    id: member.id,
    name: nameOf(member),
    firstName: member.firstName,
    avatarEmoji: member.avatarEmoji,
    avatarColor: member.avatarColor,
    imageUrl: member.avatarImage ? `/avatars/${member.id}` : null,
    avatarZoom: member.avatarZoom,
    avatarOffsetX: member.avatarOffsetX,
    avatarOffsetY: member.avatarOffsetY,
    primaryTeamId: member.primaryTeamId,
    temporaryContract: visibleTemporaryContract(member.temporaryContract, input.canSeeContract),
  }));
  const rawById = new Map(rawMembers.map((member) => [member.id, member]));
  const memberIds = members.map((member) => member.id);
  const hull = (periods: readonly CalendarPeriod[]) => ({
    start: periods.reduce((min, item) => (item.start < min ? item.start : min), periods[0]!.start),
    end: periods.reduce((max, item) => (item.end > max ? item.end : max), periods[0]!.end),
  });

  const [publishedPlanning, requests, holidayIndex, birthdayCandidates, visibleTeamEventRows, schoolHolidayRows] = await Promise.all([
    loadPublishedPresence(user.organizationId, scopeTeamIds, period),
    memberIds.length
      ? db.leaveRequest.findMany({
          where: {
            organizationId: user.organizationId,
            status: { in: [...CALENDAR_REQUEST_STATUSES] },
            ...buildCalendarRequestVisibilityWhere(memberVisibility),
          },
          select: {
            userId: true,
            startDate: true,
            endDate: true,
            startPart: true,
            endPart: true,
            status: true,
            leaveType: { select: { label: true, color: true, privacyLevel: true } },
          },
        })
      : [],
    loadCalendarHolidayIndex({
      organizationId: user.organizationId,
      members: rawMembers.map((member) => {
        const visible = hull(visibilityByMember.get(member.id)!);
        return { id: member.id, site: member.site, activeStart: visible.start, activeEnd: visible.end };
      }),
      window: period,
    }),
    Promise.all(window.months.map((month) => listCalendarBirthdays({
      organizationId: user.organizationId,
      userIds: memberIds,
      month,
    }))).then((events) => events.flat()),
    scopeTeamIds.length
      ? listVisibleTeamEventOccurrences(user, { start: period.start, end: period.end, teamIds: scopeTeamIds })
      : [],
    listSchoolHolidayPeriodsInWindow(user.organizationId, period),
  ]);

  // Absences bornées à chaque période de visibilité de la personne.
  const memberById = new Map(members.map((member) => [member.id, member]));
  const absences: CalendarAbsence[] = requests.flatMap((request) => {
    const periods = visibilityByMember.get(request.userId);
    const member = memberById.get(request.userId);
    if (!periods || !member) return [];
    const isPublic = canRevealCalendarAbsenceType({
      privacyLevel: request.leaveType.privacyLevel,
      isOwnAbsence: request.userId === user.id,
      canViewPrivateAbsenceTypes: input.canViewPrivateAbsenceTypes,
    });
    return periods.flatMap((visible) => {
      const startDate = request.startDate > visible.start ? request.startDate : visible.start;
      const endDate = request.endDate < visible.end ? request.endDate : visible.end;
      if (endDate < startDate) return [];
      return [{
        userId: request.userId,
        userName: member.name,
        startDate,
        endDate,
        // Une borne de rattachement au milieu d'une absence ouvre la journée entière.
        startPart: startDate === request.startDate ? request.startPart : 'FULL',
        endPart: endDate === request.endDate ? request.endPart : 'FULL',
        status: request.status,
        pending: isPendingLeaveStatus(request.status),
        label: isPublic ? request.leaveType.label : 'Absent',
        color: member.avatarColor ?? (isPublic ? request.leaveType.color : null),
      } satisfies CalendarAbsence];
    });
  });
  const absencesByUser = new Map<string, CalendarAbsence[]>();
  for (const absence of absences) {
    const list = absencesByUser.get(absence.userId) ?? [];
    list.push(absence);
    absencesByUser.set(absence.userId, list);
  }

  const normalizeName = (name: string) => name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLocaleLowerCase('fr');
  const search = normalizeName(input.searchQuery);
  const filteredMembers = members.filter((member) =>
    (!search || normalizeName(member.name).includes(search))
    && (!input.pendingPeopleOnly || absencesByUser.get(member.id)?.some((absence) => absence.pending)),
  );
  const filteredIds = new Set(filteredMembers.map((member) => member.id));

  const memberRow = (member: CalendarMemberInfo): CalendarRow => ({
    key: member.id,
    member,
    periods: visibilityByMember.get(member.id)!,
    alsoIn: [],
    secondary: false,
  });
  const memberRows = filteredMembers.map(memberRow);
  const civilMemberships = (id: string) => rawById.get(id)!.memberships.map((membership) => ({
    teamId: membership.teamId,
    startDate: storageDateToCivil(membership.startDate),
    endDate: storageDateToCivil(membership.endDate),
  }));

  let groups: CalendarGroup[];
  if (scope.kind === 'team' || scope.kind === 'self') {
    groups = [{ id: scope.kind === 'team' ? scope.team.id : 'moi', name: null, rows: memberRows }];
  } else {
    groups = groupCalendarMembersByTeams(
      filteredMembers.map((member) => ({ ...member, memberships: civilMemberships(member.id) })),
      teams,
      period,
    ).map((group) => ({
      id: group.id,
      name: group.name,
      rows: group.placements.map((placement) => {
        const member = memberById.get(placement.member.id)!;
        const visible = visibilityByMember.get(member.id)!;
        // Une ligne secondaire n'est « dans l'équipe » que pendant son rattachement.
        const groupPeriod = group.id === CALENDAR_UNGROUPED.id
          ? null
          : calendarMemberVisiblePeriod({
              userId: member.id,
              primaryTeamId: member.primaryTeamId,
              memberships: rawById.get(member.id)!.memberships,
              selectedTeamId: group.id,
              period,
            })?.period ?? null;
        const periods = groupPeriod
          ? visible.flatMap((item) => {
              const start = item.start > groupPeriod.start ? item.start : groupPeriod.start;
              const end = item.end < groupPeriod.end ? item.end : groupPeriod.end;
              return start <= end ? [{ start, end }] : [];
            })
          : visible;
        return { key: `${group.id}:${member.id}`, member, periods, alsoIn: placement.alsoIn, secondary: placement.secondary };
      }),
    }));
  }

  // Index par jour, bornés à la fenêtre réellement affichée.
  const absencesByDate = new Map<string, CalendarAbsence[]>();
  for (const absence of absences) {
    if (!filteredIds.has(absence.userId)) continue;
    const from = absence.startDate > period.start ? absence.startDate : period.start;
    const to = absence.endDate < period.end ? absence.endDate : period.end;
    if (to < from) continue;
    for (const date of eachDay(from, to)) {
      const list = absencesByDate.get(date) ?? [];
      list.push(absence);
      absencesByDate.set(date, list);
    }
  }
  // Confirmées d'abord, puis par nom : « + N autres » ne cache jamais une absence avant une demande.
  for (const list of absencesByDate.values()) {
    list.sort((a, b) => Number(a.pending) - Number(b.pending) || a.userName.localeCompare(b.userName, 'fr'));
  }

  const memberHoliday = (userId: string, date: string) => holidayIndex.byUserId.get(userId)?.get(date);
  const schoolHolidayByDate = schoolHolidayDaysInWindow(schoolHolidayRows, period);
  const schoolPeriods = schoolHolidayPeriodsInWindow(schoolHolidayRows, period);

  const birthdays = birthdayCandidates.filter((birthday) =>
    inPeriods(birthday.date, visibilityByMember.get(birthday.userId) ?? []));
  const birthdaysByDate = new Map<string, PublicBirthdayEvent[]>();
  for (const birthday of birthdays) {
    const list = birthdaysByDate.get(birthday.date) ?? [];
    list.push(birthday);
    birthdaysByDate.set(birthday.date, list);
  }

  const eventTypeById = new Map(input.teamEventConfiguration.types.map((eventType) => [eventType.id, eventType]));
  const reminderById = new Map(input.teamEventConfiguration.reminderOptions.map((option) => [option.id, option]));
  const eventTeamById = new Map([...teams, ...input.extraEventTeams].map((candidate) => [candidate.id, candidate]));
  const teamEvents: CalendarTeamEventOccurrence[] = visibleTeamEventRows.map(({ event, occurrence }) => {
    const eventType = eventTypeById.get(event.eventTypeId);
    const eventTeam = eventTeamById.get(event.teamId);
    return {
      key: `${event.id}:${occurrence.occurrenceIndex}`,
      eventId: event.id,
      occurrenceIndex: occurrence.occurrenceIndex,
      teamId: event.teamId,
      teamName: eventTeam?.name ?? 'Activité',
      teamColor: eventTeam?.color ?? '#5B5BD6',
      eventTypeId: event.eventTypeId,
      typeLabel: eventType?.label ?? 'Événement',
      typeEmoji: eventType?.emoji ?? '📅',
      typeColor: eventType?.color ?? '#5B5BD6',
      reminderLabel: event.reminderOptionId ? reminderById.get(event.reminderOptionId)?.label ?? null : null,
      title: event.title,
      description: event.description,
      startDate: occurrence.startDate,
      endDate: occurrence.endDate,
      startPart: occurrence.startPart,
      endPart: occurrence.endPart,
      recurrence: event.recurrence,
      recurrenceInterval: event.recurrenceInterval,
      recurrenceUntil: event.recurrenceUntil,
    };
  });
  const teamEventsByDate = new Map<string, CalendarTeamEventOccurrence[]>();
  for (const event of teamEvents) {
    const from = event.startDate > period.start ? event.startDate : period.start;
    const to = event.endDate < period.end ? event.endDate : period.end;
    if (to < from) continue;
    for (const date of eachDay(from, to)) {
      const list = teamEventsByDate.get(date) ?? [];
      list.push(event);
      teamEventsByDate.set(date, list);
    }
  }

  // Planification publiée : équipes du périmètre auxquelles la personne appartient ce jour-là.
  const scopeTeamSet = new Set(scopeTeamIds);
  const memberScopeTeams = new Map(rawMembers.map((member) => [member.id, [
    ...(member.primaryTeamId && scopeTeamSet.has(member.primaryTeamId) ? [{ teamId: member.primaryTeamId, start: null, end: null }] : []),
    ...member.memberships
      .filter((membership) => scopeTeamSet.has(membership.teamId))
      .map((membership) => ({ teamId: membership.teamId, start: storageDateToCivil(membership.startDate), end: storageDateToCivil(membership.endDate) })),
  ]]));
  const publishedHalfFor = (memberId: string, date: string, half: PresenceHalf) => {
    const scopeTeams = memberScopeTeams.get(memberId) ?? [];
    const ids = new Set(scopeTeams
      .filter((candidate) => (!candidate.start || candidate.start <= date) && (!candidate.end || candidate.end >= date))
      .map((candidate) => candidate.teamId));
    return publishedScheduledHalf(publishedPlanning, ids, memberId, date, half);
  };

  const cell = (row: CalendarRow, date: string, half: PresenceHalf): CalendarHalfCell => {
    if (!inPeriods(date, row.periods)) return { state: 'outside_membership' };
    const holiday = memberHoliday(row.member.id, date);
    const own = absencesByUser.get(row.member.id) ?? [];
    const state = classifyPresenceHalf({
      schedule: rawById.get(row.member.id)!.workSchedule?.days,
      requests: own,
      date,
      half,
      nonWorking: !!holiday,
      scheduled: publishedHalfFor(row.member.id, date, half),
    });
    const absence = state === 'away' || state === 'tentative' ? pickHalfRequest(own, date, half) : undefined;
    return { state, absence, holiday };
  };

  // Compteurs « Présents » : effectif complet du périmètre, sans doublon.
  const presenceMembers: PresenceMember[] = rawMembers.flatMap((member) =>
    visibilityByMember.get(member.id)!.map((visible) => ({
      activeStart: visible.start,
      activeEnd: visible.end,
      schedule: member.workSchedule?.days,
      plannedHalves: Object.fromEntries(window.days.map((date) => [date, {
        MORNING: publishedHalfFor(member.id, date, 'MORNING'),
        AFTERNOON: publishedHalfFor(member.id, date, 'AFTERNOON'),
      }])),
      requests: absencesByUser.get(member.id) ?? [],
      holidays: new Set(holidayIndex.byUserId.get(member.id)?.keys() ?? []),
    })));
  const team = scope.kind === 'team' ? scope.team : null;
  const presenceByDate = new Map<string, Record<PresenceHalf, CalendarPresenceSummary>>();
  for (const date of window.days) {
    const halves = {} as Record<PresenceHalf, CalendarPresenceSummary>;
    for (const half of ['MORNING', 'AFTERNOON'] as const) {
      const summary = summarizePresenceHalf({ members: presenceMembers, date, half });
      const minimumRequired = !team || team.coverageMode === 'OFF'
        ? 0
        : team.coverageThresholdType === 'PERCENT'
          ? Math.ceil(summary.scheduled * team.minimumAvailablePercent / 100)
          : team.minimumAvailable;
      const projectedPresent = summary.present - summary.tentative;
      halves[half] = {
        ...summary,
        minimumRequired,
        belowMinimum: minimumRequired > 0 && summary.scheduled > 0 && projectedPresent < minimumRequired,
      };
    }
    presenceByDate.set(date, halves);
  }

  const todayTone = (row: CalendarRow) => {
    if (input.today < period.start || input.today > period.end) return '';
    const states = (['MORNING', 'AFTERNOON'] as const).map((half) => cell(row, input.today, half).state);
    if (states.includes('away')) return 'text-coral';
    if (states.every((state) => state === 'present' || state === 'tentative')) return 'text-success';
    return '';
  };

  return {
    today: input.today,
    window,
    scope,
    team,
    members,
    filteredMembers,
    groups,
    memberRows,
    absences: absences.filter((absence) => filteredIds.has(absence.userId)),
    absencesByUser,
    absencesByDate,
    holidayByDate: holidayIndex.byDate,
    holidayMarkers: holidayIndex.markers,
    memberHoliday,
    schoolHolidayByDate,
    schoolPeriods,
    birthdays,
    birthdaysByDate,
    teamEvents,
    teamEventsByDate,
    presenceByDate,
    cell,
    todayTone,
    recordable: input.recordable,
    canSeeContract: input.canSeeContract,
  };
}

/** « matin », « après-midi » ou null (journée entière) pour une absence ce jour-là. */
export function absencePartLabel(absence: Pick<CalendarAbsence, 'startDate' | 'endDate' | 'startPart' | 'endPart'>, date: string): string | null {
  if (absence.startDate === absence.endDate) {
    if (absence.startPart === 'MORNING') return 'matin';
    if (absence.startPart === 'AFTERNOON') return 'après-midi';
    return null;
  }
  if (date === absence.startDate && absence.startPart === 'AFTERNOON') return 'après-midi';
  if (date === absence.endDate && absence.endPart === 'MORNING') return 'matin';
  return null;
}
