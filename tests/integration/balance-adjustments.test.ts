import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeaveType, Organization, User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import {
  createBalanceAdjustmentRequest,
  decideBalanceAdjustmentRequest,
} from '@/server/services/balance-adjustments';
import { adjustBalance, summarizeAccount } from '@/server/services/balances';
import { todayISO } from '@/lib/dates';

const RUN = `balance-adjustment-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("workflow d'ajustement de solde (DB réelle)", () => {
  let organization: Organization;
  let employee: User;
  let manager: User;
  let admin: User;
  let leaveType: LeaveType;
  let employeeRoleId = '';
  let managerRoleId = '';
  let adminRoleId = '';

  beforeAll(async () => {
    organization = await db.organization.create({
      data: { name: RUN, slug: RUN },
    });
    [employeeRoleId, managerRoleId, adminRoleId] = (await Promise.all([
      db.aclRole.create({
        data: {
          organizationId: organization.id,
          name: `${RUN}-employee`,
          permissions: [
            'balance.view.self',
            'balance.adjustment.request.self',
          ],
        },
      }),
      db.aclRole.create({
        data: {
          organizationId: organization.id,
          name: `${RUN}-manager`,
          permissions: [
            'balance.view.self',
            'balance.view.team',
            'balance.adjustment.request.self',
            'balance.adjustment.approve.team',
          ],
        },
      }),
      db.aclRole.create({
        data: {
          organizationId: organization.id,
          name: `${RUN}-admin`,
          permissions: ['balance.adjust'],
        },
      }),
    ])).map((role) => role.id);

    manager = await db.user.create({
      data: {
        organizationId: organization.id,
        email: `${RUN}-manager@test.local`,
        firstName: 'Marie',
        lastName: 'Manager',
        role: 'MANAGER',
      },
    });
    admin = await db.user.create({
      data: {
        organizationId: organization.id,
        email: `${RUN}-admin@test.local`,
        firstName: 'Alice',
        lastName: 'Admin',
        role: 'ADMIN',
      },
    });
    employee = await db.user.create({
      data: {
        organizationId: organization.id,
        email: `${RUN}-employee@test.local`,
        firstName: 'Émile',
        lastName: 'Employé',
        managerId: manager.id,
      },
    });
    await db.userAclRole.createMany({
      data: [
        { userId: employee.id, roleId: employeeRoleId },
        { userId: manager.id, roleId: managerRoleId },
        { userId: admin.id, roleId: adminRoleId },
      ],
    });
    leaveType = await db.leaveType.create({
      data: {
        organizationId: organization.id,
        code: 'CP',
        label: 'Congés payés',
        requiresBalance: true,
      },
    });
    const year = todayISO().slice(0, 4);
    const account = await db.leaveBalanceAccount.create({
      data: {
        userId: employee.id,
        leaveTypeId: leaveType.id,
        periodStart: `${year}-01-01`,
        periodEnd: `${year}-12-31`,
      },
    });
    await db.leaveBalanceTransaction.create({
      data: {
        accountId: account.id,
        type: 'ALLOCATION',
        quantity: 20,
        effectiveDate: todayISO(),
      },
    });
  });

  afterAll(async () => {
    if (!organization?.id) return;
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({
      where: { account: { user: { organizationId: organization.id } } },
    }));
    await db.balanceAdjustmentRequest.deleteMany({
      where: { organizationId: organization.id },
    });
    await db.leaveBalanceAccount.deleteMany({
      where: { user: { organizationId: organization.id } },
    });
    await db.notification.deleteMany({
      where: { user: { organizationId: organization.id } },
    });
    await db.auditEvent.deleteMany({
      where: { organizationId: organization.id },
    });
    await db.closeoutRun.deleteMany({
      where: { organizationId: organization.id },
    });
    await db.userAclRole.deleteMany({
      where: { user: { organizationId: organization.id } },
    });
    await db.user.deleteMany({ where: { organizationId: organization.id } });
    await db.leaveType.deleteMany({ where: { organizationId: organization.id } });
    await db.aclRole.deleteMany({ where: { organizationId: organization.id } });
    await db.organization.delete({ where: { id: organization.id } });
  });

  it('crée une seule demande sur rejeu du même UUID et la confie au manager, pas à admin', async () => {
    const clientRequestId = randomUUID();
    const input = {
      leaveTypeId: leaveType.id,
      effectiveDate: todayISO(),
      quantity: 1.5,
      reason: 'Droit acquis manquant',
      clientRequestId,
    };
    const first = await createBalanceAdjustmentRequest(employee, input);
    const replay = await createBalanceAdjustmentRequest(employee, input);

    expect(replay.id).toBe(first.id);
    expect(first.approverUserId).toBe(manager.id);
    expect(first.approverUserId).not.toBe(admin.id);
    expect(await db.balanceAdjustmentRequest.count({
      where: { requesterId: employee.id, clientRequestId },
    })).toBe(1);
  });

  it('poste exactement une écriture lors de deux approbations concurrentes', async () => {
    const request = await createBalanceAdjustmentRequest(employee, {
      leaveTypeId: leaveType.id,
      effectiveDate: todayISO(),
      quantity: 2,
      reason: 'Deux jours ancienneté',
      clientRequestId: randomUUID(),
    });
    const results = await Promise.allSettled([
      decideBalanceAdjustmentRequest(manager, request.id, request.version, 'approve'),
      decideBalanceAdjustmentRequest(manager, request.id, request.version, 'approve'),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await db.leaveBalanceTransaction.count({
      where: { adjustmentRequestId: request.id },
    })).toBe(1);
    const account = await db.leaveBalanceAccount.findFirstOrThrow({
      where: { userId: employee.id, leaveTypeId: leaveType.id },
    });
    expect((await summarizeAccount(account.id)).available).toBe(22);
    expect(await db.auditEvent.count({
      where: {
        organizationId: organization.id,
        action: 'balance_adjustment.approve',
        subjectId: request.id,
      },
    })).toBe(1);
    expect(await db.notification.count({
      where: {
        userId: employee.id,
        sourceKey: `balance-adjustment:${request.id}:approved:v2`,
      },
    })).toBe(1);
  });

  it("ne transforme pas un administrateur applicatif en manager d'équipe", async () => {
    const request = await createBalanceAdjustmentRequest(employee, {
      leaveTypeId: leaveType.id,
      effectiveDate: todayISO(),
      quantity: 0.5,
      reason: 'Demi-journée manquante',
      clientRequestId: randomUUID(),
    });

    await expect(
      decideBalanceAdjustmentRequest(admin, request.id, request.version, 'approve'),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(await db.balanceAdjustmentRequest.findUniqueOrThrow({
      where: { id: request.id },
    })).toMatchObject({ status: 'PENDING', approverUserId: manager.id });

    await decideBalanceAdjustmentRequest(
      manager,
      request.id,
      request.version,
      'reject',
      'Correction non démontrée.',
    );
  });

  it('un refus exige un commentaire et ne crée aucune écriture', async () => {
    const request = await createBalanceAdjustmentRequest(employee, {
      leaveTypeId: leaveType.id,
      effectiveDate: todayISO(),
      quantity: -0.5,
      reason: 'Débit oublié',
      clientRequestId: randomUUID(),
    });
    await expect(
      decideBalanceAdjustmentRequest(manager, request.id, request.version, 'reject'),
    ).rejects.toMatchObject({ code: 'decision_comment_required' });

    const rejected = await decideBalanceAdjustmentRequest(
      manager,
      request.id,
      request.version,
      'reject',
      'La pièce justificative manque.',
    );
    expect(rejected.status).toBe('REJECTED');
    expect(await db.leaveBalanceTransaction.count({
      where: { adjustmentRequestId: request.id },
    })).toBe(0);
  });

  it('réserve les années historiques au circuit administratif exceptionnel', async () => {
    const closedYear = Number(todayISO().slice(0, 4)) - 2;
    await db.closeoutRun.create({
      data: {
        organizationId: organization.id,
        year: closedYear,
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });

    await expect(createBalanceAdjustmentRequest(employee, {
      leaveTypeId: leaveType.id,
      effectiveDate: `${closedYear}-06-01`,
      quantity: 1,
      reason: 'Ancienne régularisation',
      clientRequestId: randomUUID(),
    })).rejects.toMatchObject({ code: 'current_year_only', status: 422 });

    expect(await db.leaveBalanceAccount.count({
      where: {
        userId: employee.id,
        leaveTypeId: leaveType.id,
        periodStart: `${closedYear}-01-01`,
      },
    })).toBe(0);
  });

  it('refuse toute correction admin sur un exercice clos, même avec la dérogation', async () => {
    const closedYear = Number(todayISO().slice(0, 4)) - 3;
    await db.closeoutRun.create({
      data: {
        organizationId: organization.id,
        year: closedYear,
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });
    const input = {
      organizationId: organization.id,
      actorId: admin.id,
      userId: employee.id,
      leaveTypeId: leaveType.id,
      year: closedYear,
      quantity: 1,
      effectiveDate: `${closedYear}-12-31`,
      reason: 'Correction historique justifiée',
      clientRequestId: randomUUID(),
    };
    for (const allowProtectedPeriod of [false, true]) {
      await expect(adjustBalance({ ...input, allowProtectedPeriod })).rejects.toMatchObject({
        code: 'period_closed',
        status: 409,
        message: expect.stringContaining('exercice ouvert'),
      });
    }
    expect(await db.leaveBalanceAccount.count({
      where: { userId: employee.id, leaveTypeId: leaveType.id, periodStart: `${closedYear}-01-01` },
    })).toBe(0);
  });

  it("rend la correction admin idempotente et exige l'override d'un compte gelé", async () => {
    const year = Number(todayISO().slice(0, 4));
    await db.leaveBalanceAccount.upsert({
      where: { userId_leaveTypeId_periodStart: { userId: employee.id, leaveTypeId: leaveType.id, periodStart: `${year}-01-01` } },
      create: { userId: employee.id, leaveTypeId: leaveType.id, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31`, frozen: true, frozenAt: new Date() },
      update: { frozen: true, frozenAt: new Date() },
    });
    const clientRequestId = randomUUID();
    const input = {
      organizationId: organization.id,
      actorId: admin.id,
      userId: employee.id,
      leaveTypeId: leaveType.id,
      year,
      quantity: 1,
      effectiveDate: todayISO(),
      reason: 'Correction exceptionnelle justifiée',
      clientRequestId,
    };

    await expect(adjustBalance(input)).rejects.toMatchObject({
      code: 'protected_balance',
      status: 409,
    });
    const first = await adjustBalance({ ...input, allowProtectedPeriod: true });
    const replay = await adjustBalance({ ...input, allowProtectedPeriod: true });

    expect(replay.id).toBe(first.id);
    expect(await db.leaveBalanceTransaction.count({
      where: {
        sourceKey: `admin-adjustment:${organization.id}:${admin.id}:${clientRequestId}`,
      },
    })).toBe(1);
    expect(await db.notification.count({
      where: {
        userId: employee.id,
        sourceKey: `balance-adjusted:${first.id}`,
      },
    })).toBe(1);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: {
        organizationId: organization.id,
        action: 'balance.adjust',
        subjectId: employee.id,
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.data).toMatchObject({
      protectedPeriodOverride: true,
      ledgerTransactionId: first.id,
    });
    expect(audit.data).not.toHaveProperty('reason');
  });
});
