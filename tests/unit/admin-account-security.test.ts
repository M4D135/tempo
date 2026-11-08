import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAllPermissions: vi.fn(),
  requirePermission: vi.fn(),
  resolveAssignedRolePermissions: vi.fn(),
  revalidatePath: vi.fn(),
  userFindFirst: vi.fn(),
  transaction: vi.fn(),
  userUpdate: vi.fn(),
  sessionDeleteMany: vi.fn(),
  delegationUpdateMany: vi.fn(),
  userUpdateMany: vi.fn(),
  leaveRequestUpdateMany: vi.fn(),
  permissionOverrideUpdateMany: vi.fn(),
  notificationDeleteMany: vi.fn(),
  calendarSubscriptionDeleteMany: vi.fn(),
  teamMembershipDeleteMany: vi.fn(),
  teamRuleEditorDeleteMany: vi.fn(),
  userSkillDeleteMany: vi.fn(),
  userAclRoleDeleteMany: vi.fn(),
  permissionOverrideDeleteMany: vi.fn(),
  delegationDeleteMany: vi.fn(),
  teamResponsibilityDeleteMany: vi.fn(),
  messageDeleteMany: vi.fn(),
  accountRequestDeleteMany: vi.fn(),
  executeRaw: vi.fn(),
  queryRawUnsafe: vi.fn(async () => []),
  erasureUpdateMany: vi.fn(),
  audit: vi.fn(),
  hashPassword: vi.fn(),
  offboardUser: vi.fn(),
  removeStoredAvatarImage: vi.fn(),
  identitySubjectUpdate: vi.fn(),
  identitySubjectDelete: vi.fn(),
  identitySubjectFindUnique: vi.fn(),
  invalidateRevocationCache: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.userFindFirst },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/server/auth', () => ({
  hashPassword: mocks.hashPassword,
  // Les mutations d'identité invalident le cache de révocation partagé.
  invalidateRevocationCache: mocks.invalidateRevocationCache,
}));
// Le service d'identité hache via le module dédié (sans dépendance Next) : même
// empreinte simulée, pour que l'assertion porte sur l'écriture et non sur bcrypt.
vi.mock('@/server/auth-password', () => ({
  hashPassword: mocks.hashPassword,
  verifyPassword: vi.fn(async () => true),
}));
vi.mock('@/server/acl/engine', () => ({
  requireAllPermissions: mocks.requireAllPermissions,
  requirePermission: mocks.requirePermission,
  resolveAssignedRolePermissions: mocks.resolveAssignedRolePermissions,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/offboarding', () => ({ offboardUser: mocks.offboardUser }));
vi.mock('@/server/services/stored-avatar', () => ({
  removeStoredAvatarImage: mocks.removeStoredAvatarImage,
}));

import {
  deleteUserAction,
  setPasswordAction,
  setUserStatusAction,
} from '@/app/(app)/admin/actions';

const tx = {
  // Le service d'identité relit le compte dans la transaction (revérification des
  // droits frais et du rattachement) : le faux client doit exposer cette lecture.
  user: { findFirst: mocks.userFindFirst, update: mocks.userUpdate, updateMany: mocks.userUpdateMany },
  identitySubject: {
    update: mocks.identitySubjectUpdate,
    delete: mocks.identitySubjectDelete,
    findUnique: mocks.identitySubjectFindUnique,
  },
  leaveRequest: { updateMany: mocks.leaveRequestUpdateMany },
  session: { deleteMany: mocks.sessionDeleteMany },
  notification: { deleteMany: mocks.notificationDeleteMany },
  calendarSubscription: { deleteMany: mocks.calendarSubscriptionDeleteMany },
  teamMembership: { deleteMany: mocks.teamMembershipDeleteMany },
  teamRuleEditor: { deleteMany: mocks.teamRuleEditorDeleteMany },
  userSkill: { deleteMany: mocks.userSkillDeleteMany },
  userAclRole: { deleteMany: mocks.userAclRoleDeleteMany },
  userPermissionOverride: {
    updateMany: mocks.permissionOverrideUpdateMany,
    deleteMany: mocks.permissionOverrideDeleteMany,
  },
  delegation: {
    updateMany: mocks.delegationUpdateMany,
    deleteMany: mocks.delegationDeleteMany,
  },
  teamResponsibilityRequest: { deleteMany: mocks.teamResponsibilityDeleteMany },
  message: { deleteMany: mocks.messageDeleteMany },
  accountRequest: { deleteMany: mocks.accountRequestDeleteMany },
  approvalStep: { updateMany: mocks.erasureUpdateMany },
  leaveHandover: { updateMany: mocks.erasureUpdateMany },
  attendanceCorrection: { updateMany: mocks.erasureUpdateMany },
  shiftSwapRequest: { updateMany: mocks.erasureUpdateMany },
  balanceAdjustmentRequest: { updateMany: mocks.erasureUpdateMany },
  $executeRaw: mocks.executeRaw,
  // Le service d'identité prend un verrou d'exclusion sur la ligne avant toute
  // lecture suivie d'écriture : sans ce faux, la mutation échouerait en test.
  $queryRawUnsafe: mocks.queryRawUnsafe,
};

describe('mutations sensibles des comptes administrés', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAllPermissions.mockResolvedValue({
      id: 'admin-a',
      organizationId: 'org-a',
      isSuperAdmin: false,
    });
    mocks.userFindFirst.mockResolvedValue({
      id: 'target-a',
      email: 'target@example.test',
      isSuperAdmin: false,
      // Mode local (aucune autorité partagée configurée dans ce test) : le sujet
      // reste nul et les mutations d'identité n'écrivent pas dans le magasin.
      identitySubjectId: null,
      identitySource: 'local',
    });
    mocks.identitySubjectUpdate.mockResolvedValue({ id: 'subject-a', version: 2, status: 'ACTIVE', email: 'target@example.test' });
    mocks.identitySubjectDelete.mockResolvedValue({ id: 'subject-a' });
    mocks.identitySubjectFindUnique.mockResolvedValue(null);
    mocks.transaction.mockImplementation(
      async (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.userUpdate.mockResolvedValue({ id: 'target-a' });
    mocks.userUpdateMany.mockResolvedValue({ count: 1 });
    mocks.sessionDeleteMany.mockResolvedValue({ count: 2 });
    mocks.delegationUpdateMany.mockResolvedValue({ count: 1 });
    mocks.audit.mockResolvedValue(undefined);
    mocks.hashPassword.mockResolvedValue('new-password-hash');
    mocks.offboardUser.mockResolvedValue({});
    mocks.removeStoredAvatarImage.mockResolvedValue(undefined);
  });

  it('exige user.manage ET role.manage pour désactiver ou réactiver', async () => {
    await setUserStatusAction('target-a', false);

    expect(mocks.requireAllPermissions).toHaveBeenCalledWith(['user.manage', 'role.manage']);
    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: { id: 'target-a', organizationId: 'org-a', deletedAt: null },
      select: { id: true, isSuperAdmin: true },
    });
  });

  it('désactive, révoque les sessions et coupe les délégations dans la même transaction', async () => {
    const result = await setUserStatusAction('target-a', false);

    expect(result).toMatchObject({ ok: true });
    // La mutation de statut est bornée à l'organisation de l'acteur (invariant
    // multi-tenant) : le filtre organizationId est attendu, pas seulement l'id.
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: 'target-a', organizationId: 'org-a' },
      data: { status: 'DISABLED', deactivatedAt: expect.any(Date) },
    });
    expect(mocks.sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: 'target-a' } });
    expect(mocks.delegationUpdateMany).toHaveBeenCalledWith({
      where: {
        delegateId: 'target-a',
        delegate: { organizationId: 'org-a' },
        active: true,
      },
      data: { active: false },
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-a',
      actorId: 'admin-a',
      action: 'user.deactivate',
      subjectId: 'target-a',
    }), tx);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it('exige la double permission et révoque les anciennes sessions lors d’un changement de mot de passe', async () => {
    const result = await setPasswordAction('target-a', 'NouveauSecret-2026!');

    expect(result).toMatchObject({ ok: true });
    expect(mocks.requireAllPermissions).toHaveBeenCalledWith(['user.manage', 'role.manage']);
    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: { id: 'target-a', organizationId: 'org-a', deletedAt: null },
      select: { id: true, email: true, isSuperAdmin: true },
    });
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: 'target-a' },
      data: {
        passwordHash: 'new-password-hash',
        mustChangePassword: true,
      },
    });
    expect(mocks.sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: 'target-a' } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'user.set_password',
      subjectId: 'target-a',
      data: { targetEmail: 'target@example.test', sessionsRevoked: true },
    }), tx);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it('ne touche jamais un compte d’un autre tenant ou introuvable', async () => {
    mocks.userFindFirst.mockResolvedValue(null);

    await expect(setUserStatusAction('foreign-user', false)).resolves.toEqual({
      ok: false,
      error: 'Utilisateur introuvable dans votre organisation.',
    });
    await expect(setPasswordAction('foreign-user', 'NouveauSecret-2026!')).resolves.toEqual({
      ok: false,
      error: 'Utilisateur introuvable dans votre organisation.',
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('refuse la suppression de soi, d’un compte actif ou portant encore des responsabilités', async () => {
    await expect(deleteUserAction({
      userId: 'admin-a',
      confirmation: 'Admin',
    })).resolves.toEqual({
      ok: false,
      error: 'Vous ne pouvez pas supprimer votre propre compte.',
    });

    mocks.userFindFirst.mockResolvedValueOnce({
      id: 'target-a',
      status: 'ACTIVE',
      firstName: 'Alex',
      lastName: 'Martin',
      displayName: 'Alex Martin',
      avatarImage: null,
      isSuperAdmin: false,
      offboardingProcessedAt: null,
      _count: { managedTeams: 0, reports: 0, teamRuleEditorAssignments: 0 },
    });
    await expect(deleteUserAction({
      userId: 'target-a',
      confirmation: 'Alex Martin',
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('Désactivez') });

    mocks.userFindFirst.mockResolvedValueOnce({
      id: 'target-a',
      status: 'DISABLED',
      firstName: 'Alex',
      lastName: 'Martin',
      displayName: 'Alex Martin',
      avatarImage: null,
      isSuperAdmin: false,
      offboardingProcessedAt: new Date(),
      _count: { managedTeams: 1, reports: 0, teamRuleEditorAssignments: 0 },
    });
    await expect(deleteUserAction({
      userId: 'target-a',
      confirmation: 'Alex Martin',
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('Réattribuez') });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('exige une confirmation nominative exacte', async () => {
    mocks.userFindFirst.mockResolvedValue({
      id: 'target-a',
      status: 'DISABLED',
      firstName: 'Alex',
      lastName: 'Martin',
      displayName: 'Alex Martin',
      avatarImage: null,
      isSuperAdmin: false,
      offboardingProcessedAt: new Date(),
      _count: { managedTeams: 0, reports: 0, teamRuleEditorAssignments: 0 },
    });

    await expect(deleteUserAction({
      userId: 'target-a',
      confirmation: 'Alex',
    })).resolves.toEqual({
      ok: false,
      error: 'Recopiez exactement « Alex Martin » pour confirmer.',
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('efface les accès et la PII, libère l’email et conserve un audit non nominatif', async () => {
    mocks.userFindFirst.mockResolvedValue({
      id: 'target-a',
      email: 'alex.martin@example.test',
      status: 'DISABLED',
      firstName: 'Alex',
      lastName: 'Martin',
      displayName: 'Alex Martin',
      avatarImage: 'avatars/alex.png',
      isSuperAdmin: false,
      offboardingProcessedAt: new Date('2026-08-26T00:00:00Z'),
      _count: { managedTeams: 0, reports: 0, teamRuleEditorAssignments: 0 },
    });

    const result = await deleteUserAction({
      userId: 'target-a',
      confirmation: 'Alex Martin',
    });

    expect(result).toMatchObject({ ok: true });
    expect(mocks.requireAllPermissions).toHaveBeenCalledWith(['user.manage', 'role.manage']);
    expect(mocks.userUpdateMany).toHaveBeenCalledWith({
      where: { id: 'target-a', organizationId: 'org-a', deletedAt: null },
      data: expect.objectContaining({
        email: 'deleted-target-a@tempo.invalid',
        firstName: 'Utilisateur',
        lastName: 'supprimé',
        displayName: 'Utilisateur supprimé',
        passwordHash: null,
        birthDate: null,
        avatarImage: null,
        deletedAt: expect.any(Date),
      }),
    });
    expect(mocks.userAclRoleDeleteMany).toHaveBeenCalledWith({ where: { userId: 'target-a' } });
    expect(mocks.calendarSubscriptionDeleteMany).toHaveBeenCalledWith({ where: { userId: 'target-a' } });
    expect(mocks.messageDeleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        OR: [{ senderId: 'target-a' }, { recipientId: 'target-a' }],
      },
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'user.delete',
      subjectId: 'target-a',
      data: {
        identityErased: true,
        accessRevoked: true,
        businessHistoryPreserved: true,
        freeTextErased: true,
      },
    }), tx);
    // Constat R5 : demande de compte supprimée sans distinction de casse.
    expect(mocks.accountRequestDeleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', email: { equals: 'alex.martin@example.test', mode: 'insensitive' } },
    });
    expect(JSON.stringify(mocks.audit.mock.calls.at(-1))).not.toContain('Alex');
    expect(mocks.removeStoredAvatarImage).toHaveBeenCalledWith('avatars/alex.png');
  });

  // Constat S6 et divers A §7 : arguments nus validés en tête, refus lisible
  // sans exception ni lecture.
  it('refuse des arguments mal typés sans lecture ni exception', async () => {
    const actions = await import('@/app/(app)/admin/actions');
    mocks.requirePermission.mockResolvedValue({ id: 'admin-a', organizationId: 'org-a', isSuperAdmin: false });
    await expect(actions.setUserStatusAction('user-b', 'oui' as never)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('invalide') });
    await expect(actions.generateHolidaysAction('calendar-a', '2027' as never)).resolves.toMatchObject({ ok: false });
    await expect(actions.addSchoolHolidayPeriodAction({ name: 'Hiver', startDate: '2027-02-30', endDate: '2027-03-01' })).resolves.toMatchObject({ ok: false });
    await expect(actions.removeHolidayAction({ id: 'x' } as never)).resolves.toMatchObject({ ok: false });
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
