import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import { closeYear } from '@/server/services/closeout';
import { updateLeaveRules } from '@/server/services/leave-rules';
import { ensureAccount, postTransaction, summarizeAccount } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import {
  cancelLeaveEntitlementCase,
  createLeaveEntitlementCase,
  decideLeaveEntitlementCase,
  previewLeaveEntitlementDecision,
} from '@/server/services/leave-entitlements';
import { exportPersonalData } from '@/server/services/personal-export';

const RUN = randomUUID();
const APRIL = { startMonth: 4, startDay: 1 };
const SOURCE_PERIOD = '2028-04-01';
const CURRENT_PERIOD = '2029-04-01';

type Fixture = {
  organizationId: string;
  otherOrganizationId: string;
  adminManageId: string;
  adminDecideId: string;
  adminBothId: string;
  employeeId: string;
  disabledId: string;
  otherAdminId: string;
  typeId: string;
};

const fixtures: Fixture[] = [];

async function createFixture(label: string): Promise<Fixture> {
  const slug = `${label}-${RUN}`;
  const organization = await db.organization.create({ data: { name: `Droits ${label}`, slug, timezone: 'Europe/Paris', settings: { leavePeriod: APRIL } } });
  const otherOrganization = await db.organization.create({ data: { name: `Autre ${slug}`, slug: `autre-${slug}` } });
  const adminManageRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `Manage ${slug}`, permissions: ['leaveentitlement.manage', 'leaverules.manage', 'balance.adjust', 'balance.allocate'] } });
  const adminDecideRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `Decide ${slug}`, permissions: ['leaveentitlement.decide', 'leaverules.manage', 'balance.adjust', 'balance.allocate'] } });
  const adminBothRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `Both ${slug}`, permissions: ['leaveentitlement.manage', 'leaveentitlement.decide', 'leaverules.manage', 'balance.adjust', 'balance.allocate'] } });
  const employeeRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `Employee ${slug}`, permissions: ['leaveentitlement.decide'] } });
  const disabledRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `Disabled ${slug}`, permissions: ['leaveentitlement.manage'] } });
  const otherAdminRole = await db.aclRole.create({ data: { organizationId: otherOrganization.id, name: `Other ${slug}`, permissions: ['leaveentitlement.manage'] } });
  const adminManage = await db.user.create({ data: { organizationId: organization.id, email: `manage-${slug}@test.local`, firstName: 'Manage', lastName: 'Admin' } });
  const adminDecide = await db.user.create({ data: { organizationId: organization.id, email: `decide-${slug}@test.local`, firstName: 'Decide', lastName: 'Admin' } });
  const adminBoth = await db.user.create({ data: { organizationId: organization.id, email: `both-${slug}@test.local`, firstName: 'Both', lastName: 'Admin' } });
  const employee = await db.user.create({ data: { organizationId: organization.id, email: `employee-${slug}@test.local`, firstName: 'Eve', lastName: 'Employee' } });
  const disabled = await db.user.create({ data: { organizationId: organization.id, email: `disabled-${slug}@test.local`, firstName: 'Ancien', lastName: 'Admin', status: 'DISABLED' } });
  const otherAdmin = await db.user.create({ data: { organizationId: otherOrganization.id, email: `other-${slug}@test.local`, firstName: 'Autre', lastName: 'Admin' } });
  await db.userAclRole.createMany({ data: [
    { userId: adminManage.id, roleId: adminManageRole.id },
    { userId: adminDecide.id, roleId: adminDecideRole.id },
    { userId: adminBoth.id, roleId: adminBothRole.id },
    { userId: employee.id, roleId: employeeRole.id },
    { userId: disabled.id, roleId: disabledRole.id },
    { userId: otherAdmin.id, roleId: otherAdminRole.id },
  ] });
  const type = await db.leaveType.create({ data: { organizationId: organization.id, code: `DROITS-${RUN}`, label: 'Congé droits', requiresBalance: true, policies: { create: { name: 'Politique', carryoverLimit: 5, minimumNoticeDays: 0 } } } });
  const fixture: Fixture = {
    organizationId: organization.id,
    otherOrganizationId: otherOrganization.id,
    adminManageId: adminManage.id,
    adminDecideId: adminDecide.id,
    adminBothId: adminBoth.id,
    employeeId: employee.id,
    disabledId: disabled.id,
    otherAdminId: otherAdmin.id,
    typeId: type.id,
  };
  fixtures.push(fixture);
  return fixture;
}

async function removeFixture(fixture: Fixture) {
  for (const organizationId of [fixture.organizationId, fixture.otherOrganizationId]) {
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: { organizationId } } } }));
    await db.leaveEntitlementCase.deleteMany({ where: { organizationId } });
    await db.leaveBalanceAccount.deleteMany({ where: { user: { organizationId } } });
    await db.closeoutRun.deleteMany({ where: { organizationId } });
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.emailOutbox.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.leavePolicy.deleteMany({ where: { leaveType: { organizationId } } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  }
}

async function enableRules(fixture: Fixture, kind: 'SICK_CARRYOVER' | 'SPLITTING' | 'BOTH') {
  await updateLeaveRules({ id: fixture.adminBothId, organizationId: fixture.organizationId }, {
    sickCarryover: kind === 'SICK_CARRYOVER' || kind === 'BOTH' ? { regime: 'LEGAL_DEFAULT', reference: null } : { regime: 'NOT_DEFINED', reference: null },
    splitting: kind === 'SPLITTING' || kind === 'BOTH' ? { regime: 'LEGAL_DEFAULT', reference: null } : { regime: 'NOT_DEFINED', reference: null },
    departureOrder: { regime: 'NOT_DEFINED', reference: null },
    dayUnit: 'OUVRABLES',
    confirm: true,
  });
}

async function disableRules(fixture: Fixture) {
  await updateLeaveRules({ id: fixture.adminBothId, organizationId: fixture.organizationId }, {
    sickCarryover: { regime: 'NOT_DEFINED', reference: null },
    splitting: { regime: 'NOT_DEFINED', reference: null },
    departureOrder: { regime: 'NOT_DEFINED', reference: null },
    dayUnit: 'UNKNOWN',
    confirm: true,
  });
}

async function allocate(fixture: Fixture, userId: string, year: number, quantity = 10) {
  await withSerializable(async (tx) => {
    const account = await ensureAccount(tx, userId, fixture.typeId, year);
    await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity, effectiveDate: account.periodStart, reason: 'Allocation de test' });
  });
}

async function closeSource(fixture: Fixture) {
  await allocate(fixture, fixture.employeeId, 2028, 10);
  await closeYear(fixture.organizationId, 2028, fixture.adminBothId);
}

function caseInput(fixture: Fixture, clientRequestId: string, overrides: Record<string, unknown> = {}) {
  return {
    kind: 'SICK_CARRYOVER',
    userId: fixture.employeeId,
    leaveTypeId: fixture.typeId,
    sourcePeriodStart: SOURCE_PERIOD,
    quantity: 2,
    basis: 'Décompte RH',
    returnDate: null,
    informationDate: null,
    deadlineDate: null,
    clientRequestId,
    ...overrides,
  };
}

const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

describe.skipIf(!process.env.DATABASE_URL)('dossiers de droits', () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2029-06-04T12:00:00Z'));
  });

  afterAll(async () => {
    vi.useRealTimers();
    for (const fixture of fixtures) await removeFixture(fixture);
  });

  it('refuse si le régime n’est pas défini', async () => {
    const fixture = await createFixture('rules');
    await expect(createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()))).rejects.toMatchObject({ code: 'rules_not_defined', status: 409 });
  });

  it('refuse à la décision si le régime devient non défini', async () => {
    const fixture = await createFixture('rules-decision');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const caseRow = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID()));
    await disableRules(fixture);
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'NO_CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true })).rejects.toMatchObject({ code: 'rules_not_defined', status: 409 });
  });

  it('refuse sans droit, acteur désactivé ou autre tenant', async () => {
    const fixture = await createFixture('refus');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await expect(createLeaveEntitlementCase({ id: fixture.employeeId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()))).rejects.toMatchObject({ status: 403 });
    await expect(createLeaveEntitlementCase({ id: fixture.disabledId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()))).rejects.toMatchObject({ status: 403 });
    await expect(createLeaveEntitlementCase({ id: fixture.otherAdminId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()))).rejects.toMatchObject({ status: 403 });
  });

  it('refuse l’auto-décision', async () => {
    const fixture = await createFixture('self');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()));
    await expect(decideLeaveEntitlementCase({ id: fixture.employeeId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'NO_CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true })).rejects.toMatchObject({ code: 'self_decision', status: 403 });
  });

  it('est idempotent à la création', async () => {
    const fixture = await createFixture('idempotence');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const clientRequestId = randomUUID();
    const input = caseInput(fixture, clientRequestId);
    const created = await createLeaveEntitlementCase(actor, input);
    const replay = await createLeaveEntitlementCase(actor, input);
    expect(replay.id).toBe(created.id);
    await expect(createLeaveEntitlementCase(actor, { ...input, basis: 'Autre justification' })).rejects.toMatchObject({ code: 'idempotency_mismatch', status: 409 });
  });

  it('refuse le crédit si l’origine n’est pas close et accepte sans crédit', async () => {
    const fixture = await createFixture('non-close');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const caseRow = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { sourcePeriodStart: CURRENT_PERIOD }));
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true })).rejects.toMatchObject({ code: 'source_not_closed', status: 409 });
    const decided = await decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'NO_CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true });
    expect(decided.status).toBe('NO_CREDIT');
  });

  it('refuse le crédit si l’état de report est inconnu ou déjà reporté', async () => {
    const fixture = await createFixture('carry-status');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const caseRow = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID()));
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true })).rejects.toMatchObject({ code: 'carry_status_required', status: 409 });
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: true, comment: '', confirm: true })).rejects.toMatchObject({ code: 'rights_already_carried', status: 409 });
  });

  it('crédite une fois sur l’exercice courant et laisse l’origine verrouillée', async () => {
    const fixture = await createFixture('credit');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    await allocate(fixture, fixture.employeeId, 2029, 10);
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const caseRow = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { quantity: 2 }));
    const sourceAccount = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId: fixture.employeeId, leaveTypeId: fixture.typeId, periodStart: SOURCE_PERIOD } } });
    const sourceBefore = await summarizeAccount(sourceAccount.id);
    const sourceEntriesBefore = await db.leaveBalanceTransaction.count({ where: { accountId: sourceAccount.id } });
    const currentBefore = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId: fixture.employeeId, leaveTypeId: fixture.typeId, periodStart: CURRENT_PERIOD } } });
    // L’exercice courant porte déjà l’allocation et le report posé par la vraie clôture.
    const availableBefore = (await summarizeAccount(currentBefore.id)).available;
    const decided = await decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: 'OK', confirm: true });
    expect(decided.status).toBe('CREDITED');
    expect(decided.creditSourceKey).toBe(`leave-entitlement:${caseRow.id}:credit`);
    expect(decided.creditedPeriodStart).toBe(CURRENT_PERIOD);
    const currentAccount = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId: fixture.employeeId, leaveTypeId: fixture.typeId, periodStart: CURRENT_PERIOD } } });
    expect(await summarizeAccount(currentAccount.id)).toMatchObject({ available: availableBefore + 2 });
    const ledger = await db.leaveBalanceTransaction.findMany({ where: { sourceKey: `leave-entitlement:${caseRow.id}:credit` } });
    expect(ledger).toHaveLength(1);
    expect(ledger.map((row) => [row.type, Number(row.quantity), row.accountId])).toEqual([['ADJUSTMENT', 2, currentAccount.id]]);
    const sourceAfter = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { id: sourceAccount.id } });
    expect(sourceAfter.locked).toBe(true);
    expect(await summarizeAccount(sourceAfter.id)).toEqual(sourceBefore);
    expect(await db.leaveBalanceTransaction.count({ where: { accountId: sourceAfter.id } })).toBe(sourceEntriesBefore);
  });

  it('refuse le dépassement de l’expiré en cumul', async () => {
    const fixture = await createFixture('exceed');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const first = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { quantity: 3 }));
    await decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, first.id, first.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true });
    const second = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { quantity: 3 }));
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, second.id, second.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true })).rejects.toMatchObject({ code: 'exceeds_expired', status: 409 });
  });

  it('refuse un second fractionnement crédité pour la même origine', async () => {
    const fixture = await createFixture('splitting');
    await enableRules(fixture, 'SPLITTING');
    const actor = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const first = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { kind: 'SPLITTING', quantity: 2 }));
    await decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, first.id, first.version, { decision: 'CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true });
    const second = await createLeaveEntitlementCase(actor, caseInput(fixture, randomUUID(), { kind: 'SPLITTING', quantity: 2 }));
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, second.id, second.version, { decision: 'CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true })).rejects.toMatchObject({ code: 'splitting_already_credited', status: 409 });
  });

  it('refuse si le compte courant est gelé', async () => {
    const fixture = await createFixture('frozen');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    await allocate(fixture, fixture.employeeId, 2029, 10);
    await db.leaveBalanceAccount.updateMany({ where: { userId: fixture.employeeId, periodStart: CURRENT_PERIOD }, data: { frozen: true } });
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()));
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true })).rejects.toMatchObject({ code: 'balance_frozen', status: 409 });
  });

  it('refuse si la personne concernée est désactivée', async () => {
    const fixture = await createFixture('inactive');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID(), { sourcePeriodStart: CURRENT_PERIOD }));
    await db.user.update({ where: { id: fixture.employeeId }, data: { status: 'DISABLED' } });
    await expect(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'NO_CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true })).rejects.toMatchObject({ code: 'person_inactive', status: 409 });
  });

  it('ne produit qu’une écriture pour deux décisions simultanées', async () => {
    const fixture = await createFixture('race');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()));
    const decide = () => settle(decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true }));
    const results = await Promise.all([decide(), decide()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    expect(await db.leaveBalanceTransaction.count({ where: { sourceKey: `leave-entitlement:${caseRow.id}:credit` } })).toBe(1);
  });

  it('deux dossiers différents décidés en même temps ne dépassent jamais l’expiré', async () => {
    const fixture = await createFixture('race-cap');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    const manager = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const decider = { id: fixture.adminDecideId, organizationId: fixture.organizationId };
    // La clôture a fait expirer 5 jours : deux dossiers de 3 ne peuvent pas être crédités tous les deux.
    const first = await createLeaveEntitlementCase(manager, caseInput(fixture, randomUUID(), { quantity: 3 }));
    const second = await createLeaveEntitlementCase(manager, caseInput(fixture, randomUUID(), { quantity: 3 }));
    const credit = (caseRow: { id: string; version: number }) => settle(decideLeaveEntitlementCase(decider, caseRow.id, caseRow.version,
      { decision: 'CREDIT', rightsAlreadyCarried: false, comment: '', confirm: true }));
    const results = await Promise.all([credit(first), credit(second)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const refused = results.find((result) => !result.ok);
    expect(refused).toMatchObject({ error: { code: 'exceeds_expired' } });
    const credited = await db.leaveEntitlementCase.findMany({ where: { organizationId: fixture.organizationId, status: 'CREDITED' }, select: { quantity: true } });
    expect(credited.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(3);
    expect(await db.leaveBalanceTransaction.count({ where: { sourceKey: { startsWith: 'leave-entitlement:' }, account: { userId: fixture.employeeId } } })).toBe(1);
  });

  it('deux fractionnements différents décidés en même temps n’en créditent qu’un', async () => {
    const fixture = await createFixture('race-split');
    await enableRules(fixture, 'SPLITTING');
    const manager = { id: fixture.adminManageId, organizationId: fixture.organizationId };
    const decider = { id: fixture.adminDecideId, organizationId: fixture.organizationId };
    const first = await createLeaveEntitlementCase(manager, caseInput(fixture, randomUUID(), { kind: 'SPLITTING', quantity: 2 }));
    const second = await createLeaveEntitlementCase(manager, caseInput(fixture, randomUUID(), { kind: 'SPLITTING', quantity: 1 }));
    const credit = (caseRow: { id: string; version: number }) => settle(decideLeaveEntitlementCase(decider, caseRow.id, caseRow.version,
      { decision: 'CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true }));
    const results = await Promise.all([credit(first), credit(second)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ error: { code: 'splitting_already_credited' } });
    expect(await db.leaveEntitlementCase.count({ where: { organizationId: fixture.organizationId, status: 'CREDITED' } })).toBe(1);
  });

  it('n’écrit rien pendant l’aperçu', async () => {
    const fixture = await createFixture('preview');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID(), { sourcePeriodStart: CURRENT_PERIOD }));
    const before = {
      accounts: await db.leaveBalanceAccount.count({ where: { user: { organizationId: fixture.organizationId } } }),
      entries: await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: fixture.organizationId } } } }),
      audits: await db.auditEvent.count({ where: { organizationId: fixture.organizationId } }),
    };
    await previewLeaveEntitlementDecision({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id);
    expect({
      accounts: await db.leaveBalanceAccount.count({ where: { user: { organizationId: fixture.organizationId } } }),
      entries: await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: fixture.organizationId } } } }),
      audits: await db.auditEvent.count({ where: { organizationId: fixture.organizationId } }),
    }).toEqual(before);
  });

  it('annule un dossier ouvert', async () => {
    const fixture = await createFixture('cancel');
    await enableRules(fixture, 'SICK_CARRYOVER');
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()));
    const cancelled = await cancelLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version);
    expect(cancelled.status).toBe('CANCELLED');
    await expect(cancelLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, cancelled.id, cancelled.version)).rejects.toMatchObject({ code: 'not_open', status: 409 });
  });

  it('exporte les dossiers de la personne sans auteur', async () => {
    const fixture = await createFixture('export');
    await enableRules(fixture, 'SICK_CARRYOVER');
    await closeSource(fixture);
    const caseRow = await createLeaveEntitlementCase({ id: fixture.adminManageId, organizationId: fixture.organizationId }, caseInput(fixture, randomUUID()));
    await decideLeaveEntitlementCase({ id: fixture.adminDecideId, organizationId: fixture.organizationId }, caseRow.id, caseRow.version, { decision: 'CREDIT', rightsAlreadyCarried: false, comment: 'Décision RH', confirm: true });
    const own = await exportPersonalData({ id: fixture.employeeId, organizationId: fixture.organizationId });
    expect(own.counts.leaveEntitlementCases).toBe(1);
    expect(own.leaveEntitlementCases[0]).toMatchObject({ sourcePeriodStart: SOURCE_PERIOD, quantity: 2, status: 'CREDITED', decisionComment: 'Décision RH' });
    expect(own.leaveEntitlementCases[0]).not.toHaveProperty('createdById');
    const admin = await exportPersonalData({ id: fixture.adminManageId, organizationId: fixture.organizationId });
    expect(admin.leaveEntitlementCases).toEqual([]);
  });
});
