import { invalidateHandover } from './handover';
// Offboarding : désactivation cohérente d'un utilisateur (spec 02).
//
// Au moment où un utilisateur passe à DISABLED, on traite les effets de bord :
//   - approvalSteps PENDING dont il est l'approbateur → réaffectées (délégation puis hiérarchie) ;
//   - LeaveRequest futures dont il est le demandeur → annulées et soldes restitués (Décision David 2026-10-02) ;
//   - Delegation où il est delegator ou delegate → inactivees ;
//   - LeaveBalanceAccount → gelés (frozen=true, solde conservé) ;
//   - Session → purgées.
//
// Idempotent : User.offboardingProcessedAt marque le traitement déjà effectué.
// Décision David 2026-10-02 : annulation et restitution sur les comptes du partant,
// job nocturne, notification Message + Notification.

import { Prisma } from '@/generated/prisma/client';
import { todayISO, formatRangeFr } from '@/lib/dates';
import { notify } from './notify';
import { audit } from './audit';
import { DomainError, notFound } from './errors';
import { withSerializable, addRequestEvent } from './leave-requests';
import { type LeaveRequestStatus } from '@/server/domain/state';
import { nextStatus } from './request-state';
import { reverseOutstanding } from './balances';
import { permissionArrayContains } from '@/server/acl/json-filter';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { setAccountStatus } from './identity-admin';
import { reassignBalanceAdjustmentsForOffboardedApprover } from './balance-adjustments';

type Tx = Prisma.TransactionClient;

export interface OffboardingResult {
  orphanApprovalSteps: number;
  reassignedBalanceAdjustments: number;
  orphanedBalanceAdjustments: number;
  cancelledRequests: number;
  straddlingRequests: { id: string; startDate: string; endDate: string; status: string }[];
  revokedDelegations: number;
  frozenAccounts: number;
  purgedSessions: number;
}

export interface OffboardingInput {
  /** Date d'effet de la désactivation (date civile ISO). Défaut : aujourd'hui. */
  effectiveDate?: string;
  /** Motif libre tracé dans l'audit. */
  reason?: string;
  /** Usage interne avant anonymisation : évite un message contenant le nom. */
  suppressNotification?: boolean;
}

/**
 * Désactive `userId` et traite tous les effets de bord associés.
 * Idempotent : si déjà traité (offboardingProcessedAt non null) → no-op.
 * Transaction sérialisable globale.
 */
export async function offboardUser(
  targetId: string,
  actorId: string,
  organizationId: string,
  input: OffboardingInput = {},
): Promise<OffboardingResult> {
  const actorPermissions = await getFreshEffectivePermissions(actorId);
  if (!actorPermissions?.has('user.manage')) {
    throw new DomainError('forbidden', 'Permission « user.manage » requise.', 403);
  }
  const effectiveDate = input.effectiveDate ?? todayISO();

  return withSerializable(async (tx) => {
    const target = await tx.user.findFirst({
      where: { id: targetId, organizationId, deletedAt: null },
      include: {
        organization: { select: { id: true, name: true } },
        managedTeams: {
          where: { organizationId },
          select: { id: true, name: true },
        },
      },
    });
    if (!target) throw notFound('Utilisateur');
    const actor = await tx.user.findFirst({
      where: { id: actorId, organizationId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!actor) throw notFound('Acteur');
    if (target.isSuperAdmin) {
      throw new DomainError('super_admin', 'Un super-admin ne peut pas être offboardé (bypass total).');
    }
    if (target.offboardingProcessedAt) {
      // Déjà traité — idempotence.
      return {
        orphanApprovalSteps: 0,
        reassignedBalanceAdjustments: 0,
        orphanedBalanceAdjustments: 0,
        cancelledRequests: 0,
        straddlingRequests: [],
        revokedDelegations: 0,
        frozenAccounts: 0,
        purgedSessions: 0,
      };
    }
    // Le balayage nocturne répare précisément les comptes déjà passés à
    // DISABLED par une ancienne UI ou une écriture directe en base.
    if (target.status !== 'ACTIVE' && target.status !== 'DISABLED') {
      throw new DomainError('invalid_status', `Statut non traitable (${target.status}).`);
    }

    const result: OffboardingResult = {
      orphanApprovalSteps: 0,
      reassignedBalanceAdjustments: 0,
      orphanedBalanceAdjustments: 0,
      cancelledRequests: 0,
      straddlingRequests: [],
      revokedDelegations: 0,
      frozenAccounts: 0,
      purgedSessions: 0,
    };

    // 1. ApprovalSteps PENDING dont le target est approbateur → réaffectation.
    const orphanSteps = await tx.approvalStep.findMany({
      where: {
        approverUserId: targetId,
        status: 'PENDING',
        leaveRequest: { organizationId },
      },
      include: { leaveRequest: { select: { id: true, organizationId: true, userId: true } } },
    });
    for (const step of orphanSteps) {
      const reassigned = await reassignApprovalStep(tx, step, targetId);
      if (reassigned) {
        result.orphanApprovalSteps++;
        await addRequestEvent(tx, step.leaveRequestId, 'approval_reassigned', actorId, {
          stepId: step.id,
          oldApproverId: targetId,
          newApproverId: reassigned,
          reason: 'approver_offboarded',
        });
      }
    }

    // 2. Demandes de correction de solde assignées → autre manager
    // opérationnel. L'administration est seulement alertée si aucun manager
    // éligible n'existe ; elle ne reçoit pas le droit de décider implicitement.
    const balanceReassignments =
      await reassignBalanceAdjustmentsForOffboardedApprover(tx, {
        organizationId,
        offboardedApproverId: targetId,
        actorId,
      });
    result.reassignedBalanceAdjustments = balanceReassignments.reassigned;
    result.orphanedBalanceAdjustments = balanceReassignments.orphaned;

    // 3. LeaveRequest futures du target → annulation et restitution.
    const futureRequests = await tx.leaveRequest.findMany({
      where: {
        organizationId,
        userId: targetId,
        status: { in: ['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
        startDate: { gte: effectiveDate },
      },
    });
    for (const req of futureRequests) {
      const newStatus = nextStatus(req.status as LeaveRequestStatus, 'offboard_cancel');
      const cancelled = await tx.leaveRequest.update({
        where: { id: req.id, version: req.version },
        data: { status: newStatus, version: { increment: 1 } },
      });
      await tx.approvalStep.updateMany({
        where: { leaveRequestId: req.id, status: 'PENDING' },
        data: { status: 'OBSOLETE' },
      });
      await invalidateHandover(tx, req, cancelled, actorId);
      await reverseOutstanding(tx, {
        requestId: req.id,
        debitType: 'RESERVATION',
        reversalType: 'RESERVATION_RELEASE',
        actorId,
        reason: 'Départ de la personne',
      });
      await reverseOutstanding(tx, {
        requestId: req.id,
        debitType: 'CONSUMPTION',
        reversalType: 'RESTITUTION',
        actorId,
        reason: 'Départ de la personne',
      });
      await addRequestEvent(tx, req.id, 'cancelled_on_offboard', actorId, { effectiveDate });
      result.cancelledRequests++;
    }

    // 3b. Demandes à cheval (straddling) : laissées intactes, listées pour traitement manuel.
    const straddlingRequests = await tx.leaveRequest.findMany({
      where: {
        organizationId,
        userId: targetId,
        status: { in: ['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
        startDate: { lt: effectiveDate },
        endDate: { gte: effectiveDate },
      },
      select: { id: true, startDate: true, endDate: true, status: true },
    });
    result.straddlingRequests = straddlingRequests.map((r) => ({
      id: r.id,
      startDate: r.startDate,
      endDate: r.endDate,
      status: r.status,
    }));

    // 4. Delegations où le target est delegator ou delegate → révoquées.
    const delegations = await tx.delegation.findMany({
      where: {
        active: true,
        delegator: { organizationId },
        delegate: { organizationId },
        OR: [{ delegatorId: targetId }, { delegateId: targetId }],
      },
    });
    if (delegations.length > 0) {
      await tx.delegation.updateMany({
        where: { id: { in: delegations.map((d) => d.id) } },
        data: { active: false },
      });
      result.revokedDelegations = delegations.length;
    }

    // 5. LeaveBalanceAccount → gelés (solde conservé, plus d'ACCRUAL/ALLOCATION).
    const accounts = await tx.leaveBalanceAccount.findMany({
      where: {
        userId: targetId,
        user: { organizationId },
        leaveType: { organizationId },
        frozen: false,
      },
    });
    if (accounts.length > 0) {
      const now = new Date();
      await tx.leaveBalanceAccount.updateMany({
        where: { id: { in: accounts.map((a) => a.id) } },
        data: { frozen: true, frozenAt: now },
      });
      result.frozenAccounts = accounts.length;
    }

    // 6. Sessions → purgées (sécurité immédiate).
    const sessions = await tx.session.deleteMany({ where: { userId: targetId } });
    result.purgedSessions = sessions.count;

    // 7. Désactivation + marquage. Sur l'hôte de l'autorité, le sujet partagé est
    // désactivé dans la MÊME transaction : un départ ne laisse pas derrière lui un
    // compte encore authentifiable dans l'autre environnement. En DEV, l'effet
    // reste local (aucune portée sur PROD).
    await setAccountStatus({ userId: targetId, organizationId, active: false, tx });
    await tx.user.update({
      where: { id: targetId },
      data: { offboardingProcessedAt: new Date() },
    });

    // 8. Notifications : Message in-app au manager + Notification système aux approbateurs réaffectés.
    if (target.managerId && !input.suppressNotification) {
      const manager = await tx.user.findFirst({
        where: { id: target.managerId, organizationId },
        select: { id: true, status: true, firstName: true, lastName: true },
      });
      if (manager?.status === 'ACTIVE') {
        // Un brouillon n'est pas une absence : le responsable n'en apprend rien.
        const announced = futureRequests.filter((r) => r.status !== 'DRAFT');
        const datesStr = announced.length > 0 ? ` (${announced.map((r) => formatRangeFr(r.startDate, r.endDate)).join(', ')})` : '';
        const straddlingStr = result.straddlingRequests.length > 0
          ? ` ${result.straddlingRequests.length} absence(s) déjà commencée(s) restent à traiter par l’administration.`
          : '';
        await tx.message.create({
          data: {
            organizationId: target.organizationId,
            senderId: actorId,
            recipientId: manager.id,
            subject: `Offboarding de ${target.firstName} ${target.lastName}`,
            body: `Le compte de ${target.firstName} ${target.lastName} a été désactivé. ` +
              `${announced.length} absence(s) à venir ont été annulées et restituées sur ses propres comptes${datesStr}. ` +
              `${result.reassignedBalanceAdjustments} correction(s) de solde réaffectée(s), ` +
              `${result.frozenAccounts} compte(s) de solde gelé(s).${straddlingStr}`,
            sentAt: new Date(),
          },
        });
      }
    }
    for (const step of orphanSteps) {
      const reassigned = step.delegatedFromUserId ?? null;
      // Notification légère aux nouveaux approbateurs (via l'événement déjà journalisé).
      // On notifie via le mécanisme standard si la réaffectation a eu lieu.
      void reassigned;
    }

    // 9. Audit détaillé.
    await audit(
      {
        organizationId: target.organizationId,
        actorId,
        action: 'user.deactivate',
        subjectType: 'user',
        subjectId: targetId,
        data: {
          effectiveDate,
          reason: input.reason ?? null,
          cancelledRequests: result.cancelledRequests,
          straddlingRequests: result.straddlingRequests.map((r) => r.id),
          revokedDelegations: result.revokedDelegations,
          frozenAccounts: result.frozenAccounts,
          purgedSessions: result.purgedSessions,
          orphanApprovalSteps: result.orphanApprovalSteps,
          reassignedBalanceAdjustments: result.reassignedBalanceAdjustments,
          orphanedBalanceAdjustments: result.orphanedBalanceAdjustments,
        } as unknown as Prisma.InputJsonValue,
      },
      tx,
    );

    return result;
  });
}

/**
 * Réaffecte une ApprovalStep orpheline : délégation active du target,
 * sinon manager du target, sinon admin de l'organisation.
 */
async function reassignApprovalStep(
  tx: Tx,
  step: { id: string; leaveRequestId: string; leaveRequest: { organizationId: string; userId: string } },
  offboardedId: string,
): Promise<string | null> {
  // Délégation active de l'approbateur offboardé (un niveau, pas vers le demandeur).
  const now = new Date();
  const delegation = await tx.delegation.findFirst({
    where: {
      active: true,
      delegatorId: offboardedId,
      delegator: { organizationId: step.leaveRequest.organizationId },
      delegate: { organizationId: step.leaveRequest.organizationId },
      startsAt: { lte: now },
      endsAt: { gte: now },
    },
  });
  let newApproverId: string | null = null;
  if (delegation && delegation.delegateId !== step.leaveRequest.userId) {
    const delegate = await tx.user.findFirst({
      where: {
        id: delegation.delegateId,
        organizationId: step.leaveRequest.organizationId,
      },
      select: { id: true, status: true },
    });
    if (delegate?.status === 'ACTIVE') newApproverId = delegate.id;
  }
  if (!newApproverId) {
    const target = await tx.user.findFirst({
      where: {
        id: offboardedId,
        organizationId: step.leaveRequest.organizationId,
      },
      select: { managerId: true },
    });
    if (target?.managerId && target.managerId !== step.leaveRequest.userId) {
      const manager = await tx.user.findFirst({
        where: {
          id: target.managerId,
          organizationId: step.leaveRequest.organizationId,
        },
        select: { id: true, status: true },
      });
      if (manager?.status === 'ACTIVE') newApproverId = manager.id;
    }
  }
  if (!newApproverId) {
    const admin = await tx.user.findFirst({
      where: {
        organizationId: step.leaveRequest.organizationId,
        status: 'ACTIVE',
        deletedAt: null,
        // Comme la délégation et le responsable : jamais vers le demandeur,
        // qui ne peut pas pré-valider sa propre demande.
        id: { notIn: [offboardedId, step.leaveRequest.userId] },
        OR: [
          { isSuperAdmin: true },
          {
            roleAssignments: {
              some: {
                role: {
                  organizationId: step.leaveRequest.organizationId,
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
    newApproverId = admin?.id ?? null;
  }
  if (!newApproverId) return null;

  await tx.approvalStep.update({
    where: { id: step.id },
    data: { approverUserId: newApproverId, delegatedFromUserId: offboardedId },
  });
  await notify(
    {
      userId: newApproverId,
      type: 'approval_reassigned',
      title: 'Pré-validation réaffectée',
      body: "Une pré-validation vous a été réaffectée suite au départ d'un responsable.",
      actionUrl: `/validations/${step.leaveRequestId}`,
      sourceKey: `reassign:${step.id}:${offboardedId}`,
    },
    tx,
  );
  return newApproverId;
}
