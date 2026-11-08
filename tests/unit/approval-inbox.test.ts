import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    approvalStep: { findMany: mocks.findMany },
  },
}));

import {
  approvalInboxWhere,
  listActionableApprovalSteps,
} from '@/server/services/approval-inbox';

const user = { id: 'admin-1', organizationId: 'org-1' };

describe('boîte de validations ACL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('élargit request.approve.any au tenant sans inclure les propres demandes', () => {
    expect(approvalInboxWhere(user, true)).toEqual({
      status: 'PENDING',
      leaveRequest: {
        organizationId: 'org-1',
        userId: { not: 'admin-1' },
        status: { in: ['PENDING', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
      },
    });
    // Défaut F5 (constat L5) : l'approbateur assigné et le délégant.
    expect(approvalInboxWhere(user, false)).toMatchObject({
      OR: [{ approverUserId: 'admin-1' }, { delegatedFromUserId: 'admin-1' }],
    });
  });

  it('ignore les étapes obsolètes et déduplique une demande vue globalement', async () => {
    const request = {
      id: 'request-1',
      version: 2,
      approvalSteps: [
        { id: 'stale', sequence: 1, requestVersion: 1, status: 'PENDING' },
        { id: 'current-a', sequence: 2, requestVersion: 2, status: 'PENDING' },
        { id: 'current-b', sequence: 2, requestVersion: 2, status: 'PENDING' },
      ],
    };
    mocks.findMany.mockResolvedValue([
      {
        id: 'stale',
        sequence: 1,
        requestVersion: 1,
        leaveRequest: request,
      },
      {
        id: 'current-a',
        sequence: 2,
        requestVersion: 2,
        leaveRequest: request,
      },
      {
        id: 'current-b',
        sequence: 2,
        requestVersion: 2,
        leaveRequest: request,
      },
    ]);

    const result = await listActionableApprovalSteps(user, true);

    expect(result.map((step) => step.id)).toEqual(['current-a']);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.not.objectContaining({ approverUserId: expect.anything() }),
    }));
  });
});
