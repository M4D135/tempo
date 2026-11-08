import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, ArrowRight, Scissors, Undo2, Users } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { canCancelRecordedAbsence, canReadRequestBalance, getRequestOr404 } from '@/server/services/leave-requests';
import { simulateForUser } from '@/server/services/coverage-loader';
import { getBalances } from '@/server/services/balances';
import { DomainError } from '@/server/services/errors';
import { formatDaysFr, formatMediumFr, formatRangeFr, todayISO } from '@/lib/dates';
import { Alert, Avatar, Card, StatusBadge } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import type { Status } from '@/components/ui';
import { DecisionPanel } from './decision-panel';
import { CancelAbsencePanel } from './cancel-absence-panel';
import { hasStarted } from '@/server/domain/state';
import { checkPermission } from '@/server/acl/engine';
import { getRequestHandover } from '@/server/services/handover';
import { HandoverState } from '@/components/handover-state';

export const metadata: Metadata = { title: 'Pré-valider une demande' };

export default async function ApprovalDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePageUser();
  const { id } = await params;
  let request;
  try {
    request = await getRequestOr404(user, id);
  } catch (e) {
    if (e instanceof DomainError && (e.status === 404 || e.status === 403)) notFound();
    throw e;
  }

  const isDecidable = request.status === 'PENDING' || request.status === 'CANCELLATION_PENDING' || request.status === 'SHORTEN_PENDING';
  const pendingSteps = request.approvalSteps.filter(
    (s) => s.status === 'PENDING' && s.requestVersion === request.version,
  );
  const currentStep = pendingSteps.sort((a, b) => a.sequence - b.sequence)[0];
  const canApproveAny = await checkPermission(user.id, 'request.approve.any');
  const canApproveTeam = await checkPermission(user.id, 'request.approve.team');
  const myTurn =
    request.userId !== user.id
    && !!currentStep
    && ((currentStep.approverUserId === user.id && canApproveTeam) || canApproveAny);

  // Annulation par un responsable : mêmes droits que la saisie pour autrui,
  // revérifiés par le service au moment d'annuler.
  const canCancelForOwner = request.status === 'APPROVED' && request.userId !== user.id
    && await canCancelRecordedAbsence(user, request.id);
  // Le solde n'est chargé que si le lecteur y a droit (titulaire, administration
  // des soldes, ou approbateur de cette personne) : l'écran ne doit pas même
  // appeler getBalances sinon.
  const mayReadBalance = request.leaveType.requiresBalance && await canReadRequestBalance(user, request);
  const [coverage, balances, handover] = await Promise.all([
    request.status === 'PENDING'
      ? simulateForUser(request.userId, request.startDate, request.endDate, request.id, undefined, request.startPart, request.endPart)
      : null,
    mayReadBalance
      ? getBalances(
          request.userId,
          todayISO(user.timezone),
          request.leaveTypeId,
          user.organizationId,
        )
      : Promise.resolve([]),
    getRequestHandover(user, id),
  ]);
  const typeBalance = balances.find((b) => b.leaveType.id === request.leaveTypeId);
  const ownerName = request.user.displayName ?? `${request.user.firstName} ${request.user.lastName}`;

  return (
    <div className="space-y-5 max-w-3xl">
      <Link href="/validations" className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden /> Pré-validations
      </Link>

      <Alert level="info">
        Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH.
      </Alert>

      <Card className="p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3.5">
            <Avatar {...avatarPropsFor(request.user)} size="lg" />
            <div>
              <h1 className="text-xl font-semibold tracking-tight">{ownerName}</h1>
              <p className="text-sm text-muted first-letter:uppercase">
                {request.leaveType.label} · {formatRangeFr(request.startDate, request.endDate)} ·{' '}
                {formatDaysFr(Number(request.chargedQuantity))}
              </p>
            </div>
          </div>
          <StatusBadge status={request.status as Status} context="leave" />
        </div>

        {request.publicComment && (
          <div className="text-sm bg-sunken/60 rounded-control p-3.5">
            <p className="text-xs text-muted mb-1">Commentaire du collaborateur</p>
            <p>{request.publicComment}</p>
          </div>
        )}
        {request.handoverNote && (
          <div className="text-sm bg-sunken/60 rounded-control p-3.5">
            <p className="text-xs text-muted mb-1">Passation</p>
            <p className="whitespace-pre-line">{request.handoverNote}</p>
          </div>
        )}
        {(request.backupUser || handover.status !== 'NOT_REQUESTED') && (
          <div className="space-y-2 rounded-control border border-line p-3.5" aria-label="Confirmation du relais">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {request.backupUser && <Avatar {...avatarPropsFor(request.backupUser)} size="xs" />}
              <span>Relais choisi : {handover.backupName ?? 'aucun'}</span>
              <HandoverState status={handover.status} />
            </div>
            <p className="text-xs text-muted">{handover.status === 'ACCEPTED'
              ? 'La personne choisie a donné son accord pour les dates et la note de passation actuelles.'
              : handover.status === 'DECLINED'
                ? 'La personne choisie a décliné. Une autre organisation de la passation est à prévoir.'
                : handover.status === 'INVALIDATED'
                  ? 'La demande ou la passation a changé : la confirmation précédente ne s’applique plus.'
                  : handover.status === 'REQUESTED'
                    ? 'La personne choisie a été sollicitée et n’a pas encore répondu.'
                    : 'Aucune confirmation n’a encore été demandée à la personne choisie.'}</p>
          </div>
        )}

        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm border-t border-line pt-4">
          {typeBalance && (
            <>
              <div>
                <dt className="text-muted text-xs">Solde disponible</dt>
                <dd className="font-medium tabular">{typeBalance.summary.available.toLocaleString('fr-FR')} j</dd>
              </div>
              <div>
                <dt className="text-muted text-xs">Dont réservé</dt>
                <dd className="font-medium tabular">{typeBalance.summary.reserved.toLocaleString('fr-FR')} j</dd>
              </div>
            </>
          )}
          <div>
            <dt className="text-muted text-xs">Demandé</dt>
            <dd className="font-medium tabular">{formatDaysFr(Number(request.chargedQuantity))}</dd>
          </div>
        </dl>
      </Card>

      {coverage && (
        <Card className="p-5 space-y-3">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide flex items-center gap-2">
            <Users className="h-4 w-4" aria-hidden /> Impact sur l’équipe
          </h2>
          {coverage.alerts.map((a, i) => (
            <Alert key={i} level={a.level === 'block' ? 'danger' : a.level === 'warn' ? 'warning' : 'info'}>
              {a.code === 'coverage_ok' ? a.message : `Attention : ${a.message}`}
            </Alert>
          ))}
          {coverage.worst && (
            <p className="text-sm text-muted">
              Point bas : {coverage.worst.available} personne{coverage.worst.available > 1 ? 's' : ''} disponible{coverage.worst.available > 1 ? 's' : ''} sur {coverage.worst.scheduled}
              {coverage.worst.absentNames.length > 0 && <> — déjà absents : {coverage.worst.absentNames.join(', ')}</>}.
            </p>
          )}
        </Card>
      )}

      {request.status === 'SHORTEN_PENDING' && (() => {
        const ev = [...request.events].reverse().find((e) => e.type === 'shorten_requested');
        const d = (ev?.data ?? {}) as {
          oldEndDate?: string; newEndDate?: string; newEndPart?: string;
          oldChargedQuantity?: number; newChargedQuantity?: number;
        };
        return (
          <Card className="p-5 space-y-3">
            <h2 className="text-sm font-semibold text-muted uppercase tracking-wide flex items-center gap-2">
              <Scissors className="h-4 w-4" aria-hidden /> Raccourcissement demandé
            </h2>
            {d.newEndDate ? (
              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
                <div>
                  <dt className="text-muted text-xs">Fin actuelle</dt>
                  <dd className="font-medium">{d.oldEndDate ? formatMediumFr(d.oldEndDate) : formatMediumFr(request.endDate)}</dd>
                </div>
                <div>
                  <dt className="text-muted text-xs">Nouvelle fin</dt>
                  <dd className="font-medium text-info">
                    {formatMediumFr(d.newEndDate)}{d.newEndPart === 'MORNING' && ' (matin)'}
                  </dd>
                </div>
                {d.newChargedQuantity != null && (
                  <div>
                    <dt className="text-muted text-xs">Décompté après</dt>
                    <dd className="font-medium tabular">
                      {formatDaysFr(d.newChargedQuantity)}
                      {d.oldChargedQuantity != null && d.oldChargedQuantity > d.newChargedQuantity && (
                        <span className="text-success"> (−{(d.oldChargedQuantity - d.newChargedQuantity).toLocaleString('fr-FR')} j)</span>
                      )}
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className="text-sm text-muted">Les données du raccourcissement sont introuvables.</p>
            )}
          </Card>
        );
      })()}

      {isDecidable && myTurn && currentStep && (
        <Card className="p-5 space-y-3">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
            {request.status === 'CANCELLATION_PENDING'
                ? 'Décision sur l’annulation'
              : request.status === 'SHORTEN_PENDING'
                ? 'Décision sur le raccourcissement'
                : 'Votre pré-validation'}
          </h2>
          {currentStep.approverUserId !== user.id && canApproveAny && (
            <Alert level="info">
              Cette étape est assignée à quelqu’un d’autre — votre pré-validation avec accès Administration sera tracée comme une intervention.
            </Alert>
          )}
          <DecisionPanel
            requestId={request.id}
            version={request.version}
            mode={
              request.status === 'CANCELLATION_PENDING'
                ? 'cancellation'
                : request.status === 'SHORTEN_PENDING'
                  ? 'shortening'
                  : 'approval'
            }
          />
        </Card>
      )}

      {isDecidable && !myTurn && (
        <Alert level="info">
          Cette demande attend la pré-validation de{' '}
          {currentStep
            ? (currentStep.approver.displayName ?? currentStep.approver.firstName)
            : 'quelqu’un d’autre'}.
        </Alert>
      )}

      {canCancelForOwner && (
        <Card className="p-5 space-y-3" aria-labelledby="cancel-absence-title">
          <h2 id="cancel-absence-title" className="text-sm font-semibold text-muted uppercase tracking-wide flex items-center gap-2">
            <Undo2 className="h-4 w-4" aria-hidden /> Annuler cette absence
          </h2>
          <CancelAbsencePanel
            requestId={request.id}
            version={request.version}
            ownerName={ownerName}
            debitsBalance={request.leaveType.requiresBalance}
            started={hasStarted(request.startDate, todayISO(user.timezone))}
          />
        </Card>
      )}

      <Link href={`/demandes/${request.id}`} className="inline-flex items-center gap-1.5 text-sm text-primary-ink font-medium hover:underline">
        Voir la chronologie complète <ArrowRight className="h-3.5 w-3.5" aria-hidden />
      </Link>
    </div>
  );
}
