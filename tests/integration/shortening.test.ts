import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Constat T2 : raccourcissement d'une absence approuvée, sur une base réelle.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeaveType, User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { createRequest, decideRequest, submitRequest } from '@/server/services/leave-requests';
import { requestShortening, decideShortening } from '@/server/services/shortening';
import { ensureAccount, postTransaction, summarizeAccount } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';

const RUN = `shorten-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

let orgId = '';

// Premier lundi ouvré non férié à partir de J+minDays.
async function nextWorkingMonday(minDays: number, consecutiveDays = 1): Promise<string> {
  const holidays = new Set(
    (await db.holiday.findMany({ where: { holidayCalendar: { organizationId: orgId } }, select: { date: true } })).map((h) => h.date),
  );
  let start = addDays(todayISO(), minDays);
  while (new Date(`${start}T00:00:00Z`).getUTCDay() !== 1) start = addDays(start, 1);
  for (let shift = 0; shift < 365; shift += 7) {
    const candidate = addDays(start, shift);
    const dates = Array.from({ length: consecutiveDays }, (_, i) => addDays(candidate, i));
    if (dates.every((d) => isoWeekday(d) <= 5 && !holidays.has(d))) return candidate;
  }
  throw new Error('Aucun lundi ouvré non férié disponible.');
}

describe.skipIf(!hasDb)('raccourcissement d’une absence approuvée', () => {
  let employee: User;
  let manager: User;
  let cp: LeaveType;

  beforeAll(async () => {
    const org = await db.organization.findFirstOrThrow();
    orgId = org.id;
    cp = await db.leaveType.findFirstOrThrow({ where: { organizationId: org.id, code: 'CP', active: true } });
    const [managerRole, employeeRole] = await Promise.all([
      db.aclRole.findFirstOrThrow({ where: { organizationId: org.id, isSystem: true, sortOrder: 100 }, select: { id: true } }),
      db.aclRole.findFirstOrThrow({ where: { organizationId: org.id, isSystem: true, sortOrder: 200 }, select: { id: true } }),
    ]);
    manager = await db.user.create({
      data: {
        organizationId: org.id, email: `${RUN}-manager@test.local`,
        firstName: 'Shorten', lastName: 'Manager', role: 'MANAGER', status: 'ACTIVE',
      },
    });
    employee = await db.user.create({
      data: {
        organizationId: org.id, email: `${RUN}-employee@test.local`,
        firstName: 'Shorten', lastName: 'Employee', status: 'ACTIVE', managerId: manager.id,
      },
    });
    await db.userAclRole.createMany({
      data: [
        { userId: manager.id, roleId: managerRole.id },
        { userId: employee.id, roleId: employeeRole.id },
      ],
    });
    // Droits sur l'exercice courant et le suivant : les dates choisies peuvent
    // franchir le 31 décembre selon le jour d'exécution.
    const year = Number(todayISO().slice(0, 4));
    await withSerializable(async (tx) => {
      for (const y of [year, year + 1]) {
        const account = await ensureAccount(tx, employee.id, cp.id, y);
        await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 25, effectiveDate: `${y}-01-01` });
      }
    });
  });

  afterAll(async () => {
    const users = [employee?.id, manager?.id].filter(Boolean) as string[];
    if (users.length) {
      await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { userId: { in: users } } } }));
      await db.approvalStep.deleteMany({ where: { leaveRequest: { userId: { in: users } } } });
      await db.leaveRequestEvent.deleteMany({ where: { request: { userId: { in: users } } } });
      await db.leaveRequest.deleteMany({ where: { userId: { in: users } } });
      await db.leaveBalanceAccount.deleteMany({ where: { userId: { in: users } } });
      await db.notification.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
    }
  });

  async function cpSummary(date: string) {
    const year = date.slice(0, 4);
    const account = await db.leaveBalanceAccount.findFirstOrThrow({
      where: { userId: employee.id, leaveTypeId: cp.id, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` },
    });
    return summarizeAccount(account.id);
  }

  async function createApprovedRequest(start: string, end: string) {
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: end,
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    const current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'approve');
    return db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
  }

  it('raccourcissement accepté : nouvelle fin, statut APPROVED, jours restitués', async () => {
    const start = await nextWorkingMonday(30, 5);
    const end = addDays(start, 4);
    const before = await cpSummary(start);
    const approved = await createApprovedRequest(start, end);
    const mid = await cpSummary(start);
    expect(before.available - mid.available).toBe(5);

    // Nouvelle fin = start + 2 (raccourcit de 2 jours)
    const newEnd = addDays(start, 2);
    const shortened = await requestShortening(employee, approved.id, { newEndDate: newEnd, newEndPart: 'FULL' });
    expect(shortened.status).toBe('SHORTEN_PENDING');

    const pending = await db.leaveRequest.findUniqueOrThrow({ where: { id: approved.id } });
    const decided = await decideShortening(manager, approved.id, pending.version, true, 'OK');
    expect(decided.status).toBe('APPROVED');
    expect(decided.endDate).toBe(newEnd);

    // Les deux jours retirés reviennent au solde, rien de plus.
    const after = await cpSummary(start);
    expect(after.available - mid.available).toBe(2);
    expect(before.available - after.available).toBe(3);
  });

  it('raccourcissement refusé : la demande revient à APPROVED, solde inchangé', async () => {
    const start = await nextWorkingMonday(60, 5);
    const end = addDays(start, 4);
    const approved = await createApprovedRequest(start, end);
    const before = await cpSummary(start);

    const newEnd = addDays(start, 2);
    await requestShortening(employee, approved.id, { newEndDate: newEnd, newEndPart: 'FULL' });
    const pending = await db.leaveRequest.findUniqueOrThrow({ where: { id: approved.id } });
    const decided = await decideShortening(manager, approved.id, pending.version, false, 'Refus test');
    expect(decided.status).toBe('APPROVED');
    expect(decided.endDate).toBe(end); // inchangé

    const after = await cpSummary(start);
    expect(after).toEqual(before);
  });

  it('refus d’une nouvelle fin non strictement antérieure', async () => {
    const start = await nextWorkingMonday(90, 3);
    const end = addDays(start, 2);
    const approved = await createApprovedRequest(start, end);

    // Même fin → pas un raccourcissement
    await expect(
      requestShortening(employee, approved.id, { newEndDate: end, newEndPart: 'FULL' }),
    ).rejects.toThrow(/not_a_shortening|strictement antérieure/);
  });

  it('refus d’une demande faite par quelqu’un d’autre que le titulaire', async () => {
    const start = await nextWorkingMonday(120, 3);
    const end = addDays(start, 2);
    const approved = await createApprovedRequest(start, end);

    // manager tente de raccourcir la demande de employee
    await expect(
      requestShortening(manager, approved.id, { newEndDate: addDays(start, 1), newEndPart: 'FULL' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: approved.id } })).status).toBe('APPROVED');
  });
});
