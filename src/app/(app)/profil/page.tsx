import { getFeatureState } from '@/server/services/feature-configuration';
import type { Metadata } from 'next';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { logoutAction } from '@/app/(public)/login/actions';
import { Avatar, Card, PageHeader, Pill } from '@/components/ui';
import {
  Bell,
  Cake,
  CalendarDays,
  FileDown,
  KeyRound,
  LogOut,
  Palette,
  ShieldCheck,
  UserRound,
  UsersRound, SwatchBook,
} from 'lucide-react';
import { avatarPropsFor } from '@/lib/avatar';
import { PasswordForm } from './password-form';
import { LinkIdentityForm } from './link-identity-form';
import { NotificationPrefs } from './notification-prefs';
import { AvatarPicker } from './avatar-picker';
import { AppearancePicker } from './appearance-picker';
import { getPref } from '@/lib/prefs';
import { Delegations } from './delegations';
import { CalendarPrefs } from './calendar-prefs';
import { CalendarSubscription } from './calendar-subscription';
import { getActiveSubscription } from '@/server/services/calendar-subscription';
import { BirthdayForm } from './birthday-form';
import { addDays, todayISO } from '@/lib/dates';
import { CALENDAR_MY_TEAMS, canUseMyTeams, resolveCalendarTeam } from '@/server/domain/calendar-access';
import { loadCalendarTeamAccess } from '@/server/services/calendar-page-access';
import { getRoleAssignments } from '@/server/acl/engine';
import { LegalTextLinks } from '@/components/legal-text';
import { getLegalTextLinksForOrganization } from '@/server/services/legal-texts';
import { ExportDownload } from '@/components/export-download';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { identityMode, isIdentityHost } from '@/server/identity/config';
import { ENVIRONMENT_SWITCH_ENDPOINTS } from '@/lib/runtime-environment';

export const metadata: Metadata = { title: 'Profil' };

const ROLE_LABELS: Record<string, string> = {
  EMPLOYEE: 'Collaborateur',
  MANAGER: 'Manager',
  ADMIN: 'Administration',
  AUDITOR: 'Auditeur (lecture seule)',
};

export default async function ProfilePage() {
  const [themePref, fontPref, savedCalendarTeam] = await Promise.all([
    getPref('theme'),
    getPref('police'),
    getPref('cal:equipe'),
  ]);
  const user = await requirePageUser();
  // Compte adossé au magasin commun vu depuis DEV : le mot de passe ne se change
  // pas ici (le client n'écrit jamais l'identité), on oriente vers le principal.
  const sharedAccountInDev = user.identitySource === 'shared'
    && Boolean(user.identitySubjectId)
    && currentRuntimeEnvironment() === 'dev'
    && identityMode() === 'shared'
    && !isIdentityHost();
  // Compte local de DEV non encore rattaché : la personne peut elle-même, sur
  // preuve d'authentification auprès de l'autorité, l'adosser à son identité du
  // principal. Aucun administrateur ne manipule son mot de passe pour cela.
  const canLinkInDev = user.identitySource === 'local'
    && !user.identitySubjectId
    && !user.isSuperAdmin
    && currentRuntimeEnvironment() === 'dev'
    && identityMode() === 'shared'
    && !isIdentityHost();
  const features = (await getFeatureState(user.organizationId)).enabled;
  const profileToday = todayISO(user.timezone);
  const monthStart = `${profileToday.slice(0, 7)}-01`;
  const nextMonthStart = monthStart.slice(5, 7) === '12'
    ? `${Number(monthStart.slice(0, 4)) + 1}-01-01`
    : `${monthStart.slice(0, 4)}-${String(Number(monthStart.slice(5, 7)) + 1).padStart(2, '0')}-01`;
  // Décompte de pointage « soi-même » (rapport H §8) : un mois au plus,
  // terminé au plus tard aujourd'hui, comme le décompte d'équipe.
  const previousMonthEnd = addDays(monthStart, -1);
  const statementPeriods = [
    { from: monthStart, to: profileToday, label: 'mois en cours', button: 'Mois en cours (.csv)' },
    { from: `${previousMonthEnd.slice(0, 7)}-01`, to: previousMonthEnd, label: 'mois précédent', button: 'Mois précédent (.csv)' },
  ];
  const [team, manager, schedule, site, colleagues, delegations, calendarTeamAccess, roleAssignments, aclRoleCount, calendarSubscription, legalLinks] = await Promise.all([
    user.primaryTeamId
      ? db.team.findFirst({
          where: { id: user.primaryTeamId, organizationId: user.organizationId },
        })
      : null,
    user.managerId
      ? db.user.findFirst({
          where: { id: user.managerId, organizationId: user.organizationId },
        })
      : null,
    user.workScheduleId
      ? db.workSchedule.findFirst({
          where: { id: user.workScheduleId, organizationId: user.organizationId },
        })
      : null,
    user.siteId
      ? db.site.findFirst({
          where: { id: user.siteId, organizationId: user.organizationId },
        })
      : null,
    db.user.findMany({
      where: { organizationId: user.organizationId, status: 'ACTIVE', id: { not: user.id } },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      select: { id: true, firstName: true, lastName: true, displayName: true },
    }),
    db.delegation.findMany({
      where: {
        delegatorId: user.id,
        delegator: { organizationId: user.organizationId },
        delegate: { organizationId: user.organizationId },
      },
      include: { delegate: { select: { firstName: true, lastName: true, displayName: true } } },
      orderBy: { startsAt: 'desc' },
    }),
    loadCalendarTeamAccess(user, {
      start: monthStart,
      end: addDays(nextMonthStart, -1),
    }),
    getRoleAssignments(user.id),
    db.aclRole.count({ where: { organizationId: user.organizationId } }),
    getActiveSubscription(user),
    getLegalTextLinksForOrganization(user.organizationId),
  ]);

  const name = user.displayName ?? `${user.firstName} ${user.lastName}`;
  const displayedRoles = roleAssignments.length > 0
    ? roleAssignments.map((assignment) => assignment.role.name)
    : aclRoleCount === 0
      ? [ROLE_LABELS[user.role] ?? user.role]
      : ['Aucun profil système'];
  const calendarSubscriptionState = calendarSubscription
    ? {
        createdAt: calendarSubscription.createdAt.toISOString(),
        lastSeenAt: calendarSubscription.lastSeenAt?.toISOString() ?? null,
      }
    : null;
  const calendarTeamSelection = calendarTeamAccess.access === 'NONE'
    ? null
    : resolveCalendarTeam({
        access: calendarTeamAccess.access,
        allowedTeamIds: calendarTeamAccess.teams.map((candidate) => candidate.id),
        accountTeamId: user.calendarTeamId,
        savedTeam: savedCalendarTeam,
        primaryTeamId: user.primaryTeamId,
        allowMyTeams: true,
      });
  const initialCalendarTeamId = calendarTeamSelection?.myTeams
    ? CALENDAR_MY_TEAMS
    : calendarTeamSelection?.teamId ?? null;

  return (
    <div className="mx-auto max-w-7xl space-y-6 fade-up">
      <PageHeader
        title="Profil et préférences"
        subtitle="Personnalisez votre affichage et gardez vos informations à jour."
      />

      <nav
        aria-label="Sections du profil"
        className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1"
      >
        {[
          ['#profil-apparence', 'Apparence'],
          ['#profil-theme', 'Thème et police'],
          ['#profil-calendrier', 'Calendrier'],
          ['#profil-informations', 'Informations'],
          ['#profil-notifications', 'Notifications'],
          ['#profil-donnees', 'Vos données'],
          ['#profil-delegations', 'Délégations'],
          ['#profil-securite', 'Sécurité'],
        ].map(([href, label]) => (
          <a
            key={href}
            href={href}
            className="press inline-flex h-9 shrink-0 items-center rounded-full border border-line bg-raised px-3 text-sm font-medium text-muted hover:border-primary/35 hover:text-fg"
          >
            {label}
          </a>
        ))}
      </nav>

      <div className="grid gap-5 lg:grid-cols-2 lg:items-start lg:gap-6">
        <Card className="p-5 sm:p-6 lg:col-span-2">
          <div className="grid gap-6 lg:grid-cols-[minmax(16rem,.8fr)_minmax(0,2fr)] lg:items-center">
            <div className="flex min-w-0 items-center gap-4">
              <Avatar {...avatarPropsFor(user)} size="lg" />
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold">{name}</h2>
                <p className="truncate text-sm text-muted">{user.email}</p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {displayedRoles.map((role) => (
                    <Pill key={role} tone={role === 'Administration' ? 'info' : 'neutral'}>
                      {role}
                    </Pill>
                  ))}
                </div>
              </div>
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4 border-t border-line pt-5 text-sm lg:grid-cols-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
              <div>
                <dt className="text-xs text-muted">Équipe</dt>
                <dd className="mt-0.5 font-medium">{team?.name ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Responsable hiérarchique</dt>
                <dd className="mt-0.5 font-medium">{manager ? (manager.displayName ?? `${manager.firstName} ${manager.lastName}`) : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Rythme de travail</dt>
                <dd className="mt-0.5 font-medium">{schedule?.name ?? 'Temps plein (par défaut)'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Site</dt>
                <dd className="mt-0.5 font-medium">
                  {site
                    ? <a href="/agences" className="text-primary-ink hover:underline">{site.name}</a>
                    : '—'}
                </dd>
              </div>
            </dl>
          </div>
        </Card>

        <Card id="profil-apparence" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
              <Palette className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Avatar et couleur</h2>
              <p className="text-xs text-muted">Vos repères dans le calendrier et sur l’accueil.</p>
            </div>
          </div>
          <AvatarPicker
            name={name}
            currentEmoji={user.avatarEmoji}
            currentColor={user.avatarColor}
            hasImage={!!user.avatarImage}
            imageUrl={user.avatarImage ? `/avatars/${user.id}` : null}
            currentZoom={user.avatarZoom}
            currentOffsetX={user.avatarOffsetX}
            currentOffsetY={user.avatarOffsetY}
          />
        </Card>

        <Card id="profil-theme" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
              <SwatchBook className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Thème et police</h2>
              <p className="text-xs text-muted">Votre interface, à votre goût — claire ou sombre au même endroit.</p>
            </div>
          </div>
          <AppearancePicker initialTheme={themePref ?? 'tempo'} initialFont={fontPref ?? 'geiste'} />
        </Card>

        <Card id="profil-calendrier" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
              <CalendarDays className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Calendrier</h2>
              <p className="text-xs text-muted">La vue et l’équipe proposées à l’ouverture.</p>
            </div>
          </div>
          {calendarTeamAccess.access === 'NONE' ? (
            <p className="text-sm text-muted">Votre profil ne donne pas accès au calendrier d’équipe.</p>
          ) : (
            <CalendarPrefs
              teams={calendarTeamAccess.teams}
              initialView={user.calendarView}
              initialTeamId={initialCalendarTeamId}
              allowAll={calendarTeamAccess.access === 'ALL'}
              allowMyTeams={canUseMyTeams(calendarTeamAccess.access, calendarTeamAccess.teams.map((candidate) => candidate.id))}
            />
          )}
          <div className="mt-4 border-t border-line pt-4">
            <h3 className="mb-2 text-sm font-semibold">Abonnement calendrier (ICS)</h3>
            {features.calendar_subscriptions ? <CalendarSubscription initial={calendarSubscriptionState} /> : <p className="text-sm text-muted">Les abonnements calendrier sont désactivés par votre organisation. Les liens existants sont suspendus.</p>}
          </div>
        </Card>

        <Card id="profil-informations" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-solar-soft text-solar">
              <Cake className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Informations personnelles</h2>
              <p className="text-xs text-muted">Vous décidez si votre anniversaire est visible.</p>
            </div>
          </div>
          <BirthdayForm
            initialBirthDate={user.birthDate}
            initialBirthdayVisible={user.birthdayVisible}
            today={profileToday}
          />
        </Card>

        <Card id="profil-notifications" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-info-soft text-info">
              <Bell className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Notifications</h2>
              <p className="text-xs text-muted">Gardez uniquement les alertes qui vous servent.</p>
            </div>
          </div>
          <NotificationPrefs
            initial={{
              notifyDecisions: user.notifyDecisions,
              notifyApprovals: user.notifyApprovals,
              notifyReminders: user.notifyReminders,
            }}
          />
        </Card>

        <Card id="profil-donnees" className="scroll-mt-24 space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
              <FileDown className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Vos données</h2>
              <p className="text-xs text-muted">Téléchargez une copie de vos absences, soldes et pointages.</p>
            </div>
          </div>
          <p className="text-sm leading-relaxed text-muted">
            Un fichier JSON contient vos demandes d’absence, motifs privés compris, vos soldes et leurs écritures,
            vos demandes de correction de solde, vos pointages, leurs corrections et vos journées validées. Les autres
            données vous concernant (planning, échanges de service, délégations, abonnements au calendrier, rattachements
            aux équipes, messagerie, notifications…) n’y figurent pas : pour en obtenir une copie, adressez-vous à
            l’administration de votre organisation. Ce fichier contient des informations personnelles : conservez-le en
            lieu sûr.
          </p>
          {/* Le conteneur du téléchargement prend toute la hauteur de son parent
              (grille des exports) : ce bloc lui en donne une à sa mesure, sans
              quoi la suite de la carte déborde sur téléphone. */}
          <div>
            <ExportDownload
              href="/api/v1/me/export"
              label="Télécharger mes données (.json)"
              contentType="application/json"
              className="press inline-flex min-h-10 items-center gap-2 rounded-control border border-line bg-raised px-3.5 py-2 text-sm font-medium hover:text-primary-ink disabled:opacity-50"
            >
              <FileDown className="h-4 w-4 shrink-0" aria-hidden />Télécharger mes données (.json)
            </ExportDownload>
          </div>
          {features.exports && (
            <div className="space-y-2 border-t border-line pt-4">
              <h3 className="text-sm font-semibold">Décompte de votre pointage</h3>
              <p className="text-sm leading-relaxed text-muted">
                Un fichier CSV donne, jour par jour et pour chaque équipe, vos minutes pointées et de pause, le temps
                prévu au planning publié, l’état de la journée et sa validation.
              </p>
              <div className="flex flex-wrap gap-2">
                {statementPeriods.map((period) => (
                  <ExportDownload
                    key={period.from}
                    href={`/api/v1/me/attendance-statement?${new URLSearchParams({ from: period.from, to: period.to })}`}
                    label={`Télécharger mon décompte de pointage du ${period.label} (.csv)`}
                    className="press inline-flex min-h-11 items-center gap-2 rounded-control border border-line bg-raised px-3.5 py-2 text-sm font-medium hover:text-primary-ink disabled:opacity-50"
                  >
                    <FileDown className="h-4 w-4 shrink-0" aria-hidden />{period.button}
                  </ExportDownload>
                ))}
              </div>
            </div>
          )}
          <p className="text-xs text-muted">Chaque téléchargement est inscrit au journal d’audit, sans son contenu.</p>
          {legalLinks.length > 0 && (
            <div className="border-t border-line pt-4">
              <h3 className="mb-1.5 text-sm font-semibold">Textes de votre organisation</h3>
              <LegalTextLinks links={legalLinks} className="gap-x-4 gap-y-1 text-sm" linkClassName="inline-flex min-h-11 items-center font-medium text-primary-ink underline underline-offset-2" />
            </div>
          )}
        </Card>

        <Card id="profil-delegations" className="scroll-mt-24 space-y-4 p-5 sm:p-6 lg:col-span-2">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
              <UsersRound className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Délégations de pré-validation</h2>
              <p className="text-xs text-muted">Confiez vos pré-validations pendant une période définie.</p>
            </div>
          </div>
          <Delegations
            timezone={user.timezone}
            users={colleagues.map((colleague) => ({
              id: colleague.id,
              name: colleague.displayName ?? `${colleague.firstName} ${colleague.lastName}`,
            }))}
            delegations={delegations.map((delegation) => ({
              id: delegation.id,
              name: delegation.delegate.displayName ?? `${delegation.delegate.firstName} ${delegation.delegate.lastName}`,
              startsAt: delegation.startsAt,
              endsAt: delegation.endsAt,
              active: delegation.active,
            }))}
          />
        </Card>

        <Card id="profil-securite" className="scroll-mt-24 space-y-5 p-5 sm:p-6 lg:col-span-2">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-control bg-success-soft text-success">
              <ShieldCheck className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Sécurité et session</h2>
              <p className="text-xs text-muted">Modifiez votre mot de passe ou fermez cette session.</p>
            </div>
          </div>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,.6fr)]">
            <div>
              <div className="mb-4 flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-primary-ink" aria-hidden />
                <h3 className="text-sm font-semibold">Mot de passe</h3>
              </div>
              <PasswordForm />
              {sharedAccountInDev && (
                <div className="mt-4 rounded-control border border-line bg-raised p-3">
                  <p className="text-xs leading-relaxed text-muted">
                    Votre compte est commun aux deux environnements : le mot de passe se change
                    dans l’environnement principal. Celui-ci n’écrit jamais l’identité partagée.
                  </p>
                  <form action={ENVIRONMENT_SWITCH_ENDPOINTS.prod} method="post" className="mt-2">
                    <button
                      type="submit"
                      className="press inline-flex h-9 items-center justify-center rounded-control border border-line px-3 text-xs font-medium text-ink"
                    >
                      Aller dans l’environnement principal
                    </button>
                  </form>
                </div>
              )}
              {canLinkInDev && (
                <div className="mt-4 rounded-control border border-line bg-raised p-3">
                  <h3 className="text-sm font-semibold">Identité de l’environnement principal</h3>
                  <p className="mt-1 mb-3 text-xs leading-relaxed text-muted">
                    Votre compte n’est pas encore rattaché à une identité commune. En vous
                    authentifiant auprès de l’environnement principal, vous l’adossez vous-même à
                    votre compte : aucune saisie de mot de passe par un administrateur.
                  </p>
                  <LinkIdentityForm />
                </div>
              )}
            </div>
            <div className="border-t border-line pt-5 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
              <div className="mb-3 flex items-center gap-2">
                <UserRound className="h-4 w-4 text-muted" aria-hidden />
                <h3 className="text-sm font-semibold">Session actuelle</h3>
              </div>
              <p className="mb-4 text-sm leading-relaxed text-muted">
                Utilisez un appareil de confiance. La déconnexion ferme uniquement cette session.
              </p>
              <form action={logoutAction}>
                <button
                  type="submit"
                  className="press inline-flex h-10 w-full items-center justify-center gap-2 rounded-control bg-danger-soft px-4 text-sm font-medium text-danger sm:w-auto"
                >
                  <LogOut className="h-4 w-4" aria-hidden />
                  Se déconnecter
                </button>
              </form>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
