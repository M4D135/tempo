import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { todayISO } from '@/lib/dates';
import { getCurrentPeriod } from '@/server/domain/period';
import { db } from '@/server/db';
import { computeProjections } from '@/server/services/projection';

const RUN = `projection-batch-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('projection en lot et isolation tenant (DB réelle)', () => {
  let organizationAId = '';
  let organizationBId = '';
  let userAId = '';
  let userBId = '';

  beforeAll(async () => {
    const [organizationA, organizationB] = await Promise.all([
      db.organization.create({ data: { name: `${RUN}-a`, slug: `${RUN}-a` } }),
      db.organization.create({ data: { name: `${RUN}-b`, slug: `${RUN}-b` } }),
    ]);
    organizationAId = organizationA.id;
    organizationBId = organizationB.id;

    const [userA, userB] = await Promise.all([
      db.user.create({
        data: {
          organizationId: organizationAId,
          email: `${RUN}-a@test.local`,
          firstName: 'Alice',
          lastName: 'Projection',
        },
      }),
      db.user.create({
        data: {
          organizationId: organizationBId,
          email: `${RUN}-b@test.local`,
          firstName: 'Bob',
          lastName: 'Étranger',
        },
      }),
    ]);
    userAId = userA.id;
    userBId = userB.id;

    const [limitedType, unlimitedType, hoursType, foreignType] = await Promise.all([
      db.leaveType.create({
        data: { organizationId: organizationAId, code: `${RUN}-limited`, label: 'Limité' },
      }),
      db.leaveType.create({
        data: { organizationId: organizationAId, code: `${RUN}-unlimited`, label: 'Illimité' },
      }),
      db.leaveType.create({
        data: {
          organizationId: organizationAId,
          code: `${RUN}-hours`,
          label: 'Récupération horaire',
          unit: 'HOURS',
        },
      }),
      db.leaveType.create({
        data: { organizationId: organizationBId, code: `${RUN}-foreign`, label: 'Étranger' },
      }),
    ]);
    const period = getCurrentPeriod({}, todayISO());

    // La version datée doit primer la politique historique validFrom=null au
    // jour de clôture. Le type illimité ne doit jamais gonfler lostDays.
    await db.leavePolicy.createMany({
      data: [
        {
          leaveTypeId: limitedType.id,
          name: 'Historique',
          carryoverLimit: 0,
          validFrom: null,
        },
        {
          leaveTypeId: limitedType.id,
          name: 'Applicable à la clôture',
          carryoverLimit: 5,
          validFrom: period.periodStart,
          validTo: period.periodEnd,
        },
        {
          leaveTypeId: unlimitedType.id,
          name: 'Report illimité',
          carryoverLimit: null,
        },
        {
          leaveTypeId: hoursType.id,
          name: 'Plafond horaire',
          carryoverLimit: 0,
        },
        {
          leaveTypeId: foreignType.id,
          name: 'Autre tenant',
          carryoverLimit: 0,
        },
      ],
    });

    const [limitedAccount, unlimitedAccount, hoursAccount, foreignAccount] = await Promise.all([
      db.leaveBalanceAccount.create({
        data: { userId: userAId, leaveTypeId: limitedType.id, ...period },
      }),
      db.leaveBalanceAccount.create({
        data: { userId: userAId, leaveTypeId: unlimitedType.id, ...period },
      }),
      db.leaveBalanceAccount.create({
        data: { userId: userAId, leaveTypeId: hoursType.id, ...period },
      }),
      db.leaveBalanceAccount.create({
        data: { userId: userBId, leaveTypeId: foreignType.id, ...period },
      }),
    ]);
    await db.leaveBalanceTransaction.createMany({
      data: [
        {
          accountId: limitedAccount.id,
          type: 'ALLOCATION',
          quantity: 10,
          effectiveDate: todayISO(),
        },
        {
          accountId: unlimitedAccount.id,
          type: 'ALLOCATION',
          quantity: 100,
          effectiveDate: todayISO(),
        },
        {
          accountId: hoursAccount.id,
          type: 'ALLOCATION',
          quantity: 35,
          effectiveDate: todayISO(),
        },
        {
          accountId: foreignAccount.id,
          type: 'ALLOCATION',
          quantity: 999,
          effectiveDate: todayISO(),
        },
      ],
    });
  });

  afterAll(async () => {
    const organizationIds = [organizationAId, organizationBId].filter(Boolean);
    if (organizationIds.length === 0) return;
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({
      where: { account: { user: { organizationId: { in: organizationIds } } } },
    }));
    await db.leaveBalanceAccount.deleteMany({
      where: { user: { organizationId: { in: organizationIds } } },
    });
    await db.leavePolicy.deleteMany({
      where: { leaveType: { organizationId: { in: organizationIds } } },
    });
    await db.user.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.organization.deleteMany({ where: { id: { in: organizationIds } } });
  });

  it('ne renvoie que le tenant demandé et calcule le plafond par compte', async () => {
    const result = await computeProjections(organizationAId, [userAId, userBId]);

    expect(result).toEqual([
      expect.objectContaining({
        userId: userAId,
        available: 110,
        projectedBalance: 110,
        lostDays: 5,
      }),
    ]);
  });
});
