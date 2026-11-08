vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userFindMany: vi.fn(),
  userFindUnique: vi.fn(),
  accountFindMany: vi.fn(),
  transactionGroupBy: vi.fn(),
  policyFindMany: vi.fn(),
  requestFindMany: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: {
      findMany: mocks.userFindMany,
      findUnique: mocks.userFindUnique,
      findFirst: vi.fn(async () => ({ primaryTeamId: null })),
    },
    leaveBalanceAccount: {
      findMany: mocks.accountFindMany,
    },
    leaveBalanceTransaction: {
      groupBy: mocks.transactionGroupBy,
    },
    leavePolicy: {
      findMany: mocks.policyFindMany,
    },
    leaveRequest: {
      findMany: mocks.requestFindMany,
    },
  },
}));

import { computeProjection, computeProjections } from '@/server/services/projection';

const organizationSettings = {
  leavePeriod: { startMonth: 1, startDay: 1 },
  inactivityProjectionMonths: 3,
};

describe('service de projection en lot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-25T12:00:00Z'));
    mocks.userFindMany.mockResolvedValue([
      { id: 'user-a', organization: { settings: organizationSettings } },
      { id: 'user-b', organization: { settings: organizationSettings } },
    ]);
    mocks.accountFindMany.mockResolvedValue([
      { id: 'account-limited', userId: 'user-a', leaveTypeId: 'type-limited' },
      { id: 'account-generous', userId: 'user-a', leaveTypeId: 'type-generous' },
      { id: 'account-unlimited', userId: 'user-a', leaveTypeId: 'type-unlimited' },
      { id: 'account-b', userId: 'user-b', leaveTypeId: 'type-b' },
    ]);
    mocks.transactionGroupBy.mockResolvedValue([
      { accountId: 'account-limited', type: 'ALLOCATION', _sum: { quantity: 10 } },
      { accountId: 'account-generous', type: 'ALLOCATION', _sum: { quantity: 1 } },
      { accountId: 'account-unlimited', type: 'ALLOCATION', _sum: { quantity: 100 } },
      { accountId: 'account-b', type: 'ALLOCATION', _sum: { quantity: 3 } },
    ]);
    mocks.policyFindMany.mockResolvedValue([
      { id: 'policy-limited', leaveTypeId: 'type-limited', carryoverLimit: 5, accrualRate: null },
      { id: 'policy-generous', leaveTypeId: 'type-generous', carryoverLimit: 10, accrualRate: null },
      { id: 'policy-unlimited', leaveTypeId: 'type-unlimited', carryoverLimit: null, accrualRate: null },
      { id: 'policy-b', leaveTypeId: 'type-b', carryoverLimit: 2, accrualRate: null },
    ]);
    mocks.requestFindMany.mockResolvedValue([{ userId: 'user-b' }]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calcule les pertes compte par compte sans mutualiser les plafonds', async () => {
    const result = await computeProjections('organization-a', ['user-a', 'user-b']);

    expect(result).toEqual([
      expect.objectContaining({
        userId: 'user-a',
        available: 111,
        projectedBalance: 111,
        // 10 - 5 = 5. Le plafond 10 de l'autre compte et les 100 jours au
        // report illimité ne doivent ni absorber ni amplifier cette perte.
        lostDays: 5,
        isInactive: true,
      }),
      expect.objectContaining({
        userId: 'user-b',
        available: 3,
        projectedBalance: 3,
        lostDays: 1,
        isInactive: false,
      }),
    ]);

    // Le volume d'utilisateurs et de comptes n'augmente pas le nombre de
    // lectures : une requête par famille de données, toutes en lot.
    expect(mocks.userFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.accountFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.transactionGroupBy).toHaveBeenCalledTimes(1);
    expect(mocks.policyFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.requestFindMany).toHaveBeenCalledTimes(1);
  });

  it('choisit la politique valable à la clôture, avec les dates nulles en dernier', async () => {
    mocks.userFindMany.mockResolvedValue([
      { id: 'user-a', organization: { settings: organizationSettings } },
    ]);
    mocks.accountFindMany.mockResolvedValue([
      { id: 'account-limited', userId: 'user-a', leaveTypeId: 'type-limited' },
    ]);
    mocks.transactionGroupBy.mockResolvedValue([
      { accountId: 'account-limited', type: 'ALLOCATION', _sum: { quantity: 10 } },
    ]);
    // La politique datée devient valide en septembre : elle ne vaut pas encore
    // aujourd'hui, mais c'est bien celle applicable au 31 décembre.
    mocks.policyFindMany.mockResolvedValue([
      { id: 'policy-future', leaveTypeId: 'type-limited', carryoverLimit: 8, accrualRate: null },
      { id: 'policy-historic', leaveTypeId: 'type-limited', carryoverLimit: 0, accrualRate: null },
    ]);
    mocks.requestFindMany.mockResolvedValue([]);

    const [projection] = await computeProjections('organization-a', ['user-a']);

    expect(projection.lostDays).toBe(2);
    expect(mocks.policyFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        leaveType: { organizationId: 'organization-a' },
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: '2026-12-31' } }] },
          { OR: [{ validTo: null }, { validTo: { gte: '2026-12-31' } }] },
        ],
      }),
      orderBy: [
        { leaveTypeId: 'asc' },
        { validFrom: { sort: 'desc', nulls: 'last' } },
        { id: 'desc' },
      ],
    }));
  });

  it('borne chaque lecture au tenant et ignore un identifiant étranger', async () => {
    mocks.userFindMany.mockResolvedValue([
      { id: 'user-a', organization: { settings: organizationSettings } },
    ]);
    mocks.accountFindMany.mockResolvedValue([
      { id: 'account-limited', userId: 'user-a', leaveTypeId: 'type-limited' },
    ]);
    mocks.transactionGroupBy.mockResolvedValue([
      { accountId: 'account-limited', type: 'ALLOCATION', _sum: { quantity: 10 } },
    ]);
    mocks.policyFindMany.mockResolvedValue([
      { id: 'policy-limited', leaveTypeId: 'type-limited', carryoverLimit: 5, accrualRate: null },
    ]);
    mocks.requestFindMany.mockResolvedValue([]);

    const result = await computeProjections('organization-a', ['user-a', 'user-foreign']);

    expect(result.map((projection) => projection.userId)).toEqual(['user-a']);
    expect(mocks.userFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['user-a', 'user-foreign'] }, organizationId: 'organization-a' },
    }));
    expect(mocks.accountFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        user: { organizationId: 'organization-a' },
        leaveType: expect.objectContaining({
          organizationId: 'organization-a',
          unit: 'DAYS',
        }),
      }),
    }));
    expect(mocks.transactionGroupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        account: {
          user: { organizationId: 'organization-a' },
          leaveType: { organizationId: 'organization-a' },
        },
      }),
    }));
    expect(mocks.requestFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'organization-a',
        user: { organizationId: 'organization-a' },
        userId: { in: ['user-a'] },
      }),
    }));
  });

  it('conserve le wrapper unitaire et applique le scénario aux jours expirants', async () => {
    mocks.userFindMany.mockResolvedValue([
      { id: 'user-a', organization: { settings: organizationSettings } },
    ]);
    mocks.accountFindMany.mockResolvedValue([
      { id: 'account-limited', userId: 'user-a', leaveTypeId: 'type-limited' },
    ]);
    mocks.transactionGroupBy.mockResolvedValue([
      { accountId: 'account-limited', type: 'ALLOCATION', _sum: { quantity: 10 } },
    ]);
    mocks.policyFindMany.mockResolvedValue([
      { id: 'policy-limited', leaveTypeId: 'type-limited', carryoverLimit: 5, accrualRate: null },
    ]);
    mocks.requestFindMany.mockResolvedValue([]);

    await expect(computeProjection('user-a', 3, 'organization-a')).resolves.toEqual(
      expect.objectContaining({ projectedBalance: 7, lostDays: 2 }),
    );
  });

  it('refuse le wrapper quand le collaborateur appartient à un autre tenant', async () => {
    mocks.userFindMany.mockResolvedValue([]);

    await expect(computeProjection('user-foreign', 0, 'organization-a'))
      .rejects.toThrow('Utilisateur introuvable dans cette organisation.');
    expect(mocks.accountFindMany).not.toHaveBeenCalled();
  });
});
