import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getFreshEffectivePermissions: vi.fn(),
  hashPassword: vi.fn(),
  randomDefaultAvatar: vi.fn(),
  primaryRoleFor: vi.fn(),
  replaceSystemRoleAssignments: vi.fn(),
  audit: vi.fn(),
  userFindMany: vi.fn(),
  userCreate: vi.fn(),
  userUpdate: vi.fn(),
  teamFindMany: vi.fn(),
  importJobFindFirst: vi.fn(),
  importJobCreate: vi.fn(),
  importRowIssueCreateMany: vi.fn(),
}));

vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/auth', () => ({ hashPassword: mocks.hashPassword }));
vi.mock('@/server/default-avatar', () => ({ randomDefaultAvatar: mocks.randomDefaultAvatar }));
vi.mock('@/server/acl/system-roles', () => ({
  primaryRoleFor: mocks.primaryRoleFor,
  replaceSystemRoleAssignments: mocks.replaceSystemRoleAssignments,
}));
vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.getFreshEffectivePermissions,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));

import { applyUserImport, type ParsedUserImport } from '@/server/services/user-import';

const actor = { id: 'operator-a', organizationId: 'org-a' };
const parsed: ParsedUserImport = {
  totalRows: 1,
  issues: [],
  candidates: [{
    row: 2,
    email: 'admin@example.test',
    firstName: 'Ada',
    lastName: 'Admin',
    teamName: null,
    managerEmail: null,
    role: 'ADMIN',
  }],
};

const tx = {
  user: {
    findMany: mocks.userFindMany,
    create: mocks.userCreate,
    update: mocks.userUpdate,
  },
  team: { findMany: mocks.teamFindMany },
  importJob: {
    findFirst: mocks.importJobFindFirst,
    create: mocks.importJobCreate,
  },
  importRowIssue: { createMany: mocks.importRowIssueCreateMany },
};

describe('permissions de l’import CSV utilisateurs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hashPassword.mockResolvedValue('password-hash');
    mocks.randomDefaultAvatar.mockReturnValue({ avatarEmoji: '🌱', avatarColor: '#123456' });
    mocks.primaryRoleFor.mockReturnValue('ADMIN');
    mocks.replaceSystemRoleAssignments.mockResolvedValue(undefined);
    mocks.audit.mockResolvedValue(undefined);
    mocks.userFindMany.mockResolvedValue([]);
    mocks.userCreate.mockResolvedValue({ id: 'created-admin' });
    mocks.teamFindMany.mockResolvedValue([]);
    mocks.importJobFindFirst.mockResolvedValue(null);
    mocks.importJobCreate.mockResolvedValue({ id: 'job-a' });
  });

  it.each([
    ['aucune permission', []],
    ['user.manage seul', ['user.manage']],
    ['role.manage seul', ['role.manage']],
  ])('refuse %s avant toute lecture ou écriture', async (_label, permissions) => {
    mocks.getFreshEffectivePermissions.mockResolvedValue(new Set(permissions));

    await expect(applyUserImport(
      parsed,
      'users.csv',
      'hash-a',
      actor as never,
      tx as never,
    )).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    expect(mocks.userFindMany).not.toHaveBeenCalled();
    expect(mocks.userCreate).not.toHaveBeenCalled();
    expect(mocks.replaceSystemRoleAssignments).not.toHaveBeenCalled();
  });

  it('autorise un rôle ADMIN seulement avec les deux permissions fraîches et borne toutes les données au tenant', async () => {
    mocks.getFreshEffectivePermissions.mockResolvedValue(new Set(['user.manage', 'role.manage']));

    const result = await applyUserImport(
      parsed,
      'users.csv',
      'hash-a',
      actor as never,
      tx as never,
    );

    expect(result).toMatchObject({ applied: true, created: 1 });
    expect(mocks.userFindMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a' },
      select: { email: true, id: true },
    });
    expect(mocks.teamFindMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a' },
      select: { id: true, name: true },
    });
    expect(mocks.userCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        organizationId: 'org-a',
        email: 'admin@example.test',
        role: 'ADMIN',
      }),
    }));
    expect(mocks.replaceSystemRoleAssignments).toHaveBeenCalledWith(tx, {
      organizationId: 'org-a',
      userId: 'created-admin',
      roles: ['ADMIN'],
    });
    expect(mocks.importJobCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organizationId: 'org-a', createdById: 'operator-a' }),
    }));
  });
});
