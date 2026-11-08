import { Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { db } from '@/server/db';
import { formatShortFr } from '@/lib/dates';
import { PeriodManager } from './period-manager';

import type { Metadata } from 'next';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Périodes sensibles' };

export default async function SensitivePeriodsPage() {
  const admin = await requirePagePermission('period.manage');

  const [periods, teams] = await Promise.all([
    db.sensitivePeriod.findMany({
      where: { organizationId: admin.organizationId },
      include: {
        teams: {
          where: { team: { organizationId: admin.organizationId } },
          include: { team: true },
        },
      },
      orderBy: { startDate: 'asc' },
    }),
    db.team.findMany({
      where: { organizationId: admin.organizationId, active: true },
      orderBy: { name: 'asc' },
    }),
  ]);
  const teamOptions = teams.map((t) => ({ id: t.id, name: t.name }));

  const serializedPeriods = periods.map((p) => ({
    id: p.id,
    title: p.title,
    description: p.description ?? '',
    startDate: p.startDate,
    endDate: p.endDate,
    mode: p.mode,
    active: p.active,
    teamIds: p.teams.map((t) => t.teamId),
    teamNames: p.teams.map((t) => t.team.name),
  }));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Périodes sensibles"
        subtitle="Définissez les périodes où la couverture est renforcée."
      />
      <PeriodManager periods={serializedPeriods} teams={teamOptions} />
      {serializedPeriods.length === 0 && (
        <Card>
          <EmptyState
            title="Aucune période sensible"
            description="Ajoutez vos premières périodes ci-dessus : mise en production, gel des changements, clôture…"
          />
        </Card>
      )}
      <div className="grid gap-4">
        {serializedPeriods.map((period) => (
          <Card key={period.id} padded className="flex flex-col gap-3">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <h3 className="text-lg font-semibold text-fg">{period.title}</h3>
                {!period.active && <Pill tone="neutral">Inactive</Pill>}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm text-faint">
                  {formatShortFr(period.startDate)} — {formatShortFr(period.endDate)}
                </span>
              </div>
            </div>
            {period.description && <p className="text-sm text-muted">{period.description}</p>}
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <div className="flex items-center gap-2">
                <span className="text-faint">Couverture :</span>
                <Pill
                  tone={period.mode === 'BLOCK' ? 'danger' : period.mode === 'WARN' ? 'warning' : 'neutral'}
                >
                  {period.mode === 'BLOCK' ? 'Bloquer' :
                   period.mode === 'WARN' ? 'Avertir' : 'Désactivé'}
                </Pill>
              </div>
              <div className="h-4 w-px bg-line" />
              <div className="flex items-center gap-2">
                <span className="text-faint">Équipes :</span>
                {period.teamIds.length === 0 ? (
                  <span className="text-faint italic">Toutes</span>
                ) : (
                  <span className="text-fg">
                    {period.teamNames.slice(0, 3).join(', ')}
                    {period.teamNames.length > 3 ? ` +${period.teamNames.length - 3}` : ''}
                  </span>
                )}
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
