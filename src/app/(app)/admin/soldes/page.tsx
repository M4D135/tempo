import { periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import type { Metadata } from 'next';
import Link from 'next/link';
import { db } from '@/server/db';
import { getBalances } from '@/server/services/balances';
import { formatShortFr, todayISO } from '@/lib/dates';
import { Avatar, Card, PageHeader, cn } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import { AdjustForm } from './adjust-form';
import { BulkAllocateForm } from './bulk-allocate-form';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Soldes' };

const TX_LABELS: Record<string, string> = {
  ALLOCATION: 'Allocation',
  ACCRUAL: 'Acquisition',
  CARRYOVER: 'Report',
  CARRYOVER_OUT: 'Report sortant',
  ADJUSTMENT: 'Ajustement',
  RESERVATION: 'Réservation',
  RESERVATION_RELEASE: 'Libération',
  CONSUMPTION: 'Consommation',
  RESTITUTION: 'Restitution',
  EXPIRATION: 'Expiration',
  MIGRATION: 'Migration',
};

export default async function AdminBalancesPage({
  searchParams,
}: {
  searchParams: Promise<{ u?: string }>;
}) {
  const admin = await requirePageAnyPermission(['balance.adjust', 'balance.allocate']);
  const { u } = await searchParams;
  const period = await organizationLeavePeriod(db, admin.organizationId);
  const today = todayISO(period.timezone);
  const year = periodYearForDate(today, period.config);
  const bounds = periodBoundsForYear(year, period.config);

  const users = await db.user.findMany({
    where: { organizationId: admin.organizationId, status: 'ACTIVE', deletedAt: null },
    orderBy: { firstName: 'asc' },
    include: { primaryTeam: true },
  });
  const selected = u ? users.find((x) => x.id === u) ?? null : null;

  const balances = selected
    ? await getBalances(selected.id, today, undefined, admin.organizationId)
    : [];
  const ledger = selected
    ? await db.leaveBalanceTransaction.findMany({
        where: {
          account: {
            userId: selected.id,
            user: { organizationId: admin.organizationId },
            leaveType: { organizationId: admin.organizationId },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
        include: { account: { include: { leaveType: true } } },
      })
    : [];
  // Tous les types actifs : l'admin peut ajuster un solde même sur un type
  // non-suivi par défaut (le compte est créé à la volée par ensureAccount).
  // Le tri met les types « avec solde » en premier pour le confort.
  const leaveTypes = await db.leaveType.findMany({
    where: { organizationId: admin.organizationId, active: true },
    orderBy: [{ requiresBalance: 'desc' }, { sortOrder: 'asc' }],
  });
  const teams = await db.team.findMany({
    where: { organizationId: admin.organizationId, active: true },
    orderBy: { name: 'asc' },
  });

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Soldes"
        subtitle="Comptes par collaborateur, grand livre immuable, ajustements justifiés."
      />

      <p className="text-sm text-muted">Exercice {year} : {formatShortFr(bounds.periodStart)} → {formatShortFr(bounds.periodEnd)}. Soldes indicatifs selon les règles paramétrées.</p>
      <BulkAllocateForm
        leaveTypes={leaveTypes.map((t) => ({ id: t.id, label: t.label, requiresBalance: t.requiresBalance }))}
        teams={teams.map((t) => ({ id: t.id, name: t.name }))}
        defaultYear={year}
        activeCount={users.length}
        periodConfig={period.config}
        today={today}
        people={users.map((person) => ({ id: person.id, name: person.displayName ?? `${person.firstName} ${person.lastName}`, teamName: person.primaryTeam?.name ?? null }))}
      />

      <div className="grid grid-cols-1 lg:grid-cols-[16rem_1fr] gap-4 items-start">
        <Card padded={false} className="max-h-[70vh] overflow-y-auto divide-y divide-line">
          {users.map((usr) => (
            <Link
              key={usr.id}
              href={`/admin/soldes?u=${usr.id}`}
              className={cn(
                'flex items-center gap-2.5 px-4 py-2.5 hover:bg-sunken/50',
                selected?.id === usr.id && 'bg-primary-soft/50',
              )}
            >
              <Avatar {...avatarPropsFor(usr)} size="sm" />
              <span className="min-w-0">
                <span className="text-sm font-medium block truncate">
                  {usr.displayName ?? `${usr.firstName} ${usr.lastName}`}
                </span>
                <span className="text-xs text-muted block truncate">{usr.primaryTeam?.name ?? '—'}</span>
              </span>
            </Link>
          ))}
        </Card>

        {selected ? (
          <div className="space-y-4 min-w-0">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {balances.filter((b) => b.leaveType.requiresBalance).map(({ leaveType, summary }) => (
                <Card key={leaveType.id} className="p-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted">{leaveType.label}</p>
                  <p className="text-2xl font-semibold tabular mt-1">{summary.available.toLocaleString('fr-FR')} j</p>
                  <p className="text-xs text-muted mt-1 tabular">
                    Réservé {summary.reserved.toLocaleString('fr-FR')} · Consommé {summary.consumed.toLocaleString('fr-FR')}
                    {summary.adjusted !== 0 && <> · Ajusté {summary.adjusted > 0 ? '+' : ''}{summary.adjusted.toLocaleString('fr-FR')}</>}
                  </p>
                </Card>
              ))}
            </div>

            <Card className="p-5 space-y-3">
              <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">Ajustement manuel</h2>
              <AdjustForm
                userId={selected.id}
                leaveTypes={leaveTypes.map((t) => ({ id: t.id, label: t.label }))}
                year={year}
                today={today}
                period={period.config}
              />
            </Card>

            <Card padded={false}>
              <h2 className="text-sm font-semibold text-muted uppercase tracking-wide px-5 pt-4 pb-2">
                Grand livre (40 dernières écritures)
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-muted border-b border-line">
                      <th scope="col" className="px-5 py-2 font-medium">Date d’effet</th>
                      <th scope="col" className="px-3 py-2 font-medium">Type</th>
                      <th scope="col" className="px-3 py-2 font-medium">Opération</th>
                      <th scope="col" className="px-3 py-2 font-medium text-right">Quantité</th>
                      <th scope="col" className="px-5 py-2 font-medium">Justification</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {ledger.map((t) => {
                      const q = Number(t.quantity);
                      return (
                        <tr key={t.id}>
                          <td className="px-5 py-2 tabular whitespace-nowrap">{formatShortFr(t.effectiveDate)}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{t.account.leaveType.label}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{TX_LABELS[t.type] ?? t.type}</td>
                          <td className={cn('px-3 py-2 text-right tabular font-medium whitespace-nowrap', q > 0 ? 'text-success' : 'text-danger')}>
                            {q > 0 ? '+' : ''}{q.toLocaleString('fr-FR')}
                          </td>
                          <td className="px-5 py-2 text-muted max-w-56 truncate">{t.reason ?? '—'}</td>
                        </tr>
                      );
                    })}
                    {ledger.length === 0 && (
                      <tr><td colSpan={5} className="px-5 py-6 text-center text-muted">Aucune écriture.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        ) : (
          <Card className="p-8 text-center text-muted text-sm">
            Sélectionnez un collaborateur pour consulter ses comptes et son grand livre.
          </Card>
        )}
      </div>
    </div>
  );
}
