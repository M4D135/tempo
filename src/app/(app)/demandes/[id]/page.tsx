import { getPersonalFeatureState } from '@/server/services/personal-features';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, CircleCheck, CircleX, Clock, MessageSquare, Scissors, Send, Sparkles, Undo2 } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { getRequestOr404 } from '@/server/services/leave-requests';
import { canShorten } from '@/server/services/shortening';
import { DomainError } from '@/server/services/errors';
import { formatDaysFr, formatMediumFr, formatRangeFr, todayISO } from '@/lib/dates';
import { hasStarted } from '@/server/domain/state';
import { Alert, Avatar, Card, StatusBadge, cn } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import type { Status } from '@/components/ui';
import { OwnerActions } from './owner-actions';
import { revealPrivateReason } from '@/server/services/private-reason-access';
import { isPrivateReasonAuthor } from '@/server/domain/private-reason';
import { getRequestHandover } from '@/server/services/handover';
import { HandoverPanel } from '@/components/handover-panel';

export const metadata: Metadata = { title: 'Détail de la demande' };

const EVENT_LABELS: Record<string, { label: string; icon: React.ReactNode; tone?: string }> = {
  created: { label: 'Demande créée', icon: <Sparkles className="h-3.5 w-3.5" /> },
  updated: { label: 'Demande modifiée', icon: <MessageSquare className="h-3.5 w-3.5" /> },
  submitted: { label: 'Envoyée en pré-validation', icon: <Send className="h-3.5 w-3.5" /> },
  step_approved: { label: 'Étape pré-validée', icon: <CircleCheck className="h-3.5 w-3.5" />, tone: 'text-success' },
  approved: { label: 'Demande pré-validée', icon: <CircleCheck className="h-3.5 w-3.5" />, tone: 'text-success' },
  rejected: { label: 'Demande non pré-validée', icon: <CircleX className="h-3.5 w-3.5" />, tone: 'text-danger' },
  changes_requested: { label: 'Modifications demandées', icon: <MessageSquare className="h-3.5 w-3.5" />, tone: 'text-info' },
  reopened: { label: 'Reprise en brouillon', icon: <Undo2 className="h-3.5 w-3.5" /> },
  cancelled: { label: 'Demande annulée', icon: <CircleX className="h-3.5 w-3.5" /> },
  cancellation_requested: { label: 'Annulation demandée', icon: <Undo2 className="h-3.5 w-3.5" />, tone: 'text-warning' },
  cancellation_approved: { label: 'Annulation acceptée', icon: <CircleCheck className="h-3.5 w-3.5" />, tone: 'text-success' },
  cancellation_rejected: { label: 'Annulation refusée', icon: <CircleX className="h-3.5 w-3.5" />, tone: 'text-danger' },
  shorten_requested: { label: 'Raccourcissement demandé', icon: <Scissors className="h-3.5 w-3.5" />, tone: 'text-info' },
  shorten_approved: { label: 'Raccourcissement appliqué', icon: <CircleCheck className="h-3.5 w-3.5" />, tone: 'text-success' },
  shorten_rejected: { label: 'Raccourcissement refusé', icon: <CircleX className="h-3.5 w-3.5" />, tone: 'text-danger' },
  approval_reassigned: { label: 'Pré-validation réaffectée', icon: <Clock className="h-3.5 w-3.5" />, tone: 'text-warning' },
  transferred_on_offboard: { label: 'Demande transférée (offboarding)', icon: <Undo2 className="h-3.5 w-3.5" />, tone: 'text-warning' },
  transfer_reverted: { label: 'Demande rendue à la personne qui l’a posée', icon: <Undo2 className="h-3.5 w-3.5" />, tone: 'text-info' },
  cancelled_on_offboard: { label: 'Annulée au départ de la personne', icon: <CircleX className="h-3.5 w-3.5" />, tone: 'text-warning' },
  handover_requested: { label: 'Confirmation de relais demandée', icon: <Send className="h-3.5 w-3.5" /> },
  handover_accepted: { label: 'Relais confirmé', icon: <CircleCheck className="h-3.5 w-3.5" />, tone: 'text-success' },
  handover_declined: { label: 'Relais décliné', icon: <CircleX className="h-3.5 w-3.5" />, tone: 'text-warning' },
  handover_invalidated: { label: 'Confirmation de relais retirée après modification', icon: <Undo2 className="h-3.5 w-3.5" />, tone: 'text-warning' },
  handover_updated: { label: 'Passation préparée', icon: <MessageSquare className="h-3.5 w-3.5" /> },
};

const dtFmt = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

export default async function RequestDetailPage({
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

  const isOwner = request.userId === user.id;
  const leaveCreationEnabled = !isOwner || (await getPersonalFeatureState(user.organizationId, user.id)).enabled.leave_requests;
  // Motif privé : titulaire, ou personne qui voit toute l'organisation ; la
  // lecture par un tiers est tracée dans l'audit (constat R3).
  const privateReason = await revealPrivateReason(user, request, 'page');
  const isReasonAuthor = isPrivateReasonAuthor({
    readerId: user.id,
    requestUserId: request.userId,
    eventTypes: request.events.map((event) => event.type),
  });
  const ownerName = request.user.displayName ?? `${request.user.firstName} ${request.user.lastName}`;
  const handover = await getRequestHandover(user, id);
  const handoverActorIds = [...new Set(request.events
    .filter((event) => event.type.startsWith('handover_') && event.actorId)
    .map((event) => event.actorId!))];
  const handoverActors = handoverActorIds.length ? await db.user.findMany({
    where: { id: { in: handoverActorIds }, organizationId: user.organizationId },
    select: { id: true, displayName: true, firstName: true, lastName: true },
  }) : [];
  const handoverActorNames = new Map(handoverActors.map((actor) => [actor.id, actor.displayName ?? `${actor.firstName} ${actor.lastName}`]));

  return (
    <div className="space-y-5 max-w-3xl">
      <Link href={isOwner ? '/mes-conges' : '/validations'} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden />
        {isOwner ? 'Mes congés' : 'Pré-validations'}
      </Link>

      <Alert level="info">
        Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH.
      </Alert>

      <Card className="p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3.5">
            <span
              className="h-12 w-12 rounded-card inline-flex items-center justify-center text-sm font-bold shrink-0"
              style={{ backgroundColor: `color-mix(in srgb, ${request.leaveType.color} 16%, transparent)`, color: request.leaveType.color }}
              aria-hidden
            >
              {request.leaveType.code.slice(0, 2)}
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight first-letter:uppercase">
                {formatRangeFr(request.startDate, request.endDate)}
              </h1>
              <p className="text-sm text-muted">
                {request.leaveType.label} · {formatDaysFr(Number(request.chargedQuantity))}
                {!isOwner && <> · {ownerName}</>}
              </p>
            </div>
          </div>
          <StatusBadge status={request.status as Status} context="leave" />
        </div>

        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm border-t border-line pt-4">
          <div>
            <dt className="text-muted text-xs">Début</dt>
            <dd className="font-medium">
              {formatMediumFr(request.startDate)}
              {request.startPart === 'AFTERNOON' && <span className="text-muted"> (après-midi)</span>}
              {request.startPart === 'MORNING' && <span className="text-muted"> (matin)</span>}
            </dd>
          </div>
          <div>
            <dt className="text-muted text-xs">Fin</dt>
            <dd className="font-medium">
              {formatMediumFr(request.endDate)}
              {request.endPart === 'MORNING' && <span className="text-muted"> (matin)</span>}
              {request.endPart === 'AFTERNOON' && <span className="text-muted"> (après-midi)</span>}
            </dd>
          </div>
          <div>
            <dt className="text-muted text-xs">Décompté</dt>
            <dd className="font-medium tabular">{formatDaysFr(Number(request.chargedQuantity))}</dd>
          </div>
          {request.backupUser && (
            <div>
              <dt className="text-muted text-xs">Relais</dt>
              <dd className="font-medium flex items-center gap-1.5">
                <Avatar {...avatarPropsFor(request.backupUser)} size="xs" />
                {request.backupUser.firstName}
              </dd>
            </div>
          )}
        </dl>

        {request.publicComment && (
          <div className="text-sm bg-sunken/60 rounded-control p-3.5">
            <p className="text-xs text-muted mb-1">Commentaire</p>
            <p>{request.publicComment}</p>
          </div>
        )}
        {privateReason && (
          <div className="text-sm bg-warning-soft rounded-control p-3.5">
            <p className="text-xs text-warning font-medium mb-1">
              {isReasonAuthor
                ? 'Motif privé (visible de vous et de l’administration)'
                : 'Motif privé — votre consultation est enregistrée dans le journal d’audit'}
            </p>
            <p>{privateReason}</p>
          </div>
        )}

        {request.status === 'SHORTEN_PENDING' && (() => {
          const ev = [...request.events].reverse().find((e) => e.type === 'shorten_requested');
          const d = (ev?.data ?? {}) as { newEndDate?: string; newEndPart?: string; newChargedQuantity?: number };
          return (
            <Alert level="info">
              Raccourcissement en attente de pré-validation
              {d.newEndDate && (
                <>
                  {' '}— nouvelle fin demandée&nbsp;: <strong>{formatMediumFr(d.newEndDate)}</strong>
                  {d.newEndPart === 'MORNING' && ' (matin)'}
                  {d.newChargedQuantity != null && ` · ${formatDaysFr(d.newChargedQuantity)} décompté${d.newChargedQuantity >= 2 ? 's' : ''}`}
                </>
              )}
              .
            </Alert>
          );
        })()}

        {isOwner && (
          <OwnerActions
            leaveCreationEnabled={leaveCreationEnabled}
            requestId={request.id}
            status={request.status}
            startDate={request.startDate}
            endDate={request.endDate}
            canShorten={canShorten(request.startDate, todayISO(user.timezone))}
            started={hasStarted(request.startDate, todayISO(user.timezone))}
          />
        )}
      </Card>

      <HandoverPanel key={`${handover.requestVersion}:${handover.status}:${handover.requestedAt}`} data={handover} />

      {/* Chaîne de pré-validation */}
      {request.approvalSteps.length > 0 && (
        <Card className="p-5">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide mb-3">Pré-validation</h2>
          <ul className="space-y-2.5">
            {request.approvalSteps
              .filter((s) => s.status !== 'OBSOLETE')
              .map((s) => (
                <li key={s.id} className="flex items-center gap-3">
                  <Avatar {...avatarPropsFor(s.approver)} size="sm" />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">
                      {s.approver.displayName ?? `${s.approver.firstName} ${s.approver.lastName}`}
                      {s.delegatedFromUserId && <span className="text-muted font-normal"> (par délégation)</span>}
                    </p>
                    {s.comment && <p className="text-sm text-muted">« {s.comment} »</p>}
                  </div>
                  {s.status === 'PENDING' && (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-warning">
                      <Clock className="h-3.5 w-3.5" aria-hidden /> À pré-valider
                    </span>
                  )}
                  {s.status === 'APPROVED' && (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success">
                      <CircleCheck className="h-3.5 w-3.5" aria-hidden /> Pré-validé
                    </span>
                  )}
                  {s.status === 'REJECTED' && (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-danger">
                      <CircleX className="h-3.5 w-3.5" aria-hidden /> Non pré-validé
                    </span>
                  )}
                </li>
              ))}
          </ul>
        </Card>
      )}

      {/* Chronologie */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-muted uppercase tracking-wide mb-4">Chronologie</h2>
        <ol className="relative space-y-4 before:absolute before:left-[0.9rem] before:top-1 before:bottom-1 before:w-px before:bg-line">
          {request.events.map((e) => {
            const meta = EVENT_LABELS[e.type] ?? { label: e.type, icon: <Clock className="h-3.5 w-3.5" /> };
            const comment = (e.data as { comment?: string | null })?.comment;
            return (
              <li key={e.id} className="flex gap-3 relative">
                <span className={cn('h-7 w-7 rounded-full bg-raised border border-line inline-flex items-center justify-center shrink-0 z-[1]', meta.tone ?? 'text-muted')}>
                  {meta.icon}
                </span>
                <div className="pt-0.5">
                  <p className="text-sm font-medium">{meta.label}</p>
                  <p className="text-xs text-muted">{dtFmt.format(e.createdAt)}
                    {e.type.startsWith('handover_') && e.actorId && handoverActorNames.has(e.actorId)
                      && <> · {handoverActorNames.get(e.actorId)}</>}
                  </p>
                  {comment && <p className="text-sm text-muted mt-1">« {comment} »</p>}
                </div>
              </li>
            );
          })}
        </ol>
      </Card>
    </div>
  );
}
