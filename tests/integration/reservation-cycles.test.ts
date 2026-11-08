import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Cycles de vie complets contre une vraie base PostgreSQL (dev locale).
// Prouve l'invariant du grand livre à travers les cycles de modification :
// jamais de réservation fantôme, jamais de double consommation.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import {
  createRequest, decideCancellation, decideRequest, requestCancellation, submitRequest,
} from '@/server/services/leave-requests';
import { summarizeAccount } from '@/server/services/balances';
import { addDays, eachDay, isoWeekday, todayISO } from '@/lib/dates';
import type { LeaveType, User } from '@/generated/prisma/client';

const RUN = `cycle-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

let orgId = '';

// Premier lundi ouvré non férié à partir de J+minDays, avec fenêtre de jours ouvrés si nécessaire.
async function nextWorkingMonday(minDays: number, consecutiveDays = 1): Promise<string> {
  const holidays = new Set((await db.holiday.findMany({ where: { holidayCalendar: { organizationId: orgId } }, select: { date: true } })).map((holiday) => holiday.date));
  let start = addDays(todayISO(), minDays);
  while (new Date(`${start}T00:00:00Z`).getUTCDay() !== 1) start = addDays(start, 1);
  for (let shift = 0; shift < 365; shift += 7) {
    const candidate = addDays(start, shift);
    const dates = Array.from({ length: consecutiveDays }, (_, index) => addDays(candidate, index));
    if (dates.every((date) => isoWeekday(date) <= 5 && !holidays.has(date))) return candidate;
  }
  throw new Error('Aucun lundi ouvré non férié disponible.');
}

describe.skipIf(!hasDb)('cycles réservation/consommation (DB réelle)', () => {
  let employee: User;
  let manager: User;
  let cp: LeaveType;

  beforeAll(async () => {
    const org = await db.organization.findFirstOrThrow();
    orgId = org.id;
    cp = await db.leaveType.findFirstOrThrow({ where: { organizationId: org.id, code: 'CP', active: true } });
    const [managerRole, employeeRole] = await Promise.all([
      db.aclRole.findFirstOrThrow({
        where: { organizationId: org.id, isSystem: true, sortOrder: 100 },
        select: { id: true },
      }),
      db.aclRole.findFirstOrThrow({
        where: { organizationId: org.id, isSystem: true, sortOrder: 200 },
        select: { id: true },
      }),
    ]);
    manager = await db.user.create({
      data: {
        organizationId: org.id, email: `${RUN}-manager@test.local`,
        firstName: 'Cycle', lastName: 'Manager', role: 'MANAGER', status: 'ACTIVE',
      },
    });
    employee = await db.user.create({
      data: {
        organizationId: org.id, email: `${RUN}-employe@test.local`,
        firstName: 'Cycle', lastName: 'Employé', status: 'ACTIVE', managerId: manager.id,
      },
    });
    await db.userAclRole.createMany({
      data: [
        { userId: manager.id, roleId: managerRole.id },
        { userId: employee.id, roleId: employeeRole.id },
      ],
    });
  });

  afterAll(async () => {
    // Nettoyage complet des données du run
    const users = [employee?.id, manager?.id].filter(Boolean) as string[];
    if (users.length) {
      await db.auditEvent.deleteMany({ where: { organizationId: orgId, actorId: { in: users } } });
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
    let account = await db.leaveBalanceAccount.findFirst({
      where: {
        userId: employee.id,
        leaveTypeId: cp.id,
        periodStart: `${year}-01-01`,
        periodEnd: `${year}-12-31`,
      },
    });
    if (!account) {
      account = await db.leaveBalanceAccount.create({
        data: {
          userId: employee.id,
          leaveTypeId: cp.id,
          periodStart: `${year}-01-01`,
          periodEnd: `${year}-12-31`,
        },
      });
      await db.leaveBalanceTransaction.create({
        data: {
          accountId: account.id,
          type: 'ALLOCATION',
          quantity: 20,
          effectiveDate: `${year}-01-01`,
        },
      });
    }
    return summarizeAccount(account.id);
  }

  it('soumettre → modifications demandées → resoumettre → approuver : une seule consommation', async () => {
    const start = await nextWorkingMonday(30, 3);
    const before = await cpSummary(start);
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: addDays(start, 2),
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    let s = await cpSummary(start);
    const charged = s.reserved;
    expect(charged).toBeGreaterThan(0);

    // Cycle 1 : l'approbateur demande une modification → libération
    let current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'request_changes', 'Décale d’un jour ?');
    s = await cpSummary(start);
    expect(s.reserved).toBe(0);
    expect(s.available).toBe(before.available);

    // Resoumission → nouvelle réservation (et une seule)
    await submitRequest(employee, request.id);
    s = await cpSummary(start);
    expect(s.reserved).toBe(charged);
    expect(s.available).toBe(before.available - charged);

    // Approbation : le NET est converti — pas les réservations du cycle 1
    current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'approve');
    s = await cpSummary(start);
    expect(s.reserved).toBe(0);
    expect(s.consumed).toBe(before.consumed + charged);
    expect(s.available).toBe(before.available - charged);
  });

  it('double cycle puis rejet : plus aucune réservation fantôme', async () => {
    const start = await nextWorkingMonday(60, 2);
    const before = await cpSummary(start);
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: addDays(start, 1),
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    let current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'request_changes', 'Cycle 1');
    await submitRequest(employee, request.id);
    current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'request_changes', 'Cycle 2');
    await submitRequest(employee, request.id);
    current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'reject', 'Finalement non');

    const s = await cpSummary(start);
    expect(s.reserved).toBe(0);
    expect(s.available).toBe(before.available);
    expect(s.consumed).toBe(before.consumed);
  });

  it('férié déclaré après la soumission : le grand livre suit la durée recalculée', async () => {
    const start = await nextWorkingMonday(120, 5);
    const end = addDays(start, 4);
    const before = await cpSummary(start);
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: end,
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    const initiallyReserved = (await cpSummary(start)).reserved;
    expect(initiallyReserved).toBeGreaterThan(1);

    // Un férié tombe au milieu de l'absence, APRÈS la réservation
    const calendar = await db.holidayCalendar.findFirstOrThrow({ orderBy: { name: 'asc' } });
    const existingHolidays = new Set((await db.holiday.findMany({
      where: { holidayCalendarId: calendar.id, date: { gte: start, lte: end } },
      select: { date: true },
    })).map((holiday) => holiday.date));
    const holidayDate = eachDay(start, end).find(
      (date) => isoWeekday(date) <= 5 && !existingHolidays.has(date),
    );
    expect(holidayDate).toBeDefined();
    const holiday = await db.holiday.create({
      data: { holidayCalendarId: calendar.id, date: holidayDate!, name: `Férié test ${RUN}` },
    });

    try {
      const current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
      await decideRequest(manager, request.id, current.version, 'approve');

      const after = await cpSummary(start);
      const approved = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
      const expectedCharge = initiallyReserved - 1;
      expect(Number(approved.chargedQuantity)).toBe(expectedCharge);
      expect(after.reserved).toBe(0);
      expect(after.consumed).toBe(before.consumed + expectedCharge);
      expect(after.available).toBe(before.available - expectedCharge);
    } finally {
      await db.holiday.delete({ where: { id: holiday.id } });
    }
  });

  it('« suivi de solde » décoché pendant l’attente : aucune réservation orpheline', async () => {
    const start = await nextWorkingMonday(150, 2);
    const before = await cpSummary(start);
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: addDays(start, 1),
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    const reserved = (await cpSummary(start)).reserved;
    expect(reserved).toBeGreaterThan(0);

    // L'admin décoche « suivi de solde » alors que la demande attend
    await db.leaveType.update({ where: { id: cp.id }, data: { requiresBalance: false } });
    try {
      const current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
      await decideRequest(manager, request.id, current.version, 'approve');
      const afterApproval = await cpSummary(start);
      // La réservation posée doit être soldée : convertie, jamais laissée ouverte
      expect(afterApproval.reserved).toBe(0);
      expect(afterApproval.consumed).toBe(before.consumed + reserved);
    } finally {
      await db.leaveType.update({ where: { id: cp.id }, data: { requiresBalance: true } });
    }

    // Puis l'annulation restitue tout : on revient exactement au point de départ
    await requestCancellation(employee, request.id);
    const pending = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideCancellation(manager, request.id, pending.version, true);

    const final = await cpSummary(start);
    expect(final.reserved).toBe(0);
    expect(final.consumed).toBe(before.consumed);
    expect(final.available).toBe(before.available);
  });

  it('une décision sur version périmée est refusée', async () => {
    const start = await nextWorkingMonday(90, 1);
    await cpSummary(start);
    const request = await createRequest(employee, {
      leaveTypeId: cp.id, startDate: start, endDate: start,
      startPart: 'FULL', endPart: 'FULL',
    });
    await submitRequest(employee, request.id);
    const current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    await decideRequest(manager, request.id, current.version, 'approve');
    // Rejouer la même décision avec la version d'avant → conflit
    await expect(
      decideRequest(manager, request.id, current.version, 'approve'),
    ).rejects.toThrow(/plus en attente|rechargez/);
  });

  it('soumet sans motif même si une ancienne politique exige encore un commentaire', async () => {
    const policy = await db.leavePolicy.findFirstOrThrow({
      where: { leaveTypeId: cp.id, active: true },
      orderBy: { id: 'desc' },
    });
    await db.leavePolicy.update({
      where: { id: policy.id },
      data: { requireComment: true },
    });
    const requiresBalance = cp.requiresBalance;
    await db.leaveType.update({
      where: { id: cp.id },
      data: { requiresBalance: false },
    });
    try {
      const start = await nextWorkingMonday(180, 1);
      const request = await createRequest(employee, {
        leaveTypeId: cp.id,
        startDate: start,
        endDate: start,
        startPart: 'FULL',
        endPart: 'FULL',
        publicComment: null,
        privateReason: null,
      });
      await expect(submitRequest(employee, request.id)).resolves.toMatchObject({
        id: request.id,
        status: 'PENDING',
      });
    } finally {
      await Promise.all([
        db.leavePolicy.update({
          where: { id: policy.id },
          data: { requireComment: policy.requireComment },
        }),
        db.leaveType.update({
          where: { id: cp.id },
          data: { requiresBalance },
        }),
      ]);
    }
  });
});
