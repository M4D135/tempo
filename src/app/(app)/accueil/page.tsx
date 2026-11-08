import { BalancePeriodNote } from '@/components/balance-period-note';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import { getMyOperations } from '@/server/services/operations-overview';
import { MyOperations } from '@/components/operations-overview';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight, CalendarDays, CheckCircle2, LayoutDashboard, PartyPopper, Sun } from 'lucide-react';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { getBalances } from '@/server/services/balances';
import { getPref } from '@/lib/prefs';
import {
  addDays, diffDays, formatDaysFr, formatLongFr, formatRangeFr, todayISO,
} from '@/lib/dates';
import { Avatar, Card, StatusBadge, PageHeader, cn } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import { Sparkles } from '@/components/joy/Sparkles';
import type { Status } from '@/components/ui';
import { getEffectivePermissions } from '@/server/acl/engine';
import { canPilot } from '@/server/acl/pilotage';
import {
  countActionableApprovalRequests,
} from '@/server/services/approval-inbox';
import { countActionableBalanceAdjustments } from '@/server/services/balance-adjustments';
import { getTeamRestPlanning, getUserRestPlanning } from '@/server/services/rest-planning';
import { RestPlanningSelf, RestPlanningTeam } from './rest-planning-team';
import { resolveCalendarTeam } from '@/server/domain/calendar-access';
import { mergeConsecutiveRequests } from '@/server/domain/consecutive';
import { loadCalendarTeamAccess } from '@/server/services/calendar-page-access';
import { listActivityPresence } from '@/server/services/activity-presence';
import { listDashboardDailyMessages } from '@/server/services/daily-messages';
import { getCelebrationSettings } from '@/server/services/celebrations';
import { listActiveTeamIdsForUserPeriod } from '@/server/services/team-scope';
import { resolveEffectiveAmbience } from '@/lib/ambience';
import { frenchHolidays } from '@/server/domain/french-holidays';
import { AmbienceBadge, AmbienceLayer } from '@/components/joy/ambience-layer';
import { ActivityPresenceBoard } from './activity-presence-board';
import { DashboardEditor, type DashboardWidget } from './dashboard-editor';
import { DailyMessageLed } from './daily-message-led';
import { SelfBirthdayCard, TeamBirthdaysAlert } from './birthday-celebration';
import { getPersonalActions } from '@/server/services/personal-actions';
import { PersonalActions } from './personal-actions';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';
import { isSchoolHolidayZone } from '@/server/domain/school-holidays';

export const metadata: Metadata = { title: 'Accueil' };

export default async function HomePage() {
  const user = await requirePageUser();
  const balancePeriod = await organizationLeavePeriod(db, user.organizationId);
  const balanceDate = todayISO(balancePeriod.timezone);
  const today = todayISO(user.timezone);
  const tomorrow = addDays(today, 1);
  const permissions = await getEffectivePermissions(user.id);
  const featureAccess = await getActorFeatureAccess(user);
  const canCreateLeave = featureAccess.personal.leave_requests && permissions.has('request.create.self');
  const canViewProjection = permissions.has('projection.view.team');
  const canViewTeamBalances = permissions.has('balance.view.team');
  const canViewTeamCalendar = permissions.has('calendar.view.team');
  const canViewOrganizationCalendar = permissions.has('calendar.view.all');
  const canViewOrganizationRequests = permissions.has('request.view.all');
  const canViewSelfProjection = permissions.has('projection.view.self');
  const canViewSelfBalance = permissions.has('balance.view.self');
  const canViewSelfRequests = permissions.has('request.view.self');
  const canManageDailyMessages = permissions.has('daily-message.manage.all')
    || permissions.has('daily-message.manage.team');
  const canApproveAny = permissions.has('request.approve.any');
  // Un chef/manager dispose d'un centre de contrôle dédié : l'accueil reste
  // personnel, les blocs d'équipe migrent vers /pilotage.
  const isPilot = canPilot(permissions);
  const canViewTeamPlanning = featureAccess.available.balance_projection && !isPilot && canViewProjection && canViewTeamBalances
    && (canViewTeamCalendar || canViewOrganizationCalendar);
  const pilotPending = isPilot
    ? (await countActionableApprovalRequests(user, canApproveAny))
      + (await countActionableBalanceAdjustments(user))
    : 0;
  const canViewOrganization = canViewOrganizationCalendar && canViewOrganizationRequests;
  const canViewSelfPlanning = featureAccess.personal.balance_projection && canViewSelfProjection && canViewSelfBalance && canViewSelfRequests;
  const calendarPeriod = { start: today, end: tomorrow };
  const calendarTeamAccess = canViewTeamCalendar || canViewOrganizationCalendar
    ? await loadCalendarTeamAccess(user, calendarPeriod)
    : { access: 'NONE' as const, teams: [] };
  const selectedTeamId = calendarTeamAccess.access === 'NONE'
    ? null
    : resolveCalendarTeam({
        access: calendarTeamAccess.access,
        allowedTeamIds: calendarTeamAccess.teams.map((team) => team.id),
        accountTeamId: user.calendarTeamId,
        primaryTeamId: user.primaryTeamId,
      }).teamId;
  const [
    balances,
    nextLeaves,
    pendingRequests,
    pendingTotal,
    activityPresenceGroups,
    restPlanningMembers,
    selfOnlyPlanningMember,
    dailyMessages,
    personalActions,
    myOperations,
  ] = await Promise.all([
    getBalances(user.id, balanceDate, undefined, user.organizationId),
    db.leaveRequest.findMany({
      where: { organizationId: user.organizationId, userId: user.id, status: 'APPROVED', endDate: { gte: today } },
      orderBy: { startDate: 'asc' },
      include: { leaveType: true, backupUser: true },
    }),
    db.leaveRequest.findMany({
      where: { organizationId: user.organizationId, userId: user.id, status: { in: ['PENDING', 'CHANGES_REQUESTED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
      orderBy: { startDate: 'asc' },
      include: { leaveType: true },
      take: 5,
    }),
    db.leaveRequest.count({
      where: { organizationId: user.organizationId, userId: user.id, status: { in: ['PENDING', 'CHANGES_REQUESTED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
    }),
    listActivityPresence(user, today),
    canViewTeamPlanning
      ? getTeamRestPlanning(
          {
            viewerId: user.id,
            organizationId: user.organizationId,
            primaryTeamId: user.primaryTeamId,
            selectedTeamId,
            organizationWide: canViewOrganization,
          },
          today,
        )
      : Promise.resolve([]),
    canViewSelfPlanning
      ? getUserRestPlanning({ userId: user.id, organizationId: user.organizationId }, today)
      : Promise.resolve(null),
    featureAccess.personalTeams.daily_messages ? listDashboardDailyMessages(user, today) : Promise.resolve([]),
    getPersonalActions(user),
    getMyOperations(user),
  ]);

  // Anniversaires du jour : la personne concernée (date privée, pour soi),
  // et les collègues visibles du périmètre d'équipes (opt-in birthdayVisible).
  const selfBirthday = !!user.birthDate && user.birthDate.slice(5) === today.slice(5);
  const myTeamIds = await listActiveTeamIdsForUserPeriod({
    organizationId: user.organizationId,
    userId: user.id,
    period: { start: today, end: today },
  });
  const birthdayPeers = featureAccess.organization.birthdays && myTeamIds.length
    ? await db.user.findMany({
        where: {
          organizationId: user.organizationId,
          status: 'ACTIVE',
          birthdayVisible: true,
          birthDate: { endsWith: `-${today.slice(5)}` },
          id: { not: user.id },
          OR: [
            { primaryTeamId: { in: myTeamIds } },
            {
              memberships: {
                some: {
                  teamId: { in: myTeamIds },
                  startDate: { lte: new Date(`${today}T23:59:59.999Z`) },
                  OR: [{ endDate: null }, { endDate: { gte: new Date(`${today}T00:00:00.000Z`) } }],
                },
              },
            },
          ],
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        select: { firstName: true, lastName: true, displayName: true },
      })
    : [];
  // Moment d'ambiance du jour (férié, vacances scolaires, jour spécial,
  // saison) — purement décoratif.
  const holidayName = frenchHolidays(Number(today.slice(0, 4)), 'metropole')
    .find((holiday) => holiday.date === today)?.name ?? null;
  // Divers F §13 : même filtre que le layout (fonctionnalité et zone choisie),
  // sinon l'accueil annonçait des vacances d'une zone désactivée.
  const schoolZone = featureAccess.organization.school_holidays
    ? (await db.organization.findUnique({ where: { id: user.organizationId }, select: { schoolHolidaysZone: true } }))?.schoolHolidaysZone
    : null;
  const schoolPeriod = isSchoolHolidayZone(schoolZone)
    ? await db.schoolHolidayPeriod.findFirst({
        where: {
          organizationId: user.organizationId,
          zone: schoolZone,
          startDate: { lte: today },
          endDate: { gte: today },
        },
        select: { name: true },
      })
    : null;
  const celebrations = await getCelebrationSettings(user.organizationId);
  const moment = resolveEffectiveAmbience(
    today,
    {
      holidayName,
      schoolHolidayName: schoolPeriod?.name ?? null,
    },
    celebrations.ambience,
  );
  const [accueilOrder, accueilHidden] = await Promise.all([
    getPref('accueil:ordre'),
    getPref('accueil:masques'),
  ]);

  const firstName = user.firstName;
  // Bloc de congés consécutifs : les demandes approuvées qui se suivent
  // (écart ≤ 4 jours, week-end inclus) s'affichent en une seule plage avec
  // la durée totale — « du 17 au 21 août · 5 jours » plutôt que « 1 jour ».
  const nextLeave = nextLeaves[0] ?? null;
  // Bloc de congés consécutifs : les demandes approuvées qui se suivent
  // (écart ≤ 4 jours, week-end inclus) s'affichent en une seule plage avec
  // la durée totale — « du 17 au 21 août · 5 jours » plutôt que « 1 jour ».
  const nextLeaveBlock = nextLeaves.length > 0
    ? mergeConsecutiveRequests(nextLeaves.map((request) => ({
        id: request.id,
        startDate: request.startDate,
        endDate: request.endDate,
        chargedQuantity: Number(request.chargedQuantity),
      })))?.[0]
    : undefined;
  const daysUntil = nextLeave ? diffDays(today, nextLeave.startDate) : null;
  const selfPlanningMember = canViewSelfPlanning
    ? (restPlanningMembers.find((member) => member.id === user.id) ?? selfOnlyPlanningMember)
    : null;
  const teamRestPlanningMembers = restPlanningMembers.filter((member) => member.id !== user.id);
  const awayTodayIds = new Set<string>();
  for (const group of activityPresenceGroups) {
    for (const member of group.members) {
      if (member.morning === 'away' || member.afternoon === 'away') {
        awayTodayIds.add(member.id);
      }
    }
  }
  const awayToday = awayTodayIds.size;

  // Widgets PERSO — ordre et visibilité réglables par l'utilisateur.
  const personalWidgets: DashboardWidget[] = [
    {
      id: 'soldes',
      label: 'Mes soldes',
      emoji: '💰',
      node: (
        <section aria-label="Mes soldes" className="space-y-4">
          <div className="flex items-center justify-between px-0.5">
            <h2 className="text-sm font-semibold">Mes soldes</h2>
            <Link href="/mes-conges" className="text-xs text-primary-ink font-medium hover:underline">Voir mes congés</Link>
          </div>
          <BalancePeriodNote date={balanceDate} config={balancePeriod.config} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 xl:grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
            {balances.filter((b) => b.leaveType.requiresBalance).map(({ leaveType, summary }, index) => (
              <Card key={leaveType.id} className={cn('p-4 lg:p-5', index === 0 && 'col-span-2 sm:col-span-1')}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[0.68rem] font-semibold uppercase tracking-wide text-muted truncate">{leaveType.label}</p>
                    <p className="mt-1.5 text-2xl 2xl:text-3xl font-semibold tabular tracking-tight">
                      {summary.available.toLocaleString('fr-FR')}
                      <span className="text-sm font-normal text-muted"> j</span>
                    </p>
                  </div>
                  <span
                    className="h-8 w-8 rounded-control inline-flex items-center justify-center text-[0.65rem] font-bold shrink-0"
                    style={{ backgroundColor: `color-mix(in srgb, ${leaveType.color} 15%, transparent)`, color: leaveType.color }}
                    aria-hidden
                  >
                    {leaveType.code.slice(0, 2)}
                  </span>
                </div>
                <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[0.68rem] text-muted">
                  <div><dt className="inline">Réservés </dt><dd className="inline tabular font-semibold text-fg">{summary.reserved.toLocaleString('fr-FR')}</dd></div>
                  <div><dt className="inline">Pris </dt><dd className="inline tabular font-semibold text-fg">{summary.consumed.toLocaleString('fr-FR')}</dd></div>
                </dl>
                {(() => {
                  const total = summary.consumed + summary.reserved + summary.available;
                  if (total <= 0) return null;
                  return (
                    <div className="mt-3.5 h-1.5 w-full rounded-full bg-sunken overflow-hidden flex" aria-hidden>
                      <div style={{ width: `${(summary.consumed / total) * 100}%`, backgroundColor: leaveType.color }} />
                      <div style={{ width: `${(summary.reserved / total) * 100}%`, backgroundColor: `color-mix(in srgb, ${leaveType.color} 45%, transparent)` }} />
                    </div>
                  );
                })()}
              </Card>
            ))}
            {balances.filter((b) => b.leaveType.requiresBalance).length === 0 && (
              <Card className="col-span-2 p-5 sm:col-span-3">
                <p className="text-sm font-medium">Aucun solde configuré</p>
                <p className="text-xs text-muted mt-1">Les comptes apparaîtront ici dès leur allocation.</p>
              </Card>
            )}
          </div>
        </section>
      ),
    },
    {
      id: 'prochaine-absence',
      label: 'Prochaine absence',
      emoji: '🌴',
      node: (
        <Card className="p-5 lg:p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold">Prochaine absence</h2>
            {nextLeave && <Link href={`/demandes/${nextLeave.id}`} className="text-xs text-primary-ink font-medium hover:underline">Détail</Link>}
          </div>
          {nextLeave ? (
            <div className="space-y-2.5">
              <div className="flex items-center gap-3">
                <span
                  className="h-10 w-10 rounded-control inline-flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${nextLeave.leaveType.color} 18%, transparent)`,
                    color: nextLeave.leaveType.color,
                  }}
                  aria-hidden
                >
                  <PartyPopper className="h-5 w-5" />
                </span>
                <div>
                  <p className="font-medium first-letter:uppercase">
                    {nextLeaveBlock
                      ? formatRangeFr(nextLeaveBlock.startDate, nextLeaveBlock.endDate)
                      : formatRangeFr(nextLeave.startDate, nextLeave.endDate)}
                  </p>
                  <p className="text-sm text-muted">
                    {nextLeave.leaveType.label} · {formatDaysFr(nextLeaveBlock?.chargedQuantity ?? Number(nextLeave.chargedQuantity))}
                    {nextLeaveBlock && nextLeaveBlock.requestIds.length > 1 && (
                      <span className="text-faint"> · {nextLeaveBlock.requestIds.length} demandes regroupées</span>
                    )}
                  </p>
                </div>
              </div>
              {daysUntil !== null && daysUntil >= 0 && (
                <p className="text-sm text-muted">
                  {daysUntil === 0
                    ? <Sparkles>C’est aujourd’hui — profitez-en bien ! 🎉</Sparkles>
                    : daysUntil === 1
                      ? <Sparkles>C’est demain.</Sparkles>
                      : daysUntil <= 7
                        ? <Sparkles>Dans {daysUntil} jours.</Sparkles>
                        : `Dans ${daysUntil} jours.`}
                </p>
              )}
              {nextLeave.backupUser && (
                <p className="text-sm text-muted flex items-center gap-2">
                  <Avatar {...avatarPropsFor(nextLeave.backupUser)} size="xs" />
                  Relais : {nextLeave.backupUser.displayName ?? nextLeave.backupUser.firstName}
                </p>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-3 rounded-control bg-sunken/45 p-3.5">
              <span className="h-10 w-10 rounded-full bg-solar-soft inline-flex items-center justify-center shrink-0">
                <Sun className="h-5 w-5 text-solar" aria-hidden />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium">Rien de planifié</p>
                {canCreateLeave && <Link href="/poser" className="text-xs text-primary-ink font-medium hover:underline">Ajouter une absence</Link>}
              </div>
            </div>
          )}
        </Card>
      ),
    },
    {
      id: 'demandes',
      label: 'Demandes en cours',
      emoji: '⏳',
      node: (
        <Card className="p-5 lg:p-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold">Demandes en cours</h2>
            <Link href="/mes-conges" className="text-xs text-primary-ink font-medium hover:underline">
              Tout voir{pendingTotal > pendingRequests.length ? ` (${pendingTotal})` : ''}
            </Link>
          </div>
          {pendingRequests.length > 0 ? (
            <ul className="divide-y divide-line">
              {pendingRequests.map((r) => (
                <li key={r.id}>
                  <Link href={`/demandes/${r.id}`} className="flex items-center gap-3 py-2.5 group">
                    <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: r.leaveType.color }} aria-hidden />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium leading-snug group-hover:text-primary-ink first-letter:uppercase">
                        {formatRangeFr(r.startDate, r.endDate)}
                      </p>
                      <p className="text-xs text-muted">{r.leaveType.label} · {formatDaysFr(Number(r.chargedQuantity))}</p>
                    </div>
                    <StatusBadge status={r.status as Status} context="leave" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex items-center gap-3 rounded-control bg-success-soft/50 p-3.5 mt-4">
              <CheckCircle2 className="h-5 w-5 text-success shrink-0" aria-hidden />
              <p className="text-sm text-muted">Aucune demande en attente.</p>
            </div>
          )}
        </Card>
      ),
    },
    {
      id: 'mes-pauses',
      label: 'Mes pauses',
      emoji: '☕',
      node: <RestPlanningSelf member={selfPlanningMember} />,
    },
  ].filter((widget) => {
    if (widget.id === 'mes-pauses') return featureAccess.personal.balance_projection;
    if (widget.id === 'soldes') return featureAccess.personal.leave_requests || featureAccess.personal.balance_adjustments || featureAccess.personal.balance_projection;
    if (widget.id === 'prochaine-absence') return featureAccess.personal.leave_requests || nextLeaves.length > 0;
    if (widget.id === 'demandes') return featureAccess.personal.leave_requests || pendingTotal > 0;
    return true;
  });

  if (!isPilot) {
    personalWidgets.push(
      {
        id: 'presence-equipe',
        label: 'L’équipe aujourd’hui',
        emoji: '👥',
        node: <ActivityPresenceBoard groups={activityPresenceGroups} date={today} />,
      },
      {
        id: 'equilibre-equipe',
        label: 'Équilibre des pauses',
        emoji: '⚖️',
        node: <RestPlanningTeam members={teamRestPlanningMembers} />,
      },
    );
  }

  // Widget MANAGEMENT — zone visuellement séparée, propre aux chefs/managers.
  const managerWidget: DashboardWidget | null = isPilot
    ? {
        id: 'pont-pilotage',
        label: 'Passerelle Pilotage',
        emoji: '🧭',
        node: (
          <Card className="overflow-hidden">
            <div className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between lg:px-6">
              <div className="flex items-start gap-3.5">
                <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-card border border-line bg-raised text-primary-ink">
                  <LayoutDashboard className="h-5 w-5" aria-hidden />
                </span>
                <div>
                  <h2 className="text-sm font-semibold">Votre centre de contrôle</h2>
                  <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                    Pré-validations, présences à 14 jours, couverture par équipe, absences à venir
                    et raccourcis d’administration — dans une vue dédiée à votre rôle de manager.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="rounded-full bg-warning-soft px-3 py-1.5 text-xs font-semibold text-warning">
                  {pilotPending} à pré-valider
                </span>
                <span className="rounded-full bg-sunken px-3 py-1.5 text-xs font-semibold text-muted">
                  {awayToday} absent{awayToday > 1 ? 's' : ''} aujourd’hui
                </span>
                <Link
                  href="/pilotage"
                  className="press tempo-primary inline-flex h-10 items-center gap-2 rounded-control bg-primary px-4 text-sm font-medium text-primary-fg shadow-card"
                >
                  Ouvrir le pilotage
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </Link>
              </div>
            </div>
          </Card>
        ),
      }
    : null;

  return (
    <div className="relative isolate mx-auto max-w-[96rem] space-y-6 fade-up">
      <PageHeader
        title={`Bonjour, ${firstName} 👋`}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span>{formatLongFr(today)}</span>
            {featureAccess.organization.seasonal_ambience && celebrations.seasonsEnabled && moment && (
              <AmbienceBadge moment={moment} />
            )}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/calendrier"
              className="press inline-flex h-11 px-3 md:px-4 rounded-control border border-line bg-raised font-medium text-sm items-center justify-center gap-2 hover:border-primary/40"
            >
              <CalendarDays className="h-4 w-4 text-primary-ink" aria-hidden />
              Calendrier
            </Link>
            {canCreateLeave && <Link
              href="/poser"
              className="press tempo-primary inline-flex h-11 px-3 md:px-5 rounded-control bg-primary text-primary-fg font-medium text-sm items-center justify-center gap-2 shadow-card"
            >
              Poser un congé
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>}
          </div>
        }
      />

      <PersonalActions data={personalActions} />
      <MyOperations data={myOperations} features={featureAccess.personalTeams} />

      {featureAccess.organization.seasonal_ambience && celebrations.seasonsEnabled && moment && (
        <AmbienceLayer moment={moment} density={celebrations.seasonDensity} />
      )}

      {featureAccess.organization.birthdays && selfBirthday && celebrations.birthdaySelfCard && (
        <SelfBirthdayCard firstName={firstName} settings={celebrations} />
      )}

      {featureAccess.organization.birthdays && celebrations.birthdayTeamAlert && (
        <TeamBirthdaysAlert
          names={birthdayPeers.map((peer) => peer.displayName ?? peer.firstName)}
          settings={celebrations}
        />
      )}

      {featureAccess.personalTeams.daily_messages && <DailyMessageLed
        items={dailyMessages}
        canManage={canManageDailyMessages}
        initialTeamId={user.primaryTeamId}
      />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Mon tableau de bord</h2>
      </div>

      <div className="space-y-5">
        <DashboardEditor
          personal={personalWidgets}
          manager={managerWidget}
          initialOrder={accueilOrder}
          initialHidden={accueilHidden}
        />
      </div>
    </div>
  );
}
