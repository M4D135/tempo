import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  transaction: vi.fn(),
  revalidatePath: vi.fn(),
  audit: vi.fn(),
  roleFindFirst: vi.fn(),
  roleCreate: vi.fn(),
  roleUpdate: vi.fn(),
  roleDelete: vi.fn(),
  assignmentFindFirst: vi.fn(),
  assignmentFindMany: vi.fn(),
  assignmentCreate: vi.fn(),
  assignmentDelete: vi.fn(),
  userFindFirst: vi.fn(),
  userFindMany: vi.fn(),
  userCount: vi.fn(),
  teamCount: vi.fn(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: mocks.revalidatePath,
}));

vi.mock('@/server/db', () => ({
  db: {
    $transaction: mocks.transaction,
  },
}));

vi.mock('@/server/acl/engine', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/server/acl/engine')>();
  return {
    ...original,
    requirePermission: mocks.requirePermission,
  };
});

vi.mock('@/server/services/audit', () => ({
  audit: mocks.audit,
}));

import {
  assignRoleAction,
  unassignRoleAction,
  updateSystemCalendarVisibilityAction,
  updateSystemGradeLevelAction,
  upsertRoleAction,
} from '@/app/(app)/admin/roles/actions';

const tx = {
  aclRole: {
    findFirst: mocks.roleFindFirst,
    create: mocks.roleCreate,
    update: mocks.roleUpdate,
    delete: mocks.roleDelete,
  },
  userAclRole: {
    findFirst: mocks.assignmentFindFirst,
    findMany: mocks.assignmentFindMany,
    create: mocks.assignmentCreate,
    delete: mocks.assignmentDelete,
  },
  user: {
    findFirst: mocks.userFindFirst,
    findMany: mocks.userFindMany,
    count: mocks.userCount,
  },
  team: {
    count: mocks.teamCount,
  },
};

const customRoleInput = {
  name: 'Chef d’activité',
  description: 'Encadrement',
  icon: 'shield',
  color: '#5B5BD6',
  kind: 'GRADE' as const,
  level: 70,
  permissions: ['request.view.team'],
};

describe('CRUD hiérarchique des rôles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePermission.mockResolvedValue({
      id: 'actor',
      organizationId: 'org-a',
      isSuperAdmin: false,
    });
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.roleCreate.mockResolvedValue({ id: 'role-new' });
    mocks.roleUpdate.mockResolvedValue({ id: 'role-a' });
    mocks.roleDelete.mockResolvedValue({ id: 'role-a' });
    mocks.assignmentCreate.mockResolvedValue({ id: 'assignment-new' });
    mocks.assignmentDelete.mockResolvedValue({ id: 'assignment-a' });
    mocks.audit.mockResolvedValue(undefined);
    mocks.userFindMany.mockResolvedValue([]);
    mocks.userCount.mockResolvedValue(0);
    mocks.teamCount.mockResolvedValue(0);
  });

  it('force le niveau 0 pour une responsabilité application', async () => {
    const result = await upsertRoleAction(null, {
      ...customRoleInput,
      kind: 'APP',
      level: 900,
      permissions: ['audit.view', 'audit.view'],
    });

    expect(result).toEqual({ ok: true, message: 'Rôle créé.' });
    expect(mocks.roleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org-a',
        kind: 'APP',
        level: 0,
        permissions: ['audit.view'],
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-a',
        action: 'role.create',
        data: expect.objectContaining({ kind: 'APP', level: 0 }),
      }),
      tx,
    );
  });

  it('n’autorise que le niveau lors de la modification d’un grade système', async () => {
    mocks.requirePermission.mockResolvedValue({
      id: 'platform-admin',
      organizationId: 'org-a',
      isSuperAdmin: true,
    });
    mocks.roleFindFirst.mockResolvedValue({
      id: 'manager-grade',
      name: 'Manager',
      organizationId: 'org-a',
      permissions: ['request.approve.team'],
      kind: 'GRADE',
      level: 50,
    });

    const result = await updateSystemGradeLevelAction('manager-grade', 60);

    expect(result).toEqual({
      ok: true,
      message: 'Niveau du grade Manager mis à jour.',
    });
    expect(mocks.roleFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'manager-grade',
        organizationId: 'org-a',
        isSystem: true,
        kind: 'GRADE',
      },
    }));
    expect(mocks.roleUpdate).toHaveBeenCalledWith({
      where: { id: 'manager-grade' },
      data: { level: 60 },
    });
  });

  it('modifie uniquement la visibilité globale du calendrier sur un profil système', async () => {
    mocks.roleFindFirst.mockResolvedValue({
      id: 'employee-grade',
      name: 'Employé',
      permissions: [
        'request.view.self',
        'calendar.view.team',
      ],
    });

    const result = await updateSystemCalendarVisibilityAction(
      'employee-grade',
      true,
    );

    expect(result).toEqual({
      ok: true,
      message: 'Tous les calendriers d’équipe sont maintenant visibles.',
    });
    expect(mocks.roleFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'employee-grade',
        organizationId: 'org-a',
        isSystem: true,
      },
      select: {
        id: true,
        name: true,
        permissions: true,
      },
    });
    expect(mocks.roleUpdate).toHaveBeenCalledWith({
      where: { id: 'employee-grade' },
      data: {
        permissions: [
          'request.view.self',
          'calendar.view.team',
          'calendar.view.all',
        ],
      },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-a',
        action: 'role.calendar_visibility.update',
        subjectId: 'employee-grade',
        data: expect.objectContaining({ before: false, after: true }),
      }),
      tx,
    );
  });

  it('retire seulement calendar.view.all et refuse un profil hors tenant', async () => {
    mocks.roleFindFirst
      .mockResolvedValueOnce({
        id: 'manager-grade',
        name: 'Manager',
        permissions: [
          'request.approve.team',
          'calendar.view.team',
          'calendar.view.all',
        ],
      })
      .mockResolvedValueOnce(null);

    await expect(updateSystemCalendarVisibilityAction(
      'manager-grade',
      false,
    )).resolves.toEqual({
      ok: true,
      message: 'La visibilité est revenue au périmètre d’équipe.',
    });
    expect(mocks.roleUpdate).toHaveBeenLastCalledWith({
      where: { id: 'manager-grade' },
      data: {
        permissions: [
          'request.approve.team',
          'calendar.view.team',
        ],
      },
    });

    await expect(updateSystemCalendarVisibilityAction(
      'foreign-role',
      true,
    )).resolves.toEqual({
      ok: false,
      error: 'Profil système introuvable dans votre organisation.',
    });
    expect(mocks.roleUpdate).toHaveBeenCalledTimes(1);
  });

  it('refuse une modification qui supprimerait role.manage du rôle effectif de l’acteur', async () => {
    mocks.roleFindFirst.mockResolvedValue({
      id: 'role-a',
      name: 'Administrateur métier',
      isSystem: false,
      organizationId: 'org-a',
      permissions: ['role.manage'],
      kind: 'GRADE',
      level: 100,
    });
    mocks.assignmentFindMany.mockResolvedValue([
      {
        role: {
          id: 'role-a',
          organizationId: 'org-a',
          permissions: ['role.manage'],
          kind: 'GRADE',
          level: 100,
        },
      },
      {
        role: {
          id: 'auditor',
          organizationId: 'org-a',
          permissions: ['audit.view'],
          kind: 'APP',
          level: 0,
        },
      },
    ]);

    const result = await upsertRoleAction('role-a', customRoleInput);

    expect(result).toEqual({
      ok: false,
      error: 'Cette modification retirerait votre propre accès à la gestion des rôles.',
    });
    expect(mocks.roleUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuse l’auto-assignation d’un grade supérieur qui masquerait role.manage', async () => {
    mocks.userFindFirst.mockResolvedValue({
      id: 'actor',
      isSuperAdmin: false,
      _count: { managedTeams: 0, reports: 0 },
    });
    mocks.roleFindFirst.mockResolvedValue({
      id: 'higher-grade',
      organizationId: 'org-a',
      permissions: ['request.view.team'],
      kind: 'GRADE',
      level: 100,
    });
    mocks.assignmentFindFirst.mockResolvedValue(null);
    mocks.assignmentFindMany.mockResolvedValue([
      {
        role: {
          id: 'admin-grade',
          organizationId: 'org-a',
          permissions: ['role.manage'],
          kind: 'GRADE',
          level: 50,
        },
      },
    ]);

    const result = await assignRoleAction('actor', 'higher-grade');

    expect(result).toEqual({
      ok: false,
      error: 'Cette assignation retirerait votre propre accès à la gestion des rôles.',
    });
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });

  it('refuse le retrait du dernier rôle effectif autorisant la gestion des rôles', async () => {
    mocks.assignmentFindFirst.mockResolvedValue({
      id: 'assignment-admin',
      user: {
        id: 'actor',
        isSuperAdmin: false,
        _count: { managedTeams: 0, reports: 0 },
      },
      role: {
        id: 'admin-app',
        isSystem: true,
        sortOrder: 300,
        organizationId: 'org-a',
        permissions: ['role.manage'],
        kind: 'APP',
        level: 0,
      },
    });
    mocks.assignmentFindMany.mockResolvedValue([
      {
        role: {
          id: 'employee',
          organizationId: 'org-a',
          permissions: ['request.create.self'],
          kind: 'GRADE',
          level: 10,
        },
      },
      {
        role: {
          id: 'admin-app',
          organizationId: 'org-a',
          permissions: ['role.manage'],
          kind: 'APP',
          level: 0,
        },
      },
    ]);

    const result = await unassignRoleAction('actor', 'admin-app');

    expect(result).toEqual({
      ok: false,
      error: 'Vous ne pouvez pas retirer votre dernier accès effectif à la gestion des rôles.',
    });
    expect(mocks.assignmentFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        userId: 'actor',
        roleId: 'admin-app',
        user: { organizationId: 'org-a' },
        role: { organizationId: 'org-a' },
      }),
    }));
    expect(mocks.assignmentDelete).not.toHaveBeenCalled();
  });
});
