import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { CalendarArrowDown, Megaphone } from 'lucide-react';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { todayISO } from '@/lib/dates';
import { getPref } from '@/lib/prefs';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { checkPermission, getEffectivePermissions } from '@/server/acl/engine';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';
import { getFeatureStates } from '@/server/services/feature-configuration';
import { listRecordableAbsenceMembers } from '@/server/services/leave-requests';
import { listManagedTeamEvents, listTeamEventConfiguration } from '@/server/services/team-events';
import { TeamEventManager, type TeamEventManagerEvent } from './team-event-manager';
import { CalendarDisplayPicker } from './display-picker';
import { CalendarPeriodNav } from './calendar-period-nav';
import { CalendarTeamPicker } from './team-picker';
import { CalendarPeopleFilter } from './people-filter';
import { AddToDeviceCalendar } from './add-to-device-calendar';
import { CalendarPeriodMarkers } from './calendar-markers';
import { CalendarSelectionProvider, CalendarSelectionToolbar } from './selection';
import { CalendarDayDetail } from './day-detail';
import { PlanningView } from './planning-view';
import { CompactView } from './compact-view';
import { CalendarGridView } from './calendar-view';
import { CalendarListView } from './list-view';
import { CalendarHeatmapView } from './year-view';
import { CalendarVisualExportButton } from './visual-export-button';
import { PrintPageButton } from '@/components/print-button';
import {
  calendarHref,
  calendarNavigationHrefs,
  calendarPeriodLabel,
  calendarPeriodNavLabels,
  calendarPeriodWindow,
  isNavigableCalendarMonth,
  resolveCalendarChoice,
  supportsHalfDaySelection,
  teamPlanningRange,
} from '@/server/domain/calendar-display';
import {
  CALENDAR_MY_TEAMS,
  canUseMyTeams,
  resolveCalendarTeam,
} from '@/server/domain/calendar-access';
import { canSeeTemporaryContract } from '@/server/domain/temporary-contract';
import { loadCalendarTeamAccess } from '@/server/services/calendar-page-access';
import { loadCalendarData, type CalendarScope } from './calendar-data';
import { resolveAmbience } from '@/lib/ambience';

export const metadata: Metadata = { title: 'Calendrier' };

function singleParam(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

interface CalendarSearchParams {
  mois?: string | string[];
  equipe?: string | string[];
  jour?: string | string[];
  ancre?: string | string[];
  vue?: string | string[];
  annee?: string | string[];
  selection?: string | string[];
  recherche?: string | string[];
  filtre_nv?: string | string[];
  affichage?: string | string[];
  periode?: string | string[];
}

export default async function CalendarPage({ searchParams }: { searchParams: Promise<CalendarSearchParams> }) {
  const user = await requirePageUser();
  const params = await searchParams;
  const today = todayISO(user.timezone);
  const requestedMonth = singleParam(params.mois);
  const requestedTeam = singleParam(params.equipe);
  const requestedDay = singleParam(params.jour);
  const requestedAnchor = singleParam(params.ancre);
  const requestedView = singleParam(params.vue);
  const requestedYear = singleParam(params.annee);
  const requestedSelection = singleParam(params.selection) === '1';
  const searchQuery = singleParam(params.recherche)?.slice(0, 120).trim() ?? '';
  const pendingPeopleOnly = singleParam(params.filtre_nv) === '1';
  const requestedDisplay = singleParam(params.affichage);
  const requestedPeriod = singleParam(params.periode);

  const [featureAccess, permissions, savedPreference, canViewPrivateAbsenceTypes, canRecordTeamAbsence] = await Promise.all([
    getActorFeatureAccess(user),
    getEffectivePermissions(user.id),
    getPref('cal:vue'),
    checkPermission(user.id, 'request.view.all'),
    checkPermission(user.id, 'request.record.team'),
  ]);
  const canSeeContract = canSeeTemporaryContract(permissions);

  const choice = resolveCalendarChoice({
    requestedDisplay,
    requestedPeriod,
    requestedView,
    accountPreference: user.calendarView,
    savedPreference,
  });

  const legacyYear = requestedYear && /^\d{4}$/.test(requestedYear) ? requestedYear : null;
  const fallbackMonth = legacyYear && (choice.period === 'annee' || requestedView === 'annee')
    ? `${legacyYear}-01`
    : today.slice(0, 7);
  const month = isNavigableCalendarMonth(requestedMonth) ? requestedMonth : fallbackMonth;
  const window = calendarPeriodWindow({
    period: choice.period,
    month,
    today,
    requestedDay,
    requestedAnchor,
  });

  const [{ access: calendarAccess, teams }, savedTeam] = await Promise.all([
    loadCalendarTeamAccess(user, { start: window.start, end: window.end }),
    requestedTeam === undefined ? getPref('cal:equipe') : null,
  ]);
  if (calendarAccess === 'NONE') redirect('/accueil');

  const allowedTeamIds = teams.map((candidate) => candidate.id);
  const allowMyTeams = canUseMyTeams(calendarAccess, allowedTeamIds);
  const teamSelection = resolveCalendarTeam({
    access: calendarAccess,
    allowedTeamIds,
    requestedTeam,
    accountTeamId: user.calendarTeamId,
    savedTeam,
    primaryTeamId: user.primaryTeamId,
    allowMyTeams,
  });
  const myTeams = teamSelection.myTeams;
  const teamId = teamSelection.teamId;
  const team = teamId ? teams.find((candidate) => candidate.id === teamId) ?? null : null;

  if (teamSelection.invalidAccountPreference) {
    await db.user.update({ where: { id: user.id }, data: { calendarTeamId: teamId } });
  }
  if (teamSelection.rejectedRequestedTeam || (params.equipe !== undefined && requestedTeam === undefined)) {
    const canonical = new URLSearchParams({ mois: window.month });
    if (window.anchorDay) canonical.set('ancre', window.anchorDay);
    if (requestedDay) canonical.set('jour', requestedDay);
    if (searchQuery) canonical.set('recherche', searchQuery);
    if (pendingPeopleOnly) canonical.set('filtre_nv', '1');
    if (requestedSelection) canonical.set('selection', '1');
    canonical.set('affichage', choice.display);
    canonical.set('periode', choice.period);
    if (myTeams) canonical.set('equipe', CALENDAR_MY_TEAMS);
    else if (teamId) canonical.set('equipe', teamId);
    else if (calendarAccess === 'ALL') canonical.set('equipe', 'toutes');
    redirect(`/calendrier?${canonical.toString()}`);
  }

  const scope: CalendarScope = myTeams
    ? { kind: 'mine' }
    : team ? { kind: 'team', team }
      : calendarAccess === 'ALL' ? { kind: 'all' } : { kind: 'self' };
  const scopeTeamIds = myTeams || calendarAccess === 'ALL'
    ? teams.map((candidate) => candidate.id)
    : teamId ? [teamId] : [];

  const [
    canManageTeamEvents,
    canManageAllTeamEvents,
    recordableMembers,
    initialHeatmapMode,
    initialHeatmapDensity,
  ] = await Promise.all([
    checkPermission(user.id, 'calendar.event.manage.team'),
    checkPermission(user.id, 'calendar.event.manage.all'),
    canRecordTeamAbsence ? listRecordableAbsenceMembers(user) : [],
    getPref('cal:annee:mode'),
    getPref('cal:annee:densite'),
  ]);
  const canManageAnyTeamEvent = canManageTeamEvents || canManageAllTeamEvents;
  const manageableTeamRows = canManageAnyTeamEvent
    ? await db.team.findMany({
        where: {
          organizationId: user.organizationId,
          active: true,
          ...(!canManageAllTeamEvents
            ? {
                OR: [
                  { managerId: user.id },
                  { ruleEditors: { some: { userId: user.id, role: { in: ['OWNER', 'DEPUTY'] } } } },
                ],
              }
            : {}),
        },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, color: true },
      })
    : [];

  const teamEventConfiguration = await listTeamEventConfiguration(user);
  const [data, sensitivePeriods, managedTeamEventRows] = await Promise.all([
    loadCalendarData({
      user,
      today,
      window,
      scope,
      teams,
      searchQuery,
      pendingPeopleOnly,
      canViewPrivateAbsenceTypes,
      canSeeContract,
      recordable: new Set(recordableMembers.map((member) => member.id)),
      teamEventConfiguration: {
        types: teamEventConfiguration.types.map((eventType) => ({
          id: eventType.id,
          label: eventType.label,
          emoji: eventType.emoji,
          color: eventType.color,
        })),
        reminderOptions: teamEventConfiguration.reminderOptions,
      },
      extraEventTeams: manageableTeamRows,
    }),
    db.sensitivePeriod.findMany({
      where: {
        organizationId: user.organizationId,
        active: true,
        startDate: { lte: window.end },
        endDate: { gte: window.start },
        ...(calendarAccess === 'ALL' && !team && !myTeams
          ? {}
          : {
              OR: [
                { teams: { none: {} } },
                { teams: { some: { teamId: { in: scopeTeamIds } } } },
              ],
            }),
      },
    }),
    canManageAnyTeamEvent
      ? listManagedTeamEvents(user, { start: window.start, end: window.end })
      : [],
  ]);

  const eventFeatures = await getFeatureStates(user.organizationId, manageableTeamRows.map((candidate) => candidate.id));
  const enabledEventTeams = manageableTeamRows.filter((candidate) => eventFeatures.teams[candidate.id]?.enabled.team_events);
  const managedTeamEventById = new Map<string, TeamEventManagerEvent>();
  for (const { event } of managedTeamEventRows) {
    if (managedTeamEventById.has(event.id)) continue;
    if (!eventFeatures.teams[event.teamId]?.enabled.team_events) continue;
    managedTeamEventById.set(event.id, {
      id: event.id,
      teamId: event.teamId,
      eventTypeId: event.eventTypeId,
      reminderOptionId: event.reminderOptionId,
      title: event.title,
      description: event.description,
      startDate: event.startDate,
      endDate: event.endDate,
      startPart: event.startPart,
      endPart: event.endPart,
      recurrence: event.recurrence,
      recurrenceInterval: event.recurrenceInterval,
      recurrenceUntil: event.recurrenceUntil,
    });
  }

  const normalizedTeamParam = myTeams ? CALENDAR_MY_TEAMS : teamId ?? (calendarAccess === 'ALL' ? 'toutes' : null);
  const hrefBase = {
    team: normalizedTeamParam,
    search: searchQuery || null,
    pendingOnly: pendingPeopleOnly,
    selection: requestedSelection,
    choice,
  } as const;
  const navigation = calendarNavigationHrefs(window, hrefBase);
  const closeDetailHref = calendarHref({
    month: window.month,
    anchor: window.anchorDay,
    day: null,
    team: hrefBase.team,
    search: hrefBase.search,
    pendingOnly: hrefBase.pendingOnly,
    selection: false,
    choice,
  });
  const listHref = calendarHref({
    month: window.month,
    anchor: window.anchorDay,
    day: window.selectedDay,
    team: hrefBase.team,
    search: hrefBase.search,
    pendingOnly: hrefBase.pendingOnly,
    selection: false,
    choice: { display: 'liste', period: choice.period },
  });
  const selectionSupported = supportsHalfDaySelection(choice);
  const quickRecordDate = window.selectedDay ?? (today >= window.start && today <= window.end ? today : window.start);
  const recordHref = (memberId: string) => `/equipe/absences?${new URLSearchParams({
    personne: memberId,
    debut: quickRecordDate,
    fin: quickRecordDate,
  })}`;
  const calendarSeason = resolveAmbience(window.selectedDay ?? today);
  const planningRange = teamPlanningRange({
    start: window.start,
    end: window.end,
    today,
    selectedDay: window.selectedDay,
  });
  const navLabels = calendarPeriodNavLabels(choice.period);
  const viewProps = {
    data,
    choice,
    dayHref: navigation.day,
    weekHref: navigation.week,
    recordHref,
    listHref,
  };
  const scopeLabel = myTeams
    ? 'Mes équipes'
    : team?.name ?? (calendarAccess === 'ALL' ? 'Toutes les équipes' : 'Mon calendrier');

  return (
    <CalendarSelectionProvider initialEnabled={selectionSupported && requestedSelection}>
      <div
        id="calendrier-surface"
        className="min-w-0 space-y-5"
        data-ambience={featureAccess.organization.seasonal_ambience ? calendarSeason.id : 'none'}
        data-calendar-date={window.selectedDay ?? window.month}
      >
        <PageHeader
          title="Calendrier"
          subtitle="Présences, moments d’équipe, jours fériés et vacances scolaires au même endroit."
          actions={
            <div className="grid w-full grid-cols-2 items-start gap-2 sm:flex sm:w-auto sm:justify-end">
              <TeamEventManager
                teams={enabledEventTeams}
                eventTypes={teamEventConfiguration.types.map((eventType) => ({
                  id: eventType.id,
                  label: eventType.label,
                  emoji: eventType.emoji,
                  color: eventType.color,
                  active: eventType.active,
                }))}
                reminderOptions={teamEventConfiguration.reminderOptions.map((option) => ({
                  id: option.id,
                  label: option.label,
                  daysBefore: option.daysBefore,
                  active: option.active,
                }))}
                events={[...managedTeamEventById.values()]}
                defaultDate={window.selectedDay ?? today}
                preferredTeamId={teamId}
              />
              {featureAccess.available.team_planning && (
                <Link
                  href={`/planning-equipe?${new URLSearchParams({
                    ...(teamId ? { equipe: teamId } : {}),
                    debut: planningRange.start,
                    fin: planningRange.end,
                  })}`}
                  className="inline-flex min-h-10 items-center justify-center rounded-control border border-line bg-raised px-3 text-sm font-medium"
                >
                  Horaires & postes
                </Link>
              )}
              {featureAccess.organization.exports && <AddToDeviceCalendar url="/api/v1/exports/calendrier" />}
              {featureAccess.organization.exports && (
                <a
                  href="/api/v1/exports/calendrier"
                  download
                  className="press inline-flex h-9 items-center justify-center gap-2 rounded-control border border-line bg-raised px-3.5 text-sm font-medium text-muted hover:text-fg"
                >
                  <CalendarArrowDown className="h-4 w-4" aria-hidden />
                  <span className="sm:hidden">ICS</span>
                  <span className="hidden sm:inline">Exporter (ICS)</span>
                </a>
              )}
              {featureAccess.organization.exports && (
                <CalendarVisualExportButton
                  start={window.start}
                  end={window.end}
                  teamId={teamId}
                  scopeLabel={scopeLabel}
                  filters={{ search: searchQuery, pendingOnly: pendingPeopleOnly, team: normalizedTeamParam ?? 'toutes' }}
                />
              )}
              <PrintPageButton label="Imprimer" />
            </div>
          }
        />

        <Card padded={false} className="overflow-hidden">
          <div className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
            <div className="flex min-w-0 flex-col gap-2 lg:flex-row lg:items-center">
              <CalendarPeriodNav
                previousHref={navigation.previous}
                nextHref={navigation.next}
                todayHref={navigation.today}
                label={calendarPeriodLabel(window)}
                previousLabel={navLabels.previous}
                nextLabel={navLabels.next}
              />
              <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex lg:ml-auto">
                <CalendarDisplayPicker value={choice} />
                {selectionSupported && <CalendarSelectionToolbar />}
              </div>
            </div>
            <div className="flex min-w-0 border-t border-line pt-3">
              <CalendarTeamPicker
                teams={teams}
                activeTeamId={teamId}
                allowAll={calendarAccess === 'ALL'}
                allowMyTeams={allowMyTeams}
                myTeamsActive={myTeams}
                month={window.month}
                visibleStart={window.start}
                visibleEnd={window.end}
              />
            </div>
          </div>
        </Card>

        <CalendarPeopleFilter count={data.filteredMembers.length} total={data.members.length} />
        {data.filteredMembers.length === 0 && data.members.length > 0 && (
          <p role="status" className="text-sm text-muted">Aucun collaborateur ne correspond aux filtres.</p>
        )}

        <CalendarPeriodMarkers
          holidays={data.holidayMarkers}
          schoolPeriods={data.schoolPeriods}
          dayHref={navigation.day}
        />

        {sensitivePeriods.length > 0 && (
          <div className="space-y-2">
            {sensitivePeriods.map((period) => (
              <div key={period.id} className="flex items-start gap-2.5 rounded-control bg-solar-soft px-3.5 py-2.5 text-sm text-fg">
                <Megaphone className="mt-0.5 h-4 w-4 shrink-0 text-solar" aria-hidden />
                <p>
                  <span className="font-medium">{period.title}</span>
                  <span className="text-muted"> — du {period.startDate.slice(8, 10)}/{period.startDate.slice(5, 7)} au {period.endDate.slice(8, 10)}/{period.endDate.slice(5, 7)}</span>
                </p>
              </div>
            ))}
          </div>
        )}

        {window.selectedDay && (
          <CalendarDayDetail
            data={data}
            date={window.selectedDay}
            closeHref={closeDetailHref}
            recordHref={recordHref}
          />
        )}

        {data.members.length === 0 && data.teamEvents.length === 0 ? (
          <Card>
            <EmptyState
              title="Aucun membre dans cette équipe"
              description="Choisissez une autre équipe pour afficher son calendrier."
            />
          </Card>
        ) : choice.display === 'planning' ? (
          <PlanningView {...viewProps} />
        ) : choice.display === 'compact' ? (
          <CompactView {...viewProps} />
        ) : choice.display === 'calendrier' ? (
          <CalendarGridView {...viewProps} />
        ) : choice.display === 'liste' ? (
          <CalendarListView {...viewProps} />
        ) : (
          <CalendarHeatmapView
            data={data}
            initialMode={initialHeatmapMode === 'membres' ? 'membres' : 'equipe'}
            initialDensity={initialHeatmapDensity === 'compacte' ? 'compacte' : 'confort'}
            dayHrefBase={closeDetailHref}
          />
        )}

        <p className="text-xs text-faint">
          NV = demande en attente de pré-validation, y compris renvoyée pour modification. Une absence
          confirmée prime sur une demande en attente. Les absences non publiques s’affichent simplement
          « Absent » ; les anniversaires n’affichent jamais l’année de naissance ni l’âge.
        </p>
      </div>
    </CalendarSelectionProvider>
  );
}
