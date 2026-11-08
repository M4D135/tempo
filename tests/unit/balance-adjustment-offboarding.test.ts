import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getFreshEffectivePermissions: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.getFreshEffectivePermissions,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/notify', () => ({ notify: mocks.notify }));

import {
  reassignBalanceAdjustmentsForOffboardedApprover,
} from '@/server/services/balance-adjustments';

function requestFixture() {
  return {
    id: 'adjustment-1',
    requesterId: 'employee-1',
    requester: {
      id: 'employee-1',
      manager: {
        id: 'manager-old',
        organizationId: 'org-1',
        status: 'ACTIVE',
      },
      primaryTeam: {
        active: true,
        organizationId: 'org-1',
        manager: {
          id: 'team-manager',
          organizationId: 'org-1',
          status: 'ACTIVE',
        },
      },
    },
    leaveType: { label: 'Congés payés' },
  };
}

function txFixture(input: {
  requests?: ReturnType<typeof requestFixture>[];
  delegations?: Array<{ delegateId: string }>;
  fallbackManagers?: Array<{ id: string }>;
  admins?: Array<{ id: string }>;
  offboardedManager?: { id: string; organizationId: string; status: string } | null;
}) {
  const userFindMany = vi.fn()
    .mockResolvedValueOnce(input.fallbackManagers ?? [])
    .mockResolvedValueOnce(input.admins ?? []);
  return {
    balanceAdjustmentRequest: {
      findMany: vi.fn().mockResolvedValue(input.requests ?? [requestFixture()]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    user: {
      findFirst: vi.fn().mockResolvedValue({
        manager: input.offboardedManager ?? null,
      }),
      findMany: userFindMany,
    },
    delegation: {
      findMany: vi.fn().mockResolvedValue(input.delegations ?? []),
    },
  };
}

describe("offboarding des validations d'ajustement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
    mocks.notify.mockResolvedValue(undefined);
  });

  it('préfère le délégataire actif et trace la réaffectation', async () => {
    const tx = txFixture({
      delegations: [{ delegateId: 'delegate-1' }],
      fallbackManagers: [{ id: 'fallback-manager' }],
      admins: [{ id: 'admin-1' }],
    });
    mocks.getFreshEffectivePermissions.mockImplementation(async (id: string) =>
      new Set(id === 'delegate-1' ? ['balance.adjustment.approve.team'] : []));

    await expect(reassignBalanceAdjustmentsForOffboardedApprover(tx as never, {
      organizationId: 'org-1',
      offboardedApproverId: 'manager-old',
      actorId: 'admin-1',
    })).resolves.toEqual({ reassigned: 1, orphaned: 0 });

    expect(tx.balanceAdjustmentRequest.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'adjustment-1',
        status: 'PENDING',
        approverUserId: 'manager-old',
      },
      data: {
        approverUserId: 'delegate-1',
        delegatedFromUserId: 'manager-old',
      },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'balance_adjustment.reassign',
        subjectId: 'adjustment-1',
        data: expect.objectContaining({
          newApproverId: 'delegate-1',
          viaActiveDelegation: true,
        }),
      }),
      tx,
    );
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'delegate-1',
        actionUrl: '/validations/ajustements/adjustment-1',
      }),
      tx,
    );
  });

  it("alerte l'administration et audite quand aucun manager n'est éligible", async () => {
    const request = requestFixture();
    request.requester.manager = null as never;
    request.requester.primaryTeam = null as never;
    const tx = txFixture({
      requests: [request],
      admins: [{ id: 'admin-1' }],
    });
    mocks.getFreshEffectivePermissions.mockResolvedValue(new Set());

    await expect(reassignBalanceAdjustmentsForOffboardedApprover(tx as never, {
      organizationId: 'org-1',
      offboardedApproverId: 'manager-old',
      actorId: 'admin-1',
    })).resolves.toEqual({ reassigned: 0, orphaned: 1 });

    expect(tx.balanceAdjustmentRequest.updateMany).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'balance_adjustment.orphaned',
        subjectId: 'adjustment-1',
      }),
      tx,
    );
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        type: 'balance_adjustment_orphaned',
        actionUrl: '/admin/utilisateurs',
      }),
      tx,
    );
  });
});
