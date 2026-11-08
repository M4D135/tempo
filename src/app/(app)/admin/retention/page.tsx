import type { Metadata } from 'next';
import { db } from '@/server/db';
import { Card, PageHeader } from '@/components/ui';
import { getOrCreatePolicy, runRetentionPurge } from '@/server/services/retention';
import { RETENTION_CATEGORY_LABELS, type RetentionCategory } from '@/server/domain/retention';
import { RetentionForm } from './retention-form';
import { RetentionPurgeControl } from './retention-purge-control';
import { requirePagePermission } from '@/server/page-guards';
import { formatMediumFr } from '@/lib/dates';

export const metadata: Metadata = { title: 'Rétention RGPD' };

export default async function RetentionPage() {
  const user = await requirePagePermission('retention.manage');
  const orgId = user.organizationId;
  const dtFmt = new Intl.DateTimeFormat('fr-FR', {
    timeZone: user.timezone, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });

  const [policy, lastPurges] = await Promise.all([
    getOrCreatePolicy(orgId),
    db.auditEvent.findMany({
      where: { organizationId: orgId, action: 'retention.purge' },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
  ]);

  const preview = await runRetentionPurge(orgId, { dryRun: true });

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Rétention RGPD"
        subtitle="Supprime les données au-delà des durées fixées ci-dessous. Ces durées sont celles de votre organisation : faites-les valider par votre délégué à la protection des données."
      />

      <Card>
        <h3 className="text-sm font-semibold text-fg mb-3">Durées de conservation</h3>
        <RetentionForm organizationId={orgId} policy={policy} />
      </Card>

      <Card>
        <h3 className="text-sm font-semibold text-fg mb-3">Prévisualisation de la purge</h3>
        <p className="text-xs text-muted mb-3">
          Données éligibles à la suppression avec les durées actuelles. Rien n’est supprimé.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          {(Object.keys(RETENTION_CATEGORY_LABELS) as RetentionCategory[]).map((category) => (
            <div key={category} className="rounded-md bg-sunken p-3 text-center">
              <div className="text-2xl font-bold text-fg">{preview.purged[category].toLocaleString('fr-FR')}</div>
              <div className="text-xs text-muted">{RETENTION_CATEGORY_LABELS[category]}</div>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <RetentionPurgeControl
            organizationId={orgId}
            total={Object.values(preview.purged).reduce((sum, count) => sum + count, 0)}
          />
          <span className="text-xs text-muted">
            Cutoffs : notif {dtFmt.format(new Date(preview.cutoffs.notificationsBefore))} ·
            audit {dtFmt.format(new Date(preview.cutoffs.auditBefore))} ·
            demandes {dtFmt.format(new Date(preview.cutoffs.archivedRequestsBefore))} ·
            messages {dtFmt.format(new Date(preview.cutoffs.messagesBefore))} ·
            demandes de compte {dtFmt.format(new Date(preview.cutoffs.accountRequestsBefore))} ·
            exploitation : jours de travail avant le {formatMediumFr(preview.cutoffs.operationsBeforeDay)}
          </span>
        </div>
      </Card>

      {lastPurges.length > 0 && (
        <Card>
          <h3 className="text-sm font-semibold text-fg mb-3">Dernières purges</h3>
          <div className="space-y-2">
            {lastPurges.map((e) => {
              const p = (e.data as { purged?: Record<string, number> }).purged;
              return (
                <div key={e.id} className="flex items-center justify-between text-sm py-1.5 border-b border-line last:border-0">
                  <span className="text-muted">{dtFmt.format(e.createdAt)}</span>
                  <span className="text-fg">
                    {p ? Object.values(p).reduce((sum, count) => sum + count, 0).toLocaleString('fr-FR') + ' lignes' : '—'}
                  </span>
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}
