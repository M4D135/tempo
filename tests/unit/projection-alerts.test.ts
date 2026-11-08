vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userFindMany: vi.fn(),
  accountFindMany: vi.fn(),
  transactionGroupBy: vi.fn(),
  policyFindMany: vi.fn(),
  requestFindMany: vi.fn(),
  notify: vi.fn(),
  audit: vi.fn(),
  teamManagerIds: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: {
      findMany: mocks.userFindMany,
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

vi.mock('@/server/services/notify', () => ({ notify: mocks.notify }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/team-scope', () => ({
  listTeamManagerIdsForUserPeriod: mocks.teamManagerIds,
}));

import { runProjectionAlerts } from '@/server/services/projection';

describe('alertes de projection planifiées', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userFindMany.mockImplementation(async (args: {
      where?: { id?: { in?: string[] } };
      select?: { organization?: unknown };
    }) => {
      if (args.select?.organization && args.where?.id?.in) {
        return args.where.id.in.map((id) => ({
          id,
          organization: { settings: {} },
        }));
      }
      if (args.where?.id?.in) {
        return args.where.id.in.map((id) => ({ id }));
      }
      return [
        {
          id: 'member-active',
          organizationId: 'org-active',
          managerId: 'manager-direct',
        },
      ];
    });
    mocks.accountFindMany.mockResolvedValue([]);
    mocks.transactionGroupBy.mockResolvedValue([]);
    mocks.policyFindMany.mockResolvedValue([]);
    mocks.requestFindMany.mockResolvedValue([]);
    mocks.teamManagerIds.mockResolvedValue([
      'manager-primary',
      'manager-secondary',
      'manager-direct',
      'manager-secondary',
    ]);
  });

  it('notifie tous les managers actifs sans doublon', async () => {
    const result = await runProjectionAlerts();

    expect(result).toEqual({ sent: 1 });
    expect(mocks.accountFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.teamManagerIds).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-active',
      userId: 'member-active',
    }));

    const managerNotifications = mocks.notify.mock.calls
      .map(([input]) => input)
      .filter((input) => input.type === 'projection_team_alert');
    expect(managerNotifications.map((input) => input.userId).sort()).toEqual([
      'manager-direct',
      'manager-primary',
      'manager-secondary',
    ]);
  });

  it('considère une annulation en attente comme un congé futur effectif', async () => {
    await runProjectionAlerts();

    expect(mocks.requestFindMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: {
          in: expect.arrayContaining(['CANCELLATION_PENDING']),
        },
      }),
      distinct: ['userId'],
      select: { userId: true },
    });
  });
});
