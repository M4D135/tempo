import { redirect } from 'next/navigation';
import { db } from '@/server/db';
import { getSessionUser } from '@/server/auth';
import { logoutAction } from '@/app/(public)/login/actions';
import { AppShell } from '@/components/app-shell';
import { getPref } from '@/lib/prefs';
import { todayISO } from '@/lib/dates';
import { resolveEffectiveAmbience } from '@/lib/ambience';
import { isSchoolHolidayZone } from '@/server/domain/school-holidays';
import { getCelebrationSettings } from '@/server/services/celebrations';
import { frenchHolidays } from '@/server/domain/french-holidays';
import { getEffectivePermissions } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';
import { countActionableApprovalRequests } from '@/server/services/approval-inbox';
import { countActionableBalanceAdjustments } from '@/server/services/balance-adjustments';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { canPilot } from '@/server/acl/pilotage';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';
import { personalWebClockTeam } from '@/server/services/attendance';
import { legalTextLinks, readLegalTexts } from '@/server/domain/legal-texts';

export default async function AuthenticatedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await getSessionUser();
  if (!user) redirect('/login');
  // Constat S2 : page dédiée au mot de passe provisoire, sans données métier.
  if (user.mustChangePassword) redirect('/mot-de-passe-provisoire');
  const permissions = await getEffectivePermissions(user.id);
  const featureAccess = await getActorFeatureAccess(user);
  const canApproveAny = permissions.has('request.approve.any');
  const canRecordTeam = permissions.has('request.record.team');

  const [
    pendingLeaveApprovals,
    pendingBalanceAdjustments,
    unreadNotifications,
    organization,
    recordableTeamScope,
    webClock,
  ] = await Promise.all([
    countActionableApprovalRequests(user, canApproveAny),
    countActionableBalanceAdjustments(user),
    db.notification.count({ where: { userId: user.id, readAt: null } }),
    db.organization.findUnique({
      where: { id: user.organizationId },
      select: { messagingEnabled: true, schoolHolidaysZone: true, slug: true, settings: true },
    }),
    canRecordTeam
      ? Promise.all([
          db.user.count({
            where: {
              organizationId: user.organizationId,
              status: 'ACTIVE',
              managerId: user.id,
              id: { not: user.id },
            },
          }),
          db.team.count({
            where: {
              organizationId: user.organizationId,
              active: true,
              OR: [
                { managerId: user.id },
                { ruleEditors: { some: { userId: user.id } } },
              ],
            },
          }),
        ]).then(([directReports, responsibleTeams]) => directReports + responsibleTeams)
      : Promise.resolve(0),
    // Lot 18 : badgeuse dans la barre mobile si l'équipe a le pointage web.
    featureAccess.available.attendance ? personalWebClockTeam(user) : Promise.resolve(null),
  ]);
  const pendingApprovals = pendingLeaveApprovals + pendingBalanceAdjustments;
  // Constat R3 : textes publics de l'organisation liés en pied de chaque page.
  const legalLinks = organization ? legalTextLinks(organization.slug, readLegalTexts(organization.settings)) : [];
  const messagingEnabled = featureAccess.organization.messaging;
  const unreadMessages = messagingEnabled
    ? await db.message.count({
        where: {
          organizationId: user.organizationId,
          recipientId: user.id,
          readAt: null,
        },
      })
    : 0;
  const sidebarPref = await getPref('sidebar');
  const navOrderPref = await getPref('nav:ordre');
  const navHiddenPref = await getPref('nav:masques');
  const navShortcutsPref = await getPref('nav:liens');

  // Ambiance du jour : férié du calendrier officiel + vacances scolaires
  // éventuelles — purement décoratif.
  const today = todayISO(user.timezone);
  const holidayName = frenchHolidays(Number(today.slice(0, 4)), 'metropole')
    .find((holiday) => holiday.date === today)?.name ?? null;
  const activeSchoolZone = featureAccess.organization.school_holidays ? organization?.schoolHolidaysZone : null;
  const schoolPeriod = isSchoolHolidayZone(activeSchoolZone)
    ? await db.schoolHolidayPeriod.findFirst({
        where: {
          organizationId: user.organizationId,
          zone: activeSchoolZone,
          startDate: { lte: today },
          endDate: { gte: today },
        },
        select: { name: true },
      })
    : null;
  const celebrationsSettings = await getCelebrationSettings(user.organizationId);
  const ambience = featureAccess.organization.seasonal_ambience ? resolveEffectiveAmbience(
    today,
    {
      holidayName,
      schoolHolidayName: schoolPeriod?.name ?? null,
    },
    celebrationsSettings.ambience,
  ) : null;

  return (
    <AppShell
      user={{
        id: user.id,
        displayName: user.displayName ?? `${user.firstName} ${user.lastName}`,
        email: user.email,
        avatarEmoji: user.avatarEmoji,
        avatarColor: user.avatarColor,
        avatarImageUrl: user.avatarImage ? `/avatars/${user.id}` : null,
        avatarZoom: user.avatarZoom,
        avatarOffsetX: user.avatarOffsetX,
        avatarOffsetY: user.avatarOffsetY,
      }}
      capabilities={{
        features: { ...featureAccess.available, leave_requests: featureAccess.personal.leave_requests, handovers: featureAccess.personal.handovers },
        canCreate: featureAccess.personal.leave_requests && permissions.has('request.create.self'),
        canPilot: canPilot(permissions),
        canManageTeams: permissions.has('team.assign.self'),
        canManageAttendance: featureAccess.managedTeams.length > 0,
        canWebClock: webClock !== null,
        // L'équipe principale s'ouvre par défaut ; une autre doit être désignée.
        webClockTeamId: webClock && !webClock.primary ? webClock.teamId : null,
        canViewTeamProjection: featureAccess.available.balance_projection && permissions.has('projection.view.team'),
        canValidate:
          permissions.has('request.approve.team')
          || permissions.has('request.approve.any')
          || permissions.has('balance.adjustment.approve.team'),
        canRecordTeam: canRecordTeam && recordableTeamScope > 0 && (featureAccess.managedTeams.length ? featureAccess.managed.leave_requests : featureAccess.organization.leave_requests),
        canAdmin: ADMIN_SURFACE_PERMISSIONS.some((permission) => permissions.has(permission)),
        canAudit: permissions.has('audit.view'),
      }}
      pendingApprovals={pendingApprovals}
      unreadNotifications={unreadNotifications}
      unreadMessages={unreadMessages}
      messagingEnabled={messagingEnabled}
      initialSidebarCollapsed={sidebarPref === 'collapsed'}
      initialNavOrder={navOrderPref}
      initialNavHidden={navHiddenPref}
      initialNavShortcuts={navShortcutsPref}
      ambience={ambience}
      environment={currentRuntimeEnvironment()}
      legalLinks={legalLinks}
      onLogout={logoutAction}
    >
      {children}
    </AppShell>
  );
}
