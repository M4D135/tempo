// Raccourcissement d'une demande de congé approuvée (spec 03).
//
// Deux étapes, comme l'annulation d'une demande approuvée :
//   requestShortening  APPROVED → SHORTEN_PENDING  (demande du collaborateur)
//   decideShortening   SHORTEN_PENDING → APPROVED  (approbateur : applique ou refuse)
//
// Garde temporelle : impossible de raccourcir un congé déjà commencé
// (startDate < today). Violation maximumConsecutiveDays → rejet fail-fast.
// Transactions sérialisables + verrou optimiste (version), comme leave-requests.

import { periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from './leave-period';
import { Prisma } from '@/generated/prisma/client';
import type { LeaveRequest } from '@/generated/prisma/client';
import type { SafeUser as User } from '@/server/auth';
import { assertISODate, formatRangeFr, todayISO } from '@/lib/dates';
import { computeDuration, validateParts, type DayPart } from '@/server/domain/duration';
import { type LeaveRequestStatus, hasStarted } from '@/server/domain/state';
import { asDomainError, nextStatus } from './request-state';
import { netByAccount, postTransaction, reverseOutstanding, routeDebit } from './balances';
import { getActivePolicy, getHolidaysFor, getScheduleFor } from './context';
import { DomainError, forbidden, notFound } from './errors';
import { addRequestEvent, currentDirectLeaveReason, informDirectLeaveChange, withSerializable } from './leave-requests';
import { invalidateHandover } from './handover';
import { audit } from './audit';
import { notify } from './notify';
import { checkPermission } from '@/server/acl/engine';
import { permissionArrayContains } from '@/server/acl/json-filter';

type Tx = Prisma.TransactionClient;

export interface ShortenInput {
  /** Nouvelle date de fin (date civile ISO YYYY-MM-DD, antérieure ou égale). */
  newEndDate: string;
  /** Nouvelle partie de fin (FULL ou MORNING). */
  newEndPart: DayPart;
}

/** Garde temporelle : true si la demande n'a pas encore commencé. */
export function canShorten(startDate: string, todayIso: string = todayISO()): boolean {
  return !hasStarted(startDate, todayIso);
}

/**
 * Compare la borne de fin réelle d'une absence.
 * MORNING se termine avant FULL/AFTERNOON le même jour. Une demande de
 * raccourcissement doit déplacer cette borne strictement vers l'arrière :
 * une extension ou un no-op ne doit jamais atteindre le recalcul comptable.
 */
export function isStrictlyEarlierEnd(
  currentEndDate: string,
  currentEndPart: DayPart,
  nextEndDate: string,
  nextEndPart: DayPart,
): boolean {
  assertISODate(currentEndDate);
  assertISODate(nextEndDate);
  if (nextEndDate !== currentEndDate) return nextEndDate < currentEndDate;
  const rank = (part: DayPart) => part === 'MORNING' ? 0 : 1;
  return rank(nextEndPart) < rank(currentEndPart);
}

/**
 * Grand livre d'un raccourcissement appliqué : restitution exacte de
 * l'ancienne consommation, puis consommation de la durée raccourcie. Une
 * demande APPROVED porte normalement une CONSUMPTION, pas une réservation ;
 * la branche réservation garde la compatibilité avec d'anciennes données ou
 * un flux interrompu. Partagé par la décision d'un approbateur et par le
 * raccourcissement direct d'un titulaire exempté de pré-validation.
 */
async function applyShortenedLedger(
  tx: Tx,
  input: {
    requestId: string;
    request: Pick<LeaveRequest, 'organizationId' | 'userId' | 'leaveTypeId'>;
    duration: { breakdown: Array<{ date: string; charged: number }> };
    actorId: string;
    reason: string;
  },
): Promise<void> {
  const { requestId: id, request, duration, actorId } = input;
  const oldConsumptions = await netByAccount(tx, id, 'CONSUMPTION', 'RESTITUTION');
  const hadConsumption = [...oldConsumptions.values()].some(({ net }) => net < 0);
  await reverseOutstanding(tx, {
    requestId: id,
    debitType: 'CONSUMPTION',
    reversalType: 'RESTITUTION',
    actorId,
    reason: input.reason,
  });
  await reverseOutstanding(tx, {
    requestId: id,
    debitType: 'RESERVATION',
    reversalType: 'RESERVATION_RELEASE',
    actorId,
  });
  if (!hadConsumption) return;
  const { config } = await organizationLeavePeriod(tx, request.organizationId);
  const byYear = new Map<number, { quantity: number; firstDate: string }>();
  for (const day of duration.breakdown) {
    if (day.charged <= 0) continue;
    const year = periodYearForDate(day.date, config);
    const entry = byYear.get(year) ?? { quantity: 0, firstDate: day.date };
    entry.quantity += day.charged;
    byYear.set(year, entry);
  }
  for (const [year, entry] of byYear) {
    const routed = await routeDebit(tx, {
      userId: request.userId,
      leaveTypeId: request.leaveTypeId,
      year,
      quantity: entry.quantity,
    });
    for (const part of routed) {
      await postTransaction(tx, {
        accountId: part.account.id,
        requestId: id,
        type: 'CONSUMPTION',
        quantity: -part.quantity,
        effectiveDate: entry.firstDate,
        reason: 'Consommation recalculée après raccourcissement',
        createdById: actorId,
      });
    }
  }
}

/** Choix de l'approbateur du raccourcissement — même logique que requestCancellation. */
async function pickShorteningApprover(
  tx: Tx,
  request: LeaveRequest & { approvalSteps: { approverUserId: string; status: string; sequence: number }[] },
  requesterId: string,
  organizationId: string,
): Promise<{ approverId: string; delegatedFromUserId: string | null }> {
  const isUsable = async (candidateId: string | null): Promise<string | null> => {
    if (!candidateId || candidateId === requesterId) return null;
    const candidate = await tx.user.findFirst({
      where: { id: candidateId, organizationId },
      select: { id: true, status: true },
    });
    return candidate?.status === 'ACTIVE' ? candidate.id : null;
  };

  const lastApprover = request.approvalSteps
    .filter((s) => s.status === 'APPROVED')
    .sort((a, b) => b.sequence - a.sequence)[0];
  let approverId = await isUsable(lastApprover?.approverUserId ?? null);
  if (!approverId) {
    const requester = await tx.user.findFirst({
      where: { id: requesterId, organizationId },
      select: { managerId: true },
    });
    approverId = await isUsable(requester?.managerId ?? null);
  }
  if (!approverId) {
    const admin = await tx.user.findFirst({
      where: {
        organizationId,
        status: 'ACTIVE',
        id: { not: requesterId },
        OR: [
          { isSuperAdmin: true },
          {
            roleAssignments: {
              some: {
                role: {
                  organizationId,
                  permissions: {
                    array_contains: permissionArrayContains('request.approve.any'),
                  },
                },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
    approverId = admin?.id ?? null;
  }
  if (!approverId) throw new DomainError('no_approver', 'Aucun approbateur disponible pour le raccourcissement.');

  // Délégation active (un niveau, jamais vers le demandeur).
  let delegatedFromUserId: string | null = null;
  const now = new Date();
  const delegation = await tx.delegation.findFirst({
    where: {
      active: true,
      delegatorId: approverId,
      delegator: { organizationId },
      delegate: { organizationId },
      startsAt: { lte: now },
      endsAt: { gte: now },
    },
  });
  if (delegation && delegation.delegateId !== requesterId) {
    const delegate = await tx.user.findFirst({
      where: { id: delegation.delegateId, organizationId },
      select: { id: true, status: true },
    });
    if (delegate?.status === 'ACTIVE') {
      delegatedFromUserId = approverId;
      approverId = delegate.id;
    }
  }
  return { approverId, delegatedFromUserId };
}

export async function requestShortening(
  user: User,
  id: string,
  input: ShortenInput,
): Promise<LeaveRequest> {
  assertISODate(input.newEndDate);
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
      include: { approvalSteps: true, leaveType: true },
    });
    if (!request) throw notFound('Demande');
    if (request.userId !== user.id) throw forbidden();
    if (request.status !== 'APPROVED') {
      throw new DomainError('invalid_status', 'Seules les demandes pré-validées peuvent être raccourcies.');
    }

    // Garde temporelle : pas de raccourcissement d'un congé déjà commencé.
    if (!canShorten(request.startDate)) {
      throw new DomainError('past_request', 'Impossible de modifier un congé déjà commencé.');
    }

    // La nouvelle fin doit effectivement raccourcir (et rester cohérente avec le début).
    try {
      validateParts(request.startDate, input.newEndDate, request.startPart, input.newEndPart);
    } catch (error) {
      throw asDomainError(error);
    }
    if (input.newEndDate < request.startDate) {
      throw new DomainError('invalid_range', 'La nouvelle date de fin est antérieure au début.');
    }
    if (!isStrictlyEarlierEnd(
      request.endDate,
      request.endPart,
      input.newEndDate,
      input.newEndPart,
    )) {
      throw new DomainError(
        'not_a_shortening',
        'La nouvelle fin doit être strictement antérieure à la fin actuelle.',
      );
    }

    // Recalcul de la quantité facturée avec schedule + holidays du contexte.
    const schedule = await getScheduleFor(user.id, tx);
    const holidays = await getHolidaysFor(user.id, { start: request.startDate, end: input.newEndDate }, tx, { requireYears: true });
    const duration = computeDuration({
      startDate: request.startDate,
      endDate: input.newEndDate,
      startPart: request.startPart,
      endPart: input.newEndPart,
      schedule,
      holidays,
    });
    const newCharged = duration.chargedDays;

    // Politique : maximumConsecutiveDays (fail-fast, pas de re-soumission).
    const policy = await getActivePolicy(request.leaveTypeId, tx, request.startDate);
    if (policy?.maximumConsecutiveDays != null && newCharged > Number(policy.maximumConsecutiveDays)) {
      throw new DomainError(
        'policy_violation',
        `Le raccourcissement dépasse le maximum de ${Number(policy.maximumConsecutiveDays)} jours consécutifs.`,
      );
    }

    const target = nextStatus(request.status as LeaveRequestStatus, 'request_shortening');
    const newVersion = request.version + 1;

    // Étapes PENDING éventuelles → OBSOLETE (une APPROVED n'en a normalement pas, mais par sûreté).
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: 'OBSOLETE' },
    });

    // Titulaire exempté de pré-validation (responsable ou mode confiance) :
    // le raccourcissement s'applique directement, sans approbateur. Un
    // administrateur seul, sans N+1, n'est donc jamais bloqué.
    const directReason = await currentDirectLeaveReason(tx, user);
    if (directReason) {
      const applied = nextStatus(target, 'approve_shortening');
      const updated = await tx.leaveRequest.update({
        where: { id, version: request.version },
        data: {
          status: applied,
          version: newVersion,
          endDate: input.newEndDate,
          endPart: input.newEndPart,
          chargedQuantity: newCharged,
        },
      });
      await applyShortenedLedger(tx, { requestId: id, request, duration, actorId: user.id, reason: 'Raccourcissement direct, sans pré-validation' });
      await invalidateHandover(tx, request, updated, user.id);
      await addRequestEvent(tx, id, 'shorten_approved', user.id, {
        direct: true,
        reason: directReason,
        comment: 'Raccourcissement enregistré directement, sans pré-validation.',
        oldEndDate: request.endDate,
        oldEndPart: request.endPart,
        oldChargedQuantity: Number(request.chargedQuantity),
        newEndDate: input.newEndDate,
        newEndPart: input.newEndPart,
        newChargedQuantity: newCharged,
      });
      if (request.backupUserId) {
        const backup = await tx.user.findFirst({
          where: { id: request.backupUserId, organizationId: request.organizationId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (backup) {
          await notify({
            userId: backup.id,
            type: 'shortening_approved',
            title: 'Absence raccourcie',
            body: `${user.firstName} ${user.lastName} — ${formatRangeFr(request.startDate, input.newEndDate)}.`,
            actionUrl: `/demandes/${id}`,
            sourceKey: `shortendecision:${id}:v${newVersion}:${backup.id}`,
          }, tx);
        }
      }
      const informed = await informDirectLeaveChange(tx, {
        owner: user,
        request: { id, startDate: request.startDate, endDate: input.newEndDate, leaveTypeLabel: request.leaveType.label },
        kind: 'shortened',
        sourceKey: `directshorten:${id}:v${newVersion}`,
      });
      await audit(
        {
          organizationId: request.organizationId,
          actorId: user.id,
          action: 'leave_request.shorten_direct',
          subjectType: 'leave_request',
          subjectId: id,
          data: {
            reason: directReason,
            oldEndDate: request.endDate,
            newEndDate: input.newEndDate,
            oldChargedQuantity: Number(request.chargedQuantity),
            newChargedQuantity: newCharged,
            informed: informed.userIds.length,
            administratorsInformed: informed.administratorsInformed,
          },
        },
        tx,
      );
      return updated;
    }

    const { approverId, delegatedFromUserId } = await pickShorteningApprover(
      tx,
      request as LeaveRequest & { approvalSteps: { approverUserId: string; status: string; sequence: number }[] },
      user.id,
      request.organizationId,
    );
    const maxSeq = Math.max(0, ...request.approvalSteps.map((s) => s.sequence));
    await tx.approvalStep.create({
      data: {
        leaveRequestId: id,
        sequence: maxSeq + 1,
        approverUserId: approverId,
        delegatedFromUserId,
        requestVersion: newVersion,
      },
    });

    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, version: newVersion },
    });

    // Journal : on conserve les anciennes valeurs pour la décision ultérieure.
    await addRequestEvent(tx, id, 'shorten_requested', user.id, {
      oldEndDate: request.endDate,
      oldEndPart: request.endPart,
      oldChargedQuantity: Number(request.chargedQuantity),
      newEndDate: input.newEndDate,
      newEndPart: input.newEndPart,
      newChargedQuantity: newCharged,
      approverId,
    });

    await notify(
      {
        userId: approverId,
        type: 'shortening_requested',
        title: 'Raccourcissement à pré-valider',
        body: `${user.firstName} ${user.lastName} souhaite raccourcir son absence ${formatRangeFr(request.startDate, request.endDate)}.`,
        actionUrl: `/validations/${id}`,
        sourceKey: `shorten:${id}:v${newVersion}`,
      },
      tx,
    );

    await audit(
      {
        organizationId: request.organizationId,
        actorId: user.id,
        action: 'leave_request.request_shortening',
        subjectType: 'leave_request',
        subjectId: id,
      },
      tx,
    );
    return updated;
  });
}

export async function decideShortening(
  approver: User,
  id: string,
  expectedVersion: number,
  approve: boolean,
  comment?: string | null,
): Promise<LeaveRequest> {
  if (!approve && !comment?.trim()) {
    throw new DomainError('comment_required', 'Expliquez pourquoi le raccourcissement est refusé.');
  }
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: approver.organizationId },
      include: {
        leaveType: true,
        events: { where: { type: 'shorten_requested' }, orderBy: { createdAt: 'desc' }, take: 1 },
        user: { select: { id: true, firstName: true, lastName: true, managerId: true } },
        approvalSteps: { where: { status: 'PENDING' }, orderBy: { sequence: 'asc' } },
      },
    });
    if (!request) throw notFound('Demande');
    if (request.status !== 'SHORTEN_PENDING') {
      throw new DomainError('invalid_status', 'Cette demande n’est pas en attente de raccourcissement.');
    }
    if (request.version !== expectedVersion) {
      throw new DomainError('version_mismatch', 'La demande a été modifiée par ailleurs. Rechargez.');
    }
    if (request.userId === approver.id) {
      throw forbidden('Vous ne pouvez pas décider de votre propre raccourcissement.');
    }
    const currentStep = request.approvalSteps.find((step) => step.requestVersion === request.version);
    if (!currentStep) {
      throw new DomainError('no_pending_step', 'Aucune étape de pré-validation active pour ce raccourcissement.');
    }
    const assigned = currentStep.approverUserId === approver.id;
    const canApproveTeam = await checkPermission(approver.id, 'request.approve.team');
    const canApproveAny = await checkPermission(approver.id, 'request.approve.any');
    if ((assigned && !canApproveTeam && !canApproveAny) || (!assigned && !canApproveAny)) {
      throw forbidden('Cette pré-validation est assignée à une autre personne.');
    }

    const newVersion = request.version + 1;
    const action = approve ? 'approve_shortening' : 'reject_shortening';
    const target = nextStatus(request.status as LeaveRequestStatus, action);

    // Étape d'approbation courante → statut terminal.
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: approve ? 'APPROVED' : 'REJECTED', actedById: approver.id, actedAt: new Date(), comment: comment ?? null },
    });

    let updated: LeaveRequest;
    if (approve) {
      const ev = request.events[0];
      const data = (ev?.data ?? {}) as {
        newEndDate?: string;
        newEndPart?: DayPart;
        newChargedQuantity?: number;
        oldChargedQuantity?: number;
      };
      if (!data.newEndDate || !data.newEndPart || data.newChargedQuantity == null) {
        throw new DomainError('missing_shorten_data', 'Données de raccourcissement introuvables.');
      }
      const [schedule, holidays] = await Promise.all([
        getScheduleFor(request.userId, tx),
        getHolidaysFor(request.userId, { start: request.startDate, end: data.newEndDate }, tx, { requireYears: true }),
      ]);
      const shortenedDuration = computeDuration({
        startDate: request.startDate,
        endDate: data.newEndDate,
        startPart: request.startPart,
        endPart: data.newEndPart,
        schedule,
        holidays,
      });

      updated = await tx.leaveRequest.update({
        where: { id, version: request.version },
        data: {
          status: target,
          version: newVersion,
          endDate: data.newEndDate,
          endPart: data.newEndPart,
          chargedQuantity: shortenedDuration.chargedDays,
        },
      });

      await applyShortenedLedger(tx, { requestId: id, request, duration: shortenedDuration, actorId: approver.id, reason: 'Raccourcissement pré-validé' });
    } else {
      updated = await tx.leaveRequest.update({
        where: { id, version: request.version },
        data: { status: target, version: newVersion },
      });
    }

    await invalidateHandover(tx, request, updated, approver.id);

    await addRequestEvent(tx, id, approve ? 'shorten_approved' : 'shorten_rejected', approver.id, { comment: comment ?? null });

    // Notification au demandeur (décision verrouillée : notifier le demandeur aussi).
    await notify(
      {
        userId: request.user.id,
        type: approve ? 'shortening_approved' : 'shortening_rejected',
        title: approve ? 'Raccourcissement pré-validé' : 'Raccourcissement non pré-validé',
        body: approve
          ? `Votre absence a été raccourcie — nouvelle fin ${formatRangeFr(request.startDate, updated.endDate)}.`
          : `Votre demande de raccourcissement a été refusée.${comment ? ` Motif : ${comment}` : ''}`,
        actionUrl: `/demandes/${id}`,
        sourceKey: `shortendecision:${id}:v${newVersion}`,
      },
      tx,
    );

    // Notification au backup et au manager (s'ils existent et sont actifs).
    const notifyIfActive = async (userId: string | null | undefined) => {
      if (!userId) return;
      const u = await tx.user.findFirst({
        where: { id: userId, organizationId: approver.organizationId },
        select: { id: true, status: true },
      });
      if (u?.status !== 'ACTIVE') return;
      await notify(
        {
          userId: u.id,
          type: approve ? 'shortening_approved' : 'shortening_rejected',
          title: approve ? 'Absence raccourcie' : 'Raccourcissement refusé',
          body: `${request.user.firstName} ${request.user.lastName} — ${formatRangeFr(request.startDate, updated.endDate)}.`,
          actionUrl: `/demandes/${id}`,
          sourceKey: `shortendecision:${id}:v${newVersion}:${u.id}`,
        },
        tx,
      );
    };
    await notifyIfActive(request.backupUserId);
    await notifyIfActive(request.user.managerId);

    await audit(
      {
        organizationId: request.organizationId,
        actorId: approver.id,
        action: approve ? 'leave_request.shortening_approve' : 'leave_request.shortening_reject',
        subjectType: 'leave_request',
        subjectId: id,
      },
      tx,
    );
    return updated;
  });
}
