import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAnyPermission: vi.fn(),
  getEffectivePermissions: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('@/server/acl/engine', () => ({
  requireAnyPermission: mocks.requireAnyPermission,
  getEffectivePermissions: mocks.getEffectivePermissions,
}));

vi.mock('@/server/db', () => ({
  db: {
    approvalStep: {
      findMany: mocks.findMany,
    },
  },
}));

import { GET } from '@/app/api/v1/approvals/route';

describe('API des validations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAnyPermission.mockResolvedValue({
      id: 'manager-1',
      organizationId: 'org-1',
    });
    mocks.getEffectivePermissions.mockResolvedValue(new Set(['request.approve.team']));
    mocks.findMany.mockResolvedValue([]);
  });

  it('retourne aussi les raccourcissements en attente du tenant', async () => {
    const response = await GET(
      new Request('http://localhost/api/v1/approvals'),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: [{ approverUserId: 'manager-1' }, { delegatedFromUserId: 'manager-1' }],
        leaveRequest: {
          organizationId: 'org-1',
          userId: { not: 'manager-1' },
          status: {
            in: ['PENDING', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'],
          },
        },
      }),
    }));
  });

  it('retourne toute la boîte du tenant avec request.approve.any', async () => {
    mocks.getEffectivePermissions.mockResolvedValue(new Set(['request.approve.any']));

    const response = await GET(
      new Request('http://localhost/api/v1/approvals'),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    const where = mocks.findMany.mock.calls[0]?.[0]?.where;
    expect(where).not.toHaveProperty('approverUserId');
    expect(where.leaveRequest).toMatchObject({
      organizationId: 'org-1',
      userId: { not: 'manager-1' },
    });
  });

  it('n’expose ni secrets utilisateur ni champs internes du type de congé', async () => {
    mocks.findMany.mockResolvedValue([{
      id: 'step-1',
      sequence: 1,
      requestVersion: 1,
      delegatedFromUserId: null,
      leaveRequest: {
        id: 'request-1',
        version: 1,
        status: 'PENDING',
        startDate: '2026-08-03',
        endDate: '2026-08-04',
        chargedQuantity: 2,
        user: {
          id: 'employee-1',
          firstName: 'Ada',
          lastName: 'Lovelace',
          displayName: 'Ada',
          avatarEmoji: '🌱',
          avatarColor: '#123456',
          avatarImage: 'private/path.png',
          passwordHash: 'never-expose',
          email: 'private@example.test',
        },
        leaveType: {
          code: 'CP',
          label: 'Congés payés',
          privacyLevel: 'SENSITIVE',
        },
        approvalSteps: [{
          id: 'step-1',
          sequence: 1,
          requestVersion: 1,
          status: 'PENDING',
        }],
      },
    }]);

    const response = await GET(
      new Request('http://localhost/api/v1/approvals'),
      { params: Promise.resolve({}) },
    );
    const body = await response.json();
    const serialized = JSON.stringify(body);

    expect(body.items[0].requester).toEqual({
      id: 'employee-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      displayName: 'Ada',
      emoji: '🌱',
      color: '#123456',
    });
    expect(body.items[0].leaveType).toEqual({
      code: 'CP',
      label: 'Congés payés',
    });
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('private@example.test');
    expect(serialized).not.toContain('private/path.png');
    expect(serialized).not.toContain('privacyLevel');
  });
});
