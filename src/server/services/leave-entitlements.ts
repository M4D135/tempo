import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import { personDisplayName } from '@/server/domain/person-name';
import { parseLeaveRules, subjectIsDefined } from '@/server/domain/leave-rules';
import { parseLeavePeriod, periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { ensureAccount, postTransaction, summarizeAccount } from './balances';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';
import {
  creditPreconditions,
  creditReason,
  validateLeaveEntitlementDecision,
  validateLeaveEntitlementDraft,
  LeaveEntitlementError,
  type CreditPreconditionsResult,
  type LeaveEntitlementKind,
  type NormalizedLeaveEntitlementDraft,
} from '@/server/domain/leave-entitlement';

type Tx = Prisma.TransactionClient;

const DETAIL_INCLUDE = {
  user: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      status: true,
      deletedAt: true,
    },
  },
  leaveType: {
    select: {
      id: true,
      code: true,
      label: true,
      unit: true,
      active: true,
      requiresBalance: true,
    },
  },
  createdBy: {
    select: { id: true, firstName: true, lastName: true, displayName: true },
  },
  decidedBy: {
    select: { id: true, firstName: true, lastName: true, displayName: true },
  },
  cancelledBy: {
    select: { id: true, firstName: true, lastName: true, displayName: true },
  },
} satisfies Prisma.LeaveEntitlementCaseInclude;

export type LeaveEntitlementCaseDetail = Prisma.LeaveEntitlementCaseGetPayload<{ include: typeof DETAIL_INCLUDE }>;

export interface LeaveEntitlementSummary {
  id: string;
  person: string;
  leaveType: string;
  kind: LeaveEntitlementKind;
  sourcePeriodStart: string;
  quantity: number;
  status: string;
  createdAt: Date;
}

export interface LeaveEntitlementPreview {
  caseId: string;
  kind: LeaveEntitlementKind;
  status: string;
  sourcePeriodStart: string;
  sourceYear: number;
  sourceClosed: boolean;
  targetPeriodStart: string;
  targetPeriodEnd: string;
  currentAvailable: number;
  projectedAvailable: number;
  expiredOnSource: number;
  alreadyCreditedForSource: number;
  preconditions: CreditPreconditionsResult;
  /** Report maladie d’un exercice clos : la décision devra déclarer si la clôture a déjà reporté ces jours. */
  requiresCarryDeclaration: boolean;
  reason: string | null;
}

function displayName(person: { firstName: string; lastName: string; displayName: string | null }): string {
  return person.displayName ?? personDisplayName(person.firstName, person.lastName);
}

function toDomainError(error: unknown): never {
  if (error instanceof LeaveEntitlementError) throw new DomainError(error.code, error.message, 422);
  throw error;
}

async function requireReadPermission(userId: string): Promise<void> {
  const permissions = await getFreshEffectivePermissions(userId);
  if (!permissions?.has('leaveentitlement.manage') && !permissions?.has('leaveentitlement.decide')) {
    throw forbidden('Les dossiers de droits demandent l’un des deux droits correspondants.');
  }
}

async function assertManageActor(tx: Tx, actor: { id: string; organizationId: string }): Promise<void> {
  const user = await tx.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!user) throw forbidden('Compte actif de votre organisation requis.');
  if (!(await getFreshEffectivePermissions(actor.id))?.has('leaveentitlement.manage')) {
    throw forbidden('Ouvrir les dossiers de droits demande le droit correspondant.');
  }
}

async function assertDecideActor(tx: Tx, actor: { id: string; organizationId: string }): Promise<void> {
  const user = await tx.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!user) throw forbidden('Compte actif de votre organisation requis.');
  if (!(await getFreshEffectivePermissions(actor.id))?.has('leaveentitlement.decide')) {
    throw forbidden('Décider des dossiers de droits demande le droit correspondant.');
  }
}

async function loadCase(tx: Tx, organizationId: string, caseId: string): Promise<LeaveEntitlementCaseDetail> {
  const caseRow = await tx.leaveEntitlementCase.findFirst({ where: { id: caseId, organizationId }, include: DETAIL_INCLUDE });
  if (!caseRow) throw notFound('Dossier de droits');
  return caseRow;
}

function assertSourcePeriodStart(sourcePeriodStart: string, config: ReturnType<typeof parseLeavePeriod>): void {
  const year = periodYearForDate(sourcePeriodStart, config);
  const expected = periodBoundsForYear(year, config).periodStart;
  if (expected !== sourcePeriodStart) {
    throw new DomainError('invalid_source_period', 'L’exercice d’origine doit correspondre au début réel d’un exercice de l’organisation.', 422);
  }
}

async function getExpiredOnSource(tx: Tx, sourceAccount: { id: string } | null, sourceYear: number): Promise<number> {
  if (!sourceAccount) return 0;
  const rows = await tx.leaveBalanceTransaction.findMany({
    where: {
      accountId: sourceAccount.id,
      type: 'EXPIRATION',
      sourceKey: `closeout:${sourceYear}:${sourceAccount.id}:expiration`,
    },
    select: { quantity: true },
  });
  return rows.reduce((sum, row) => sum + Math.abs(Number(row.quantity)), 0);
}

async function getAlreadyCreditedForSource(tx: Tx, caseRow: LeaveEntitlementCaseDetail): Promise<number> {
  if (caseRow.kind === 'SPLITTING') {
    return tx.leaveEntitlementCase.count({
      where: {
        organizationId: caseRow.organizationId,
        userId: caseRow.userId,
        leaveTypeId: caseRow.leaveTypeId,
        sourcePeriodStart: caseRow.sourcePeriodStart,
        kind: 'SPLITTING',
        status: 'CREDITED',
        id: { not: caseRow.id },
      },
    });
  }
  const rows = await tx.leaveEntitlementCase.findMany({
    where: {
      organizationId: caseRow.organizationId,
      userId: caseRow.userId,
      leaveTypeId: caseRow.leaveTypeId,
      sourcePeriodStart: caseRow.sourcePeriodStart,
      kind: 'SICK_CARRYOVER',
      status: 'CREDITED',
      id: { not: caseRow.id },
    },
    select: { quantity: true },
  });
  return rows.reduce((sum, row) => sum + Number(row.quantity), 0);
}

function sameDraft(existing: LeaveEntitlementCaseDetail, draft: NormalizedLeaveEntitlementDraft): boolean {
  return existing.kind === draft.kind
    && existing.userId === draft.userId
    && existing.leaveTypeId === draft.leaveTypeId
    && existing.sourcePeriodStart === draft.sourcePeriodStart
    && Number(existing.quantity) === draft.quantity
    && existing.basis === draft.basis
    && existing.returnDate === draft.returnDate
    && existing.informationDate === draft.informationDate
    && existing.deadlineDate === draft.deadlineDate;
}

export async function createLeaveEntitlementCase(actor: { id: string; organizationId: string }, input: unknown): Promise<LeaveEntitlementCaseDetail> {
  let draft: NormalizedLeaveEntitlementDraft;
  try {
    draft = validateLeaveEntitlementDraft(input);
  } catch (error) {
    toDomainError(error);
  }

  try {
    return await withSerializable(async (tx) => {
      await assertManageActor(tx, actor);
      const settings = await lockOrganizationSettings(tx, actor.organizationId);
      const rules = parseLeaveRules(settings);
      const subject = draft.kind === 'SICK_CARRYOVER' ? 'sickCarryover' : 'splitting';
      if (!subjectIsDefined(rules, subject) || (draft.kind === 'SPLITTING' && rules.dayUnit === 'UNKNOWN')) {
        throw new DomainError('rules_not_defined', 'Définissez d’abord le régime correspondant dans Règles de congés applicables.', 409);
      }
      const config = parseLeavePeriod(settings);
      assertSourcePeriodStart(draft.sourcePeriodStart, config);

      const existing = await tx.leaveEntitlementCase.findUnique({
        where: { organizationId_clientRequestId: { organizationId: actor.organizationId, clientRequestId: draft.clientRequestId } },
        include: DETAIL_INCLUDE,
      });
      if (existing) {
        if (sameDraft(existing, draft)) return existing;
        throw conflict('idempotency_mismatch', 'Cette soumission a déjà été utilisée avec un autre contenu.');
      }

      const person = await tx.user.findFirst({
        where: { id: draft.userId, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      if (!person) throw new DomainError('invalid_user', 'Choisissez une personne active de votre organisation.', 422);

      const leaveType = await tx.leaveType.findFirst({
        where: { id: draft.leaveTypeId, organizationId: actor.organizationId, active: true, requiresBalance: true },
        select: { id: true },
      });
      if (!leaveType) throw new DomainError('invalid_leave_type', 'Choisissez un type de congé actif et suivi en solde.', 422);

      const created = await tx.leaveEntitlementCase.create({
        data: {
          organizationId: actor.organizationId,
          userId: draft.userId,
          leaveTypeId: draft.leaveTypeId,
          kind: draft.kind,
          sourcePeriodStart: draft.sourcePeriodStart,
          quantity: draft.quantity,
          basis: draft.basis,
          returnDate: draft.returnDate,
          informationDate: draft.informationDate,
          deadlineDate: draft.deadlineDate,
          clientRequestId: draft.clientRequestId,
          createdById: actor.id,
        },
        include: DETAIL_INCLUDE,
      });

      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'leave_entitlement.create',
        subjectType: 'leave_entitlement_case',
        subjectId: created.id,
        data: {
          kind: draft.kind,
          userId: draft.userId,
          leaveTypeId: draft.leaveTypeId,
          sourcePeriodStart: draft.sourcePeriodStart,
          quantity: draft.quantity,
          basisLength: draft.basis.length,
        },
      }, tx);
      return created;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await db.leaveEntitlementCase.findFirst({
        where: { organizationId: actor.organizationId, clientRequestId: draft.clientRequestId },
        include: DETAIL_INCLUDE,
      });
      if (existing) {
        if (sameDraft(existing, draft)) return existing;
        throw conflict('idempotency_mismatch', 'Cette soumission a déjà été utilisée avec un autre contenu.');
      }
    }
    throw error;
  }
}

export async function cancelLeaveEntitlementCase(
  actor: { id: string; organizationId: string },
  caseId: string,
  expectedVersion: number,
): Promise<LeaveEntitlementCaseDetail> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de dossier invalide.', 422);
  }

  return withSerializable(async (tx) => {
    await assertManageActor(tx, actor);
    const caseRow = await loadCase(tx, actor.organizationId, caseId);
    if (caseRow.status !== 'OPEN') throw conflict('not_open', 'Seul un dossier ouvert peut être annulé.');

    const updated = await tx.leaveEntitlementCase.updateMany({
      where: { id: caseRow.id, organizationId: actor.organizationId, status: 'OPEN', version: expectedVersion },
      data: {
        status: 'CANCELLED',
        version: { increment: 1 },
        cancelledById: actor.id,
        cancelledAt: new Date(),
      },
    });
    if (updated.count !== 1) throw conflict('stale_version', 'Le dossier a changé depuis son affichage. Rechargez la page.');

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'leave_entitlement.cancel',
      subjectType: 'leave_entitlement_case',
      subjectId: caseRow.id,
      data: { previousStatus: caseRow.status },
    }, tx);
    return loadCase(tx, actor.organizationId, caseRow.id);
  });
}

export async function previewLeaveEntitlementDecision(
  actor: { id: string; organizationId: string },
  caseId: string,
): Promise<LeaveEntitlementPreview> {
  await requireReadPermission(actor.id);

  return db.$transaction(async (tx) => {
    const caseRow = await loadCase(tx, actor.organizationId, caseId);
    const organization = await tx.organization.findUnique({ where: { id: actor.organizationId }, select: { settings: true, timezone: true } });
    if (!organization) throw notFound('Organisation');

    const config = parseLeavePeriod(organization.settings);
    const today = todayISO(organization.timezone);
    const currentYear = periodYearForDate(today, config);
    const currentPeriod = periodBoundsForYear(currentYear, config);
    const sourceYear = Number(caseRow.sourcePeriodStart.slice(0, 4));

    const sourceAccount = await tx.leaveBalanceAccount.findUnique({
      where: { userId_leaveTypeId_periodStart: { userId: caseRow.userId, leaveTypeId: caseRow.leaveTypeId, periodStart: caseRow.sourcePeriodStart } },
      select: { id: true },
    });
    const sourceCloseout = await tx.closeoutRun.findUnique({
      where: { organizationId_year: { organizationId: actor.organizationId, year: sourceYear } },
      select: { status: true },
    });
    const sourceClosed = sourceCloseout?.status === 'COMPLETED';
    const expiredOnSource = await getExpiredOnSource(tx, sourceAccount, sourceYear);
    const alreadyCreditedForSource = await getAlreadyCreditedForSource(tx, caseRow);

    const currentAccount = await tx.leaveBalanceAccount.findUnique({
      where: { userId_leaveTypeId_periodStart: { userId: caseRow.userId, leaveTypeId: caseRow.leaveTypeId, periodStart: currentPeriod.periodStart } },
      select: { id: true, locked: true, frozen: true },
    });
    const currentAvailable = currentAccount ? (await summarizeAccount(currentAccount.id, tx)).available : 0;
    const currentCloseout = await tx.closeoutRun.findUnique({
      where: { organizationId_year: { organizationId: actor.organizationId, year: currentYear } },
      select: { status: true },
    });

    const quantity = Number(caseRow.quantity);
    const requiresCarryDeclaration = caseRow.kind === 'SICK_CARRYOVER' && sourceClosed;
    const preconditions = creditPreconditions({
      kind: caseRow.kind,
      sourceClosed,
      rightsAlreadyCarried: requiresCarryDeclaration ? false : caseRow.rightsAlreadyCarried,
      expiredOnSource,
      alreadyCreditedForSource,
      quantity,
    });

    const rules = parseLeaveRules(organization.settings);
    const subject = caseRow.kind === 'SICK_CARRYOVER' ? 'sickCarryover' : 'splitting';
    const rulesDefined = subjectIsDefined(rules, subject) && (caseRow.kind !== 'SPLITTING' || rules.dayUnit !== 'UNKNOWN');
    const sourceValid = periodBoundsForYear(periodYearForDate(caseRow.sourcePeriodStart, config), config).periodStart === caseRow.sourcePeriodStart;

    let reason: string | null = null;
    if (caseRow.status !== 'OPEN') reason = 'Ce dossier n’est plus en attente de décision.';
    else if (!rulesDefined) reason = 'Le régime correspondant n’est plus défini dans Règles de congés applicables.';
    else if (!sourceValid) reason = 'L’exercice d’origine ne correspond plus à un exercice de l’organisation.';
    else if (caseRow.user.status !== 'ACTIVE' || caseRow.user.deletedAt !== null) reason = 'La personne concernée n’est plus active.';
    else if (!caseRow.leaveType.active || !caseRow.leaveType.requiresBalance) reason = 'Ce type de congé ne suit plus de solde.';
    else if (currentCloseout?.status === 'PENDING') reason = 'La clôture de l’exercice courant est en cours.';
    else if (currentCloseout?.status === 'COMPLETED') reason = 'L’exercice courant est clos.';
    else if (currentAccount?.frozen) reason = 'Le compte de l’exercice courant est gelé.';
    else if (currentAccount?.locked) reason = 'Le compte de l’exercice courant est clôturé.';
    else if (!preconditions.ok) reason = preconditions.message;

    return {
      caseId: caseRow.id,
      kind: caseRow.kind,
      status: caseRow.status,
      sourcePeriodStart: caseRow.sourcePeriodStart,
      sourceYear,
      sourceClosed,
      targetPeriodStart: currentPeriod.periodStart,
      targetPeriodEnd: currentPeriod.periodEnd,
      currentAvailable,
      projectedAvailable: reason === null ? currentAvailable + quantity : currentAvailable,
      expiredOnSource,
      alreadyCreditedForSource,
      preconditions,
      requiresCarryDeclaration,
      reason,
    };
  }, { isolationLevel: 'RepeatableRead', timeout: 20_000 });
}

export async function decideLeaveEntitlementCase(
  actor: { id: string; organizationId: string },
  caseId: string,
  expectedVersion: number,
  input: unknown,
): Promise<LeaveEntitlementCaseDetail> {
  let decisionInput;
  try {
    decisionInput = validateLeaveEntitlementDecision(input);
  } catch (error) {
    toDomainError(error);
  }
  if (!decisionInput.confirm) throw new DomainError('confirmation_required', 'Confirmez la décision.', 422);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de dossier invalide.', 422);
  }

  try {
    return await decideInTransaction(actor, caseId, expectedVersion, decisionInput);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw conflict('splitting_already_credited', 'Un dossier de fractionnement a déjà été crédité pour cette personne, ce type et cet exercice d’origine.');
    }
    throw error;
  }
}

async function decideInTransaction(
  actor: { id: string; organizationId: string },
  caseId: string,
  expectedVersion: number,
  decisionInput: ReturnType<typeof validateLeaveEntitlementDecision>,
): Promise<LeaveEntitlementCaseDetail> {
  return withSerializable(async (tx) => {
    const settings = await lockOrganizationSettings(tx, actor.organizationId);
    await assertDecideActor(tx, actor);
    const rules = parseLeaveRules(settings);
    const caseRow = await loadCase(tx, actor.organizationId, caseId);

    if (caseRow.status !== 'OPEN') throw conflict('already_decided', 'Ce dossier a déjà été décidé ou annulé.');
    if (caseRow.userId === actor.id) throw new DomainError('self_decision', 'Vous ne pouvez pas décider d’un dossier qui vous concerne.', 403);
    if (caseRow.version !== expectedVersion) throw conflict('stale_version', 'Le dossier a changé depuis son affichage. Rechargez la page.');

    const subject = caseRow.kind === 'SICK_CARRYOVER' ? 'sickCarryover' : 'splitting';
    if (!subjectIsDefined(rules, subject) || (caseRow.kind === 'SPLITTING' && rules.dayUnit === 'UNKNOWN')) {
      throw new DomainError('rules_not_defined', 'Définissez d’abord le régime correspondant dans Règles de congés applicables.', 409);
    }

    const organization = await tx.organization.findUniqueOrThrow({ where: { id: actor.organizationId }, select: { timezone: true } });
    const config = parseLeavePeriod(settings);
    assertSourcePeriodStart(caseRow.sourcePeriodStart, config);

    const person = await tx.user.findFirst({
      where: { id: caseRow.userId, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    if (!person) throw conflict('person_inactive', 'La personne concernée n’est plus active.');

    const leaveType = await tx.leaveType.findFirst({
      where: { id: caseRow.leaveTypeId, organizationId: actor.organizationId, active: true, requiresBalance: true },
      select: { id: true },
    });
    if (!leaveType) throw conflict('invalid_leave_type', 'Ce type de congé ne suit plus de solde.');

    const sourceYear = Number(caseRow.sourcePeriodStart.slice(0, 4));
    const sourceAccount = await tx.leaveBalanceAccount.findUnique({
      where: { userId_leaveTypeId_periodStart: { userId: caseRow.userId, leaveTypeId: caseRow.leaveTypeId, periodStart: caseRow.sourcePeriodStart } },
      select: { id: true },
    });
    const sourceCloseout = await tx.closeoutRun.findUnique({
      where: { organizationId_year: { organizationId: actor.organizationId, year: sourceYear } },
      select: { status: true },
    });
    const sourceClosed = sourceCloseout?.status === 'COMPLETED';
    const expiredOnSource = await getExpiredOnSource(tx, sourceAccount, sourceYear);
    const alreadyCreditedForSource = await getAlreadyCreditedForSource(tx, caseRow);
    const quantity = Number(caseRow.quantity);
    const rulesSnapshot = {
      subject: rules[subject],
      dayUnit: rules.dayUnit,
    } as Prisma.InputJsonValue;

    if (decisionInput.decision === 'CREDIT') {
      const preconditions = creditPreconditions({
        kind: caseRow.kind,
        sourceClosed,
        rightsAlreadyCarried: decisionInput.rightsAlreadyCarried,
        expiredOnSource,
        alreadyCreditedForSource,
        quantity,
      });
      if (!preconditions.ok) throw new DomainError(preconditions.code, preconditions.message, 409);

      const today = todayISO(organization.timezone);
      const currentYear = periodYearForDate(today, config);
      const currentPeriod = periodBoundsForYear(currentYear, config);
      const currentCloseout = await tx.closeoutRun.findUnique({
        where: { organizationId_year: { organizationId: actor.organizationId, year: currentYear } },
        select: { status: true },
      });
      if (currentCloseout?.status === 'PENDING') throw conflict('period_closing', 'La clôture de l’exercice courant est en cours.');
      if (currentCloseout?.status === 'COMPLETED') throw conflict('period_closed', 'L’exercice courant est clos.');

      const account = await ensureAccount(tx, caseRow.userId, caseRow.leaveTypeId, currentYear);
      if (account.locked) throw conflict('period_closed', 'Le compte de l’exercice courant est clôturé.');
      if (account.frozen) throw conflict('balance_frozen', 'Le compte de l’exercice courant est gelé.');

      const sourceKey = `leave-entitlement:${caseRow.id}:credit`;
      const updated = await tx.leaveEntitlementCase.updateMany({
        where: { id: caseRow.id, organizationId: actor.organizationId, status: 'OPEN', version: expectedVersion },
        data: {
          status: 'CREDITED',
          version: { increment: 1 },
          decidedById: actor.id,
          decidedAt: new Date(),
          decisionComment: decisionInput.comment || null,
          rightsAlreadyCarried: caseRow.kind === 'SICK_CARRYOVER' ? decisionInput.rightsAlreadyCarried : null,
          rulesSnapshot,
          creditSourceKey: sourceKey,
          creditedPeriodStart: currentPeriod.periodStart,
        },
      });
      if (updated.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

      const ledger = await postTransaction(tx, {
        accountId: account.id,
        sourceKey,
        type: 'ADJUSTMENT',
        quantity,
        effectiveDate: today,
        reason: creditReason(caseRow.kind, caseRow.id),
        createdById: actor.id,
      });

      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'leave_entitlement.decide_credit',
        subjectType: 'leave_entitlement_case',
        subjectId: caseRow.id,
        data: {
          decision: 'CREDIT',
          kind: caseRow.kind,
          quantity,
          creditedPeriodStart: currentPeriod.periodStart,
          ledgerTransactionId: ledger.id,
        },
      }, tx);
      return loadCase(tx, actor.organizationId, caseRow.id);
    }

    const updated = await tx.leaveEntitlementCase.updateMany({
      where: { id: caseRow.id, organizationId: actor.organizationId, status: 'OPEN', version: expectedVersion },
      data: {
        status: 'NO_CREDIT',
        version: { increment: 1 },
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionComment: decisionInput.comment || null,
        rightsAlreadyCarried: caseRow.kind === 'SICK_CARRYOVER' ? decisionInput.rightsAlreadyCarried : null,
        rulesSnapshot,
      },
    });
    if (updated.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'leave_entitlement.decide_no_credit',
      subjectType: 'leave_entitlement_case',
      subjectId: caseRow.id,
      data: { decision: 'NO_CREDIT', kind: caseRow.kind },
    }, tx);
    return loadCase(tx, actor.organizationId, caseRow.id);
  });
}

export async function listLeaveEntitlementCases(actor: { id: string; organizationId: string }): Promise<LeaveEntitlementSummary[]> {
  await requireReadPermission(actor.id);
  const rows = await db.leaveEntitlementCase.findMany({
    where: { organizationId: actor.organizationId },
    include: {
      user: { select: { firstName: true, lastName: true, displayName: true } },
      leaveType: { select: { label: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map((row) => ({
    id: row.id,
    person: displayName(row.user),
    leaveType: row.leaveType.label,
    kind: row.kind,
    sourcePeriodStart: row.sourcePeriodStart,
    quantity: Number(row.quantity),
    status: row.status,
    createdAt: row.createdAt,
  }));
}

export async function getLeaveEntitlementCase(actor: { id: string; organizationId: string }, caseId: string): Promise<LeaveEntitlementCaseDetail> {
  await requireReadPermission(actor.id);
  const caseRow = await db.leaveEntitlementCase.findFirst({
    where: { id: caseId, organizationId: actor.organizationId },
    include: DETAIL_INCLUDE,
  });
  if (!caseRow) throw notFound('Dossier de droits');
  return caseRow;
}
