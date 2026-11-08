import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Alert, Card, PageHeader } from '@/components/ui';
import { db } from '@/server/db';
import { getEffectivePermissions } from '@/server/acl/engine';
import { requirePageAnyPermission } from '@/server/page-guards';
import { personDisplayName } from '@/server/domain/person-name';
import { DomainError } from '@/server/services/errors';
import { getLeaveEntitlementCase, previewLeaveEntitlementDecision } from '@/server/services/leave-entitlements';
import { formatMediumFr } from '@/lib/dates';
import { CaseForms } from './case-forms';

export const metadata: Metadata = { title: 'Dossier de droits' };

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

function displayName(person: { firstName: string; lastName: string; displayName: string | null } | null): string {
  if (!person) return '—';
  return person.displayName ?? personDisplayName(person.firstName, person.lastName);
}

function formatDateTimeFr(value: Date | null, timeZone: string): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(value);
}

function formatQuantity(value: number): string {
  return value.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

export default async function LeaveEntitlementCasePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const user = await requirePageAnyPermission(['leaveentitlement.manage', 'leaveentitlement.decide']);
  let caseRow;
  try {
    caseRow = await getLeaveEntitlementCase(user, caseId);
  } catch (error) {
    if (error instanceof DomainError && error.status === 404) notFound();
    throw error;
  }

  const organization = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId }, select: { timezone: true } });
  const permissions = await getEffectivePermissions(user.id);
  const canDecide = permissions.has('leaveentitlement.decide');
  const canManage = permissions.has('leaveentitlement.manage');
  const concernsViewer = caseRow.userId === user.id;
  const preview = caseRow.status === 'OPEN' && canDecide && !concernsViewer ? await previewLeaveEntitlementDecision(user, caseId) : null;

  const caseView = {
    id: caseRow.id,
    status: caseRow.status,
    version: caseRow.version,
    kind: caseRow.kind,
    sourcePeriodStart: caseRow.sourcePeriodStart,
    quantity: Number(caseRow.quantity),
    basis: caseRow.basis,
    returnDate: caseRow.returnDate,
    informationDate: caseRow.informationDate,
    deadlineDate: caseRow.deadlineDate,
    rightsAlreadyCarried: caseRow.rightsAlreadyCarried,
    creditSourceKey: caseRow.creditSourceKey,
    creditedPeriodStart: caseRow.creditedPeriodStart,
    decisionComment: caseRow.decisionComment,
    decidedAt: caseRow.decidedAt?.toISOString() ?? null,
    decidedByName: displayName(caseRow.decidedBy),
    cancelledByName: displayName(caseRow.cancelledBy),
    cancelledAt: caseRow.cancelledAt?.toISOString() ?? null,
    personName: displayName(caseRow.user),
    leaveTypeLabel: caseRow.leaveType.label,
  };

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin/droits" backLabel="Dossiers de droits" title="Dossier de droits" subtitle="Tempo ne calcule pas ces droits. La quantité et sa justification relèvent de l’organisation." />
      <Alert level="info">
        Aucune donnée de santé ne doit être saisie. Les dates sont déclaratives et n’entraînent aucune expiration automatique.
      </Alert>
      <Card className="p-5 space-y-3">
        <h2 className="font-semibold">Récapitulatif</h2>
        <p className="text-sm text-muted">Personne : <strong className="text-fg">{caseView.personName}</strong></p>
        <p className="text-sm text-muted">Type : <strong className="text-fg">{caseView.leaveTypeLabel}</strong></p>
        <p className="text-sm text-muted">Nature : <strong className="text-fg">{kindLabels[caseView.kind] ?? caseView.kind}</strong></p>
        <p className="text-sm text-muted">Exercice d’origine : <strong className="text-fg">{formatMediumFr(caseView.sourcePeriodStart)}</strong></p>
        <p className="text-sm text-muted">Quantité : <strong className="text-fg">{formatQuantity(caseView.quantity)}</strong></p>
        <p className="text-sm text-muted">Statut : <strong className="text-fg">{statusLabels[caseView.status] ?? caseView.status}</strong></p>
        <p className="text-sm text-muted">Justification : <strong className="text-fg">{caseView.basis}</strong></p>
        {caseView.returnDate && <p className="text-sm text-muted">Date de retour déclarée : <strong className="text-fg">{formatMediumFr(caseView.returnDate)}</strong></p>}
        {caseView.informationDate && <p className="text-sm text-muted">Date d’information déclarée : <strong className="text-fg">{formatMediumFr(caseView.informationDate)}</strong></p>}
        {caseView.deadlineDate && <p className="text-sm text-muted">Date limite déclarée : <strong className="text-fg">{formatMediumFr(caseView.deadlineDate)}</strong></p>}
        {caseView.status === 'CREDITED' && (
          <>
            <p className="text-sm text-muted">Exercice crédité : <strong className="text-fg">{caseView.creditedPeriodStart ? formatMediumFr(caseView.creditedPeriodStart) : '—'}</strong></p>
            <p className="text-sm text-muted">Écriture : <strong className="text-fg">{caseView.creditSourceKey ?? '—'}</strong></p>
            <p className="text-sm text-muted">Décision : <strong className="text-fg">{formatDateTimeFr(caseRow.decidedAt, organization.timezone)}</strong> par <strong className="text-fg">{caseView.decidedByName}</strong></p>
            {caseView.decisionComment && <p className="text-sm text-muted">Commentaire : <strong className="text-fg">{caseView.decisionComment}</strong></p>}
          </>
        )}
        {caseView.status === 'NO_CREDIT' && (
          <>
            <p className="text-sm text-muted">Décision sans crédit : <strong className="text-fg">{formatDateTimeFr(caseRow.decidedAt, organization.timezone)}</strong> par <strong className="text-fg">{caseView.decidedByName}</strong></p>
            {caseView.decisionComment && <p className="text-sm text-muted">Commentaire : <strong className="text-fg">{caseView.decisionComment}</strong></p>}
          </>
        )}
        {caseView.status === 'CANCELLED' && (
          <p className="text-sm text-muted">Annulé le <strong className="text-fg">{formatDateTimeFr(caseRow.cancelledAt, organization.timezone)}</strong> par <strong className="text-fg">{caseView.cancelledByName}</strong></p>
        )}
      </Card>
      <CaseForms caseView={caseView} preview={preview} canDecide={canDecide} canManage={canManage} concernsViewer={concernsViewer} />
    </div>
  );
}
