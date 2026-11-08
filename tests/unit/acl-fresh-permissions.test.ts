import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: {
      findUnique: mocks.findUnique,
    },
  },
}));

vi.mock('@/server/auth', () => ({
  requireUser: vi.fn(),
  AuthError: class AuthError extends Error {},
}));

import { getFreshEffectivePermissions } from '@/server/acl/engine';

describe('relecture fraîche des permissions ACL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lit les permissions du rôle ACL courant, sans dépendre du rôle historique', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'ADMIN',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [
        {
          role: {
            organizationId: 'org-a',
            permissions: ['calendar.view.team'],
            kind: 'GRADE',
            level: 10,
          },
        },
      ],
    });

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions).not.toBeNull();
    expect(permissions?.has('calendar.view.team')).toBe(true);
    expect(permissions?.has('calendar.view.all')).toBe(false);
  });

  it('ne restaure pas les droits legacy quand la dernière assignation ACL est retirée', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'ADMIN',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [],
    });

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions?.size).toBe(0);
    expect(permissions?.has('calendar.view.all')).toBe(false);
    expect(permissions?.has('user.manage')).toBe(false);
  });

  it('réserve le fallback legacy aux organisations sans aucun profil ACL', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-legacy',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 0 } },
      roleAssignments: [],
    });

    const permissions = await getFreshEffectivePermissions('legacy-user');

    expect(permissions?.has('calendar.view.team')).toBe(true);
    expect(permissions?.has('calendar.view.all')).toBe(true);
  });

  it('refuse un compte supprimé ou désactivé', async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    await expect(getFreshEffectivePermissions('deleted')).resolves.toBeNull();

    mocks.findUnique.mockResolvedValueOnce({
      organizationId: 'org-a',
      role: 'ADMIN',
      status: 'DISABLED',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [],
    });
    await expect(getFreshEffectivePermissions('disabled')).resolves.toBeNull();
  });

  it('ignore une assignation ACL injectée depuis une autre organisation', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [
        {
          role: {
            organizationId: 'org-b',
            permissions: ['user.manage', 'request.view.all'],
            kind: 'APP',
            level: 0,
          },
        },
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.view.self'],
            kind: 'GRADE',
            level: 10,
          },
        },
      ],
    });

    const permissions = await getFreshEffectivePermissions('user-a');

    expect(permissions?.has('request.view.self')).toBe(true);
    expect(permissions?.has('request.view.all')).toBe(false);
    expect(permissions?.has('user.manage')).toBe(false);
  });

  it('applique uniquement le grade de niveau maximal', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.create.self', 'calendar.view.team'],
            kind: 'GRADE',
            level: 10,
          },
        },
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.view.team', 'request.approve.team'],
            kind: 'GRADE',
            level: 50,
          },
        },
      ],
    });

    const permissions = await getFreshEffectivePermissions('manager');

    expect(permissions?.has('request.approve.team')).toBe(true);
    expect(permissions?.has('request.create.self')).toBe(false);
    expect(permissions?.has('calendar.view.team')).toBe(false);
  });

  it('cumule les grades ex æquo au niveau maximal', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'MANAGER',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 5 } },
      roleAssignments: [
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.approve.team'],
            kind: 'GRADE',
            level: 50,
          },
        },
        {
          role: {
            organizationId: 'org-a',
            permissions: ['coverage.rule.manage.assigned'],
            kind: 'GRADE',
            level: 50,
          },
        },
      ],
    });

    const permissions = await getFreshEffectivePermissions('co-manager');

    expect(permissions?.has('request.approve.team')).toBe(true);
    expect(permissions?.has('coverage.rule.manage.assigned')).toBe(true);
  });

  it('cumule les responsabilités APP au grade maximal, jamais au grade inférieur', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'MANAGER',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 6 } },
      roleAssignments: [
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.create.self'],
            kind: 'GRADE',
            level: 10,
          },
        },
        {
          role: {
            organizationId: 'org-a',
            permissions: ['request.approve.team'],
            kind: 'GRADE',
            level: 50,
          },
        },
        {
          role: {
            organizationId: 'org-a',
            permissions: ['audit.view', 'calendar.view.all'],
            kind: 'APP',
            level: 0,
          },
        },
      ],
    });

    const permissions = await getFreshEffectivePermissions('manager-auditor');

    expect(permissions?.has('request.approve.team')).toBe(true);
    expect(permissions?.has('audit.view')).toBe(true);
    expect(permissions?.has('calendar.view.all')).toBe(true);
    expect(permissions?.has('request.create.self')).toBe(false);
  });

  it('conserve le bypass intégral du super-administrateur', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      isSuperAdmin: true,
      organization: { _count: { aclRoles: 4 } },
      roleAssignments: [],
    });

    const permissions = await getFreshEffectivePermissions('founder');

    expect(permissions?.has('user.manage')).toBe(true);
    expect(permissions?.has('request.approve.team')).toBe(true);
  });
});
