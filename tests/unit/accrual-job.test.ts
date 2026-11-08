import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  organizations: vi.fn(),
  users: vi.fn(),
  leaveTypes: vi.fn(),
  withSerializable: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    organization: { findMany: mocks.organizations },
    user: { findMany: mocks.users },
    leaveType: { findMany: mocks.leaveTypes },
  },
}));

vi.mock('@/server/services/transactions', async (original) => ({ ...(await original<typeof import('@/server/services/transactions')>()), withSerializable: mocks.withSerializable }));

import { runCurrentMonthlyAccrual, runMonthlyAccrual } from '@/server/services/accrual';

describe('acquisition mensuelle sans garde commerciale', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.users.mockResolvedValue([]);
    mocks.leaveTypes.mockResolvedValue([]);
  });

  it('traite toutes les organisations, y compris les anciens modes commerciaux', async () => {
    mocks.organizations.mockResolvedValue([
      { id: 'org-trial-historique', settings: {}, accessMode: 'TRIAL' },
      { id: 'org-suspendue-historique', settings: {}, accessMode: 'SUSPENDED' },
    ]);

    await expect(runMonthlyAccrual('2026-07-28')).resolves.toEqual({
      posted: 0,
      skipped: 0,
      failed: 0,
    });

    expect(mocks.users).toHaveBeenNthCalledWith(1, {
      where: { organizationId: 'org-trial-historique', status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    expect(mocks.users).toHaveBeenNthCalledWith(2, {
      where: { organizationId: 'org-suspendue-historique', status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    expect(mocks.leaveTypes).toHaveBeenCalledTimes(2);
  });

  // Constat L12 : un compte en échec est compté et journalisé, le lot continue.
  it('continue après l’échec d’un compte et le compte à part', async () => {
    mocks.organizations.mockResolvedValue([{ id: 'org-1', settings: {} }]);
    mocks.users.mockResolvedValue([{ id: 'user-a' }, { id: 'user-b' }]);
    mocks.leaveTypes.mockResolvedValue([{ id: 'type-cp', policies: [{ accrualRate: 2.5 }] }]);
    mocks.withSerializable.mockRejectedValueOnce(Object.assign(new Error('motif privé'), { code: 'P2034' })).mockResolvedValueOnce(true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(runMonthlyAccrual('2026-07-28')).resolves.toEqual({ posted: 1, skipped: 0, failed: 1 });

    expect(mocks.withSerializable).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledTimes(1);
    const line = String(errors.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ job: 'accrual', organizationId: 'org-1', userId: 'user-a', leaveTypeId: 'type-cp', month: '2026-07', error: 'Error', code: 'P2034' });
    expect(line).not.toContain('motif privé');
    errors.mockRestore();
  });
  it('le job automatique ne parcourt que le jour courant de chaque fuseau, sans plage historique', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T00:30:00Z'));
    mocks.organizations.mockResolvedValueOnce([{ id: 'paris', timezone: 'Europe/Paris' }, { id: 'new-york', timezone: 'America/New_York' }])
      .mockResolvedValueOnce([{ id: 'paris', settings: {} }]).mockResolvedValueOnce([{ id: 'new-york', settings: {} }]);
    await expect(runCurrentMonthlyAccrual()).resolves.toEqual({ posted: 0, skipped: 0, failed: 0 });
    expect(mocks.organizations).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { id: 'paris' } }));
    expect(mocks.organizations).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: { id: 'new-york' } }));
    expect(mocks.leaveTypes.mock.calls[0][0].include.policies.where.OR[1].validFrom.lte).toBe('2026-11-01');
    expect(mocks.leaveTypes.mock.calls[1][0].include.policies.where.OR[1].validFrom.lte).toBe('2026-10-31');
  });

});
