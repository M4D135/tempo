import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { createRequest, submitRequest, decideRequest } from '@/server/services/leave-requests';
import { requestShortening, decideShortening } from '@/server/services/shortening';
import { ensureAccount, postTransaction, summarizeAccount } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { saturdayMarkers } from '../helpers/holiday-years';

describe.skipIf(!process.env.DATABASE_URL)('raccourcissement avec exercice commençant en avril', () => {
  let organizationId: string, leaveTypeId: string;
  let employee: User, manager: User;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-03-20T10:00:00Z'));
    const run = randomUUID();
    organizationId = (await db.organization.create({ data: { name: 'Période synthétique', slug: run,
      settings: { leavePeriod: { startMonth: 4, startDay: 1 } } } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Sans férié en semaine',
      holidays: { create: saturdayMarkers([2026, 2027, 2028]) } } });
    manager = await db.user.create({ data: { organizationId, email: `manager-${run}@test.local`, firstName: 'Manager', lastName: 'Test' } });
    employee = await db.user.create({ data: { organizationId, email: `employee-${run}@test.local`, firstName: 'Personne', lastName: 'Test', managerId: manager.id } });
    for (const [person, permissions] of [[manager, ['request.approve.any', 'request.view.all']],
      [employee, ['request.create.self', 'request.edit.self', 'request.cancel.self']]] as const) {
      const role = await db.aclRole.create({ data: { organizationId, name: person.firstName, permissions: [...permissions] } });
      await db.userAclRole.create({ data: { userId: person.id, roleId: role.id } });
    }
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'PERIOD', label: 'Congé de test',
      policies: { create: { name: 'Politique', minimumNoticeDays: 0 } } } })).id;
    await withSerializable(async (tx) => {
      for (const year of [2026, 2027, 2028]) {
        const account = await ensureAccount(tx, employee.id, leaveTypeId, year);
        await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 20, effectiveDate: `${year}-04-01` });
      }
    });
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (!organizationId) return;
    const inOrg = { organizationId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it.each([
    { start: '2027-03-29', end: '2027-04-02', shortened: '2027-04-01', expected: [17, 19, 20] },
    { start: '2028-01-03', end: '2028-01-07', shortened: '2028-01-05', expected: [20, 17, 20] },
  ])('réimpute $start → $shortened aux exercices concernés', async ({ start, end, shortened, expected }) => {
    const draft = await createRequest(employee, { leaveTypeId, startDate: start, endDate: end, startPart: 'FULL', endPart: 'FULL' });
    const submitted = await submitRequest(employee, draft.id);
    await decideRequest(manager, draft.id, submitted.version, 'approve');
    const pending = await requestShortening(employee, draft.id, { newEndDate: shortened, newEndPart: 'FULL' });
    const approved = await decideShortening(manager, draft.id, pending.version, true);
    expect(approved).toMatchObject({ status: 'APPROVED', endDate: shortened });
    const accounts = await db.leaveBalanceAccount.findMany({ where: { userId: employee.id, leaveTypeId }, orderBy: { periodStart: 'asc' } });
    expect(accounts.map((account) => account.periodStart)).toEqual(['2026-04-01', '2027-04-01', '2028-04-01']);
    expect(await Promise.all(accounts.map(async (account) => (await summarizeAccount(account.id)).available))).toEqual(expected);
  });
});
