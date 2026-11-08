import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { runMonthlyAccrual } from '@/server/services/accrual';
import { postTransaction } from '@/server/services/balances';

describe.skipIf(!process.env.DATABASE_URL)('acquisition mensuelle idempotente (PostgreSQL réel)', () => {
  let organizationId: string;
  let userId: string;
  let leaveTypeId: string;

  beforeEach(async () => {
    const suffix = randomUUID();
    const organization = await db.organization.create({ data: { name: 'Acquisition synthétique', slug: `accrual-${suffix}` } });
    organizationId = organization.id;
    const user = await db.user.create({ data: {
      organizationId, email: `accrual-${suffix}@example.test`, firstName: 'Test', lastName: 'Acquisition',
    } });
    userId = user.id;
    const type = await db.leaveType.create({ data: {
      organizationId, code: 'CP-TEST', label: 'Acquisition test',
      policies: { create: { name: 'Acquisition test', accrualRate: 2.5 } },
    } });
    leaveTypeId = type.id;
  });

  afterEach(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { userId } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { userId } });
    await db.leavePolicy.deleteMany({ where: { leaveTypeId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  async function entries() {
    return db.leaveBalanceTransaction.findMany({
      where: { account: { userId, leaveTypeId }, type: 'ACCRUAL' },
      orderBy: { effectiveDate: 'asc' },
    });
  }

  it('ne crédite qu’une fois deux jours différents du même mois, puis crédite le mois suivant', async () => {
    await runMonthlyAccrual('2031-09-01');
    await runMonthlyAccrual('2031-09-28');
    expect(await entries()).toHaveLength(1);
    await runMonthlyAccrual('2031-10-01');
    const rows = await entries();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => Number(row.quantity))).toEqual([2.5, 2.5]);
    expect(rows.every((row) => !!row.sourceKey)).toBe(true);
    expect(new Set(rows.map((row) => row.sourceKey)).size).toBe(2);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'balance.accrual' } })).toBe(2);
  });

  it('conserve une seule écriture et un seul audit quand six jobs démarrent simultanément', async () => {
    const runs = await Promise.allSettled(
      ['01', '02', '03', '15', '20', '28'].map((day) => runMonthlyAccrual(`2031-09-${day}`)),
    );
    expect(runs.filter((run) => run.status === 'rejected')).toEqual([]);
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].quantity)).toBe(2.5);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'balance.accrual' } })).toBe(1);
  });

  it('ne recrédite pas une acquisition historique du mois sans sourceKey', async () => {
    const account = await db.leaveBalanceAccount.create({ data: {
      userId, leaveTypeId, periodStart: '2031-01-01', periodEnd: '2031-12-31',
    } });
    await db.$transaction((tx) => postTransaction(tx, {
      accountId: account.id, type: 'ACCRUAL', quantity: 2.5, effectiveDate: '2031-09-01',
      reason: 'Acquisition mensuelle 2031-09',
    }));
    await runMonthlyAccrual('2031-09-28');
    expect(await entries()).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'balance.accrual' } })).toBe(0);
  });

  it('ne double pas le mois lorsque la période comptable commence au milieu de celui-ci', async () => {
    await db.organization.update({ where: { id: organizationId }, data: { settings: { leavePeriod: { startMonth: 9, startDay: 15 } } } });
    await runMonthlyAccrual('2031-09-01');
    await runMonthlyAccrual('2031-09-28');
    expect(await entries()).toHaveLength(1);
  });

  it.each(['frozen', 'locked'] as const)('ne crédite jamais un compte protégé : %s', async (flag) => {
    await db.leaveBalanceAccount.create({ data: {
      userId, leaveTypeId, periodStart: '2031-01-01', periodEnd: '2031-12-31', [flag]: true,
    } });
    await runMonthlyAccrual('2031-09-01');
    expect(await entries()).toHaveLength(0);
  });
});
