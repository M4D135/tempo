import Link from 'next/link';
import { Card } from '@/components/ui';
import type { ProjectionResult } from '@/server/services/projection';

export function ProjectionCard({
  projection,
  teamProjectionScope,
}: {
  projection: ProjectionResult;
  teamProjectionScope: 'none' | 'team' | 'organization';
}) {
  return (
    <Card className="p-5 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">Projection fin de période</p>
          <p className="text-2xl font-semibold tabular">{projection.projectedBalance.toLocaleString('fr-FR')} j</p>
          <p className="text-sm text-muted">au {projection.periodEnd} · acquisitions futures : {projection.futureAccrual.toLocaleString('fr-FR')} j</p>
        </div>
        {projection.lostDays > 0 && (
          <span className="rounded-full bg-danger-soft text-danger px-3 py-1 text-sm font-semibold">
            {projection.lostDays.toLocaleString('fr-FR')} j à perdre
          </span>
        )}
      </div>
      {projection.isInactive && <p className="text-sm text-solar">Aucun congé prévu dans les prochains mois.</p>}
      <div className="flex gap-3 text-sm">
        <Link href="/poser" className="text-primary-ink font-medium hover:underline">Simuler en préparant une demande</Link>
        {teamProjectionScope !== 'none' && (
          <Link href="/projection-equipe" className="text-primary-ink font-medium hover:underline">
            {teamProjectionScope === 'organization'
              ? 'Voir les projections de l’organisation'
              : 'Voir les projections de mes équipes'}
          </Link>
        )}
      </div>
    </Card>
  );
}
