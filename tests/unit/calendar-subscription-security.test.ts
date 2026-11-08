vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CALENDAR_EXPORT_ACTIVE_STATUSES,
  boundCalendarScope,
  buildLeaveRequestWhere,
  scopeForCalendarPermissions,
} from '@/lib/calendar-scope';

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  create: vi.fn(),
  userFindUnique: vi.fn(),
  transaction: vi.fn(),
  freshPermissions: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    $transaction: mocks.transaction,
    calendarSubscription: {
      findFirst: mocks.findFirst,
      update: mocks.update,
      updateMany: mocks.updateMany,
      create: mocks.create,
    },
  },
}));

vi.mock('@/server/services/audit', () => ({
  audit: mocks.audit,
}));

vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.freshPermissions,
}));

import {
  ensureSubscription,
  resolveSubscription,
} from '@/server/services/calendar-subscription';

const activeSubscription = {
  id: 'sub-1',
  userId: 'user-1',
  organizationId: 'org-1',
  scope: 'FULL' as const,
  user: {
    organizationId: 'org-1',
    status: 'ACTIVE' as const,
  },
};

describe('sécurité des abonnements calendrier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (work) => work({
      user: { findUnique: mocks.userFindUnique },
      calendarSubscription: {
        updateMany: mocks.updateMany,
        create: mocks.create,
      },
    }));
    mocks.audit.mockResolvedValue(undefined);
  });

  it('borne immédiatement un ancien scope FULL après rétrogradation ACL', async () => {
    mocks.findFirst.mockResolvedValue(activeSubscription);
    mocks.freshPermissions.mockResolvedValue(new Set(['calendar.view.team']));

    await expect(resolveSubscription('secret')).resolves.toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
      scope: 'TEAM',
    });
  });

  it('retombe sur OWN si toutes les permissions calendrier ont été retirées', async () => {
    mocks.findFirst.mockResolvedValue(activeSubscription);
    mocks.freshPermissions.mockResolvedValue(new Set());

    await expect(resolveSubscription('secret')).resolves.toMatchObject({
      scope: 'OWN',
    });
  });

  it('ne ré-élargit pas silencieusement un abonnement valide plus restrictif', async () => {
    mocks.findFirst.mockResolvedValue({
      ...activeSubscription,
      scope: 'TEAM',
    });
    mocks.freshPermissions.mockResolvedValue(new Set(['calendar.view.all']));

    await expect(resolveSubscription('secret')).resolves.toMatchObject({
      scope: 'TEAM',
    });
  });

  it('refuse un token dont le compte a été supprimé', async () => {
    // La relation est en cascade : après suppression, l'abonnement n'existe plus.
    mocks.findFirst.mockResolvedValue(null);

    await expect(resolveSubscription('secret')).resolves.toBeNull();
    expect(mocks.freshPermissions).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('révoque et refuse immédiatement le flux d’un compte inactif', async () => {
    mocks.findFirst.mockResolvedValue({
      ...activeSubscription,
      user: { ...activeSubscription.user, status: 'DISABLED' },
    });

    await expect(resolveSubscription('secret')).resolves.toBeNull();
    expect(mocks.freshPermissions).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: 'sub-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('interdit aussi la création d’un nouveau flux à un compte devenu inactif', async () => {
    mocks.freshPermissions.mockResolvedValue(null);

    await expect(ensureSubscription({
      id: 'user-1',
      organizationId: 'org-1',
    })).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('révoque puis recrée atomiquement avec le tenant canonique relu en base', async () => {
    mocks.freshPermissions.mockResolvedValue(new Set(['calendar.view.team']));
    mocks.userFindUnique.mockResolvedValue({
      organizationId: 'org-canonique',
      status: 'ACTIVE',
    });
    mocks.create.mockResolvedValue({
      id: 'sub-new',
      organizationId: 'org-canonique',
      userId: 'user-1',
      tokenHash: 'hash-secret',
      label: null,
      scope: 'TEAM',
      createdAt: new Date('2026-07-28T12:00:00.000Z'),
      lastSeenAt: null,
      revokedAt: null,
    });

    await expect(ensureSubscription({
      id: 'user-1',
      // Une propriété forgée reste tolérée structurellement mais n'est jamais lue.
      organizationId: 'org-forgee',
    })).resolves.toMatchObject({
      subscription: {
        id: 'sub-new',
      },
      token: expect.any(String),
    });

    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: 'Serializable' }),
    );
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-canonique',
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org-canonique',
        userId: 'user-1',
        scope: 'TEAM',
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-canonique',
        subjectId: 'sub-new',
      }),
      expect.any(Object),
    );
  });

  it('révoque un abonnement incohérent avec l’organisation courante du compte', async () => {
    mocks.findFirst.mockResolvedValue({
      ...activeSubscription,
      user: { ...activeSubscription.user, organizationId: 'org-2' },
    });

    await expect(resolveSubscription('secret')).resolves.toBeNull();
    expect(mocks.updateMany).toHaveBeenCalledOnce();
  });

});

describe('règles pures de périmètre calendrier', () => {
  it('exporte les raccourcissements en attente dans tous les formats calendrier', () => {
    expect(CALENDAR_EXPORT_ACTIVE_STATUSES).toContain('SHORTEN_PENDING');
  });

  it('dérive le plafond depuis les permissions ACL effectives', () => {
    expect(scopeForCalendarPermissions(new Set(['calendar.view.all']))).toBe('FULL');
    expect(scopeForCalendarPermissions(new Set(['calendar.view.team']))).toBe('TEAM');
    expect(scopeForCalendarPermissions(new Set())).toBe('OWN');
  });

  it('borne le scope FULL au tenant, aux comptes actifs et aux équipes actives', () => {
    const where = buildLeaveRequestWhere(
      {
        id: 'user-1',
        primaryTeamId: 'plateforme',
        organizationId: 'org-1',
      },
      'FULL',
      {
        period: { start: '2026-08-01', end: '2026-08-31' },
      },
    );

    expect(where).toMatchObject({
      organizationId: 'org-1',
      user: {
        organizationId: 'org-1',
        status: 'ACTIVE',
        OR: [
          {
            primaryTeam: {
              organizationId: 'org-1',
              active: true,
            },
          },
          {
            memberships: {
              some: {
                team: {
                  organizationId: 'org-1',
                  active: true,
                },
                AND: expect.any(Array),
              },
            },
          },
        ],
      },
    });
  });

  it('applique toujours le plus petit scope entre abonnement et droits actuels', () => {
    expect(boundCalendarScope('FULL', 'OWN')).toBe('OWN');
    expect(boundCalendarScope('FULL', 'TEAM')).toBe('TEAM');
    expect(boundCalendarScope('TEAM', 'FULL')).toBe('TEAM');
    expect(boundCalendarScope('OWN', 'FULL')).toBe('OWN');
  });

  it('conserve les absences personnelles dans un flux TEAM sans équipe', () => {
    const where = buildLeaveRequestWhere(
      {
        id: 'user-1',
        primaryTeamId: null,
        organizationId: 'org-1',
      },
      'TEAM',
    );

    expect(where).toMatchObject({
      organizationId: 'org-1',
      status: {
        in: expect.arrayContaining(['SHORTEN_PENDING']),
      },
      user: {
        OR: expect.arrayContaining([{ id: 'user-1' }]),
      },
    });
  });

  it('inclut les rattachements secondaires actifs dans la fenêtre TEAM', () => {
    const where = buildLeaveRequestWhere(
      {
        id: 'user-1',
        primaryTeamId: 'plateforme',
        organizationId: 'org-1',
      },
      'TEAM',
      {
        teamIds: ['plateforme', 'cyber'],
        period: { start: '2026-08-31', end: '2026-09-06' },
      },
    );

    expect(where).toMatchObject({
      startDate: { lte: '2026-09-06' },
      endDate: { gte: '2026-08-31' },
      user: {
        OR: expect.arrayContaining([
          { primaryTeamId: { in: ['plateforme', 'cyber'] } },
          {
            memberships: {
              some: {
                AND: [
                  { OR: [{ startDate: null }, { startDate: { lte: expect.any(Date) } }] },
                  { OR: [{ endDate: null }, { endDate: { gte: expect.any(Date) } }] },
                ],
                OR: expect.arrayContaining([{ teamId: { in: ['plateforme', 'cyber'] } }]),
              },
            },
          },
        ]),
      },
    });
  });
});
