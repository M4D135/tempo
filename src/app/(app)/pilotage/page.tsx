import { getFeatureStates } from '@/server/services/feature-configuration';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';
import { getManagedOperations } from '@/server/services/operations-overview';
import { ManagedOperations } from '@/components/operations-overview';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  ArrowRight, CalendarDays, CheckSquare, ClipboardPlus, LayoutDashboard,
  RadioTower, UsersRound,
} from 'lucide-react';
import { loadPublishedPresence } from '@/server/services/published-presence';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { addDays, formatLongFr, isoWeekday, todayISO } from '@/lib/dates';
import { Card, EmptyState, PageHeader, Pill, Stat, cn } from '@/components/ui';
import { getEffectivePermissions } from '@/server/acl/engine';
import { canPilot, hasOrganizationWideScope } from '@/server/acl/pilotage';
import { visibleAdminSurfaces } from '@/components/admin-surfaces';
import { managedOrEditorTeamsWhere } from '@/server/services/team-assignment';
import { membershipOverlapsPeriodWhere, storageDateToCivil } from '@/server/services/team-scope';
import { computePilotageWindow } from '@/server/domain/pilotage-presence';
import { getDecisionInbox } from '@/server/services/decision-inbox';
import { DecisionInbox } from '@/components/decision-inbox';
import { computePilotageSkillWindow } from '@/server/domain/pilotage-skills';
import { listDashboardDailyMessages } from '@/server/services/daily-messages';
import { PresenceChart } from './presence-chart';
import { AbsenceGrid, type AbsenceGridDay } from './absence-grid';
import type { GridMember } from './grid-types';
import { TeamCoveragePanel, type CoverageTeamCard } from './team-coverage-panel';
import { UpcomingCoveragePanel } from './upcoming-coverage-panel';
import { SkillCoveragePanel } from './skill-coverage-panel';

export const metadata: Metadata = { title: 'Pilotage' };

const WINDOW_DAYS = 14;
const ACTIVE_STATUSES = ['PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] as const;

const PILOTAGE_TABS = ['decisions', 'presences', 'absences', 'gerer'] as const;
type PilotageTab = (typeof PILOTAGE_TABS)[number];

const TAB_LABELS: Record<PilotageTab, { label: string; emoji: string }> = {
  decisions: { label: 'Décisions', emoji: '⚡' },
  presences: { label: 'Présences', emoji: '📈' },
  absences: { label: 'Absences', emoji: '🏖️' },
  gerer: { label: 'Gérer', emoji: '🎮' },
};

function isPilotageTab(value: string | undefined): value is PilotageTab {
  return !!value && (PILOTAGE_TABS as readonly string[]).includes(value);
}

export default async function PilotagePage({
  searchParams,
}: {
  searchParams: Promise<{ vue?: string | string[] }>;
}) {
  const user = await requirePageUser();
  const permissions = await getEffectivePermissions(user.id);
  const featureAccess = await getActorFeatureAccess(user);
  if (!canPilot(permissions)) redirect('/accueil');

  const params = await searchParams;
  const requested = typeof params.vue === 'string' ? params.vue : undefined;
  // Intelligence d'accueil sans préférence : ouvrir là où il y a à faire.
  // Des décisions en attente priment, sinon les absences du périmètre,
  // sinon la présence — l'onglet explicite d'un utilisateur prime toujours.
  const requestedTab: PilotageTab | null = isPilotageTab(requested) ? requested : null;

  const today = todayISO(user.timezone);
  const windowEnd = addDays(today, WINDOW_DAYS - 1);
  const period = { start: today, end: windowEnd };
  const orgWide = hasOrganizationWideScope(permissions);

  // Périmètre : équipes managées ou co-gérées ; les responsables « any »
  // (administration) voient l'ensemble du tenant.
  const teams = await db.team.findMany({
    where: {
      organizationId: user.organizationId,
      active: true,
      ...(orgWide ? {} : managedOrEditorTeamsWhere(user.id)),
    },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      color: true,
      coverageMode: true,
      coverageThresholdType: true,
      minimumAvailable: true,
      minimumAvailablePercent: true,
    },
  });
  const teamIds = teams.map((team) => team.id);

  // Comptes rapides pour l'onglet d'accueil intelligent (requêtes légères).
  const [decisionInbox, quickUpcomingAbsences] = await Promise.all([
    getDecisionInbox(user, permissions, today),
    teamIds.length
      ? db.leaveRequest.count({
          where: {
            organizationId: user.organizationId,
            status: { in: [...ACTIVE_STATUSES] },
            startDate: { lte: windowEnd },
            endDate: { gte: today },
            user: {
              status: 'ACTIVE',
              OR: [
                { primaryTeamId: { in: teamIds } },
                { memberships: { some: { teamId: { in: teamIds }, ...membershipOverlapsPeriodWhere(period) } } },
              ],
            },
          },
        })
      : Promise.resolve(0),
  ]);
  const tab: PilotageTab = requestedTab
    ?? (decisionInbox.total > 0
        ? 'decisions'
        : quickUpcomingAbsences > 0
          ? 'absences'
          : 'presences');

  const [
    members,
    dailyMessages,
  ] = await Promise.all([
    teamIds.length
      ? db.user.findMany({
          where: {
            organizationId: user.organizationId,
            status: 'ACTIVE',
            OR: [
              { primaryTeamId: { in: teamIds } },
              {
                memberships: {
                  some: {
                    teamId: { in: teamIds },
                    ...membershipOverlapsPeriodWhere(period),
                  },
                },
              },
            ],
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
            primaryTeamId: true,
            skills: {
              where: { skill: { organizationId: user.organizationId, active: true, criticality: 3, mode: { not: 'OFF' }, minimumAvailable: { gt: 0 } } },
              select: { validity: true, skill: { select: { id: true, name: true, criticality: true, active: true, mode: true, minimumAvailable: true } } },
            },
            memberships: {
              where: {
                teamId: { in: teamIds },
                ...membershipOverlapsPeriodWhere(period),
              },
              select: { teamId: true, startDate: true, endDate: true },
            },
            workSchedule: {
              select: {
                days: {
                  select: {
                    weekday: true, working: true, morningWorking: true, afternoonWorking: true,
                  },
                },
              },
            },
            site: {
              select: {
                holidayCalendar: {
                  select: {
                    holidays: {
                      where: { date: { gte: today, lte: windowEnd } },
                      select: { date: true },
                    },
                  },
                },
              },
            },
            leaveRequests: {
              where: {
                status: { in: [...ACTIVE_STATUSES] },
                startDate: { lte: windowEnd },
                endDate: { gte: today },
              },
              select: {
                id: true,
                startDate: true,
                endDate: true,
                startPart: true,
                endPart: true,
                status: true,
                chargedQuantity: true,
                leaveType: {
                  select: { label: true, color: true, privacyLevel: true },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    listDashboardDailyMessages(user, today),
  ]);

  const managedOperations = await getManagedOperations(user);
  const publishedPlanning = await loadPublishedPresence(user.organizationId, teamIds, period);
  const pilotageMembers = members.map((member) => ({
      id: member.id,
      primaryTeamId: member.primaryTeamId,
      memberships: member.memberships.map((membership) => ({
        teamId: membership.teamId,
        startDate: storageDateToCivil(membership.startDate),
        endDate: storageDateToCivil(membership.endDate),
      })),
      schedule: member.workSchedule?.days,
      publishedPlanning,
      requests: member.leaveRequests,
      holidays: new Set(member.site?.holidayCalendar?.holidays.map((holiday) => holiday.date) ?? []),
      skills: member.skills.map((assignment) => ({ ...assignment.skill, validity: assignment.validity })),
    }));
  const presenceWindow = computePilotageWindow({ teams, members: pilotageMembers, start: today, end: windowEnd });
  const pilotageFeatures = await getFeatureStates(user.organizationId, teamIds);
  const skillWindow = computePilotageSkillWindow({ teamIds: teamIds.filter((teamId) => pilotageFeatures.teams[teamId].enabled.skills_watch), members: pilotageMembers, start: today, end: windowEnd });
  const criticalSkillCount = new Set(skillWindow.slots.map((slot) => slot.skillId)).size;
  const windowDayList = presenceWindow.dates;
  const presencePoints = presenceWindow.presenceDays;
  const todayPoint = presencePoints[0] ?? {
    date: today, weekday: isoWeekday(today), scheduled: 0, present: 0, tentative: 0, away: 0,
  };
  const coverageTeams: CoverageTeamCard[] = teams.map((team, index) => ({
    id: team.id,
    name: team.name,
    color: team.color,
    coverageMode: team.coverageMode,
    morning: presenceWindow.teamDays[index].days[0].morning,
    afternoon: presenceWindow.teamDays[index].days[0].afternoon,
  }));

  // Les cases hors rattachement restent visibles mais ne comptent jamais
  // dans les présences ou les seuils, même si le membre rejoint l'équipe demain.
  const scopeTeamIdSet = new Set(teamIds);
  const gridMembers: GridMember[] = members.map((member) => {
    const halves = presenceWindow.memberHalves.get(member.id) ?? [];
    // État du jour : la demi-journée la plus « forte » gagne (absent > en
    // attente > présent). Le nom du collaborateur est colorisé en conséquence.
    const todayHalf = halves[0];
    const todayState: GridMember['todayState'] = todayHalf
      ? (todayHalf.morning === 'away' || todayHalf.afternoon === 'away'
          ? 'away'
          : todayHalf.morning === 'tentative' || todayHalf.afternoon === 'tentative'
            ? 'tentative'
            : todayHalf.morning === 'present' || todayHalf.afternoon === 'present'
              ? 'present'
              : 'not_scheduled')
      : 'not_scheduled';
    return {
      id: member.id,
      name: member.displayName ?? `${member.firstName} ${member.lastName}`.trim(),
      avatarEmoji: member.avatarEmoji,
      avatarColor: member.avatarColor,
      avatarImage: member.avatarImage ? `/avatars/${member.id}` : null,
      avatarZoom: member.avatarZoom,
      avatarOffsetX: member.avatarOffsetX,
      avatarOffsetY: member.avatarOffsetY,
      todayState,
      halves,
    };
  }).sort((left, right) => left.name.localeCompare(right.name, 'fr'));
  const timelineRows = gridMembers; // compat badges : lignes = collaborateurs
  const gridDays: AbsenceGridDay[] = windowDayList.map((date) => ({
    date,
    weekday: isoWeekday(date),
    isToday: date === today,
  }));
  const absenceCalendarHref = `/calendrier?mois=${addDays(today, 3).slice(0, 7)}&affichage=compact&periode=semaine&ancre=${addDays(today, 3)}`;

  const adminShortcuts = visibleAdminSurfaces(permissions);
  const scopedDailyMessages = dailyMessages.filter((item) => scopeTeamIdSet.has(item.teamId));
  const atRiskTeams = coverageTeams.filter((team) => team.morning.below || team.afternoon.below);
  const upcomingRiskTeamIds = new Set(presenceWindow.riskSlots.map((slot) => slot.teamId));
  const upcomingRiskTeams = teams.filter((team) => upcomingRiskTeamIds.has(team.id));
  const pendingValidations = decisionInbox.total;
  const pendingBalanceAdjustments = decisionInbox.counts.balance;
  const canManageTeamsSelf = permissions.has('team.assign.self');
  const unclaimedTeams = await db.team.count({
    where: { organizationId: user.organizationId, active: true, managerId: null },
  });

  if (teamIds.length === 0) {
    return (
      <div className="mx-auto max-w-3xl space-y-6 fade-up">
        <PageHeader title="Pilotage" subtitle={formatLongFr(today)} />
        {pendingValidations > 0 && <DecisionInbox data={decisionInbox} />}
        <Card>
          <EmptyState
            icon={<UsersRound className="h-8 w-8" aria-hidden />}
            title="Aucune équipe dans votre périmètre"
            description={
              canManageTeamsSelf
                ? 'Prenez la responsabilité d’une équipe orpheline pour piloter ses présences, ses validations et son message du jour.'
                : 'Demandez à l’administration de vous confier la responsabilité d’une équipe.'
            }
            action={canManageTeamsSelf ? (
              <Link href="/mes-equipes" className="press tempo-primary inline-flex h-11 items-center gap-2 rounded-control bg-primary px-5 text-sm font-medium text-primary-fg shadow-card">
                {unclaimedTeams > 0
                  ? `Voir les ${unclaimedTeams} équipe${unclaimedTeams > 1 ? 's' : ''} sans responsable`
                  : 'Gérer mes équipes'}
                <ArrowRight className="h-4 w-4" aria-hidden />
              </Link>
            ) : undefined}
          />
        </Card>
      </div>
    );
  }

  const tabBadge: Partial<Record<PilotageTab, number>> = {
    decisions: pendingValidations,
    absences: timelineRows.length,
  };

  return (
    <div className="mx-auto max-w-[96rem] space-y-6 fade-up">
      <PageHeader
        title="Pilotage"
        subtitle={`${orgWide ? 'Toutes les équipes' : `${teams.length} équipe${teams.length > 1 ? 's' : ''} sous votre responsabilité`} · ${formatLongFr(today)}`}
        actions={
          <div className="grid grid-cols-2 md:flex w-full md:w-auto gap-2">
            <Link
              href="/validations"
              className="press inline-flex h-11 px-3 md:px-4 rounded-control border border-line bg-raised font-medium text-sm items-center justify-center gap-2 hover:border-primary/40"
            >
              <CheckSquare className="h-4 w-4 text-primary-ink" aria-hidden />
              Pré-validations
              {pendingValidations > 0 && (
                <span className="min-w-5 h-5 px-1.5 rounded-full bg-coral text-coral-fg text-xs font-semibold inline-flex items-center justify-center">
                  {pendingValidations > 9 ? '9+' : pendingValidations}
                </span>
              )}
            </Link>
            <Link
              href={`/calendrier?mois=${today.slice(0, 7)}&affichage=planning&periode=semaine&ancre=${today}`}
              className="press inline-flex h-11 px-3 md:px-4 rounded-control border border-line bg-raised font-medium text-sm items-center justify-center gap-2 hover:border-primary/40"
            >
              <CalendarDays className="h-4 w-4 text-primary-ink" aria-hidden />
              Calendrier équipe
            </Link>
          </div>
        }
      />

      <ManagedOperations features={featureAccess.managed} data={managedOperations} />

      {/* Tableau de score — toujours visible, compact, tactile. */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <Link href="/pilotage?vue=decisions" className="press">
          <Card className="h-full p-4 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
            <Stat
              icon={<CheckSquare className="h-4 w-4 text-warning" aria-hidden />}
              label="Décisions en attente"
              value={String(pendingValidations)}
              tone={pendingValidations > 0 ? 'warning' : 'default'}
              hint={pendingBalanceAdjustments > 0 ? `dont ${pendingBalanceAdjustments} correction${pendingBalanceAdjustments > 1 ? 's' : ''} de solde` : 'absences, annulations et raccourcissements'}
            />
          </Card>
        </Link>
        <Card className="p-4">
          <Stat
            icon={<UsersRound className="h-4 w-4 text-primary-ink" aria-hidden />}
            label="Absents aujourd’hui"
            value={`${todayPoint.away}/${todayPoint.scheduled}`}
            hint={todayPoint.tentative > 0 ? `${todayPoint.tentative} provisoire${todayPoint.tentative > 1 ? 's' : ''}` : 'sur votre périmètre'}
          />
        </Card>
        <Link href="/pilotage?vue=presences" className="press">
          <Card className="h-full p-4 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
            <Stat
              icon={<LayoutDashboard className="h-4 w-4 text-coral" aria-hidden />}
              label="Couverture à risque"
              value={String(upcomingRiskTeams.length)}
              tone={upcomingRiskTeams.length > 0 ? 'warning' : 'default'}
              hint={upcomingRiskTeams.length > 0 ? `sur ${WINDOW_DAYS} jours · ${upcomingRiskTeams.map((team) => team.name).join(', ')}` : `aucune équipe sous le seuil sur ${WINDOW_DAYS} jours`}
            />
          </Card>
        </Link>
        <Link href="/pilotage?vue=absences" className="press">
          <Card className="h-full p-4 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
            <Stat
              icon={<CalendarDays className="h-4 w-4 text-success" aria-hidden />}
              label="Absences à venir"
              value={String(timelineRows.length)}
              hint={`fenêtre de ${WINDOW_DAYS} jours`}
            />
          </Card>
        </Link>
      </div>

      {criticalSkillCount > 0 && (
        <Link href="/pilotage?vue=presences#competences" className="press flex items-center justify-between gap-3 rounded-control border border-warning/30 bg-warning-soft px-4 py-3 text-sm font-medium text-warning">
          <span>{criticalSkillCount} compétence{criticalSkillCount > 1 ? 's' : ''} à sécuriser sur {WINDOW_DAYS} jours</span>
          <ArrowRight className="h-4 w-4 shrink-0" aria-hidden />
        </Link>
      )}

      {/* Segmented control : Apple par la sobriété, Nintendo par le rebond. */}
      <nav aria-label="Sections du pilotage" className="sticky top-16 z-20 -mx-1 px-1 py-1">
        <div className="inline-flex w-full gap-1 overflow-x-auto rounded-full border border-line bg-raised/85 p-1 shadow-card backdrop-blur-xl sm:w-auto sm:self-start">
          {PILOTAGE_TABS.map((candidate) => {
            const active = candidate === tab;
            const badge = tabBadge[candidate];
            return (
              <Link
                key={candidate}
                href={`/pilotage?vue=${candidate}`}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'press inline-flex h-10 shrink-0 items-center gap-2 rounded-full px-4 text-sm font-medium transition-all duration-200',
                  active
                    ? 'tempo-primary bg-primary text-primary-fg shadow-pop scale-[1.02]'
                    : 'text-muted hover:bg-sunken hover:text-fg',
                )}
              >
                <span aria-hidden>{TAB_LABELS[candidate].emoji}</span>
                {TAB_LABELS[candidate].label}
                {badge ? (
                  <span className={cn(
                    'min-w-5 h-5 px-1.5 rounded-full text-xs font-semibold tabular inline-flex items-center justify-center',
                    active ? 'bg-white/25 text-primary-fg' : 'bg-coral text-coral-fg',
                  )}>
                    {badge > 9 ? '9+' : badge}
                  </span>
                ) : null}
              </Link>
            );
          })}
        </div>
      </nav>

      {/* ── Onglet DÉCISIONS ── */}
      {tab === 'decisions' && (
        <div className="space-y-5 fade-up">
          <DecisionInbox data={decisionInbox} />
          {atRiskTeams.length > 0 && (
            <section aria-label="Couverture à risque" className="space-y-2.5">
              <h2 className="px-0.5 text-sm font-semibold">⚠️ Couverture à risque aujourd’hui</h2>
              <TeamCoveragePanel teams={atRiskTeams} />
            </section>
          )}
        </div>
      )}

      {/* ── Onglet PRÉSENCES ── */}
      {tab === 'presences' && (
        <div className="space-y-5 fade-up">
          <Card className="p-5 lg:p-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="text-sm font-semibold">Présences prévues · {WINDOW_DAYS} jours</h2>
                <p className="text-xs text-muted mt-0.5">
                  Présents, demandes en attente et absents, par jour, sur votre périmètre.
                </p>
              </div>
              <Pill tone="neutral">{members.length} collaborateur{members.length > 1 ? 's' : ''}</Pill>
            </div>
            <PresenceChart days={presencePoints} />
          </Card>
          <section aria-label="Couverture par équipe" className="space-y-3">
            <div className="flex items-center justify-between px-0.5">
              <h2 className="text-sm font-semibold">Couverture d’équipe aujourd’hui</h2>
              {permissions.has('coverage.rule.manage.assigned') && (
                <Link href="/admin/continuite" className="text-xs text-primary-ink font-medium hover:underline">
                  Régler les seuils
                </Link>
              )}
            </div>
            <TeamCoveragePanel teams={coverageTeams} />
          </section>
          <UpcomingCoveragePanel
            teams={teams}
            slots={presenceWindow.riskSlots}
            start={today}
            end={windowEnd}
            canViewCalendar={permissions.has('calendar.view.all') || permissions.has('calendar.view.team')}
          />
          {skillWindow.slots.length > 0 && <SkillCoveragePanel window={skillWindow} teams={teams} start={today} end={windowEnd}
            canViewCalendar={permissions.has('calendar.view.all') || permissions.has('calendar.view.team')} />}
        </div>
      )}

      {/* ── Onglet ABSENCES (priorité : pleine largeur) ── */}
      {tab === 'absences' && (
        <Card className="p-5 lg:p-6 fade-up">
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Absences et présences à venir</h2>
              <p className="text-xs text-muted mt-0.5">
                {WINDOW_DAYS} jours, matin et après-midi — un coup d’œil et on sait qui est là.
              </p>
            </div>
            <p className="text-xs text-muted">
              {todayPoint.away} absent{todayPoint.away > 1 ? 's' : ''} aujourd’hui
              {todayPoint.tentative > 0 ? ` · ${todayPoint.tentative} en attente` : ''}
            </p>
          </div>
          <AbsenceGrid days={gridDays} members={gridMembers} calendarHref={absenceCalendarHref} />
        </Card>
      )}

      {/* ── Onglet GÉRER ── */}
      {tab === 'gerer' && (
        <div className="space-y-5 fade-up">
          <section aria-label="Raccourcis de gestion" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <h2 className="text-sm font-semibold">Gérer l’outil</h2>
              <p className="text-xs text-muted">Raccourcis filtrés par vos droits effectifs.</p>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {canManageTeamsSelf && (
                <Link href="/mes-equipes" className="group press">
                  <Card className="h-full p-3.5 flex items-center gap-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
                    <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                      <UsersRound className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium block">
                        Mes équipes
                        {unclaimedTeams > 0 && (
                          <span className="ml-2 rounded-full bg-coral px-1.5 py-0.5 text-[0.62rem] font-semibold text-coral-fg">
                            {unclaimedTeams} à prendre
                          </span>
                        )}
                      </span>
                      <span className="text-xs text-muted block">Responsabilités et cessions</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
                  </Card>
                </Link>
              )}
              {permissions.has('request.record.team') && (
                <Link href="/equipe/absences" className="group press">
                  <Card className="h-full p-3.5 flex items-center gap-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
                    <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                      <ClipboardPlus className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium block">Absence d’équipe</span>
                      <span className="text-xs text-muted block">Enregistrer pour un collaborateur</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
                  </Card>
                </Link>
              )}
              {scopedDailyMessages.length > 0 && (
                <Link href="/admin/messages-du-jour" className="group press">
                  <Card className="h-full p-3.5 flex items-center gap-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
                    <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                      <RadioTower className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium block">Messages du jour</span>
                      <span className="text-xs text-muted block">
                        {scopedDailyMessages.length} bandeau{scopedDailyMessages.length > 1 ? 'x' : ''} actif{scopedDailyMessages.length > 1 ? 's' : ''}
                      </span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
                  </Card>
                </Link>
              )}
              {adminShortcuts.map((surface) => (
                <Link key={surface.href} href={surface.href} className="group press">
                  <Card className="h-full p-3.5 flex items-center gap-3 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-pop hover:border-primary/30">
                    <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                      {surface.icon}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium block">{surface.label}</span>
                      <span className="text-xs text-muted block">{surface.desc}</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
                  </Card>
                </Link>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
