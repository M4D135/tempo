import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  requireAllPermissions: vi.fn(),
  transaction: vi.fn(),
  revalidatePath: vi.fn(),
  audit: vi.fn(),
  teamFindFirst: vi.fn(),
  teamUpdate: vi.fn(),
  teamCreate: vi.fn(),
  userFindFirst: vi.fn(),
  userFindMany: vi.fn(),
  editorDeleteMany: vi.fn(),
  editorCreateMany: vi.fn(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: mocks.revalidatePath,
}));

vi.mock('@/server/acl/engine', () => ({
  requirePermission: mocks.requirePermission,
  requireAllPermissions: mocks.requireAllPermissions,
}));

vi.mock('@/server/db', () => ({
  db: {
    $transaction: mocks.transaction,
  },
}));

vi.mock('@/server/services/audit', () => ({
  audit: mocks.audit,
}));

import { upsertTeamAction } from '@/app/(app)/admin/actions';

const validInput = {
  name: 'SAM',
  description: 'Support',
  managerId: 'manager',
  continuityOwnerId: 'nicolas',
  continuityDeputyId: 'damien',
  color: '#E05C6E',
  minimumAvailable: 2,
  coverageThresholdType: 'ABSOLUTE' as const,
  minimumAvailablePercent: 30,
  coverageMode: 'WARN' as const,
  active: true,
};

const tx = {
  team: {
    findFirst: mocks.teamFindFirst,
    update: mocks.teamUpdate,
    create: mocks.teamCreate,
  },
  user: {
    findFirst: mocks.userFindFirst,
    findMany: mocks.userFindMany,
  },
  teamRuleEditor: {
    deleteMany: mocks.editorDeleteMany,
    createMany: mocks.editorCreateMany,
  },
};

describe('administration des responsables de continuité', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePermission.mockResolvedValue({
      id: 'admin',
      organizationId: 'org-a',
    });
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.teamFindFirst.mockResolvedValue({
      id: 'team-a',
      managerId: 'old-manager',
      ruleEditors: [{ userId: 'old-owner', role: 'OWNER' }],
    });
    mocks.userFindFirst.mockResolvedValue({
      id: 'manager',
      role: 'MANAGER',
      organization: { _count: { aclRoles: 0 } },
      roleAssignments: [],
    });
    mocks.userFindMany.mockResolvedValue([
      { id: 'nicolas' },
      { id: 'damien' },
    ]);
    mocks.teamUpdate.mockResolvedValue({ id: 'team-a' });
    mocks.editorDeleteMany.mockResolvedValue({ count: 1 });
    mocks.editorCreateMany.mockResolvedValue({ count: 2 });
    mocks.audit.mockResolvedValue(undefined);
  });

  it('borne l’équipe et les personnes au tenant puis remplace les rôles atomiquement', async () => {
    await expect(upsertTeamAction('team-a', validInput)).resolves.toEqual({
      ok: true,
      message: 'Équipe mise à jour.',
    });

    expect(mocks.teamFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'team-a', organizationId: 'org-a' },
    }));
    expect(mocks.userFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: { in: ['nicolas', 'damien'] },
        organizationId: 'org-a',
        status: 'ACTIVE',
      }),
    }));
    expect(mocks.editorDeleteMany).toHaveBeenCalledWith({
      where: { teamId: 'team-a' },
    });
    expect(mocks.editorCreateMany).toHaveBeenCalledWith({
      data: [
        { teamId: 'team-a', userId: 'nicolas', role: 'OWNER' },
        { teamId: 'team-a', userId: 'damien', role: 'DEPUTY' },
      ],
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-a',
        actorId: 'admin',
        action: 'team.update',
        subjectType: 'team',
        subjectId: 'team-a',
        data: expect.objectContaining({
          continuityEditors: {
            before: [{ userId: 'old-owner', role: 'OWNER' }],
            after: [
              { userId: 'nicolas', role: 'OWNER' },
              { userId: 'damien', role: 'DEPUTY' },
            ],
          },
        }),
      }),
      tx,
    );
  });

  it('refuse une personne inactive ou appartenant à une autre organisation', async () => {
    mocks.userFindMany.mockResolvedValue([{ id: 'nicolas' }]);

    const result = await upsertTeamAction('team-a', validInput);

    expect(result).toEqual({
      ok: false,
      error: 'Le référent et le suppléant de continuité doivent être des comptes actifs de votre organisation.',
    });
    expect(mocks.teamUpdate).not.toHaveBeenCalled();
    expect(mocks.editorDeleteMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuse un doublon référent-suppléant avant toute écriture', async () => {
    const result = await upsertTeamAction('team-a', {
      ...validInput,
      continuityDeputyId: 'nicolas',
    });

    expect(result).toEqual({
      ok: false,
      error: 'Le référent et le suppléant de continuité doivent être deux personnes différentes.',
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
