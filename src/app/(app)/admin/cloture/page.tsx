import { parseLeavePeriod, periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import type { Metadata } from 'next';
import { db } from '@/server/db';
import { todayISO } from '@/lib/dates';
import { PageHeader } from '@/components/ui';
import { CloseoutPanel, type CloseoutRunRow } from './closeout-panel';
import { requirePageAllPermissions } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Clôture annuelle' };

export default async function AdminCloseoutPage({
  searchParams,
}: {
  searchParams: Promise<{ annee?: string }>;
}) {
  const admin = await requirePageAllPermissions(['balance.adjust', 'balance.allocate']);
  const params = await searchParams;
  // Même référence que closeYear : l’exercice dans le fuseau de l'organisation.
  const organization = await db.organization.findUniqueOrThrow({ where: { id: admin.organizationId }, select: { timezone: true, settings: true } });
  const period = parseLeavePeriod(organization.settings);
  const currentYear = periodYearForDate(todayISO(organization.timezone), period);

  // Années proposées : N, N-1, N-2 (clôture de l'année écoulée par défaut).
  const years = [currentYear, currentYear - 1, currentYear - 2];
  const parsed = params.annee ? Number(params.annee) : NaN;
  const selectedYear = years.includes(parsed) ? parsed : currentYear - 1;

  const runs = await db.closeoutRun.findMany({
    where: { organizationId: admin.organizationId },
    orderBy: [{ year: 'desc' }, { startedAt: 'desc' }],
    take: 12,
  });
  const rows: CloseoutRunRow[] = runs.map((r) => ({
    id: r.id,
    year: r.year,
    status: r.status,
    startedAt: r.startedAt.toISOString(),
    completedAt: r.completedAt?.toISOString() ?? null,
    result: (r.result as { accounts?: number; expired?: number; carried?: number; skipped?: number } | null) ?? null,
  }));

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Clôture annuelle des soldes"
        subtitle="Expiration des jours non pris et report sur l’année suivante, avec aperçu préalable. Opération idempotente : une année clôturée n’est jamais rejouée."
      />
      <p className="text-sm text-muted">Exercice sélectionné : {periodBoundsForYear(selectedYear, period).periodStart} → {periodBoundsForYear(selectedYear, period).periodEnd}. Les comptes utilisent l’année de début.</p>
      <CloseoutPanel nextPeriodStart={periodBoundsForYear(selectedYear + 1, period).periodStart} key={selectedYear} years={years} selectedYear={selectedYear} yearFinished={selectedYear < currentYear} runs={rows} />
    </div>
  );
}
