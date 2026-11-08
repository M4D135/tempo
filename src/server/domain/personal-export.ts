// Export consolidé des données d'une personne (constat R3, rapport B §10).
//
// Module PUR : il reçoit des lignes déjà bornées au titulaire et à son
// organisation, et produit un document JSON stable, lisible et réutilisable.
// Les autres personnes n'y figurent que par leur nom, quand il explique une
// décision (valideur, relais, auteur ou examinateur d'une correction).

import { summarize, type BalanceSummary, type BalanceTransactionType } from './balance';
import { isAttendanceKind } from './attendance';
import { personDisplayName } from './person-name';

export { TRANSFERRED_ON_OFFBOARD_EVENT } from './private-reason';

export const PERSONAL_EXPORT_FORMAT = 'tempo.personal-export.v1';

export interface ExportPersonName {
  firstName: string;
  lastName: string | null;
  displayName: string | null;
}

export interface PersonalExportInput {
  generatedAt: Date;
  person: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    displayName: string | null;
    role: string;
    status: string;
    locale: string;
    timezone: string;
    birthDate: string | null;
    birthdayVisible: boolean;
    /** Statut « Contrat temporaire » renseigné par l'administration. */
    temporaryContract: boolean;
    createdAt: Date;
    organization: string;
    primaryTeam: string | null;
    manager: ExportPersonName | null;
    site: string | null;
    workSchedule: string | null;
  };
  leaveRequests: Array<{
    id: string;
    leaveType: { code: string; label: string; unit: string };
    startDate: string;
    endDate: string;
    startPart: string;
    endPart: string;
    chargedQuantity: number;
    status: string;
    publicComment: string | null;
    privateReason: string | null;
    handoverNote: string | null;
    backup: ExportPersonName | null;
    submittedAt: Date | null;
    decidedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    approvalSteps: Array<{
      sequence: number;
      status: string;
      approver: ExportPersonName | null;
      delegated: boolean;
      comment: string | null;
      actedAt: Date | null;
    }>;
    events: Array<{ type: string; createdAt: Date }>;
    /** Demande réattribuée au titulaire par l'ancien offboarding (avant le
     * lot 4) : ses textes ont été rédigés par une autre personne. */
    transferredOnOffboarding?: boolean;
  }>;
  balanceAccounts: Array<{
    leaveType: { code: string; label: string; unit: string };
    periodStart: string;
    periodEnd: string;
    locked: boolean;
    frozen: boolean;
    transactions: Array<{
      id: string;
      type: BalanceTransactionType;
      quantity: number;
      effectiveDate: string;
      reason: string | null;
      requestId: string | null;
      createdAt: Date;
    }>;
  }>;
  balanceAdjustmentRequests: Array<{
    id: string;
    leaveType: { code: string; label: string; unit: string };
    effectiveDate: string;
    quantity: number;
    reason: string;
    status: string;
    decidedBy: ExportPersonName | null;
    decisionComment: string | null;
    decidedAt: Date | null;
    createdAt: Date;
  }>;
  attendancePunches: Array<{
    team: string | null;
    kind: string;
    occurredAt: Date;
    recordedAt: Date;
    workDate: string;
    timeZone: string;
    source: string;
  }>;
  attendanceCorrections: Array<{
    id: string;
    team: string | null;
    workDate: string;
    timeZone: string;
    proposedPunches: unknown;
    reason: string;
    status: string;
    requestedBySelf: boolean;
    requestedBy: ExportPersonName | null;
    reviewedBy: ExportPersonName | null;
    reviewComment: string | null;
    reviewedAt: Date | null;
    createdAt: Date;
  }>;
  attendanceDayApprovals: Array<{
    team: string | null;
    workDate: string;
    approvedMilliseconds: number | bigint;
    approvedAt: Date;
  }>;
  /** Dossiers de droits (report maladie, fractionnement) concernant la personne. */
  leaveEntitlementCases: Array<{
    leaveType: { code: string; label: string; unit: string };
    kind: string;
    sourcePeriodStart: string;
    quantity: number;
    basis: string;
    status: string;
    returnDate: string | null;
    informationDate: string | null;
    deadlineDate: string | null;
    decidedAt: Date | null;
    decisionComment: string | null;
  }>;
  /** Lignes d’ordre des départs portant sur une demande de la personne. */
  departureOrders: Array<{
    team: string | null;
    periodStart: string;
    periodEnd: string;
    status: string;
    position: number;
    informedOn: string | null;
  }>;
}

export interface PersonalExportCounts {
  leaveRequests: number;
  balanceAccounts: number;
  balanceTransactions: number;
  balanceAdjustmentRequests: number;
  attendancePunches: number;
  attendanceCorrections: number;
  attendanceDayApprovals: number;
  departureOrders: number;
  leaveEntitlementCases: number;
}

/** Signification du statut « Contrat temporaire » de la rubrique person (R7). */
export const PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE =
  'Contrat temporaire (champ « temporaryContract » de la rubrique person) : true lorsque l’administration de votre organisation a indiqué un contrat temporaire dans votre compte, false sinon. Ce statut sert uniquement à afficher un repère discret dans le calendrier, visible par les responsables et l’administration ; il ne modifie ni vos droits à congés ni vos soldes.';

export const PERSONAL_EXPORT_NOTES = [
  'Ce fichier contient vos demandes d’absence, vos soldes et leurs écritures, vos demandes de correction de solde, vos dossiers de droits (report maladie, fractionnement), vos pointages, leurs corrections, vos journées validées et votre place dans les ordres des départs consignés.',
  'Les dates civiles sont au format AAAA-MM-JJ. Les instants sont en temps universel (UTC, ISO 8601) ; le fuseau d’origine accompagne chaque pointage.',
  'Les quantités sont exprimées dans l’unité du type d’absence (DAYS : jours, HOURS : heures).',
  'Les soldes sont indicatifs : la décision définitive reste enregistrée dans l’outil officiel RH.',
  PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE,
  'Les autres personnes n’y figurent que par leur nom, lorsqu’il explique une décision (valideur, relais, auteur ou examinateur d’une correction).',
  'Les autres données vous concernant (planning, échanges de service, délégations, abonnements au calendrier, rattachements aux équipes, messagerie, notifications…) ne figurent pas dans ce fichier. Pour en obtenir une copie, adressez-vous à l’administration de votre organisation.',
] as const;

export const PERSONAL_EXPORT_TRANSFER_NOTE =
  'Une demande transférée à votre nom lors du départ d’une autre personne figure sans les textes rédigés par elle ou pour elle (motif privé, commentaire, consignes de relais, avis).';

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
const name = (person: ExportPersonName | null | undefined) =>
  person ? person.displayName?.trim() || personDisplayName(person.firstName, person.lastName) : null;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const minutes = (milliseconds: number | bigint) => Math.round((Number(milliseconds) / 60_000) * 100) / 100;

/**
 * Résumé d'un compte de solde additionné en centièmes entiers, l'échelle des
 * quantités en base (Decimal(8, 2)) : douze acquisitions de 2,08 j donnent
 * 24,96 comme à l'écran, qui additionne dans PostgreSQL, et non
 * 24.959999999999994 (relecture croisée).
 */
function summarizeInHundredths(transactions: ReadonlyArray<{ type: BalanceTransactionType; quantity: number }>): BalanceSummary {
  const cents = summarize(transactions.map((t) => ({ type: t.type, quantity: Math.round(t.quantity * 100) })));
  const back = (value: number) => value / 100 + 0;
  return {
    entitled: back(cents.entitled),
    adjusted: back(cents.adjusted),
    reserved: back(cents.reserved),
    consumed: back(cents.consumed),
    expired: back(cents.expired),
    carriedOut: back(cents.carriedOut),
    available: back(cents.available),
  };
}

/**
 * Points d'une correction de pointage, quel que soit le format enregistré
 * (tableau historique ou `{ points, sourcePunchIds }`). Un point illisible est
 * écarté plutôt que de faire échouer tout l'export.
 */
export function correctionPoints(value: unknown): Array<{ kind: string; at: string }> {
  const points = Array.isArray(value) ? value : (value as { points?: unknown } | null)?.points;
  if (!Array.isArray(points)) return [];
  return points.flatMap((point) => {
    if (!point || typeof point !== 'object') return [];
    const { kind, at } = point as { kind?: unknown; at?: unknown };
    if (!isAttendanceKind(kind) || typeof at !== 'number' || !Number.isSafeInteger(at)) return [];
    const date = new Date(at);
    return Number.isFinite(date.getTime()) ? [{ kind, at: date.toISOString() }] : [];
  }).sort((a, b) => byText(a.at, b.at));
}

export function buildPersonalExport(input: PersonalExportInput) {
  const leaveRequests = [...input.leaveRequests]
    .sort((a, b) => byText(a.startDate, b.startDate) || byText(a.id, b.id))
    .map((request) => {
      // Une demande transférée par l'ancien offboarding porte les textes du
      // partant (motif privé compris) : ce ne sont pas les données du titulaire.
      const transferred = !!request.transferredOnOffboarding;
      const own = <T>(text: T) => (transferred ? null : text);
      return {
        id: request.id,
        leaveType: request.leaveType,
        startDate: request.startDate,
        endDate: request.endDate,
        startPart: request.startPart,
        endPart: request.endPart,
        chargedQuantity: request.chargedQuantity,
        status: request.status,
        transferredOnOffboarding: transferred,
        publicComment: own(request.publicComment),
        // Ce sont les données du titulaire : son propre motif lui est rendu.
        privateReason: own(request.privateReason),
        handoverNote: own(request.handoverNote),
        backup: name(request.backup),
        submittedAt: iso(request.submittedAt),
        decidedAt: iso(request.decidedAt),
        createdAt: iso(request.createdAt),
        updatedAt: iso(request.updatedAt),
        approvalSteps: [...request.approvalSteps]
          .sort((a, b) => a.sequence - b.sequence)
          .map((step) => ({
            sequence: step.sequence,
            status: step.status,
            approver: name(step.approver),
            delegated: step.delegated,
            comment: own(step.comment),
            actedAt: iso(step.actedAt),
          })),
        events: [...request.events]
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((event) => ({ type: event.type, at: iso(event.createdAt) })),
      };
    });

  const balances = [...input.balanceAccounts]
    .sort((a, b) => byText(a.periodStart, b.periodStart) || byText(a.leaveType.code, b.leaveType.code))
    .map((account) => {
      const transactions = [...account.transactions]
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || byText(a.id, b.id));
      const summary = summarizeInHundredths(transactions);
      return {
        leaveType: account.leaveType,
        period: { start: account.periodStart, end: account.periodEnd },
        locked: account.locked,
        frozen: account.frozen,
        summary,
        transactions: transactions.map((t) => ({
          type: t.type,
          quantity: t.quantity,
          effectiveDate: t.effectiveDate,
          reason: t.reason,
          requestId: t.requestId,
          createdAt: iso(t.createdAt),
        })),
      };
    });

  const balanceAdjustmentRequests = [...input.balanceAdjustmentRequests]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || byText(a.id, b.id))
    .map((request) => ({
      id: request.id,
      leaveType: request.leaveType,
      effectiveDate: request.effectiveDate,
      quantity: request.quantity,
      reason: request.reason,
      status: request.status,
      decidedBy: name(request.decidedBy),
      decisionComment: request.decisionComment,
      decidedAt: iso(request.decidedAt),
      createdAt: iso(request.createdAt),
    }));

  const punches = [...input.attendancePunches]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .map((punch) => ({
      workDate: punch.workDate,
      kind: punch.kind,
      occurredAt: iso(punch.occurredAt),
      recordedAt: iso(punch.recordedAt),
      timeZone: punch.timeZone,
      source: punch.source,
      team: punch.team,
    }));

  const corrections = [...input.attendanceCorrections]
    .sort((a, b) => byText(a.workDate, b.workDate) || a.createdAt.getTime() - b.createdAt.getTime())
    .map((correction) => ({
      id: correction.id,
      workDate: correction.workDate,
      timeZone: correction.timeZone,
      team: correction.team,
      proposedPunches: correctionPoints(correction.proposedPunches),
      reason: correction.reason,
      status: correction.status,
      requestedBySelf: correction.requestedBySelf,
      requestedBy: correction.requestedBySelf ? null : name(correction.requestedBy),
      reviewedBy: name(correction.reviewedBy),
      reviewComment: correction.reviewComment,
      reviewedAt: iso(correction.reviewedAt),
      createdAt: iso(correction.createdAt),
    }));

  const dayApprovals = [...input.attendanceDayApprovals]
    .sort((a, b) => byText(a.workDate, b.workDate) || byText(a.team ?? '', b.team ?? ''))
    .map((approval) => ({
      workDate: approval.workDate,
      team: approval.team,
      approvedMinutes: minutes(approval.approvedMilliseconds),
      approvedAt: iso(approval.approvedAt),
    }));

  // La date d’information est celle déclarée par l’employeur, sans preuve de réception.
  const departureOrders = [...input.departureOrders]
    .sort((a, b) => byText(a.periodStart, b.periodStart) || byText(a.team ?? '', b.team ?? '') || a.position - b.position)
    .map((line) => ({
      team: line.team,
      periodStart: line.periodStart,
      periodEnd: line.periodEnd,
      status: line.status,
      position: line.position,
      informedOnDeclared: line.informedOn,
    }));

  const leaveEntitlementCases = [...input.leaveEntitlementCases]
    .sort((a, b) => byText(a.sourcePeriodStart, b.sourcePeriodStart) || byText(a.leaveType.code, b.leaveType.code) || a.quantity - b.quantity)
    .map((entry) => ({
      leaveType: entry.leaveType,
      kind: entry.kind,
      sourcePeriodStart: entry.sourcePeriodStart,
      quantity: entry.quantity,
      basis: entry.basis,
      status: entry.status,
      returnDate: entry.returnDate,
      informationDate: entry.informationDate,
      deadlineDate: entry.deadlineDate,
      decidedAt: iso(entry.decidedAt),
      decisionComment: entry.decisionComment,
    }));

  const counts: PersonalExportCounts = {
    leaveRequests: leaveRequests.length,
    balanceAccounts: balances.length,
    balanceTransactions: balances.reduce((total, account) => total + account.transactions.length, 0),
    balanceAdjustmentRequests: balanceAdjustmentRequests.length,
    attendancePunches: punches.length,
    attendanceCorrections: corrections.length,
    attendanceDayApprovals: dayApprovals.length,
    departureOrders: departureOrders.length,
    leaveEntitlementCases: leaveEntitlementCases.length,
  };

  const { person } = input;
  return {
    format: PERSONAL_EXPORT_FORMAT,
    generatedAt: input.generatedAt.toISOString(),
    notes: [...PERSONAL_EXPORT_NOTES, ...(leaveRequests.some((request) => request.transferredOnOffboarding) ? [PERSONAL_EXPORT_TRANSFER_NOTE] : [])],
    person: {
      id: person.id,
      email: person.email,
      firstName: person.firstName,
      lastName: person.lastName,
      displayName: person.displayName,
      role: person.role,
      status: person.status,
      locale: person.locale,
      timezone: person.timezone,
      birthDate: person.birthDate,
      birthdayVisible: person.birthdayVisible,
      temporaryContract: person.temporaryContract,
      createdAt: iso(person.createdAt),
      organization: person.organization,
      primaryTeam: person.primaryTeam,
      manager: name(person.manager),
      site: person.site,
      workSchedule: person.workSchedule,
    },
    counts,
    leaveRequests,
    balances,
    balanceAdjustmentRequests,
    attendance: { punches, corrections, dayApprovals },
    departureOrders,
    leaveEntitlementCases,
  };
}

export type PersonalExportDocument = ReturnType<typeof buildPersonalExport>;

/** Nom de fichier daté du jour civil du titulaire, sans donnée personnelle. */
export function personalExportFilename(day: string): string {
  return `tempo-mes-donnees-${day}.json`;
}
