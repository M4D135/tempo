// Réparation des demandes réattribuées par l'ancien offboarding (décision 5,
// constats L2 et R3) : lectures, écritures et trace. La règle vit dans
// src/server/domain/transfer-repair.ts ; scripts/repair-transferred-requests.ts
// la lance.
//
// Une transaction sérialisable par organisation. En simulation, rien n'est
// écrit. Avec `apply`, seul le titulaire des demandes couvertes change, chacune
// reçoit un événement transfer_reverted et un audit de comptes, sans rien de
// personnel, résume l'organisation dès sa première écriture. Rejouée, la
// réparation ne change rien : sans demande rendue, aucun nouvel audit.

import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import {
  TRANSFERRED_ON_OFFBOARD_EVENT,
  TRANSFER_REPAIR_SKIP_REASONS,
  TRANSFER_REVERTED_ACTION,
  TRANSFER_REVERTED_EVENT,
  classifyTransferredRequest,
  emptySkipCounts,
  transferOriginId,
  type TransferRepairSkipCounts,
} from '@/server/domain/transfer-repair';
import { audit } from './audit';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

export interface TransferRepairOrganizationResult {
  organizationId: string;
  /** Demandes portant un transfert d'offboarding. */
  examined: number;
  /** Demandes rendues (ou, en simulation, à rendre) à leur auteur. */
  reverted: number;
  skipped: TransferRepairSkipCounts;
}

export interface TransferRepairResult {
  apply: boolean;
  organizations: TransferRepairOrganizationResult[];
  totals: Omit<TransferRepairOrganizationResult, 'organizationId'> & { organizations: number };
}

export async function repairTransferredRequests(options: { apply: boolean }): Promise<TransferRepairResult> {
  const concerned = await db.leaveRequest.findMany({
    where: { events: { some: { type: TRANSFERRED_ON_OFFBOARD_EVENT } } },
    distinct: ['organizationId'],
    orderBy: { organizationId: 'asc' },
    select: { organizationId: true },
  });
  const organizations: TransferRepairOrganizationResult[] = [];
  for (const { organizationId } of concerned) {
    organizations.push(await withSerializable((tx) => repairOrganization(tx, organizationId, options.apply), { timeout: 60_000 }));
  }
  const totals = { organizations: organizations.length, examined: 0, reverted: 0, skipped: emptySkipCounts() };
  for (const organization of organizations) {
    totals.examined += organization.examined;
    totals.reverted += organization.reverted;
    for (const reason of TRANSFER_REPAIR_SKIP_REASONS) totals.skipped[reason] += organization.skipped[reason];
  }
  return { apply: options.apply, organizations, totals };
}

async function repairOrganization(tx: Tx, organizationId: string, apply: boolean): Promise<TransferRepairOrganizationResult> {
  const requests = await tx.leaveRequest.findMany({
    where: { organizationId, events: { some: { type: TRANSFERRED_ON_OFFBOARD_EVENT } } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      userId: true,
      version: true,
      events: {
        where: { type: { in: [TRANSFERRED_ON_OFFBOARD_EVENT, TRANSFER_REVERTED_EVENT] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { type: true, data: true },
      },
      handover: { select: { id: true } },
      _count: { select: { transactions: true, approvalSteps: { where: { status: 'PENDING' } } } },
    },
  });
  // La personne d'origine est cherchée sans filtre d'organisation pour savoir
  // si elle appartient à une autre : seules son organisation et la
  // suppression éventuelle de son compte sont lues, et une demande ne lui est
  // alors jamais rendue.
  const originIds = [...new Set(requests.map((request) => transferOriginId(request.events)).filter((id): id is string => !!id))];
  const origins = new Map((await tx.user.findMany({
    where: { id: { in: originIds } },
    select: { id: true, organizationId: true, deletedAt: true },
  })).map((user) => [user.id, { organizationId: user.organizationId, deleted: user.deletedAt !== null }]));

  const result: TransferRepairOrganizationResult = { organizationId, examined: requests.length, reverted: 0, skipped: emptySkipCounts() };
  for (const request of requests) {
    const originId = transferOriginId(request.events);
    const decision = classifyTransferredRequest({
      organizationId,
      userId: request.userId,
      events: request.events,
      origin: (originId && origins.get(originId)) || null,
      ledgerEntries: request._count.transactions,
      pendingApprovalSteps: request._count.approvalSteps,
      hasHandover: !!request.handover,
    });
    if (decision.action === 'skip') {
      result.skipped[decision.reason]++;
      continue;
    }
    result.reverted++;
    if (!apply) continue;
    // Seul le titulaire change : statut, dates, textes et version restent ceux
    // de la demande. L'écriture est conditionnée au titulaire et à la version lus.
    await tx.leaveRequest.update({
      where: { id: request.id, organizationId, userId: decision.holderId, version: request.version },
      data: { userId: decision.authorId },
    });
    await tx.leaveRequestEvent.create({
      data: {
        requestId: request.id,
        type: TRANSFER_REVERTED_EVENT,
        actorId: null,
        data: { fromUserId: decision.holderId, toUserId: decision.authorId },
      },
    });
  }

  // Un audit par organisation dès la première écriture, même si rien n'a pu
  // être rendu : il garde trace des demandes laissées à traiter à la main.
  // Rejouée, la réparation n'en écrit un nouveau que si elle rend une demande.
  const alreadyTraced = async () => !!(await tx.auditEvent.findFirst({
    where: { organizationId, action: TRANSFER_REVERTED_ACTION },
    select: { id: true },
  }));
  if (apply && (result.reverted > 0 || !(await alreadyTraced()))) {
    // Des comptes seulement : ni nom, ni identifiant de personne, ni texte.
    await audit({
      organizationId,
      actorId: null,
      action: TRANSFER_REVERTED_ACTION,
      subjectType: 'organization',
      subjectId: organizationId,
      data: { reverted: result.reverted, skipped: { ...result.skipped } },
    }, tx);
  }
  return result;
}
