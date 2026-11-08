import { periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from './leave-period';
import { requirePersonalFeatureEnabled } from './personal-features';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { assertISODate, todayISO } from '@/lib/dates';
import {
  BalanceAdjustmentError,
  type BalanceAdjustmentDecision,
  type BalanceAdjustmentDraft,
  sameBalanceAdjustmentPayload,
  validateBalanceAdjustmentDecision,
  validateBalanceAdjustmentDraft,
} from '@/server/domain/balance-adjustment';
import { getEffectivePermissions, getFreshEffectivePermissions } from '@/server/acl/engine';
import { permissionArrayContains } from '@/server/acl/json-filter';
import { db } from '@/server/db';
import { audit } from './audit';
import { ensureAccount, postTransaction, summarizeAccount } from './balances';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { notify } from './notify';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

const DETAIL_INCLUDE = {
  requester: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
      status: true,
    },
  },
  approver: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
      status: true,
    },
  },
  decidedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
    },
  },
  leaveType: {
    select: {
      id: true,
      code: true,
      label: true,
      color: true,
      active: true,
      requiresBalance: true,
    },
  },
  ledgerTransaction: {
    select: {
      id: true,
      accountId: true,
      quantity: true,
      effectiveDate: true,
      createdAt: true,
    },
  },
} satisfies Prisma.BalanceAdjustmentRequestInclude;

export type BalanceAdjustmentRequestDetail =
  Prisma.BalanceAdjustmentRequestGetPayload<{ include: typeof DETAIL_INCLUDE }>;

function domainValidationError(error: unknown): never {
  if (error instanceof BalanceAdjustmentError) {
    const status = error.code === 'already_decided' ? 409 : 422;
    throw new DomainError(error.code, error.message, status);
  }
  throw error;
}

function validateEffectiveDate(value: string): string {
  try {
    return assertISODate(value);
  } catch {
    throw new DomainError('invalid_effective_date', "La date d'effet est invalide.");
  }
}

async function requireFreshPermission(
  userId: string,
  permission: 'balance.adjustment.request.self' | 'balance.adjustment.approve.team',
): Promise<void> {
  const permissions = await getFreshEffectivePermissions(userId);
  if (!permissions?.has(permission)) {
    throw forbidden(`Permission « ${permission} » requise.`);
  }
}

async function assertPeriodWritable(
  tx: Tx,
  input: {
    organizationId: string;
    requesterId: string;
    leaveTypeId: string;
    effectiveDate: string;
  },
) {
  const { config } = await organizationLeavePeriod(tx, input.organizationId);
  const year = periodYearForDate(input.effectiveDate, config);
  const closeout = await tx.closeoutRun.findUnique({
    where: {
      organizationId_year: {
        organizationId: input.organizationId,
        year,
      },
    },
    select: { status: true },
  });
  if (closeout?.status === 'PENDING') {
    throw conflict(
      'period_closing',
      `L’année ${year} est en cours de clôture. Réessayez une fois l’opération terminée.`,
    );
  }
  if (closeout?.status === 'COMPLETED') {
    throw conflict(
      'period_closed',
      `L’année ${year} est clôturée. Seule une correction administrative exceptionnelle est possible.`,
    );
  }

  const account = await tx.leaveBalanceAccount.findUnique({
    where: {
      userId_leaveTypeId_periodStart: {
        userId: input.requesterId,
        leaveTypeId: input.leaveTypeId,
        periodStart: periodBoundsForYear(year, config).periodStart,
      },
    },
  });
  if (account?.locked) {
    throw conflict(
      'period_closed',
      `Le solde ${year} est clôturé. Seule une correction administrative exceptionnelle est possible.`,
    );
  }
  if (account?.frozen) {
    throw conflict('balance_frozen', 'Ce compte de solde est gelé et ne peut plus être ajusté.');
  }
  return account;
}

async function hasApproverPermission(userId: string): Promise<boolean> {
  return (await getFreshEffectivePermissions(userId))
    ?.has('balance.adjustment.approve.team') ?? false;
}

/**
 * Choisit un chef unique et stable : manager hiérarchique, puis manager de
 * l'équipe principale. Une délégation active est appliquée sur un seul niveau.
 */
async function resolveApprover(
  tx: Tx,
  requester: {
    id: string;
    organizationId: string;
    manager: { id: string; organizationId: string; status: string } | null;
    primaryTeam: {
      active: boolean;
      organizationId: string;
      manager: { id: string; organizationId: string; status: string } | null;
    } | null;
  },
): Promise<{ approverUserId: string; delegatedFromUserId: string | null }> {
  const candidates = [
    requester.manager,
    requester.primaryTeam?.active ? requester.primaryTeam.manager : null,
  ].filter(
    (candidate, index, all): candidate is NonNullable<typeof candidate> =>
      !!candidate
      && candidate.id !== requester.id
      && candidate.status === 'ACTIVE'
      && candidate.organizationId === requester.organizationId
      && all.findIndex((other) => other?.id === candidate.id) === index,
  );

  const now = new Date();
  for (const candidate of candidates) {
    const delegation = await tx.delegation.findFirst({
      where: {
        delegatorId: candidate.id,
        active: true,
        startsAt: { lte: now },
        endsAt: { gte: now },
        delegator: { organizationId: requester.organizationId },
        delegate: {
          organizationId: requester.organizationId,
          status: 'ACTIVE',
          id: { not: requester.id },
        },
      },
      select: { delegateId: true },
      orderBy: { endsAt: 'asc' },
    });
    if (
      delegation
      && delegation.delegateId !== candidate.id
      && await hasApproverPermission(delegation.delegateId)
    ) {
      return {
        approverUserId: delegation.delegateId,
        delegatedFromUserId: candidate.id,
      };
    }
    if (await hasApproverPermission(candidate.id)) {
      return { approverUserId: candidate.id, delegatedFromUserId: null };
    }
  }

  throw new DomainError(
    'no_eligible_manager',
    'Aucun manager habilité n’est configuré pour votre compte. Demandez à l’administration de corriger votre rattachement.',
    422,
  );
}

function normalizedDraft(input: BalanceAdjustmentDraft) {
  try {
    return validateBalanceAdjustmentDraft(input);
  } catch (error) {
    domainValidationError(error);
  }
}

async function loadExistingIdempotent(
  requesterId: string,
  clientRequestId: string,
): Promise<BalanceAdjustmentRequestDetail | null> {
  return db.balanceAdjustmentRequest.findUnique({
    where: {
      requesterId_clientRequestId: { requesterId, clientRequestId },
    },
    include: DETAIL_INCLUDE,
  });
}

export async function createBalanceAdjustmentRequest(
  user: SafeUser,
  rawInput: BalanceAdjustmentDraft,
): Promise<BalanceAdjustmentRequestDetail> {
  await requireFreshPermission(user.id, 'balance.adjustment.request.self');
  const input = normalizedDraft(rawInput);
  const effectiveDate = validateEffectiveDate(input.effectiveDate);
  const replay = await loadExistingIdempotent(user.id, input.clientRequestId);
  if (replay) {
    if (sameBalanceAdjustmentPayload(replay, input)) return replay;
    throw conflict(
      'idempotency_conflict',
      'Cette soumission a déjà été utilisée avec un autre contenu.',
    );
  }

  const create = async () => withSerializable(async (tx) => {
    const period = await organizationLeavePeriod(tx, user.organizationId);
    const currentYear = periodYearForDate(todayISO(period.timezone), period.config);
    if (periodYearForDate(effectiveDate, period.config) !== currentYear) {
      throw new DomainError('current_year_only', `Une demande manager ne peut corriger que l’exercice ${currentYear} (année de début). Les exercices historiques passent par l’administration.`, 422);
    }
    const existing = await tx.balanceAdjustmentRequest.findUnique({
      where: {
        requesterId_clientRequestId: {
          requesterId: user.id,
          clientRequestId: input.clientRequestId,
        },
      },
      include: DETAIL_INCLUDE,
    });
    if (existing) {
      if (!sameBalanceAdjustmentPayload(existing, input)) {
        throw conflict(
          'idempotency_conflict',
          'Cette soumission a déjà été utilisée avec un autre contenu.',
        );
      }
      return existing;
    }

    await requirePersonalFeatureEnabled(tx, user.organizationId, user.id, 'balance_adjustments');

    const [requester, leaveType] = await Promise.all([
      tx.user.findFirst({
        where: {
          id: user.id,
          organizationId: user.organizationId,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          organizationId: true,
          manager: {
            select: { id: true, organizationId: true, status: true },
          },
          primaryTeam: {
            select: {
              active: true,
              organizationId: true,
              manager: {
                select: { id: true, organizationId: true, status: true },
              },
            },
          },
        },
      }),
      tx.leaveType.findFirst({
        where: {
          id: input.leaveTypeId,
          organizationId: user.organizationId,
          active: true,
          requiresBalance: true,
        },
        select: { id: true, label: true },
      }),
    ]);
    if (!requester) throw notFound('Collaborateur actif');
    if (!leaveType) {
      throw new DomainError(
        'invalid_leave_type',
        'Ce type d’absence ne possède pas de solde ajustable.',
        422,
      );
    }

    await assertPeriodWritable(tx, {
      organizationId: user.organizationId,
      requesterId: user.id,
      leaveTypeId: leaveType.id,
      effectiveDate,
    });
    const approver = await resolveApprover(tx, requester);

    const created = await tx.balanceAdjustmentRequest.create({
      data: {
        organizationId: user.organizationId,
        requesterId: user.id,
        leaveTypeId: leaveType.id,
        effectiveDate,
        quantity: input.quantity,
        reason: input.reason,
        clientRequestId: input.clientRequestId,
        approverUserId: approver.approverUserId,
        delegatedFromUserId: approver.delegatedFromUserId,
      },
      include: DETAIL_INCLUDE,
    });

    await audit({
      organizationId: user.organizationId,
      actorId: user.id,
      action: 'balance_adjustment.create',
      subjectType: 'balance_adjustment_request',
      subjectId: created.id,
      data: {
        requesterId: user.id,
        approverUserId: approver.approverUserId,
        delegatedFromUserId: approver.delegatedFromUserId,
        leaveTypeId: leaveType.id,
        effectiveDate,
        quantity: input.quantity,
      },
    }, tx);
    await notify({
      userId: approver.approverUserId,
      type: 'balance_adjustment_requested',
      title: 'Correction de solde à valider',
      body: `${input.quantity > 0 ? '+' : ''}${input.quantity.toLocaleString('fr-FR')} j sur ${leaveType.label}.`,
      actionUrl: `/validations/ajustements/${created.id}`,
      sourceKey: `balance-adjustment:${created.id}:submitted:v${created.version}`,
    }, tx);

    return created;
  });

  try {
    return await create();
  } catch (error) {
    // Deux requêtes strictement simultanées peuvent se rencontrer sur l'index
    // d'idempotence avant que PostgreSQL ne produise un conflit sérialisable.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await loadExistingIdempotent(user.id, input.clientRequestId);
      if (existing && sameBalanceAdjustmentPayload(existing, input)) return existing;
    }
    throw error;
  }
}

export async function listMyBalanceAdjustmentRequests(
  user: SafeUser,
): Promise<BalanceAdjustmentRequestDetail[]> {
  await requireFreshPermission(user.id, 'balance.adjustment.request.self');
  return db.balanceAdjustmentRequest.findMany({
    where: {
      organizationId: user.organizationId,
      requesterId: user.id,
    },
    include: DETAIL_INCLUDE,
    orderBy: { createdAt: 'desc' },
  });
}

export async function getBalanceAdjustmentRequest(
  viewer: SafeUser,
  id: string,
): Promise<BalanceAdjustmentRequestDetail> {
  const request = await db.balanceAdjustmentRequest.findFirst({
    where: { id, organizationId: viewer.organizationId },
    include: DETAIL_INCLUDE,
  });
  if (!request) throw notFound("Demande d'ajustement");

  const permissions = await getFreshEffectivePermissions(viewer.id);
  const canViewOwn =
    request.requesterId === viewer.id
    && permissions?.has('balance.adjustment.request.self');
  const canApproveAssigned =
    request.approverUserId === viewer.id
    && permissions?.has('balance.adjustment.approve.team');
  if (!canViewOwn && !canApproveAssigned) throw forbidden();
  return request;
}

export function balanceAdjustmentInboxWhere(user: {
  id: string;
  organizationId: string;
}) {
  return {
    organizationId: user.organizationId,
    approverUserId: user.id,
    requesterId: { not: user.id },
    status: 'PENDING' as const,
  };
}

export async function listActionableBalanceAdjustments(
  user: SafeUser,
): Promise<BalanceAdjustmentRequestDetail[]> {
  await requireFreshPermission(user.id, 'balance.adjustment.approve.team');
  return db.balanceAdjustmentRequest.findMany({
    where: balanceAdjustmentInboxWhere(user),
    include: DETAIL_INCLUDE,
    orderBy: { createdAt: 'asc' },
  });
}

export async function countActionableBalanceAdjustments(
  user: SafeUser,
): Promise<number> {
  // Constat U9 : compteur d'affichage, permissions mémoïsées pour le rendu.
  const permissions = await getEffectivePermissions(user.id);
  if (!permissions?.has('balance.adjustment.approve.team')) return 0;
  return db.balanceAdjustmentRequest.count({
    where: balanceAdjustmentInboxWhere(user),
  });
}

export interface BalanceAdjustmentReassignmentResult {
  reassigned: number;
  orphaned: number;
}

/**
 * Répare les demandes encore assignées à un manager désactivé.
 *
 * Ordre stable : délégataire actif, nouveau manager direct, N+2, manager de
 * l'équipe principale, puis premier autre profil Manager du tenant. Aucun
 * profil Administration n'est utilisé implicitement.
 */
export async function reassignBalanceAdjustmentsForOffboardedApprover(
  tx: Tx,
  input: {
    organizationId: string;
    offboardedApproverId: string;
    actorId: string;
  },
): Promise<BalanceAdjustmentReassignmentResult> {
  const [requests, offboarded, delegations, fallbackManagers, configurationAdmins] =
    await Promise.all([
      tx.balanceAdjustmentRequest.findMany({
        where: {
          organizationId: input.organizationId,
          approverUserId: input.offboardedApproverId,
          status: 'PENDING',
        },
        include: {
          requester: {
            select: {
              id: true,
              manager: {
                select: { id: true, organizationId: true, status: true },
              },
              primaryTeam: {
                select: {
                  active: true,
                  organizationId: true,
                  manager: {
                    select: { id: true, organizationId: true, status: true },
                  },
                },
              },
            },
          },
          leaveType: { select: { label: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      tx.user.findFirst({
        where: {
          id: input.offboardedApproverId,
          organizationId: input.organizationId,
        },
        select: {
          manager: {
            select: { id: true, organizationId: true, status: true },
          },
        },
      }),
      tx.delegation.findMany({
        where: {
          delegatorId: input.offboardedApproverId,
          active: true,
          startsAt: { lte: new Date() },
          endsAt: { gte: new Date() },
          delegator: { organizationId: input.organizationId },
          delegate: {
            organizationId: input.organizationId,
            status: 'ACTIVE',
          },
        },
        select: { delegateId: true },
        orderBy: { endsAt: 'asc' },
      }),
      tx.user.findMany({
        where: {
          organizationId: input.organizationId,
          status: 'ACTIVE',
          id: { not: input.offboardedApproverId },
          roleAssignments: {
            some: {
              role: {
                organizationId: input.organizationId,
                permissions: {
                  array_contains: permissionArrayContains(
                    'balance.adjustment.approve.team',
                  ),
                },
              },
            },
          },
        },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      }),
      tx.user.findMany({
        where: {
          organizationId: input.organizationId,
          status: 'ACTIVE',
          id: { not: input.offboardedApproverId },
          OR: [
            { isSuperAdmin: true },
            {
              roleAssignments: {
                some: {
                  role: {
                    organizationId: input.organizationId,
                    permissions: {
                      array_contains: permissionArrayContains('user.manage'),
                    },
                  },
                },
              },
            },
          ],
        },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

  const permissionMemo = new Map<string, boolean>();
  const eligible = async (candidateId: string, requesterId: string) => {
    if (
      candidateId === requesterId
      || candidateId === input.offboardedApproverId
    ) return false;
    if (!permissionMemo.has(candidateId)) {
      permissionMemo.set(candidateId, await hasApproverPermission(candidateId));
    }
    return permissionMemo.get(candidateId) ?? false;
  };
  const result: BalanceAdjustmentReassignmentResult = {
    reassigned: 0,
    orphaned: 0,
  };

  for (const request of requests) {
    const manager = request.requester.manager;
    const teamManager =
      request.requester.primaryTeam?.active
      && request.requester.primaryTeam.organizationId === input.organizationId
        ? request.requester.primaryTeam.manager
        : null;
    const orderedCandidates = [
      ...delegations.map((delegation) => ({
        id: delegation.delegateId,
        delegated: true,
      })),
      ...(manager?.status === 'ACTIVE' && manager.organizationId === input.organizationId
        ? [{ id: manager.id, delegated: false }]
        : []),
      ...(offboarded?.manager?.status === 'ACTIVE'
        && offboarded.manager.organizationId === input.organizationId
        ? [{ id: offboarded.manager.id, delegated: false }]
        : []),
      ...(teamManager?.status === 'ACTIVE' && teamManager.organizationId === input.organizationId
        ? [{ id: teamManager.id, delegated: false }]
        : []),
      ...fallbackManagers.map((candidate) => ({
        id: candidate.id,
        delegated: false,
      })),
    ];

    let replacement: { id: string; delegated: boolean } | null = null;
    const seen = new Set<string>();
    for (const candidate of orderedCandidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      if (await eligible(candidate.id, request.requesterId)) {
        replacement = candidate;
        break;
      }
    }

    if (replacement) {
      const updated = await tx.balanceAdjustmentRequest.updateMany({
        where: {
          id: request.id,
          status: 'PENDING',
          approverUserId: input.offboardedApproverId,
        },
        data: {
          approverUserId: replacement.id,
          delegatedFromUserId: input.offboardedApproverId,
        },
      });
      if (updated.count !== 1) continue;
      result.reassigned++;
      await audit({
        organizationId: input.organizationId,
        actorId: input.actorId,
        action: 'balance_adjustment.reassign',
        subjectType: 'balance_adjustment_request',
        subjectId: request.id,
        data: {
          oldApproverId: input.offboardedApproverId,
          newApproverId: replacement.id,
          viaActiveDelegation: replacement.delegated,
          reason: 'approver_offboarded',
        },
      }, tx);
      await notify({
        userId: replacement.id,
        type: 'balance_adjustment_reassigned',
        title: 'Correction de solde réaffectée',
        body: `Une correction ${request.leaveType.label} attend votre décision.`,
        actionUrl: `/validations/ajustements/${request.id}`,
        sourceKey: `balance-adjustment:${request.id}:reassigned:${input.offboardedApproverId}:${replacement.id}`,
      }, tx);
      continue;
    }

    result.orphaned++;
    await audit({
      organizationId: input.organizationId,
      actorId: input.actorId,
      action: 'balance_adjustment.orphaned',
      subjectType: 'balance_adjustment_request',
      subjectId: request.id,
      data: {
        oldApproverId: input.offboardedApproverId,
        requesterId: request.requesterId,
        reason: 'no_eligible_manager_after_offboarding',
      },
    }, tx);
    for (const admin of configurationAdmins) {
      await notify({
        userId: admin.id,
        type: 'balance_adjustment_orphaned',
        title: 'Correction de solde sans manager',
        body: 'Une demande attend une réaffectation après la désactivation de son manager.',
        actionUrl: '/admin/utilisateurs',
        sourceKey: `balance-adjustment:${request.id}:orphaned:${input.offboardedApproverId}`,
      }, tx);
    }
  }

  return result;
}

export async function decideBalanceAdjustmentRequest(
  actor: SafeUser,
  id: string,
  expectedVersion: number,
  decision: BalanceAdjustmentDecision,
  rawComment?: string | null,
): Promise<BalanceAdjustmentRequestDetail> {
  await requireFreshPermission(actor.id, 'balance.adjustment.approve.team');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de demande invalide.');
  }

  return withSerializable(async (tx) => {
    const request = await tx.balanceAdjustmentRequest.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: DETAIL_INCLUDE,
    });
    if (!request) throw notFound("Demande d'ajustement");
    if (request.requesterId === actor.id) {
      throw forbidden('Vous ne pouvez pas valider votre propre correction de solde.');
    }
    if (request.approverUserId !== actor.id) {
      throw forbidden('Cette demande est assignée à un autre manager.');
    }
    if (request.version !== expectedVersion) {
      throw conflict(
        'stale_version',
        'La demande a changé depuis son affichage. Rechargez la page.',
      );
    }

    let comment: string | null;
    try {
      comment = validateBalanceAdjustmentDecision({
        status: request.status,
        decision,
        comment: rawComment,
      });
    } catch (error) {
      domainValidationError(error);
    }
    const nextVersion = request.version + 1;
    const decidedAt = new Date();

    if (decision === 'reject') {
      const updated = await tx.balanceAdjustmentRequest.updateMany({
        where: {
          id: request.id,
          status: 'PENDING',
          version: expectedVersion,
        },
        data: {
          status: 'REJECTED',
          version: { increment: 1 },
          decidedById: actor.id,
          decidedAt,
          decisionComment: comment,
        },
      });
      if (updated.count !== 1) {
        throw conflict('concurrent_decision', 'Cette demande vient déjà d’être traitée.');
      }
      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'balance_adjustment.reject',
        subjectType: 'balance_adjustment_request',
        subjectId: request.id,
        data: {
          requesterId: request.requesterId,
          approverUserId: request.approverUserId,
          leaveTypeId: request.leaveTypeId,
          effectiveDate: request.effectiveDate,
          quantity: Number(request.quantity),
        },
      }, tx);
      await notify({
        userId: request.requesterId,
        type: 'balance_adjustment_rejected',
        title: 'Correction de solde refusée',
        body: `${Number(request.quantity) > 0 ? '+' : ''}${Number(request.quantity).toLocaleString('fr-FR')} j sur ${request.leaveType.label}.`,
        actionUrl: '/mes-conges/ajustements',
        sourceKey: `balance-adjustment:${request.id}:rejected:v${nextVersion}`,
      }, tx);
    } else {
      const requester = await tx.user.findFirst({
        where: {
          id: request.requesterId,
          organizationId: actor.organizationId,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      const leaveType = await tx.leaveType.findFirst({
        where: {
          id: request.leaveTypeId,
          organizationId: actor.organizationId,
          active: true,
          requiresBalance: true,
        },
        select: { id: true },
      });
      if (!requester) {
        throw conflict(
          'requester_inactive',
          'Le compte du collaborateur n’est plus actif. Refusez la demande ou contactez l’administration.',
        );
      }
      if (!leaveType) {
        throw conflict(
          'leave_type_inactive',
          'Ce type de solde n’est plus ajustable. Refusez la demande ou contactez l’administration.',
        );
      }
      await assertPeriodWritable(tx, {
        organizationId: actor.organizationId,
        requesterId: request.requesterId,
        leaveTypeId: request.leaveTypeId,
        effectiveDate: request.effectiveDate,
      });
      const account = await ensureAccount(
        tx,
        request.requesterId,
        request.leaveTypeId,
        periodYearForDate(request.effectiveDate, (await organizationLeavePeriod(tx, actor.organizationId)).config),
      );
      if (account.locked || account.frozen) {
        throw conflict(
          account.locked ? 'period_closed' : 'balance_frozen',
          account.locked
            ? 'Ce solde a été clôturé entre-temps.'
            : 'Ce compte de solde a été gelé entre-temps.',
        );
      }
      const before = (await summarizeAccount(account.id, tx)).available;

      const updated = await tx.balanceAdjustmentRequest.updateMany({
        where: {
          id: request.id,
          status: 'PENDING',
          version: expectedVersion,
        },
        data: {
          status: 'APPROVED',
          version: { increment: 1 },
          decidedById: actor.id,
          decidedAt,
          decisionComment: comment,
        },
      });
      if (updated.count !== 1) {
        throw conflict('concurrent_decision', 'Cette demande vient déjà d’être traitée.');
      }

      const quantity = Number(request.quantity);
      const ledger = await postTransaction(tx, {
        accountId: account.id,
        adjustmentRequestId: request.id,
        type: 'ADJUSTMENT',
        quantity,
        effectiveDate: request.effectiveDate,
        reason: `Demande d’ajustement approuvée · ${request.id}`,
        createdById: actor.id,
      });
      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'balance_adjustment.approve',
        subjectType: 'balance_adjustment_request',
        subjectId: request.id,
        data: {
          requesterId: request.requesterId,
          approverUserId: request.approverUserId,
          delegatedFromUserId: request.delegatedFromUserId,
          leaveTypeId: request.leaveTypeId,
          effectiveDate: request.effectiveDate,
          quantity,
          balanceBefore: before,
          balanceAfter: before + quantity,
          ledgerTransactionId: ledger.id,
        },
      }, tx);
      await notify({
        userId: request.requesterId,
        type: 'balance_adjustment_approved',
        title: 'Correction de solde approuvée',
        body: `${quantity > 0 ? '+' : ''}${quantity.toLocaleString('fr-FR')} j sur ${request.leaveType.label}.`,
        actionUrl: '/mes-conges/ajustements',
        sourceKey: `balance-adjustment:${request.id}:approved:v${nextVersion}`,
      }, tx);
    }

    return tx.balanceAdjustmentRequest.findUniqueOrThrow({
      where: { id: request.id },
      include: DETAIL_INCLUDE,
    });
  });
}
