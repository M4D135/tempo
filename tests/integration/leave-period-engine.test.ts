import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';

// Point d’arrêt de test : suspend updateLeavePeriod après son écriture et avant
// son COMMIT, pour rejouer de façon déterministe l’ordre « réglage d’abord ».
const auditGate = vi.hoisted(() => ({ beforePeriodAudit: null as null | (() => Promise<void>) }));
vi.mock('@/server/services/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/services/audit')>();
  return {
    ...actual,
    audit: async (...args: Parameters<typeof actual.audit>) => {
      if (args[0].action === 'period.update' && auditGate.beforePeriodAudit) {
        const pause = auditGate.beforePeriodAudit;
        auditGate.beforePeriodAudit = null;
        await pause();
      }
      return actual.audit(...args);
    },
  };
});

import { db } from '@/server/db';
import { getCurrentPeriod, parseLeavePeriod, periodBoundsForYear, type LeavePeriodConfig } from '@/server/domain/period';
import { creditMonthlyAccrual } from '@/server/services/accrual-entry';
import { createBalanceAdjustmentRequest, decideBalanceAdjustmentRequest } from '@/server/services/balance-adjustments';
import { adjustBalance, ensureAccount, postTransaction, reverseOutstanding, summarizeAccount } from '@/server/services/balances';
import { closeYear, previewCloseout } from '@/server/services/closeout';
import { updateLeavePeriod } from '@/server/services/leave-period';
import { cancelOwnRequest, createRequest, decideRequest, submitRequest } from '@/server/services/leave-requests';
import { withSerializable } from '@/server/services/transactions';
import { saturdayMarkers } from '../helpers/holiday-years';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

const RUN = randomUUID();
const YEARS = [2028, 2029, 2030, 2031];
const CIVIL: LeavePeriodConfig = { startMonth: 1, startDay: 1 };
const APRIL: LeavePeriodConfig = { startMonth: 4, startDay: 1 };
const JUNE: LeavePeriodConfig = { startMonth: 6, startDay: 1 };

type Fixture = { organizationId: string; admin: User; manager: User; employee: User; employee2: User; typeId: string };
const fixtures: Fixture[] = [];

async function createFixture(period: LeavePeriodConfig, label: string): Promise<Fixture> {
  const slug = `${label}-${RUN}`;
  const org = await db.organization.create({ data: { name: `Période ${label}`, slug, timezone: 'Europe/Paris',
    settings: { leavePeriod: { ...period }, inactivityProjectionMonths: 3 } } });
  const organizationId = org.id;
  const [adminRole, managerRole, employeeRole] = await Promise.all([
    db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['leaveperiod.manage', 'balance.adjust', 'balance.allocate', 'accrual.manage'] } }),
    db.aclRole.create({ data: { organizationId, name: 'Encadrement', permissions: ['request.approve.team', 'request.view.all', 'balance.adjustment.approve.team'] } }),
    db.aclRole.create({ data: { organizationId, name: 'Personnel', permissions: ['request.create.self', 'request.edit.self', 'balance.view.self', 'balance.adjustment.request.self'] } }),
  ]);
  const person = (key: string, managerId?: string) => db.user.create({ data: { organizationId, email: `${key}-${slug}@test.local`, firstName: key, lastName: 'Période', managerId } });
  const admin = await person('admin');
  const manager = await person('manager');
  const employee = await person('employee', manager.id);
  const employee2 = await person('employee2', manager.id);
  await db.userAclRole.createMany({ data: [{ userId: admin.id, roleId: adminRole.id }, { userId: manager.id, roleId: managerRole.id },
    { userId: employee.id, roleId: employeeRole.id }, { userId: employee2.id, roleId: employeeRole.id }] });
  const schedule = await db.workSchedule.create({ data: { organizationId, name: 'Semaine standard',
    days: { create: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, working: weekday <= 5, morningWorking: weekday <= 5, afternoonWorking: weekday <= 5 })) } } });
  await db.user.updateMany({ where: { organizationId }, data: { workScheduleId: schedule.id } });
  await db.holidayCalendar.create({ data: { organizationId, name: 'Sans férié en semaine', holidays: { create: saturdayMarkers(YEARS) } } });
  const type = await db.leaveType.create({ data: { organizationId, code: 'PERIODE', label: 'Congé de test', requiresBalance: true,
    policies: { create: { name: 'Politique', carryoverLimit: 5, allowNegative: true, negativeLimit: 5, accrualRate: 2.5, minimumNoticeDays: 0 } } } });
  const fixture = { organizationId, admin, manager, employee, employee2, typeId: type.id };
  fixtures.push(fixture);
  return fixture;
}

async function removeFixture({ organizationId }: Fixture) {
  const inOrg = { organizationId };
  await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
  await db.balanceAdjustmentRequest.deleteMany({ where: inOrg });
  await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
  await db.closeoutRun.deleteMany({ where: inOrg });
  await db.emailOutbox.deleteMany({ where: inOrg });
  await db.notification.deleteMany({ where: { user: inOrg } });
  await db.auditEvent.deleteMany({ where: inOrg });
  await db.leaveHandover.deleteMany({ where: inOrg });
  await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
  await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
  await db.leaveRequest.deleteMany({ where: inOrg });
  await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
  await db.leaveType.deleteMany({ where: inOrg });
  await db.userAclRole.deleteMany({ where: { user: inOrg } });
  await db.user.deleteMany({ where: inOrg });
  await db.workSchedule.deleteMany({ where: inOrg });
  await db.aclRole.deleteMany({ where: inOrg });
  await db.holidayCalendar.deleteMany({ where: inOrg });
  await db.organization.delete({ where: { id: organizationId } });
}

async function allocate(fixture: Fixture, userId: string, year: number, quantity = 20) {
  await withSerializable(async (tx) => {
    const account = await ensureAccount(tx, userId, fixture.typeId, year);
    await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity, effectiveDate: account.periodStart, reason: 'Allocation de test' });
  });
}

async function accountFor(userId: string, leaveTypeId: string, periodStart: string) {
  return db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId, leaveTypeId, periodStart } } });
}

/** Somme des écritures d’une demande sur un compte, par type. */
async function byType(accountId: string, requestId: string) {
  const rows = await db.leaveBalanceTransaction.findMany({ where: { accountId, requestId } });
  const sums: Record<string, number> = {};
  for (const row of rows) sums[row.type] = (sums[row.type] ?? 0) + Number(row.quantity);
  return sums;
}

async function available(accountId: string) {
  return (await summarizeAccount(accountId)).available;
}

async function settingsOf(organizationId: string) {
  return (await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } })).settings;
}

async function ledgerFootprint(organizationId: string) {
  const inOrg = { organizationId };
  return {
    accounts: await db.leaveBalanceAccount.count({ where: { user: inOrg } }),
    locked: await db.leaveBalanceAccount.count({ where: { user: inOrg, locked: true } }),
    entries: await db.leaveBalanceTransaction.count({ where: { account: { user: inOrg } } }),
    runs: await db.closeoutRun.count({ where: inOrg }),
    audits: await db.auditEvent.count({ where: inOrg }),
    notifications: await db.notification.count({ where: { user: inOrg } }),
  };
}

// Seule l’horloge Date est simulée : ce délai est réel et laisse PostgreSQL
// installer l’attente de verrou avant de libérer l’autre transaction.
const realDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const change = (period: LeavePeriodConfig, inactivityProjectionMonths = 3) => ({ ...period, inactivityProjectionMonths, confirmPeriodChange: true });
const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

describe.skipIf(!process.env.DATABASE_URL)('moteur de période annuelle configurable', () => {
  let apr: Fixture;
  let jun: Fixture;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    apr = await createFixture(APRIL, 'avril');
    jun = await createFixture(JUNE, 'juin');
  });

  afterAll(async () => {
    vi.useRealTimers();
    auditGate.beforePeriodAudit = null;
    for (const fixture of fixtures) await removeFixture(fixture);
  });

  it('avril : une demande à cheval sur le 1er avril réserve puis consomme chaque exercice', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    await allocate(apr, apr.employee.id, 2028);
    await allocate(apr, apr.employee.id, 2029);
    // Jeudi 29 et vendredi 30 mars (exercice 2028), lundi 2 avril (exercice 2029).
    const request = await createRequest(apr.employee, { leaveTypeId: apr.typeId, startDate: '2029-03-29', endDate: '2029-04-02', startPart: 'FULL', endPart: 'FULL' });
    const submitted = await submitRequest(apr.employee, request.id);
    const account2028 = await accountFor(apr.employee.id, apr.typeId, '2028-04-01');
    const account2029 = await accountFor(apr.employee.id, apr.typeId, '2029-04-01');
    expect(account2028.periodEnd).toBe('2029-03-31');
    expect(account2029.periodEnd).toBe('2030-03-31');
    expect(await byType(account2028.id, request.id)).toEqual({ RESERVATION: -2 });
    expect(await byType(account2029.id, request.id)).toEqual({ RESERVATION: -1 });

    await decideRequest(apr.manager, request.id, submitted.version, 'approve');
    expect(await byType(account2028.id, request.id)).toEqual({ RESERVATION: -2, RESERVATION_RELEASE: 2, CONSUMPTION: -2 });
    expect(await byType(account2029.id, request.id)).toEqual({ RESERVATION: -1, RESERVATION_RELEASE: 1, CONSUMPTION: -1 });
    expect(await available(account2028.id)).toBe(18);
    expect(await available(account2029.id)).toBe(19);
    // Aucun compte civil n’a été créé à côté des exercices réels.
    expect(await db.leaveBalanceAccount.count({ where: { userId: apr.employee.id, periodStart: { endsWith: '-01-01' } } })).toBe(0);
  });

  it('avril : l’annulation avant validation libère chaque exercice', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    await allocate(apr, apr.employee2.id, 2028);
    await allocate(apr, apr.employee2.id, 2029);
    const request = await createRequest(apr.employee2, { leaveTypeId: apr.typeId, startDate: '2029-03-29', endDate: '2029-04-02', startPart: 'FULL', endPart: 'FULL' });
    await submitRequest(apr.employee2, request.id);
    const account2028 = await accountFor(apr.employee2.id, apr.typeId, '2028-04-01');
    const account2029 = await accountFor(apr.employee2.id, apr.typeId, '2029-04-01');
    expect(await available(account2028.id)).toBe(18);
    expect(await available(account2029.id)).toBe(19);

    await cancelOwnRequest(apr.employee2, request.id);
    expect(await byType(account2028.id, request.id)).toEqual({ RESERVATION: -2, RESERVATION_RELEASE: 2 });
    expect(await byType(account2029.id, request.id)).toEqual({ RESERVATION: -1, RESERVATION_RELEASE: 1 });
    expect(await available(account2028.id)).toBe(20);
    expect(await available(account2029.id)).toBe(20);
  });

  it('juin : franchissement du 1er juin, puis janvier suivant rattaché à l’exercice commencé en juin', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    await allocate(jun, jun.employee.id, 2028);
    await allocate(jun, jun.employee.id, 2029);
    // Mercredi 30 et jeudi 31 mai (exercice 2028), vendredi 1er juin (exercice 2029).
    const request = await createRequest(jun.employee, { leaveTypeId: jun.typeId, startDate: '2029-05-30', endDate: '2029-06-01', startPart: 'FULL', endPart: 'FULL' });
    const submitted = await submitRequest(jun.employee, request.id);
    const account2028 = await accountFor(jun.employee.id, jun.typeId, '2028-06-01');
    const account2029 = await accountFor(jun.employee.id, jun.typeId, '2029-06-01');
    expect(account2028.periodEnd).toBe('2029-05-31');
    expect(await byType(account2028.id, request.id)).toEqual({ RESERVATION: -2 });
    expect(await byType(account2029.id, request.id)).toEqual({ RESERVATION: -1 });
    await decideRequest(jun.manager, request.id, submitted.version, 'approve');
    expect(await available(account2028.id)).toBe(18);
    expect(await available(account2029.id)).toBe(19);

    await allocate(jun, jun.employee2.id, 2029);
    const january = await createRequest(jun.employee2, { leaveTypeId: jun.typeId, startDate: '2030-01-02', endDate: '2030-01-03', startPart: 'FULL', endPart: 'FULL' });
    await submitRequest(jun.employee2, january.id);
    const januaryAccount = await accountFor(jun.employee2.id, jun.typeId, '2029-06-01');
    expect(await byType(januaryAccount.id, january.id)).toEqual({ RESERVATION: -2 });
    expect(await db.leaveBalanceAccount.count({ where: { userId: jun.employee2.id } })).toBe(1);
  });

  it('acquisitions : chaque mois crédite l’exercice qui contient sa date d’effet', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    const credit = (fixture: Fixture, effectiveDate: string) => withSerializable((tx) => creditMonthlyAccrual(tx,
      { organizationId: fixture.organizationId, userId: fixture.manager.id, leaveTypeId: fixture.typeId, effectiveDate }));

    expect(await credit(apr, '2029-03-15')).toBe('POSTED');
    expect(await credit(apr, '2029-04-15')).toBe('POSTED');
    expect(await credit(apr, '2029-04-15')).toBe('ALREADY_POSTED');
    const aprAccounts = await db.leaveBalanceAccount.findMany({ where: { userId: apr.manager.id }, orderBy: { periodStart: 'asc' },
      include: { transactions: { select: { type: true, quantity: true, effectiveDate: true } } } });
    expect(aprAccounts.map((account) => [account.periodStart, account.periodEnd, account.transactions.map((row) => [row.type, Number(row.quantity), row.effectiveDate])])).toEqual([
      ['2028-04-01', '2029-03-31', [['ACCRUAL', 2.5, '2029-03-15']]],
      ['2029-04-01', '2030-03-31', [['ACCRUAL', 2.5, '2029-04-15']]],
    ]);

    expect(await credit(jun, '2029-05-15')).toBe('POSTED');
    expect(await credit(jun, '2029-06-15')).toBe('POSTED');
    const junAccounts = await db.leaveBalanceAccount.findMany({ where: { userId: jun.manager.id }, orderBy: { periodStart: 'asc' } });
    expect(junAccounts.map((account) => [account.periodStart, account.periodEnd])).toEqual([
      ['2028-06-01', '2029-05-31'],
      ['2029-06-01', '2030-05-31'],
    ]);
  });

  it('ajustements : la date d’effet désigne l’exercice, côté administration comme côté manager', async () => {
    const fixture = await createFixture(APRIL, 'ajustements');
    vi.setSystemTime(new Date('2029-05-02T12:00:00Z'));
    const admin = { organizationId: fixture.organizationId, actorId: fixture.admin.id, userId: fixture.employee.id, leaveTypeId: fixture.typeId };

    await adjustBalance({ ...admin, year: 2029, quantity: 1.5, effectiveDate: '2029-05-02', reason: 'Correction administrative', clientRequestId: randomUUID() });
    const current = await accountFor(fixture.employee.id, fixture.typeId, '2029-04-01');
    expect(current.periodEnd).toBe('2030-03-31');
    expect(await available(current.id)).toBe(1.5);
    // Le 31 mars 2029 appartient à l’exercice commencé en 2028, pas à « 2029 ».
    await expect(adjustBalance({ ...admin, year: 2029, quantity: 1, effectiveDate: '2029-03-31', reason: 'Mauvais exercice', clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'effective_date_year_mismatch' });
    await expect(adjustBalance({ ...admin, year: 2028, quantity: 1, effectiveDate: '2029-04-01', reason: 'Mauvais exercice', clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'effective_date_year_mismatch' });
    expect(await db.leaveBalanceAccount.count({ where: { userId: fixture.employee.id } })).toBe(1);

    const adjustment = await createBalanceAdjustmentRequest(fixture.employee, { leaveTypeId: fixture.typeId, effectiveDate: '2029-05-02', quantity: 2, reason: 'Droit manquant', clientRequestId: randomUUID() });
    await decideBalanceAdjustmentRequest(fixture.manager, adjustment.id, adjustment.version, 'approve');
    const posted = await db.leaveBalanceTransaction.findMany({ where: { accountId: current.id, reason: { contains: adjustment.id } } });
    expect(posted.map((row) => [row.type, Number(row.quantity), row.effectiveDate])).toEqual([['ADJUSTMENT', 2, '2029-05-02']]);
    expect(await available(current.id)).toBe(3.5);
    // Une demande manager reste bornée à l’exercice courant : le 31 mars est déjà historique.
    await expect(createBalanceAdjustmentRequest(fixture.employee, { leaveTypeId: fixture.typeId, effectiveDate: '2029-03-31', quantity: 1, reason: 'Historique', clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'current_year_only', status: 422 });
  });

  it('clôture avril : aperçu sans écriture, échéance au fuseau de l’organisation, report plafonné, dette, restitution tardive', async () => {
    const fixture = await createFixture(APRIL, 'cloture');
    const { organizationId, typeId } = fixture;
    vi.setSystemTime(new Date('2029-06-04T12:00:00Z'));
    await allocate(fixture, fixture.employee.id, 2029, 10);
    await allocate(fixture, fixture.employee2.id, 2029, 10);
    await allocate(fixture, fixture.manager.id, 2029, 10);
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, fixture.manager.id, typeId, 2029);
      await postTransaction(tx, { accountId: account.id, type: 'ADJUSTMENT', quantity: -11, effectiveDate: '2029-06-04', reason: 'Découvert de test' });
    });
    const taken = await db.leaveRequest.create({ data: { organizationId, userId: fixture.employee2.id, leaveTypeId: typeId, startDate: '2029-06-04', endDate: '2029-06-05',
      startPart: 'FULL', endPart: 'FULL', chargedQuantity: 2, status: 'APPROVED', submittedAt: new Date(), decidedAt: new Date() } });
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, fixture.employee2.id, typeId, 2029);
      await postTransaction(tx, { accountId: account.id, requestId: taken.id, type: 'CONSUMPTION', quantity: -2, effectiveDate: '2029-06-04', reason: 'Consommation de test' });
    });

    // Dimanche 31 mars 2030, 23 h 59 à Paris : l’exercice 2029 court encore.
    vi.setSystemTime(new Date('2030-03-31T21:59:00Z'));
    const before = await ledgerFootprint(organizationId);
    const preview = await previewCloseout(organizationId, 2029);
    expect(preview.totals).toMatchObject({ accounts: 3, expired: 2, carried: 2, debts: 1 });
    expect(preview.items).toContainEqual(expect.objectContaining({ userId: fixture.employee.id, available: 10, carryover: 5, expired: 5, debt: 0, limit: 5 }));
    expect(preview.items).toContainEqual(expect.objectContaining({ userId: fixture.employee2.id, available: 8, carryover: 5, expired: 3, debt: 0 }));
    expect(preview.items).toContainEqual(expect.objectContaining({ userId: fixture.manager.id, available: -1, carryover: 0, expired: 0, debt: 1 }));
    expect(await ledgerFootprint(organizationId)).toEqual(before);
    await expect(closeYear(organizationId, 2029, fixture.admin.id)).rejects.toMatchObject({ code: 'closeout_year_not_finished', status: 409 });
    expect(await ledgerFootprint(organizationId)).toEqual(before);

    // 1er avril 2030, 0 h 01 à Paris : la clôture devient possible, encore le 31 mars en UTC.
    vi.setSystemTime(new Date('2030-03-31T22:01:00Z'));
    const result = await closeYear(organizationId, 2029, fixture.admin.id);
    expect(result).toEqual({ accounts: 3, expired: 2, carried: 2, skipped: 0, debts: 1, caps: { [typeId]: 5 } });

    const closed = await accountFor(fixture.employee.id, typeId, '2029-04-01');
    const next = await accountFor(fixture.employee.id, typeId, '2030-04-01');
    expect(closed.locked).toBe(true);
    expect(next).toMatchObject({ periodEnd: '2031-03-31', locked: false });
    const closeoutRows = async (accountId: string) => (await db.leaveBalanceTransaction.findMany({ where: { accountId, sourceKey: { startsWith: 'closeout:2029:' } }, orderBy: { sourceKey: 'asc' } }))
      .map((row) => [row.type, Number(row.quantity), row.effectiveDate]);
    expect(await closeoutRows(closed.id)).toEqual([['CARRYOVER_OUT', -5, '2030-04-01'], ['EXPIRATION', -5, '2030-03-31']]);
    expect(await closeoutRows(next.id)).toEqual([['CARRYOVER', 5, '2030-04-01']]);
    expect(await available(closed.id)).toBe(0);
    expect(await available(next.id)).toBe(5);

    const debtClosed = await accountFor(fixture.manager.id, typeId, '2029-04-01');
    const debtNext = await accountFor(fixture.manager.id, typeId, '2030-04-01');
    expect(debtClosed.locked).toBe(true);
    expect(await closeoutRows(debtClosed.id)).toEqual([['ADJUSTMENT', 1, '2030-04-01']]);
    expect(await closeoutRows(debtNext.id)).toEqual([['ADJUSTMENT', -1, '2030-04-01']]);
    expect(await available(debtNext.id)).toBe(-1);

    // Rejouer la clôture ne double rien.
    const afterClose = await ledgerFootprint(organizationId);
    expect(await closeYear(organizationId, 2029, fixture.admin.id)).toEqual(result);
    expect(await ledgerFootprint(organizationId)).toEqual(afterClose);

    // Restitution tardive : l’exercice reste clos, le plafond de report déjà atteint n’est pas dépassé.
    const lateClosed = await accountFor(fixture.employee2.id, typeId, '2029-04-01');
    const lateNext = await accountFor(fixture.employee2.id, typeId, '2030-04-01');
    expect(await available(lateNext.id)).toBe(5);
    await withSerializable((tx) => reverseOutstanding(tx, { requestId: taken.id, debitType: 'CONSUMPTION', reversalType: 'RESTITUTION', actorId: fixture.admin.id, reason: 'Restitution tardive' }));
    expect(await byType(lateClosed.id, taken.id)).toEqual({ CONSUMPTION: -2, RESTITUTION: 2 });
    expect((await accountFor(fixture.employee2.id, typeId, '2029-04-01')).locked).toBe(true);
    expect(await available(lateClosed.id)).toBe(0);
    expect(await available(lateNext.id)).toBe(5);
    expect(await db.closeoutRun.findUniqueOrThrow({ where: { organizationId_year: { organizationId, year: 2029 } } })).toMatchObject({ status: 'COMPLETED' });
    expect(await db.leaveBalanceAccount.count({ where: { user: { organizationId }, periodStart: { not: { in: ['2029-04-01', '2030-04-01'] } } } })).toBe(0);

    await expect(adjustBalance({ organizationId, actorId: fixture.admin.id, userId: fixture.employee.id, leaveTypeId: typeId, year: 2029, quantity: 1,
      effectiveDate: '2029-06-04', reason: 'Correction interdite', clientRequestId: randomUUID() })).rejects.toMatchObject({ code: 'period_closed', status: 409 });
  });

  it('réglage : droit, tenant, compte actif, confirmation et valeurs sont vérifiés côté serveur', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    const fixture = await createFixture(CIVIL, 'reglage');
    const other = await createFixture(CIVIL, 'autre-tenant');
    const { organizationId } = fixture;
    await db.organization.update({ where: { id: organizationId }, data: { settings: { leavePeriod: { ...CIVIL }, inactivityProjectionMonths: 3, celebrations: { enabled: true } } } });
    const initial = await settingsOf(organizationId);
    const refused = async (actor: { id: string; organizationId: string }, input: Parameters<typeof updateLeavePeriod>[1], expected: Record<string, unknown>) => {
      await expect(updateLeavePeriod(actor, input)).rejects.toMatchObject(expected);
      expect(await settingsOf(organizationId)).toEqual(initial);
    };

    await refused(fixture.employee, change(APRIL), { status: 403 });
    await refused(fixture.manager, change(APRIL), { status: 403 });
    // Un identifiant de tenant fourni par l’appelant ne déplace jamais l’acteur.
    await refused({ id: other.admin.id, organizationId }, change(APRIL), { status: 403 });
    const disabled = await db.user.create({ data: { organizationId, email: `disabled-${RUN}@test.local`, firstName: 'Ancien', lastName: 'Admin', status: 'DISABLED' } });
    await db.userAclRole.create({ data: { userId: disabled.id, roleId: (await db.userAclRole.findFirstOrThrow({ where: { userId: fixture.admin.id } })).roleId } });
    await refused(disabled, change(APRIL), { status: 403 });
    await refused(fixture.admin, change({ startMonth: 2, startDay: 29 }), { code: 'invalid_period' });
    await refused(fixture.admin, change({ startMonth: 4, startDay: 31 }), { code: 'invalid_period' });
    await refused(fixture.admin, change(APRIL, 0), { code: 'invalid_projection' });
    await refused(fixture.admin, { ...APRIL, inactivityProjectionMonths: 3 }, { code: 'confirmation_required' });
    expect(await db.auditEvent.count({ where: { organizationId, action: 'period.update' } })).toBe(0);

    await updateLeavePeriod(fixture.admin, change(APRIL, 4));
    expect(await settingsOf(organizationId)).toEqual({ leavePeriod: { ...APRIL }, inactivityProjectionMonths: 4, celebrations: { enabled: true } });
    const events = await db.auditEvent.findMany({ where: { organizationId, action: 'period.update' } });
    expect(events.map((event) => [event.actorId, event.data])).toEqual([[fixture.admin.id, {
      before: { leavePeriod: { ...CIVIL }, inactivityProjectionMonths: 3 },
      after: { leavePeriod: { ...APRIL }, inactivityProjectionMonths: 4 },
    }]]);
    // Le réglage de l’autre organisation n’a pas bougé.
    expect(parseLeavePeriod(await settingsOf(other.organizationId))).toEqual(CIVIL);

    // Dès qu’un compte existe, la période est figée ; l’alerte reste réglable sans confirmation.
    await withSerializable((tx) => ensureAccount(tx, fixture.employee.id, fixture.typeId, 2029));
    await expect(updateLeavePeriod(fixture.admin, change(JUNE, 4))).rejects.toMatchObject({ code: 'period_has_history', status: 409 });
    await updateLeavePeriod(fixture.admin, { ...APRIL, inactivityProjectionMonths: 6 });
    expect(await settingsOf(organizationId)).toEqual({ leavePeriod: { ...APRIL }, inactivityProjectionMonths: 6, celebrations: { enabled: true } });

    // Une clôture seule, même sans compte, fige aussi la période.
    await db.closeoutRun.create({ data: { organizationId: other.organizationId, year: 2028, status: 'COMPLETED', completedAt: new Date() } });
    await expect(updateLeavePeriod(other.admin, change(APRIL))).rejects.toMatchObject({ code: 'period_has_history', status: 409 });
    expect(parseLeavePeriod(await settingsOf(other.organizationId))).toEqual(CIVIL);
  });

  it('course : un réglage qui attend derrière une création de compte non validée est refusé', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    const fixture = await createFixture(CIVIL, 'course-compte-avant');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const accountCreated = new Promise<void>((resolve) => { reached = resolve; });
    const creating = withSerializable(async (tx) => {
      const account = await ensureAccount(tx, fixture.employee.id, fixture.typeId, 2029);
      reached();
      await gate; // transaction ouverte : verrou tenu, compte encore invisible des autres
      return account;
    });
    await accountCreated;
    let settled = false;
    const updating = settle(updateLeavePeriod(fixture.admin, change(APRIL))).finally(() => { settled = true; });
    await realDelay(300);
    expect(settled).toBe(false);
    release();

    const account = await creating;
    const outcome = await updating;
    expect(outcome.ok).toBe(false);
    expect(outcome).toMatchObject({ error: { code: 'period_has_history', status: 409 } });
    expect(account).toMatchObject({ periodStart: '2029-01-01', periodEnd: '2029-12-31' });
    expect(parseLeavePeriod(await settingsOf(fixture.organizationId))).toEqual(CIVIL);
  });

  it('course : une création de compte qui attend derrière un réglage non validé prend la nouvelle période', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    const fixture = await createFixture(CIVIL, 'course-reglage-avant');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const periodWritten = new Promise<void>((resolve) => { reached = resolve; });
    auditGate.beforePeriodAudit = async () => { reached(); await gate; };
    const updating = updateLeavePeriod(fixture.admin, change(APRIL));
    await periodWritten;
    let settled = false;
    const creating = withSerializable((tx) => ensureAccount(tx, fixture.employee.id, fixture.typeId, 2029)).finally(() => { settled = true; });
    const crediting = withSerializable((tx) => creditMonthlyAccrual(tx,
      { organizationId: fixture.organizationId, userId: fixture.employee2.id, leaveTypeId: fixture.typeId, effectiveDate: '2029-03-15' }));
    await realDelay(300);
    expect(settled).toBe(false);
    release();

    await updating;
    expect(await creating).toMatchObject({ periodStart: '2029-04-01', periodEnd: '2030-03-31' });
    expect(await crediting).toBe('POSTED');
    // Le 15 mars 2029 est crédité sur l’exercice avril 2028 → mars 2029, jamais sur un compte civil.
    const accounts = await db.leaveBalanceAccount.findMany({ where: { user: { organizationId: fixture.organizationId } }, orderBy: { periodStart: 'asc' } });
    expect(accounts.map((account) => [account.userId, account.periodStart, account.periodEnd])).toEqual([
      [fixture.employee2.id, '2028-04-01', '2029-03-31'],
      [fixture.employee.id, '2029-04-01', '2030-03-31'],
    ]);
    expect(parseLeavePeriod(await settingsOf(fixture.organizationId))).toEqual(APRIL);
  });

  it('course libre : réglage, comptes, acquisitions et clôture simultanés ne laissent jamais deux périodes coexister', async () => {
    vi.setSystemTime(new Date('2029-01-01T12:00:00Z'));
    const winners = { period: 0, ledger: 0 };
    for (let round = 0; round < 4; round++) {
      // Réglage contre création de compte et acquisition.
      const ledger = await createFixture(CIVIL, `libre-comptes-${round}`);
      const [updated, created, credited] = await Promise.all([
        settle(updateLeavePeriod(ledger.admin, change(JUNE))),
        settle(withSerializable((tx) => ensureAccount(tx, ledger.employee.id, ledger.typeId, 2029))),
        settle(withSerializable((tx) => creditMonthlyAccrual(tx,
          { organizationId: ledger.organizationId, userId: ledger.employee2.id, leaveTypeId: ledger.typeId, effectiveDate: '2029-05-15' }))),
      ]);
      expect(created.ok).toBe(true);
      expect(credited).toEqual({ ok: true, value: 'POSTED' });
      if (!updated.ok) expect(updated.error).toMatchObject({ code: 'period_has_history', status: 409 });
      const finalSettings = await settingsOf(ledger.organizationId);
      const finalPeriod = parseLeavePeriod(finalSettings);
      expect(finalPeriod).toEqual(updated.ok ? JUNE : CIVIL);
      const accounts = await db.leaveBalanceAccount.findMany({ where: { user: { organizationId: ledger.organizationId } } });
      const bounds = (userId: string) => accounts.filter((account) => account.userId === userId).map((account) => ({ periodStart: account.periodStart, periodEnd: account.periodEnd }));
      expect(bounds(ledger.employee.id)).toEqual([periodBoundsForYear(2029, finalPeriod)]);
      expect(bounds(ledger.employee2.id)).toEqual([getCurrentPeriod(finalSettings, '2029-05-15')]);
      winners[updated.ok ? 'period' : 'ledger']++;

      // Réglage contre clôture de l’exercice civil 2028, échu ce 1er janvier 2029.
      const closing = await createFixture(CIVIL, `libre-cloture-${round}`);
      const [changed, closed] = await Promise.all([
        settle(updateLeavePeriod(closing.admin, change(APRIL))),
        settle(closeYear(closing.organizationId, 2028, closing.admin.id)),
      ]);
      expect([changed.ok, closed.ok].filter(Boolean)).toHaveLength(1);
      if (!changed.ok) expect(changed.error).toMatchObject({ code: 'period_has_history', status: 409 });
      if (!closed.ok) expect(['period_changed', 'closeout_year_not_finished']).toContain((closed.error as { code?: string }).code);
      expect(parseLeavePeriod(await settingsOf(closing.organizationId))).toEqual(changed.ok ? APRIL : CIVIL);
      expect(await db.closeoutRun.count({ where: { organizationId: closing.organizationId } })).toBe(changed.ok ? 0 : 1);
    }
    expect(winners.period + winners.ledger).toBe(4);
  });
});
