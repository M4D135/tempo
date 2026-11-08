import { getCurrentPeriod } from '@/server/domain/period';
import { getPersonalFeatureState } from '@/server/services/personal-features';
import type { Metadata } from 'next';
import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { ArrowDown, ArrowUp, CircleDotDashed, Scale } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { getEffectivePermissions } from '@/server/acl/engine';
import { getBalances } from '@/server/services/balances';
import { listMyBalanceAdjustmentRequests } from '@/server/services/balance-adjustments';
import { formatMediumFr, todayISO } from '@/lib/dates';
import { Alert, Avatar, Card, EmptyState, PageHeader, StatusBadge, cn } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import type { Status } from '@/components/ui';
import { BalanceAdjustmentRequestForm } from './request-form';

export const metadata: Metadata = { title: 'Corrections de solde' };

export default async function BalanceAdjustmentsPage() {
  const user = await requirePageUser();
  const permissions = await getEffectivePermissions(user.id);
  if (!permissions.has('balance.adjustment.request.self')) notFound();

  const org = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId }, select: { settings: true, timezone: true } });
  const today = todayISO(org.timezone);
  const period = getCurrentPeriod(org.settings, today);
  const features = await getPersonalFeatureState(user.organizationId, user.id);
  const [leaveTypes, balances, requests] = await Promise.all([
    db.leaveType.findMany({
      where: {
        organizationId: user.organizationId,
        active: true,
        requiresBalance: true,
      },
      select: { id: true, label: true, color: true },
      orderBy: { sortOrder: 'asc' },
    }),
    getBalances(user.id, today, undefined, user.organizationId),
    listMyBalanceAdjustmentRequests(user),
  ]);
  const balancesByType = new Map(
    balances.map((entry) => [entry.leaveType.id, entry.summary.available]),
  );

  return (
    <div className="space-y-6 max-w-4xl">
      <PageHeader
        backHref="/mes-conges"
        backLabel="Mes congés"
        title="Corriger un solde"
        subtitle="Signalez un écart à votre manager. Le grand livre ne change qu’après validation."
      />

      {features.enabled.balance_adjustments ? <Card className="p-5 sm:p-6">
        <div className="flex items-start gap-3 mb-5">
          <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
            <Scale className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h2 className="font-semibold">Nouvelle demande</h2>
            <p className="text-sm text-muted mt-0.5">
              Indiquez le delta exact, pas le solde final souhaité.
            </p>
          </div>
        </div>
        <BalanceAdjustmentRequestForm
          leaveTypes={leaveTypes.map((type) => ({
            ...type,
            currentBalance: balancesByType.get(type.id) ?? 0,
          }))}
          today={today}
          period={period}
          initialClientRequestId={randomUUID()}
        />
      </Card> : <Alert level="info">Les nouvelles demandes de correction de solde sont désactivées. Vos demandes déjà transmises et les décisions restent consultables ci-dessous.</Alert>}

      <section className="space-y-3" aria-labelledby="adjustment-history-title">
        <div>
          <h2 id="adjustment-history-title" className="text-lg font-semibold">
            Mes demandes
          </h2>
          <p className="text-sm text-muted">
            Le statut et la réponse du manager restent consultables ici.
          </p>
        </div>

        {requests.length === 0 ? (
          <Card>
            <EmptyState
              icon={<CircleDotDashed className="h-7 w-7 text-muted" aria-hidden />}
              title="Aucune correction demandée"
              description="Votre première demande apparaîtra ici."
            />
          </Card>
        ) : (
          <div className="space-y-3">
            {requests.map((request) => {
              const quantity = Number(request.quantity);
              const approverName =
                request.approver.displayName
                ?? `${request.approver.firstName} ${request.approver.lastName}`;
              return (
                <Card key={request.id} className="p-4 sm:p-5 space-y-3">
                  <div className="flex flex-wrap items-start gap-3">
                    <span
                      className="h-10 w-10 rounded-control inline-flex items-center justify-center shrink-0"
                      style={{
                        color: request.leaveType.color,
                        backgroundColor: `color-mix(in srgb, ${request.leaveType.color} 15%, transparent)`,
                      }}
                    >
                      {quantity > 0
                        ? <ArrowUp className="h-5 w-5" aria-hidden />
                        : <ArrowDown className="h-5 w-5" aria-hidden />}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold">{request.leaveType.label}</p>
                        <span className={cn(
                          'font-semibold tabular',
                          quantity > 0 ? 'text-success' : 'text-danger',
                        )}>
                          {quantity > 0 ? '+' : ''}{quantity.toLocaleString('fr-FR')} j
                        </span>
                      </div>
                      <p className="text-sm text-muted">
                        Effet au {formatMediumFr(request.effectiveDate)}
                      </p>
                    </div>
                    <StatusBadge status={request.status as Status} />
                  </div>

                  <div className="rounded-control bg-sunken/60 px-3.5 py-3 text-sm">
                    <p className="text-xs text-muted mb-1">Votre justification</p>
                    <p className="whitespace-pre-line">{request.reason}</p>
                  </div>

                  {request.decisionComment && (
                    <div className="rounded-control border border-line px-3.5 py-3 text-sm">
                      <p className="text-xs text-muted mb-1">Réponse du manager</p>
                      <p className="whitespace-pre-line">{request.decisionComment}</p>
                    </div>
                  )}

                  <div className="flex items-center gap-2 text-xs text-muted">
                    <Avatar {...avatarPropsFor(request.approver)} size="xs" />
                    {request.status === 'PENDING'
                      ? `En attente de ${approverName}`
                      : `Décision de ${request.decidedBy?.displayName ?? request.decidedBy?.firstName ?? approverName}`}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
