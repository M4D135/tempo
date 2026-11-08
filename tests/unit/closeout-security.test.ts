import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userFindFirst: vi.fn(),
  organizationFindUnique: vi.fn(),
  accountFindMany: vi.fn(),
  transactionGroupBy: vi.fn(),
  leaveRequestFindMany: vi.fn(),
  closeoutRunUpdateMany: vi.fn(),
  transaction: vi.fn(),
  txQueryRaw: vi.fn(),
  txOrganizationFindUnique: vi.fn(),
  txRunFindUnique: vi.fn(),
  txRunCreate: vi.fn(),
  txRunUpdateMany: vi.fn(),
  txAccountFindUnique: vi.fn(),
  txAccountUpdate: vi.fn(),
  txTransactionFindFirst: vi.fn(),
  txTransactionGroupBy: vi.fn(),
  getFreshEffectivePermissions: vi.fn(),
  getActivePolicy: vi.fn(),
  ensureAccount: vi.fn(),
  postTransaction: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.userFindFirst },
    organization: { findUnique: mocks.organizationFindUnique },
    leaveBalanceAccount: { findMany: mocks.accountFindMany },
    leaveBalanceTransaction: { groupBy: mocks.transactionGroupBy },
    leaveRequest: { findMany: mocks.leaveRequestFindMany },
    closeoutRun: { updateMany: mocks.closeoutRunUpdateMany },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.getFreshEffectivePermissions,
}));
vi.mock('@/server/services/context', () => ({ getActivePolicy: mocks.getActivePolicy }));
vi.mock('@/server/services/balances', () => ({
  ensureAccount: mocks.ensureAccount,
  postTransaction: mocks.postTransaction,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/notify', () => ({ notify: mocks.notify }));

import {
  CLOSEOUT_LEASE_MS,
  closeYear,
  previewCloseout,
} from '@/server/services/closeout';

const tx = {
  $queryRaw: mocks.txQueryRaw,
  organization: { findUnique: mocks.txOrganizationFindUnique },
  closeoutRun: {
    findUnique: mocks.txRunFindUnique,
    create: mocks.txRunCreate,
    updateMany: mocks.txRunUpdateMany,
  },
  leaveBalanceAccount: {
    findUnique: mocks.txAccountFindUnique,
    update: mocks.txAccountUpdate,
  },
  leaveBalanceTransaction: {
    findFirst: mocks.txTransactionFindFirst,
    groupBy: mocks.txTransactionGroupBy,
  },
};

const account = {
  id: 'account-a',
  userId: 'user-a',
  leaveTypeId: 'type-cp',
  locked: false,
  leaveType: {
    code: 'CP',
    label: 'Congés payés',
    requiresBalance: true,
  },
  user: {
    id: 'user-a',
    firstName: 'Alice',
    lastName: 'Martin',
    notifyReminders: true,
  },
};

describe('sécurité et idempotence de la clôture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    mocks.userFindFirst.mockResolvedValue({ id: 'admin-a' });
    mocks.getFreshEffectivePermissions.mockResolvedValue(
      new Set(['balance.adjust', 'balance.allocate']),
    );
    mocks.organizationFindUnique.mockResolvedValue({ id: 'org-a', settings: {}, timezone: 'Europe/Paris' });
    mocks.transaction.mockImplementation(
      async (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.txQueryRaw.mockResolvedValue([{ id: 'org-a' }]);
    mocks.txOrganizationFindUnique.mockResolvedValue({ settings: {} });
    mocks.txRunCreate.mockResolvedValue({ id: 'run-a', status: 'PENDING' });
    mocks.txRunUpdateMany.mockResolvedValue({ count: 1 });
    mocks.closeoutRunUpdateMany.mockResolvedValue({ count: 1 });
    mocks.accountFindMany.mockResolvedValue([]);
    mocks.leaveRequestFindMany.mockResolvedValue([]);
    mocks.txAccountFindUnique.mockResolvedValue({ locked: false });
    mocks.txAccountUpdate.mockResolvedValue({});
    mocks.txTransactionFindFirst.mockResolvedValue(null);
    mocks.txTransactionGroupBy.mockResolvedValue([]);
    mocks.audit.mockResolvedValue(undefined);
    mocks.notify.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retourne le résultat existant sans relire ni modifier les comptes si le run est terminé', async () => {
    mocks.txRunFindUnique.mockResolvedValue({
      id: 'run-a',
      status: 'COMPLETED',
      result: { accounts: 3, expired: 1, carried: 2, skipped: 0 },
    });

    await expect(closeYear('org-a', 2026, 'admin-a')).resolves.toEqual({
      accounts: 3,
      expired: 1,
      carried: 2,
      skipped: 0,
      debts: 0,
      caps: {},
    });

    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.txRunCreate).not.toHaveBeenCalled();
    expect(mocks.txRunUpdateMany).not.toHaveBeenCalled();
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('refuse immédiatement un second lancement dont le heartbeat est actif', async () => {
    mocks.txRunFindUnique.mockResolvedValue({
      id: 'run-a',
      status: 'PENDING',
      result: null,
      startedAt: new Date(Date.now() - CLOSEOUT_LEASE_MS * 2),
      heartbeatAt: new Date(),
    });

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'closeout_in_progress',
      status: 409,
    });

    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.txRunCreate).not.toHaveBeenCalled();
    expect(mocks.txRunUpdateMany).not.toHaveBeenCalled();
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('refuse aussi un run historique actif sans heartbeat en se fondant sur startedAt', async () => {
    mocks.txRunFindUnique.mockResolvedValue({
      id: 'run-a',
      status: 'PENDING',
      result: null,
      startedAt: new Date(),
      heartbeatAt: null,
    });

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'closeout_in_progress',
      status: 409,
    });

    expect(mocks.txRunUpdateMany).not.toHaveBeenCalled();
    expect(mocks.accountFindMany).not.toHaveBeenCalled();
  });

  it('récupère atomiquement un run historique PENDING périmé sans heartbeat', async () => {
    const staleStartedAt = new Date(Date.now() - CLOSEOUT_LEASE_MS - 60_000);
    mocks.txRunFindUnique.mockResolvedValue({
      id: 'run-a',
      status: 'PENDING',
      result: null,
      startedAt: staleStartedAt,
      heartbeatAt: null,
      actorId: 'old-admin',
    });

    await expect(closeYear('org-a', 2026, 'admin-a')).resolves.toEqual({
      accounts: 0,
      expired: 0,
      carried: 0,
      skipped: 0,
      debts: 0,
      caps: {},
    });

    expect(mocks.txRunUpdateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'run-a',
        status: 'PENDING',
        OR: [
          { heartbeatAt: { lte: expect.any(Date) } },
          { heartbeatAt: null, startedAt: { lte: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        actorId: 'admin-a',
        heartbeatAt: expect.any(Date),
        leaseToken: expect.any(String),
        result: expect.anything(),
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'balance.close_year.recover',
        data: expect.objectContaining({
          year: 2026,
          previousActorId: 'old-admin',
          previousStartedAt: staleStartedAt.toISOString(),
          previousHeartbeatAt: null,
        }),
      }),
      tx,
    );
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'balance.close_year' }),
      tx,
    );
  });

  it('perd proprement la course si un autre worker renouvelle le run périmé', async () => {
    mocks.txRunFindUnique.mockResolvedValue({
      id: 'run-a',
      status: 'PENDING',
      result: null,
      startedAt: new Date(Date.now() - CLOSEOUT_LEASE_MS * 2),
      heartbeatAt: null,
      actorId: 'old-admin',
    });
    mocks.txRunUpdateMany.mockResolvedValue({ count: 0 });

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'closeout_in_progress',
      status: 409,
    });

    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('préflight toutes les politiques au dernier jour de période avant la première écriture de solde', async () => {
    mocks.txRunFindUnique.mockResolvedValue(null);
    mocks.accountFindMany.mockResolvedValue([account]);
    mocks.getActivePolicy.mockResolvedValue(null);

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'policy_not_found',
      status: 409,
    });

    expect(mocks.getActivePolicy).toHaveBeenCalledWith('type-cp', undefined, '2026-12-31');
    expect(mocks.txRunUpdateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'run-a',
        status: 'PENDING',
        leaseToken: expect.any(String),
      },
      data: expect.objectContaining({
        status: 'FAILED',
        completedAt: expect.any(Date),
        leaseToken: null,
        result: expect.objectContaining({ error: expect.stringContaining('Aucune politique valable au 2026-12-31') }),
      }),
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('refuse de clôturer un exercice non civil avant son terme, sans créer ni reprendre de run', async () => {
    mocks.organizationFindUnique.mockResolvedValue({
      id: 'org-a',
      settings: { leavePeriod: { startMonth: 6, startDay: 1 } },
      timezone: 'Europe/Paris',
    });

    // Le 1er janvier 2027, l’exercice ouvert le 1er juin 2026 court encore.
    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'closeout_year_not_finished',
      status: 409,
      message: expect.stringContaining('2027-06-01'),
    });

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.txRunCreate).not.toHaveBeenCalled();
    expect(mocks.txRunUpdateMany).not.toHaveBeenCalled();
    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('clôture un exercice non civil sur ses bornes réelles dès le premier jour du suivant', async () => {
    vi.setSystemTime(new Date('2027-06-01T00:00:00Z'));
    const settings = { leavePeriod: { startMonth: 6, startDay: 1 } };
    mocks.organizationFindUnique.mockResolvedValue({ id: 'org-a', settings, timezone: 'Europe/Paris' });
    mocks.txOrganizationFindUnique.mockResolvedValue({ settings });
    mocks.txRunFindUnique.mockResolvedValue(null);
    mocks.accountFindMany.mockResolvedValue([account]);
    mocks.getActivePolicy.mockResolvedValue({ carryoverLimit: 5 });
    mocks.txTransactionGroupBy.mockResolvedValue([{ type: 'ALLOCATION', _sum: { quantity: 8 } }]);
    mocks.ensureAccount.mockResolvedValue({ id: 'account-next' });

    await expect(closeYear('org-a', 2026, 'admin-a')).resolves.toEqual({
      accounts: 1,
      expired: 1,
      carried: 1,
      skipped: 0,
      debts: 0,
      caps: { 'type-cp': 5 },
    });

    expect(mocks.accountFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { periodStart: '2026-06-01', user: { organizationId: 'org-a' } },
    }));
    expect(mocks.getActivePolicy).toHaveBeenCalledWith('type-cp', undefined, '2027-05-31');
    expect(mocks.ensureAccount).toHaveBeenCalledWith(tx, 'user-a', 'type-cp', 2027);
    expect(mocks.postTransaction.mock.calls.map(([, entry]) => [entry.accountId, entry.type, entry.quantity, entry.effectiveDate, entry.sourceKey])).toEqual([
      ['account-a', 'EXPIRATION', -3, '2027-05-31', 'closeout:2026:account-a:expiration'],
      ['account-a', 'CARRYOVER_OUT', -5, '2027-06-01', 'closeout:2026:account-a:carry-out'],
      ['account-next', 'CARRYOVER', 5, '2027-06-01', 'closeout:2026:account-a:carry-in'],
    ]);
    expect(mocks.txAccountUpdate).toHaveBeenCalledWith({
      where: { id: 'account-a' },
      data: { locked: true, lockedAt: expect.any(Date) },
    });
  });

  it('refuse la clôture si la période a changé entre la lecture et le verrou d’organisation', async () => {
    mocks.txOrganizationFindUnique.mockResolvedValue({
      settings: { leavePeriod: { startMonth: 6, startDay: 1 } },
    });

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'period_changed',
      status: 409,
    });

    expect(mocks.txQueryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.txRunFindUnique).not.toHaveBeenCalled();
    expect(mocks.txRunCreate).not.toHaveBeenCalled();
    expect(mocks.txRunUpdateMany).not.toHaveBeenCalled();
    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('prend le verrou d’organisation avant de lire ou créer le run', async () => {
    mocks.txRunFindUnique.mockResolvedValue(null);

    await closeYear('org-a', 2026, 'admin-a');

    expect(mocks.txQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.txRunFindUnique.mock.invocationCallOrder[0]);
    expect(mocks.txRunFindUnique.mock.invocationCallOrder[0]).toBeLessThan(mocks.txRunCreate.mock.invocationCallOrder[0]);
  });

  it('l’aperçu d’un exercice non civil lit les comptes, demandes et politiques sur ses bornes', async () => {
    mocks.organizationFindUnique.mockResolvedValue({
      id: 'org-a',
      settings: { leavePeriod: { startMonth: 3, startDay: 15 } },
      timezone: 'Europe/Paris',
    });
    mocks.accountFindMany.mockResolvedValue([account]);
    mocks.transactionGroupBy.mockResolvedValue([{ type: 'ALLOCATION', _sum: { quantity: 8 } }]);
    mocks.getActivePolicy.mockResolvedValue({ carryoverLimit: 5 });

    const preview = await previewCloseout('org-a', 2026);

    expect(mocks.accountFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { periodStart: '2026-03-15', user: { organizationId: 'org-a' } },
    }));
    expect(mocks.leaveRequestFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-a',
        startDate: { lte: '2027-03-14' },
        endDate: { gte: '2026-03-15' },
      }),
    }));
    expect(mocks.getActivePolicy).toHaveBeenCalledWith('type-cp', undefined, '2027-03-14');
    expect(preview).toMatchObject({
      year: 2026,
      totals: { accounts: 1, expired: 1, carried: 1, skipped: 0, debts: 0 },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('l’aperçu d’une organisation introuvable échoue avant de lire les comptes', async () => {
    mocks.organizationFindUnique.mockResolvedValue(null);

    await expect(previewCloseout('org-inconnue', 2026)).rejects.toMatchObject({ status: 404 });

    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.transactionGroupBy).not.toHaveBeenCalled();
  });

  it('fence un ancien worker avant toute écriture de compte après une reprise', async () => {
    mocks.txRunFindUnique.mockResolvedValue(null);
    mocks.accountFindMany.mockResolvedValue([account]);
    mocks.getActivePolicy.mockResolvedValue({ carryoverLimit: 5 });
    mocks.txRunUpdateMany.mockResolvedValue({ count: 0 });

    await expect(closeYear('org-a', 2026, 'admin-a')).rejects.toMatchObject({
      code: 'closeout_lease_lost',
      status: 409,
    });

    expect(mocks.postTransaction).not.toHaveBeenCalled();
  });

  it('l’aperçu sélectionne aussi la politique valable à la fin de la période', async () => {
    mocks.accountFindMany.mockResolvedValue([account]);
    mocks.transactionGroupBy.mockResolvedValue([
      { type: 'ALLOCATION', _sum: { quantity: 8 } },
    ]);
    mocks.getActivePolicy.mockResolvedValue({ carryoverLimit: 5 });

    const preview = await previewCloseout('org-a', 2026);

    expect(mocks.accountFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { periodStart: '2026-01-01', user: { organizationId: 'org-a' } },
    }));
    expect(mocks.getActivePolicy).toHaveBeenCalledWith('type-cp', undefined, '2026-12-31');
    expect(preview).toMatchObject({
      year: 2026,
      totals: { accounts: 1, expired: 1, carried: 1, skipped: 0, debts: 0 },
      items: [{ available: 8, carryover: 5, expired: 3, debt: 0, limit: 5 }],
    });
  });
});
