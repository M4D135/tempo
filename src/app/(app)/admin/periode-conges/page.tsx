import { getCurrentPeriod, parseLeavePeriod } from '@/server/domain/period';
import { formatRangeFr } from '@/lib/dates';
import { AccrualCatchupForm } from './catchup-form';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import type { Metadata } from 'next';
import { PageHeader, Card } from '@/components/ui';
import { db } from '@/server/db';
import { AccrualPolicyForm, LeavePeriodForm } from './period-forms';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Période CP et acquisitions' };

export default async function LeavePeriodPage() {
  const user = await requirePageAnyPermission(['leaveperiod.manage', 'accrual.manage']);
  const org = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId } });
  const settings = org.settings && typeof org.settings === 'object' && !Array.isArray(org.settings)
    ? org.settings as Record<string, unknown>
    : {};
  const policies = await db.leavePolicy.findMany({
    where: { leaveType: { organizationId: user.organizationId }, active: true },
    include: { leaveType: true },
    orderBy: { leaveType: { sortOrder: 'asc' } },
  });
  const permissions = await getFreshEffectivePermissions(user.id);
  const canCatchup = permissions?.has('accrual.manage');
  const config = parseLeavePeriod(settings);
  const bounds = getCurrentPeriod(settings, todayISO(org.timezone));
  const locked = !!(await db.leaveBalanceAccount.findFirst({ where: { user: { organizationId: user.organizationId } }, select: { id: true } })
    || await db.closeoutRun.findFirst({ where: { organizationId: user.organizationId }, select: { id: true } }));
  const people = canCatchup ? await db.user.findMany({ where: { organizationId: user.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true, firstName: true, lastName: true }, orderBy: [{ lastName: 'asc' }, { id: 'asc' }] }) : [];
  const types = [...new Map(policies.filter((policy) => policy.leaveType.active).map((policy) => [policy.leaveTypeId, { id: policy.leaveTypeId, label: policy.leaveType.label }])).values()];
  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration" title="Période CP et acquisitions" subtitle="Configure la période de référence et l’acquisition mensuelle des droits." />
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Période de congés</h2>
        <p className="rounded-control border border-line bg-sunken px-3 py-2 text-sm text-muted">
          Exercice courant : <strong className="text-fg">{formatRangeFr(bounds.periodStart, bounds.periodEnd)}</strong>.
          Cette période est commune à tous les types de congés de l’organisation. Les soldes restent indicatifs et dépendent des règles paramétrées.
        </p>
        <LeavePeriodForm config={config} locked={locked} canManage={!!permissions?.has('leaveperiod.manage')} inactivityProjectionMonths={Number(settings.inactivityProjectionMonths ?? 3)} />
      </Card>
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Acquisition mensuelle</h2>
        <p className="text-sm text-muted">La période de validité s’applique à toute la politique du type (prévenance, durée maximale, découvert, plafond de report) : une absence hors de cette période sera refusée.</p>
        <div className="divide-y divide-line">
          {policies.map((policy) => (
            <AccrualPolicyForm key={policy.id} policy={{ id: policy.id, label: `${policy.leaveType.code} · ${policy.name}`, accrualRate: policy.accrualRate ? Number(policy.accrualRate) : 0, validFrom: policy.validFrom ?? '1970-01-01', validTo: policy.validTo ?? '' }} />
          ))}
        </div>
      </Card>
      {canCatchup && <AccrualCatchupForm month={todayISO(org.timezone).slice(0, 7)} users={people.map((person) => ({ id: person.id, name: `${person.firstName} ${person.lastName}` }))} types={types} />}
    </div>
  );
}
