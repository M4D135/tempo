import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Avatar, Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { computeProjections } from '@/server/services/projection';
import { todayISO } from '@/lib/dates';
import { userInManagerScopeWhere } from '@/server/services/team-scope';
import { avatarPropsFor } from '@/lib/avatar';

export const metadata: Metadata = { title: 'Projection d’équipe' };

export default async function TeamProjectionPage() {
  const user = await requirePageUser();
  if (!(await checkPermission(user.id, 'projection.view.team'))) redirect('/accueil');
  // Une permission de lecture du calendrier ne doit jamais élargir l'accès
  // aux soldes et projections. La vue organisationnelle reste réservée aux
  // profils qui peuvent déjà lire toutes les demandes.
  const canViewOrganization = await checkPermission(user.id, 'request.view.all');
  const today = todayISO(user.timezone);
  const members = await db.user.findMany({
    where: {
      organizationId: user.organizationId,
      status: 'ACTIVE',
      ...(canViewOrganization
        ? {}
        : userInManagerScopeWhere(user.id, { start: today, end: today })),
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
  });
  const projections = await computeProjections(
    user.organizationId,
    members.map((member) => member.id),
  );
  const projectionByUser = new Map(projections.map((projection) => [projection.userId, projection]));
  const rows = members.flatMap((member) => {
    const projection = projectionByUser.get(member.id);
    return projection ? [{ member, projection }] : [];
  }).sort((a, b) => (
    Number(b.projection.lostDays > 0) - Number(a.projection.lostDays > 0)
    || Number(b.projection.isInactive) - Number(a.projection.isInactive)
    || a.member.firstName.localeCompare(b.member.firstName, 'fr')
  ));

  return (
    <div className="space-y-5">
      <PageHeader
        title={canViewOrganization
          ? "Repères de repos de l’organisation"
          : 'Repères de repos de mes équipes'}
        subtitle={canViewOrganization
          ? 'Une vue globale pour anticiper les jours à utiliser et les périodes encore non planifiées.'
          : 'Une aide factuelle sur les équipes dont vous avez la responsabilité.'}
      />

      {rows.length === 0 ? (
        <Card>
          <EmptyState
            title="Aucun collaborateur dans votre périmètre"
            description={canViewOrganization
              ? "Les comptes actifs de l’organisation apparaîtront ici."
              : 'Les membres apparaîtront dès qu’une responsabilité d’équipe ou hiérarchique sera configurée.'}
          />
        </Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
          {rows.map(({ member, projection }) => {
            const name = member.displayName ?? `${member.firstName} ${member.lastName}`;
            const tone = projection.lostDays > 0
              ? 'danger'
              : projection.isInactive
                ? 'warning'
                : 'success';
            const label = projection.lostDays > 0
              ? 'Jours à utiliser'
              : projection.isInactive
                ? 'À planifier'
                : 'Planification présente';
            return (
              <Card key={member.id} className="p-4 sm:p-5">
                <div className="flex items-start gap-3">
                  <Avatar {...avatarPropsFor(member)} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold leading-snug">{name}</p>
                      <Pill tone={tone}>{label}</Pill>
                    </div>
                    <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                      <div className="rounded-control bg-sunken p-3">
                        <dt className="text-xs text-muted">Solde projeté</dt>
                        <dd className="mt-1 text-lg font-semibold tabular">
                          {projection.projectedBalance.toLocaleString('fr-FR')} j
                        </dd>
                      </div>
                      <div className="rounded-control bg-sunken p-3">
                        <dt className="text-xs text-muted">Risque de perte</dt>
                        <dd className={projection.lostDays > 0
                          ? 'mt-1 text-lg font-semibold tabular text-danger'
                          : 'mt-1 text-lg font-semibold tabular text-fg'}
                        >
                          {projection.lostDays.toLocaleString('fr-FR')} j
                        </dd>
                      </div>
                    </dl>
                    <p className="mt-3 text-xs leading-relaxed text-muted">
                      Projection jusqu’au {projection.periodEnd.split('-').reverse().join('/')}
                      {projection.isInactive
                        ? ' · aucun congé à venir dans l’horizon configuré.'
                        : ' · au moins une absence est déjà planifiée.'}
                    </p>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
