import type { Metadata } from 'next';
import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Alert, Card, EmptyState, PageHeader } from '@/components/ui';
import { db } from '@/server/db';
import { requirePageAnyPermission } from '@/server/page-guards';
import { parseLeaveRules, subjectIsDefined } from '@/server/domain/leave-rules';
import { parseLeavePeriod, periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { formatMediumFr, todayISO } from '@/lib/dates';
import { personDisplayName } from '@/server/domain/person-name';
import { listLeaveEntitlementCases } from '@/server/services/leave-entitlements';
import { CreateForm } from './create-form';

export const metadata: Metadata = { title: 'Dossiers de droits' };

const kindLabels: Record<string, string> = {
  SICK_CARRYOVER: 'Report maladie',
  SPLITTING: 'Fractionnement',
};

const statusLabels: Record<string, string> = {
  OPEN: 'Ouvert',
  CREDITED: 'Crédité',
  NO_CREDIT: 'Sans crédit',
  CANCELLED: 'Annulé',
};

function displayName(person: { firstName: string; lastName: string; displayName: string | null }): string {
  return person.displayName ?? personDisplayName(person.firstName, person.lastName);
}

function formatDateTimeFr(value: Date | null, timeZone: string): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(value);
}

function formatQuantity(value: number): string {
  return value.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

export default async function LeaveEntitlementCasesPage() {
  const user = await requirePageAnyPermission(['leaveentitlement.manage', 'leaveentitlement.decide']);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId } });
  const rules = parseLeaveRules(organization.settings);
  const sickDefined = subjectIsDefined(rules, 'sickCarryover');
  const splittingDefined = subjectIsDefined(rules, 'splitting') && rules.dayUnit !== 'UNKNOWN';
  const cases = await listLeaveEntitlementCases(user);

  if (!sickDefined && !splittingDefined) {
    return (
      <div className="space-y-5">
        <PageHeader backHref="/admin" backLabel="Administration" title="Dossiers de droits" subtitle="Report maladie et fractionnement à décision humaine. Tempo ne calcule aucun droit." />
        <Alert level="info">
          Aucun sujet n’est défini. <Link className="font-medium underline" href="/admin/regles-conges">Définissez le report maladie ou le fractionnement dans Règles de congés applicables</Link> avant d’ouvrir un dossier.
        </Alert>
        <Card className="p-5 space-y-4">
          <h2 className="font-semibold">Dossiers</h2>
          {cases.length === 0 ? <EmptyState title="Aucun dossier" description="Aucun dossier de droits n’a encore été enregistré pour cette organisation." /> : null}
        </Card>
      </div>
    );
  }

  const persons = await db.user.findMany({
    where: { organizationId: user.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true, firstName: true, lastName: true, displayName: true },
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
  });
  const types = await db.leaveType.findMany({
    where: { organizationId: user.organizationId, active: true, requiresBalance: true },
    select: { id: true, label: true },
    orderBy: { sortOrder: 'asc' },
  });
  const config = parseLeavePeriod(organization.settings);
  const currentYear = periodYearForDate(todayISO(organization.timezone), config);
  const sourceStarts = Array.from({ length: 6 }, (_, index) => periodBoundsForYear(currentYear - index, config).periodStart);
  const kinds = [
    sickDefined ? { value: 'SICK_CARRYOVER' as const, label: 'Report maladie' } : null,
    splittingDefined ? { value: 'SPLITTING' as const, label: 'Fractionnement' } : null,
  ].filter((kind): kind is { value: 'SICK_CARRYOVER' | 'SPLITTING'; label: string } => kind !== null);
  const clientRequestId = randomUUID();

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration" title="Dossiers de droits" subtitle="Report maladie et fractionnement à décision humaine. Tempo ne calcule aucun droit, ne choisit aucun régime et ne programme aucune expiration." />
      <Alert level="info">
        La quantité et sa justification relèvent de l’organisation. Aucune donnée de santé ne doit être saisie. Les dates sont déclaratives et n’entraînent aucune expiration automatique.
      </Alert>
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Nouveau dossier</h2>
        <CreateForm persons={persons.map((person) => ({ id: person.id, name: displayName(person) }))} types={types} kinds={kinds} sourceStarts={sourceStarts} clientRequestId={clientRequestId} />
      </Card>
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Dossiers</h2>
        {cases.length === 0 ? (
          <EmptyState title="Aucun dossier" description="Aucun dossier de droits n’a encore été enregistré pour cette organisation." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-4">Personne</th>
                  <th className="py-2 pr-4">Type</th>
                  <th className="py-2 pr-4">Nature</th>
                  <th className="py-2 pr-4">Exercice d’origine</th>
                  <th className="py-2 pr-4">Quantité</th>
                  <th className="py-2 pr-4">Statut</th>
                  <th className="py-2 pr-4">Date</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((caseRow) => (
                  <tr key={caseRow.id} className="border-t border-line">
                    <td className="py-2 pr-4">
                      <Link className="font-medium text-primary-ink hover:underline" href={`/admin/droits/${caseRow.id}`}>{caseRow.person}</Link>
                    </td>
                    <td className="py-2 pr-4">{caseRow.leaveType}</td>
                    <td className="py-2 pr-4">{kindLabels[caseRow.kind] ?? caseRow.kind}</td>
                    <td className="py-2 pr-4">{formatMediumFr(caseRow.sourcePeriodStart)}</td>
                    <td className="py-2 pr-4 tabular">{formatQuantity(caseRow.quantity)}</td>
                    <td className="py-2 pr-4">{statusLabels[caseRow.status] ?? caseRow.status}</td>
                    <td className="py-2 pr-4">{formatDateTimeFr(caseRow.createdAt, organization.timezone)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
