import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowDown, ArrowLeft, ArrowUp, BookOpen, Scale } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { getBalances } from '@/server/services/balances';
import { getBalanceAdjustmentRequest } from '@/server/services/balance-adjustments';
import { DomainError } from '@/server/services/errors';
import { formatMediumFr } from '@/lib/dates';
import { Alert, Avatar, Card, StatusBadge, cn } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import type { Status } from '@/components/ui';
import { BalanceAdjustmentDecisionPanel } from './decision-panel';

export const metadata: Metadata = { title: 'Valider une correction de solde' };

export default async function BalanceAdjustmentValidationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePageUser();
  const { id } = await params;
  let request;
  try {
    request = await getBalanceAdjustmentRequest(user, id);
  } catch (error) {
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      notFound();
    }
    throw error;
  }
  const permissions = await getEffectivePermissions(user.id);
  const canDecide =
    request.status === 'PENDING'
    && request.requesterId !== user.id
    && request.approverUserId === user.id
    && permissions.has('balance.adjustment.approve.team');

  const balances = await getBalances(
    request.requesterId,
    request.effectiveDate,
    request.leaveTypeId,
    user.organizationId,
  );
  const currentBalance = balances[0]?.summary.available ?? 0;
  const quantity = Number(request.quantity);
  const projectedBalance =
    request.status === 'PENDING' ? currentBalance + quantity : currentBalance;
  const requesterName =
    request.requester.displayName
    ?? `${request.requester.firstName} ${request.requester.lastName}`;
  const approverName =
    request.approver.displayName
    ?? `${request.approver.firstName} ${request.approver.lastName}`;

  return (
    <div className="space-y-5 max-w-3xl">
      <Link
        href="/validations"
        className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden /> Validations
      </Link>

      <Card className="p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3.5">
            <Avatar {...avatarPropsFor(request.requester)} size="lg" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-primary-ink">
                Correction de solde
              </p>
              <h1 className="text-xl font-semibold tracking-tight">{requesterName}</h1>
              <p className="text-sm text-muted">
                {request.leaveType.label} · effet au {formatMediumFr(request.effectiveDate)}
              </p>
            </div>
          </div>
          <StatusBadge status={request.status as Status} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-control bg-sunken/60 px-4 py-3">
            <p className="text-xs text-muted">Solde actuel</p>
            <p className="text-xl font-semibold tabular mt-0.5">
              {currentBalance.toLocaleString('fr-FR')} j
            </p>
          </div>
          <div className="rounded-control bg-sunken/60 px-4 py-3">
            <p className="text-xs text-muted">Correction demandée</p>
            <p className={cn(
              'text-xl font-semibold tabular mt-0.5 inline-flex items-center gap-1',
              quantity > 0 ? 'text-success' : 'text-danger',
            )}>
              {quantity > 0
                ? <ArrowUp className="h-4 w-4" aria-hidden />
                : <ArrowDown className="h-4 w-4" aria-hidden />}
              {quantity > 0 ? '+' : ''}{quantity.toLocaleString('fr-FR')} j
            </p>
          </div>
          <div className="rounded-control bg-primary-soft/50 px-4 py-3">
            <p className="text-xs text-muted">
              {request.status === 'PENDING' ? 'Après approbation' : 'Solde constaté'}
            </p>
            <p className={cn(
              'text-xl font-semibold tabular mt-0.5',
              projectedBalance < 0 && 'text-danger',
            )}>
              {projectedBalance.toLocaleString('fr-FR')} j
            </p>
          </div>
        </div>

        {projectedBalance < 0 && request.status === 'PENDING' && (
          <Alert level="warning">
            Cette correction placerait le solde sous zéro. Vérifiez la justification avant de décider.
          </Alert>
        )}

        <div className="rounded-control border border-line p-4">
          <p className="text-xs text-muted mb-1.5">Justification du collaborateur</p>
          <p className="text-sm whitespace-pre-line">{request.reason}</p>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm border-t border-line pt-4">
          <div>
            <dt className="text-xs text-muted">Manager assigné</dt>
            <dd className="font-medium">{approverName}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Soumise le</dt>
            <dd className="font-medium">
              {new Intl.DateTimeFormat('fr-FR', {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: user.timezone,
              }).format(request.createdAt)}
            </dd>
          </div>
        </dl>

        {request.decisionComment && (
          <div className="rounded-control bg-sunken/60 p-4">
            <p className="text-xs text-muted mb-1.5">Commentaire de décision</p>
            <p className="text-sm whitespace-pre-line">{request.decisionComment}</p>
          </div>
        )}

        {request.ledgerTransaction && (
          <p className="text-xs text-muted inline-flex items-center gap-1.5">
            <BookOpen className="h-3.5 w-3.5" aria-hidden />
            Écriture comptable liée : {request.ledgerTransaction.id}
          </p>
        )}
      </Card>

      {canDecide && (
        <Card className="p-5 space-y-3">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide inline-flex items-center gap-2">
            <Scale className="h-4 w-4" aria-hidden /> Votre décision
          </h2>
          <BalanceAdjustmentDecisionPanel
            requestId={request.id}
            version={request.version}
          />
        </Card>
      )}

      {request.status === 'PENDING' && !canDecide && (
        <Alert level="info">Cette demande attend la décision de {approverName}.</Alert>
      )}
    </div>
  );
}
