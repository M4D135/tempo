import { describe, expect, it, vi } from 'vitest';
import {
  primaryRoleFor,
  replaceSystemRoleAssignments,
  SystemRoleConfigurationError,
} from '@/server/acl/system-roles';

function txWithSystemRoles(
  roles: Array<{ id: string; sortOrder: number }>,
) {
  return {
    aclRole: {
      findMany: vi.fn().mockResolvedValue(roles),
    },
    userAclRole: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockResolvedValue({}),
    },
  };
}

describe('profils système ACL', () => {
  it('cumule Administration et Manager tout en préservant les rôles personnalisés', async () => {
    const tx = txWithSystemRoles([
      { id: 'admin-role', sortOrder: 0 },
      { id: 'manager-role', sortOrder: 100 },
      { id: 'employee-role', sortOrder: 200 },
      { id: 'auditor-role', sortOrder: 300 },
    ]);

    await expect(replaceSystemRoleAssignments(tx as never, {
      organizationId: 'org-1',
      userId: 'user-1',
      roles: ['ADMIN', 'MANAGER'],
    })).resolves.toEqual({ usedLegacyFallback: false });

    expect(tx.userAclRole.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        role: { organizationId: 'org-1', isSystem: true },
      },
    });
    expect(tx.userAclRole.create.mock.calls.map(([call]) => call.data.roleId))
      .toEqual(['admin-role', 'manager-role']);
    expect(primaryRoleFor(['ADMIN', 'MANAGER'])).toBe('ADMIN');
  });

  it('remplace atomiquement Administration par Manager', async () => {
    const tx = txWithSystemRoles([
      { id: 'admin-role', sortOrder: 0 },
      { id: 'manager-role', sortOrder: 100 },
    ]);

    await replaceSystemRoleAssignments(tx as never, {
      organizationId: 'org-1',
      userId: 'user-1',
      roles: ['MANAGER'],
    });

    expect(tx.userAclRole.deleteMany).toHaveBeenCalledOnce();
    expect(tx.userAclRole.create).toHaveBeenCalledOnce();
    expect(tx.userAclRole.create).toHaveBeenCalledWith({
      data: { userId: 'user-1', roleId: 'manager-role' },
    });
  });

  it('échoue fermé si un profil demandé manque dans une organisation ACL', async () => {
    const tx = txWithSystemRoles([{ id: 'employee-role', sortOrder: 200 }]);

    await expect(replaceSystemRoleAssignments(tx as never, {
      organizationId: 'org-1',
      userId: 'user-1',
      roles: ['ADMIN'],
    })).rejects.toBeInstanceOf(SystemRoleConfigurationError);
    expect(tx.userAclRole.deleteMany).not.toHaveBeenCalled();
    expect(tx.userAclRole.create).not.toHaveBeenCalled();
  });

  it('réserve le fallback legacy aux organisations sans profil ACL', async () => {
    const tx = txWithSystemRoles([]);

    await expect(replaceSystemRoleAssignments(tx as never, {
      organizationId: 'org-legacy',
      userId: 'user-1',
      roles: ['EMPLOYEE'],
    })).resolves.toEqual({ usedLegacyFallback: true });
    expect(tx.userAclRole.deleteMany).not.toHaveBeenCalled();
  });

  it('autorise un compte custom-only sans injecter Collaborateur', async () => {
    const tx = txWithSystemRoles([
      { id: 'employee-role', sortOrder: 200 },
      { id: 'admin-role', sortOrder: 0 },
    ]);

    await replaceSystemRoleAssignments(tx as never, {
      organizationId: 'org-1',
      userId: 'custom-only',
      roles: [],
    });

    expect(tx.userAclRole.deleteMany).toHaveBeenCalledOnce();
    expect(tx.userAclRole.create).not.toHaveBeenCalled();
  });
});
