// Export consolidé des données de la personne connectée (constat R3).
//
// Toutes les lectures sont bornées au titulaire ET à son organisation ; aucun
// identifiant venu du client n'entre ici. Les relations vers une autre
// organisation (données historiques incohérentes) ne sont jamais rendues.
// L'export est journalisé sans son contenu.

import { db } from '@/server/db';
import { audit } from './audit';
import { notFound } from './errors';
import {
  buildPersonalExport,
  PERSONAL_EXPORT_FORMAT,
  type ExportPersonName,
  type PersonalExportDocument,
} from '@/server/domain/personal-export';
import { isTransferredOnOffboard } from '@/server/domain/private-reason';

interface ExportOwner {
  id: string;
  organizationId: string;
}

const NAME = { organizationId: true, firstName: true, lastName: true, displayName: true } as const;
const TYPE = { code: true, label: true, unit: true } as const;

type Named = { organizationId: string; firstName: string; lastName: string | null; displayName: string | null };

export async function exportPersonalData(owner: ExportOwner, options: { now?: Date } = {}): Promise<PersonalExportDocument> {
  const { organizationId } = owner;
  const sameOrg = (person: Named | null | undefined): ExportPersonName | null =>
    person && person.organizationId === organizationId
      ? { firstName: person.firstName, lastName: person.lastName, displayName: person.displayName }
      : null;
  const label = (entity: { organizationId: string; name: string } | null | undefined) =>
    entity && entity.organizationId === organizationId ? entity.name : null;

  // Un instantané cohérent : soldes, demandes et pointages lus au même moment.
  const rows = await db.$transaction(async (tx) => {
    const person = await tx.user.findFirst({
      where: { id: owner.id, organizationId },
      select: {
        id: true, email: true, firstName: true, lastName: true, displayName: true, role: true, status: true,
        locale: true, timezone: true, birthDate: true, birthdayVisible: true, temporaryContract: true, createdAt: true,
        organization: { select: { name: true } },
        manager: { select: NAME },
        primaryTeam: { select: { organizationId: true, name: true } },
        site: { select: { organizationId: true, name: true } },
        workSchedule: { select: { organizationId: true, name: true } },
      },
    });
    if (!person) return null;
    const [leaveRequests, balanceAccounts, balanceAdjustmentRequests, attendancePunches, attendanceCorrections, attendanceDayApprovals, departureOrders, leaveEntitlementCases] = await Promise.all([
      tx.leaveRequest.findMany({
        where: { organizationId, userId: owner.id, leaveType: { organizationId } },
        orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
        select: {
          id: true, startDate: true, endDate: true, startPart: true, endPart: true, chargedQuantity: true, status: true,
          publicComment: true, privateReason: true, handoverNote: true, submittedAt: true, decidedAt: true,
          createdAt: true, updatedAt: true,
          leaveType: { select: TYPE },
          backupUser: { select: NAME },
          approvalSteps: {
            orderBy: { sequence: 'asc' },
            select: { sequence: true, status: true, delegatedFromUserId: true, comment: true, actedAt: true, approver: { select: NAME } },
          },
          events: { orderBy: { createdAt: 'asc' }, select: { type: true, createdAt: true } },
        },
      }),
      tx.leaveBalanceAccount.findMany({
        where: { userId: owner.id, user: { organizationId }, leaveType: { organizationId } },
        orderBy: [{ periodStart: 'asc' }, { id: 'asc' }],
        select: {
          periodStart: true, periodEnd: true, locked: true, frozen: true,
          leaveType: { select: TYPE },
          transactions: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, type: true, quantity: true, effectiveDate: true, reason: true, requestId: true, createdAt: true },
          },
        },
      }),
      tx.balanceAdjustmentRequest.findMany({
        where: { organizationId, requesterId: owner.id, leaveType: { organizationId } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true, effectiveDate: true, quantity: true, reason: true, status: true, decisionComment: true,
          decidedAt: true, createdAt: true,
          leaveType: { select: TYPE },
          decidedBy: { select: NAME },
        },
      }),
      tx.attendancePunch.findMany({
        where: { organizationId, userId: owner.id },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        select: {
          kind: true, occurredAt: true, recordedAt: true, workDate: true, timeZone: true, source: true,
          team: { select: { organizationId: true, name: true } },
        },
      }),
      tx.attendanceCorrection.findMany({
        where: { organizationId, userId: owner.id },
        orderBy: [{ workDate: 'asc' }, { createdAt: 'asc' }],
        select: {
          id: true, workDate: true, timeZone: true, proposedPunches: true, reason: true, status: true,
          requestedById: true, reviewComment: true, reviewedAt: true, createdAt: true,
          team: { select: { organizationId: true, name: true } },
          requestedBy: { select: NAME },
          reviewedBy: { select: NAME },
        },
      }),
      tx.attendanceDayApproval.findMany({
        where: { organizationId, userId: owner.id },
        orderBy: [{ workDate: 'asc' }, { id: 'asc' }],
        select: { workDate: true, approvedMilliseconds: true, approvedAt: true, team: { select: { organizationId: true, name: true } } },
      }),
      tx.departureOrderEntry.findMany({
        where: { order: { organizationId }, leaveRequest: { organizationId, userId: owner.id } },
        orderBy: [{ order: { periodStart: 'asc' } }, { position: 'asc' }],
        select: {
          position: true,
          informedOn: true,
          order: { select: { periodStart: true, periodEnd: true, status: true, team: { select: { organizationId: true, name: true } } } },
        },
      }),
      tx.leaveEntitlementCase.findMany({
        where: { organizationId, userId: owner.id, leaveType: { organizationId } },
        orderBy: [{ sourcePeriodStart: 'asc' }, { createdAt: 'asc' }],
        select: {
          kind: true, sourcePeriodStart: true, quantity: true, basis: true, status: true, returnDate: true, informationDate: true,
          deadlineDate: true, decidedAt: true, decisionComment: true, leaveType: { select: TYPE },
        },
      }),
    ]);
    return { person, leaveRequests, balanceAccounts, balanceAdjustmentRequests, attendancePunches, attendanceCorrections, attendanceDayApprovals, departureOrders, leaveEntitlementCases };
  }, { isolationLevel: 'RepeatableRead', timeout: 20_000 });

  if (!rows) throw notFound('Compte');
  const { person } = rows;
  const document = buildPersonalExport({
    generatedAt: options.now ?? new Date(),
    person: {
      id: person.id, email: person.email, firstName: person.firstName, lastName: person.lastName,
      displayName: person.displayName, role: person.role, status: person.status, locale: person.locale,
      timezone: person.timezone, birthDate: person.birthDate, birthdayVisible: person.birthdayVisible,
      temporaryContract: person.temporaryContract, createdAt: person.createdAt, organization: person.organization.name,
      primaryTeam: label(person.primaryTeam), manager: sameOrg(person.manager),
      site: label(person.site), workSchedule: label(person.workSchedule),
    },
    leaveRequests: rows.leaveRequests.map((request) => ({
      id: request.id, leaveType: request.leaveType, startDate: request.startDate, endDate: request.endDate,
      startPart: request.startPart, endPart: request.endPart, chargedQuantity: Number(request.chargedQuantity),
      status: request.status, publicComment: request.publicComment, privateReason: request.privateReason,
      handoverNote: request.handoverNote, backup: sameOrg(request.backupUser),
      submittedAt: request.submittedAt, decidedAt: request.decidedAt, createdAt: request.createdAt, updatedAt: request.updatedAt,
      approvalSteps: request.approvalSteps.map((step) => ({
        sequence: step.sequence, status: step.status, approver: sameOrg(step.approver),
        delegated: !!step.delegatedFromUserId, comment: step.comment, actedAt: step.actedAt,
      })),
      events: request.events,
      // Une demande rendue à son auteur (décision 5) redevient la sienne.
      transferredOnOffboarding: isTransferredOnOffboard(request.events.map((event) => event.type)),
    })),
    balanceAccounts: rows.balanceAccounts.map((account) => ({
      leaveType: account.leaveType, periodStart: account.periodStart, periodEnd: account.periodEnd,
      locked: account.locked, frozen: account.frozen,
      transactions: account.transactions.map((t) => ({ ...t, quantity: Number(t.quantity) })),
    })),
    balanceAdjustmentRequests: rows.balanceAdjustmentRequests.map((request) => ({
      id: request.id, leaveType: request.leaveType, effectiveDate: request.effectiveDate,
      quantity: Number(request.quantity), reason: request.reason, status: request.status,
      decidedBy: sameOrg(request.decidedBy), decisionComment: request.decisionComment,
      decidedAt: request.decidedAt, createdAt: request.createdAt,
    })),
    attendancePunches: rows.attendancePunches.map((punch) => ({
      team: label(punch.team), kind: punch.kind, occurredAt: punch.occurredAt, recordedAt: punch.recordedAt,
      workDate: punch.workDate, timeZone: punch.timeZone, source: punch.source,
    })),
    attendanceCorrections: rows.attendanceCorrections.map((correction) => ({
      id: correction.id, team: label(correction.team), workDate: correction.workDate, timeZone: correction.timeZone,
      proposedPunches: correction.proposedPunches, reason: correction.reason, status: correction.status,
      requestedBySelf: correction.requestedById === owner.id, requestedBy: sameOrg(correction.requestedBy),
      reviewedBy: sameOrg(correction.reviewedBy), reviewComment: correction.reviewComment,
      reviewedAt: correction.reviewedAt, createdAt: correction.createdAt,
    })),
    attendanceDayApprovals: rows.attendanceDayApprovals.map((approval) => ({
      team: label(approval.team), workDate: approval.workDate,
      approvedMilliseconds: approval.approvedMilliseconds, approvedAt: approval.approvedAt,
    })),
    departureOrders: rows.departureOrders.map((line) => ({
      team: label(line.order.team), periodStart: line.order.periodStart, periodEnd: line.order.periodEnd,
      status: line.order.status, position: line.position, informedOn: line.informedOn,
    })),
    leaveEntitlementCases: rows.leaveEntitlementCases.map((entry) => ({
      leaveType: entry.leaveType, kind: entry.kind, sourcePeriodStart: entry.sourcePeriodStart, quantity: Number(entry.quantity), basis: entry.basis,
      status: entry.status, returnDate: entry.returnDate, informationDate: entry.informationDate, deadlineDate: entry.deadlineDate,
      decidedAt: entry.decidedAt, decisionComment: entry.decisionComment,
    })),
  });

  // Journalisé avant de rendre le fichier : volumes seulement, jamais le contenu.
  await audit({
    organizationId,
    actorId: owner.id,
    action: 'export.personal',
    subjectType: 'export',
    subjectId: owner.id,
    data: { format: PERSONAL_EXPORT_FORMAT, counts: { ...document.counts } },
  });
  return document;
}
