import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
import type { LeaveRequest } from '@/generated/prisma/client';

const mocks = vi.hoisted(() => ({
  findRequest: vi.fn(),
  findSteps: vi.fn(),
  findUser: vi.fn(),
  checkPermission: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    leaveRequest: { findFirst: mocks.findRequest },
    approvalStep: { findMany: mocks.findSteps },
    user: { findFirst: mocks.findUser },
  },
}));

vi.mock('@/server/acl/engine', () => ({
  checkPermission: mocks.checkPermission,
}));

import {
  canViewRequest,
  getRequestOr404,
} from '@/server/services/leave-requests';

function viewer(organizationId = 'org-a'): SafeUser {
  return {
    id: 'viewer-a',
    organizationId,
    email: 'viewer@example.test',
    firstName: 'Vue',
    lastName: 'Tenant',
    displayName: null,
    role: 'ADMIN',
    status: 'ACTIVE',
  } as unknown as SafeUser;
}

function request(organizationId: string): LeaveRequest {
  return {
    id: 'request-b',
    organizationId,
    userId: 'owner-b',
  } as LeaveRequest;
}

describe('frontière de tenant des demandes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuse avant toute ACL une ressource d’une autre organisation', async () => {
    mocks.checkPermission.mockResolvedValue(true);

    await expect(canViewRequest(viewer('org-a'), request('org-b'))).resolves.toBe(false);
    expect(mocks.checkPermission).not.toHaveBeenCalled();
    expect(mocks.findSteps).not.toHaveBeenCalled();
  });

  it('borne la recherche par ID au tenant de la session', async () => {
    mocks.findRequest.mockResolvedValue(null);

    await expect(getRequestOr404(viewer('org-a'), 'request-b')).rejects.toMatchObject({
      status: 404,
    });
    expect(mocks.findRequest).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'request-b', organizationId: 'org-a' },
    }));
  });
});
