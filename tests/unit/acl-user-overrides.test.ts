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

import {
  applyPermissionOverrides,
  getFreshEffectivePermissions,
} from '@/server/acl/engine';
import { ALL_PERMISSIONS, type Permission } from '@/server/acl/permissions';

function userWith(overrides: Partial<{
  roleAssignments: unknown;
  permissionOverrides: unknown;
  isSuperAdmin: boolean;
  role: string;
}>) {
  return {
    organizationId: 'org-a',
    role: 'EMPLOYEE',
    status: 'ACTIVE',
    isSuperAdmin: false,
    organization: { _count: { aclRoles: 4 } },
    roleAssignments: [
      {
        role: {
          organizationId: 'org-a',
          permissions: ['calendar.view.team', 'message.send'],
          kind: 'GRADE',
          level: 10,
        },
      },
    ],
    permissionOverrides: [],
    ...overrides,
  };
}

describe('surcharges individuelles de permissions (ACE Active Directory)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('un refus explicite retire une permission accordée par les rôles', async () => {
    mocks.findUnique.mockResolvedValue(userWith({
      permissionOverrides: [
        { permission: 'message.send', effect: 'DENY' },
      ],
    }));

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions?.has('calendar.view.team')).toBe(true);
    expect(permissions?.has('message.send')).toBe(false);
  });

  it('une autorisation explicite débloque un compte sans créer de profil dédié', async () => {
    mocks.findUnique.mockResolvedValue(userWith({
      permissionOverrides: [
        { permission: 'request.approve.team', effect: 'ALLOW' },
      ],
    }));

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions?.has('request.approve.team')).toBe(true);
    expect(permissions?.has('request.approve.any')).toBe(false);
  });

  it('un refus et une autorisation coexistent sur des permissions différentes', async () => {
    mocks.findUnique.mockResolvedValue(userWith({
      permissionOverrides: [
        { permission: 'message.send', effect: 'DENY' },
        { permission: 'audit.view', effect: 'ALLOW' },
      ],
    }));

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions?.has('message.send')).toBe(false);
    expect(permissions?.has('audit.view')).toBe(true);
  });

  it('ignore une surcharge hors catalogue ou malformée', async () => {
    mocks.findUnique.mockResolvedValue(userWith({
      permissionOverrides: [
        { permission: 'not.a.permission', effect: 'DENY' },
        { permission: 'message.send', effect: 'MAYBE' },
        { permission: 42, effect: 'ALLOW' },
      ],
    }));

    const permissions = await getFreshEffectivePermissions('user-1');

    expect(permissions?.has('message.send')).toBe(true);
  });

  it('applique les surcharges aussi au fallback legacy (organisation sans ACL)', async () => {
    mocks.findUnique.mockResolvedValue({
      organizationId: 'org-legacy',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      isSuperAdmin: false,
      organization: { _count: { aclRoles: 0 } },
      roleAssignments: [],
      permissionOverrides: [
        { permission: 'calendar.view.all', effect: 'DENY' },
      ],
    });

    const permissions = await getFreshEffectivePermissions('legacy-user');

    expect(permissions?.has('calendar.view.team')).toBe(true);
    expect(permissions?.has('calendar.view.all')).toBe(false);
  });

  it('le compte fondateur contourne les surcharges comme le reste de l’ACL', async () => {
    mocks.findUnique.mockResolvedValue(userWith({
      isSuperAdmin: true,
      permissionOverrides: [
        { permission: 'message.send', effect: 'DENY' },
      ],
    }));

    const permissions = await getFreshEffectivePermissions('founder');

    expect(permissions?.has('message.send')).toBe(true);
    expect(permissions?.size).toBe(ALL_PERMISSIONS.length);
  });

  it('applyPermissionOverrides tolère une liste absente (compatibilité tests existants)', () => {
    const base = new Set<Permission>(['message.send']);
    const result = applyPermissionOverrides(base, undefined);
    expect(result.has('message.send')).toBe(true);
  });
});
