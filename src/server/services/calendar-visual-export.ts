import { db } from '@/server/db';
import { type SessionUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { requireFeatureEnabled } from '@/server/services/feature-configuration';
import { audit } from '@/server/services/audit';
import {
  loadCalendarTeamAccess,
  buildCalendarMembersWhere,
  buildCalendarRequestVisibilityWhere,
  calendarMemberVisiblePeriod,
  type CalendarTeamOption,
} from '@/server/services/calendar-page-access';
import { resolveCalendarTeam, type CalendarPageAccess } from '@/server/domain/calendar-access';
import { groupCalendarMembers } from '@/server/domain/calendar-grouping';
import { loadPublishedPresence } from '@/server/services/published-presence';
import { publishedScheduledHalf } from '@/server/domain/published-presence';
import { loadCalendarHolidayIndex } from '@/server/services/calendar-holidays';
import { classifyCalendarPresenceHalf, requestCoversHalf, type PresenceRequest } from '@/server/domain/presence';
import { canSeeTemporaryContract } from '@/server/domain/temporary-contract';
import { eachDay } from '@/lib/dates';
import { DomainError } from '@/server/services/errors';
import { storageDateToCivil } from '@/server/services/team-scope';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';

import {
  MAX_VISUAL_EXPORT_MEMBERS,
  cellLeaveTypeCode,
  formatVisualExportState,
  matchesCalendarSearch,
  normalizeVisualExportSearch,
  snapshotHasPending,
  validVisualExportPeriod,
  type VisualExportDownload,
  type VisualExportLeaveType,
  type VisualExportMember,
  type VisualExportParams,
  type VisualExportScopeKind,
  type VisualExportSnapshot,
} from '@/server/domain/calendar-visual-export';
export type { VisualExportParams, VisualExportSnapshot } from '@/server/domain/calendar-visual-export';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

interface VisualExportScope {
  access: Exclude<CalendarPageAccess, 'NONE'>;
  teams: CalendarTeamOption[];
  selectedTeamId: string | null;
  selectedTeam: CalendarTeamOption | null;
  scopeLabel: string;
  scopeKind: VisualExportScopeKind;
}

/**
 * Périmètre exporté, recalculé côté serveur avec les droits du demandeur.
 * `teamId` null reproduit l'écran sans équipe : toute l'organisation pour un
 * accès global, sinon la résolution habituelle (au pire : soi seul). Aucune
 * valeur reçue ne franchit la borne d'organisation ni le périmètre des ACL.
 */
async function resolveVisualExportScope(user: SessionUser, params: Pick<VisualExportParams, 'start' | 'end' | 'teamId'>): Promise<VisualExportScope> {
  if (!validVisualExportPeriod(params.start, params.end)) {
    throw new DomainError('invalid_period', 'Choisissez des dates valides, dans l’ordre, sur une période de 366 jours maximum.', 400);
  }
  await requireFeatureEnabled(db, user.organizationId, 'exports');

  const { access, teams } = await loadCalendarTeamAccess(user, { start: params.start, end: params.end });
  if (access === 'NONE') {
    throw new DomainError('access_denied', 'Accès au calendrier refusé.', 403);
  }

  const requestedTeam = params.teamId ?? (access === 'ALL' ? 'toutes' : undefined);
  const teamSelection = resolveCalendarTeam({
    access,
    allowedTeamIds: teams.map((t) => t.id),
    requestedTeam,
    accountTeamId: user.calendarTeamId,
    primaryTeamId: user.primaryTeamId,
  });
  if (teamSelection.rejectedRequestedTeam) {
    throw new DomainError('invalid_team', 'Équipe invalide ou hors périmètre.', 403);
  }

  const selectedTeamId = teamSelection.teamId;
  const selectedTeam = selectedTeamId ? teams.find((t) => t.id === selectedTeamId) ?? null : null;
  const scopeKind: VisualExportScopeKind = selectedTeam ? 'team' : access === 'ALL' ? 'all' : 'self';
  const scopeLabel = selectedTeam ? selectedTeam.name : scopeKind === 'all' ? 'Toutes les équipes' : 'Mon calendrier';
  return { access, teams, selectedTeamId, selectedTeam, scopeLabel, scopeKind };
}

export async function generateCalendarVisualSnapshot(
  user: SessionUser,
  params: VisualExportParams,
): Promise<VisualExportSnapshot> {
  const scope = await resolveVisualExportScope(user, params);
  const { access, teams, selectedTeamId, selectedTeam } = scope;
  const period = { start: params.start, end: params.end };
  const search = normalizeVisualExportSearch(params.search);
  const pendingOnly = params.pendingOnly === true;

  const [permissions, organization] = await Promise.all([
    getEffectivePermissions(user.id),
    db.organization.findUnique({ where: { id: user.organizationId }, select: { timezone: true } }),
  ]);
  // Donnée RH : jamais transmise à un lecteur qui ne la voit pas à l'écran.
  const showTemporaryContract = canSeeTemporaryContract(permissions);

  // 1. Membres du périmètre (mêmes règles que l'écran)
  const where = buildCalendarMembersWhere({ user, access, teamId: selectedTeamId, period });
  if (await db.user.count({ where }) > MAX_VISUAL_EXPORT_MEMBERS) {
    throw new DomainError('too_many_members', `Cet export dépasse ${MAX_VISUAL_EXPORT_MEMBERS} personnes : choisissez une équipe.`, 400);
  }
  const candidateMembers = await db.user.findMany({
    where,
    take: MAX_VISUAL_EXPORT_MEMBERS + 1,
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      primaryTeamId: true,
      temporaryContract: true,
      site: { select: { holidayCalendarId: true } },
      memberships: {
        select: {
          teamId: true,
          startDate: true,
          endDate: true,
        },
      },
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
    },
  });
  if (candidateMembers.length > MAX_VISUAL_EXPORT_MEMBERS) {
    throw new DomainError('too_many_members', `Cet export dépasse ${MAX_VISUAL_EXPORT_MEMBERS} personnes : choisissez une équipe.`, 400);
  }

  // 2. Visibilité datée de chaque membre, puis recherche par nom (comme l'écran)
  const nameOf = (member: (typeof candidateMembers)[number]) => member.displayName ?? `${member.firstName} ${member.lastName}`;
  const visibleCandidates = candidateMembers.flatMap((member) => {
    const visibility = calendarMemberVisiblePeriod({
      userId: member.id,
      primaryTeamId: member.primaryTeamId,
      memberships: member.memberships,
      selectedTeamId,
      period,
    });
    return visibility && matchesCalendarSearch(nameOf(member), search) ? [{ member, visibility }] : [];
  });

  // 3. Demandes visibles : toujours chargées avec les attentes, pour le filtre
  //    « personnes avec une demande en attente » même si elles sont exclues du rendu.
  const rawRequests = visibleCandidates.length
    ? await db.leaveRequest.findMany({
        where: {
          organizationId: user.organizationId,
          status: { in: ['PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
          ...buildCalendarRequestVisibilityWhere(visibleCandidates.map((entry) => entry.visibility)),
        },
        select: {
          userId: true,
          startDate: true,
          endDate: true,
          startPart: true,
          endPart: true,
          status: true,
          leaveType: {
            select: {
              code: true,
              label: true,
              color: true,
              privacyLevel: true,
            },
          },
        },
      })
    : [];
  const membersWithPending = new Set(rawRequests.filter((request) => request.status === 'PENDING').map((request) => request.userId));
  const selected = pendingOnly
    ? visibleCandidates.filter((entry) => membersWithPending.has(entry.member.id))
    : visibleCandidates;
  const members = selected.map((entry) => entry.member);
  const visibilityByMemberId = new Map(selected.map((entry) => [entry.member.id, entry.visibility.period]));

  // 4. Données associées (planning publié, fériés)
  const teamIdsForPlanning = selectedTeamId ? [selectedTeamId] : teams.map((t) => t.id);
  const [publishedPlanning, holidayIndex] = await Promise.all([
    loadPublishedPresence(user.organizationId, teamIdsForPlanning, period),
    loadCalendarHolidayIndex({
      organizationId: user.organizationId,
      members: members.map((m) => ({
        ...m,
        activeStart: visibilityByMemberId.get(m.id)!.start,
        activeEnd: visibilityByMemberId.get(m.id)!.end,
      })),
      window: period,
    }),
  ]);

  // 5. Absences par personne : seuls les types publics sont nommés ; aucun motif
  //    n'est lu. Les attentes ne sont rendues que si le demandeur les inclut.
  const publicTypes = new Map<string, VisualExportLeaveType>();
  const absencesByUser = new Map<string, Array<PresenceRequest & { publicType: string | null }>>();
  for (const req of rawRequests) {
    if (!visibilityByMemberId.has(req.userId)) continue;
    if (req.status === 'PENDING' && !params.includePending) continue;
    const isPublic = req.leaveType.privacyLevel === 'PUBLIC';
    if (isPublic && !publicTypes.has(req.leaveType.code)) {
      publicTypes.set(req.leaveType.code, {
        code: req.leaveType.code,
        label: req.leaveType.label,
        color: HEX_COLOR.test(req.leaveType.color) ? req.leaveType.color : null,
      });
    }
    const list = absencesByUser.get(req.userId) ?? [];
    list.push({
      startDate: req.startDate,
      endDate: req.endDate,
      startPart: req.startPart,
      endPart: req.endPart,
      status: req.status,
      publicType: isPublic ? `type:${req.leaveType.code}` : null,
    });
    absencesByUser.set(req.userId, list);
  }

  // 6. Regroupement des membres
  const groupedMembers = groupCalendarMembers(
    members.map((m) => ({
      id: m.id,
      name: nameOf(m),
      primaryTeamId: m.primaryTeamId,
      memberships: m.memberships.map((mem) => ({
        teamId: mem.teamId,
        startDate: storageDateToCivil(mem.startDate),
        endDate: storageDateToCivil(mem.endDate),
      })),
    })),
    selectedTeam ? [selectedTeam] : teams,
    period,
  );

  // 7. Cases demi-journée
  const allDays = eachDay(period.start, period.end);
  const memberDataById = new Map(members.map((member) => [member.id, member]));
  const groups = groupedMembers.map((group) => ({
    id: group.id,
    name: group.name,
    members: group.members.map((member): VisualExportMember => {
      const memberData = memberDataById.get(member.id)!;
      const visibility = visibilityByMemberId.get(member.id)!;
      const ownAbsences = absencesByUser.get(member.id) ?? [];
      const memberHolidays = holidayIndex.byUserId.get(member.id) ?? new Map<string, string>();

      const days = allDays.map((date) => {
        const isHoliday = memberHolidays.has(date);
        const holidayLabel = memberHolidays.get(date);
        const planningTeams = new Set(teamIdsForPlanning.filter((tid) =>
          memberData.primaryTeamId === tid
          || memberData.memberships.some((m) => m.teamId === tid && teamMembershipOverlaps({ startDate: storageDateToCivil(m.startDate), endDate: storageDateToCivil(m.endDate) }, { start: date, end: date })),
        ));

        const classifyHalf = (half: 'MORNING' | 'AFTERNOON'): string => {
          const scheduled = publishedScheduledHalf(publishedPlanning, planningTeams, member.id, date, half);
          const state = classifyCalendarPresenceHalf({
            activeStart: visibility.start,
            activeEnd: visibility.end,
            schedule: memberData.workSchedule?.days,
            requests: ownAbsences,
            date,
            half,
            nonWorking: isHoliday,
            scheduled,
          });

          // Valeurs de case internes : jamais imprimées telles quelles.
          if (state === 'outside_membership') return 'hors_equipe';
          if (state === 'not_scheduled') return isHoliday ? `ferie:${holidayLabel}` : 'non_travaille';
          if (state === 'present') return 'present';
          if (state === 'tentative' || state === 'away') {
            const absence = ownAbsences.find((a) =>
              (state === 'tentative' ? a.status === 'PENDING' : a.status !== 'PENDING') && requestCoversHalf(a, date, half),
            );
            return state === 'tentative' ? `pending:${absence?.publicType ?? 'absent'}` : absence?.publicType ?? 'absent';
          }
          return 'inconnu';
        };

        return {
          date,
          morning: classifyHalf('MORNING'),
          afternoon: classifyHalf('AFTERNOON'),
        };
      });

      return {
        id: member.id,
        name: member.name,
        groupId: group.id,
        groupName: group.name,
        ...(showTemporaryContract ? { temporaryContract: memberData.temporaryContract } : {}),
        days,
      };
    }),
  }));

  // 8. Types réellement imprimés (une attente exclue ne laisse aucune trace)
  const usedCodes = new Set<string>();
  for (const group of groups) {
    for (const member of group.members) {
      for (const day of member.days) {
        for (const value of [day.morning, day.afternoon]) {
          const code = cellLeaveTypeCode(value);
          if (code) usedCodes.add(code);
        }
      }
    }
  }
  const leaveTypes = [...publicTypes.values()]
    .filter((type) => usedCodes.has(type.code))
    .sort((a, b) => a.code.localeCompare(b.code, 'fr'));

  const generatedAt = new Date();
  const timeZone = organization?.timezone ?? 'Europe/Paris';
  return {
    meta: {
      scopeLabel: scope.scopeLabel,
      scopeKind: scope.scopeKind,
      dateRange: { start: period.start, end: period.end },
      generatedAt: generatedAt.toISOString(),
      timeZone,
      stateLabel: formatVisualExportState(generatedAt, timeZone),
      format: params.format,
      includePending: params.includePending,
      provisional: params.includePending && snapshotHasPending(groups),
      filters: { search, pendingOnly },
      memberCount: members.length,
    },
    leaveTypes,
    groups,
  };
}

/**
 * Trace le téléchargement effectif d'un export visuel (et non sa simple
 * préparation). Le périmètre est recalculé : un appel hors droits est refusé
 * sans rien écrire. La recherche saisie n'est pas journalisée, seulement le
 * fait qu'un filtre restreignait le document.
 */
export async function recordCalendarVisualDownload(user: SessionUser, input: VisualExportDownload): Promise<void> {
  const scope = await resolveVisualExportScope(user, input.params);
  const search = normalizeVisualExportSearch(input.params.search);
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'export.calendar_visual',
    subjectType: 'export',
    subjectId: scope.selectedTeamId,
    data: {
      scope: scope.scopeLabel,
      scopeKind: scope.scopeKind,
      start: input.params.start,
      end: input.params.end,
      format: input.params.format,
      layout: input.layout,
      pageCount: input.pageCount,
      memberCount: input.memberCount,
      includePending: input.params.includePending,
      filters: { search: search.length > 0, pendingOnly: input.params.pendingOnly === true },
    },
  });
}
