// Surcharges individuelles de permissions (ACE à la Active Directory).
// DENY retire une permission à CE compte même si ses rôles l'accordent,
// ALLOW la lui accorde sans créer un profil dédié. Le compte fondateur
// (isSuperAdmin) ignore les surcharges : il contourne déjà toute l'ACL.

import { db } from '@/server/db';
import { audit } from '@/server/services/audit';
import { DomainError, forbidden, notFound } from '@/server/services/errors';
import { checkPermission, resolveAssignedRolePermissions } from '@/server/acl/engine';
import { defaultPermissionsForRole } from '@/server/acl/profiles';
import {
  ALL_PERMISSIONS,
  PERMISSIONS,
  PERMISSION_GROUPS,
  type Permission,
} from '@/server/acl/permissions';
import type { Role } from '@/generated/prisma/enums';

type PermissionOverrideActor = {
  id: string;
  organizationId: string;
};

export interface UserPermissionRow {
  permission: Permission;
  description: string;
  inherited: boolean; // accordée par les rôles, avant surcharge
  override: 'ALLOW' | 'DENY' | null;
  effective: boolean; // ce que le moteur appliquera réellement
}

export interface UserPermissionDetail {
  user: {
    id: string;
    name: string;
    email: string;
    status: 'ACTIVE' | 'DISABLED';
    isSuperAdmin: boolean;
  };
  groups: Array<{ domain: string; rows: UserPermissionRow[] }>;
  overrideCount: number;
}

async function requirePermissionAdmin(actor: PermissionOverrideActor) {
  const [canUsers, canRoles] = await Promise.all([
    checkPermission(actor.id, 'user.manage'),
    checkPermission(actor.id, 'role.manage'),
  ]);
  if (!canUsers || !canRoles) {
    throw forbidden(
      'Modifier les permissions individuelles requiert « Gérer les utilisateurs » et « Gérer les rôles et permissions ».',
    );
  }
}

export async function getUserPermissionDetail(
  actor: PermissionOverrideActor,
  userId: string,
): Promise<UserPermissionDetail> {
  await requirePermissionAdmin(actor);
  const user = await db.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, deletedAt: null },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      email: true,
      role: true,
      status: true,
      isSuperAdmin: true,
      organization: { select: { _count: { select: { aclRoles: true } } } },
      roleAssignments: {
        select: {
          role: {
            select: {
              organizationId: true,
              permissions: true,
              kind: true,
              level: true,
            },
          },
        },
      },
      permissionOverrides: {
        select: { permission: true, effect: true },
      },
    },
  });
  if (!user) throw notFound('Utilisateur');

  // Héritage : mêmes règles que le moteur (grade maximal + APP cumulés, ou
  // fallback legacy borné), SANS les surcharges — elles s'appliquent ensuite.
  const inherited: Set<Permission> = user.isSuperAdmin
    ? new Set(ALL_PERMISSIONS as Permission[])
    : user.roleAssignments.length === 0
      ? (user.organization._count.aclRoles === 0
          ? new Set(defaultPermissionsForRole(user.role as Role))
          : new Set<Permission>())
      : resolveAssignedRolePermissions(
          actor.organizationId,
          user.roleAssignments.map((assignment) => assignment.role),
        );

  const overrideMap = new Map(
    user.permissionOverrides.map((override) => [override.permission, override.effect]),
  );
  const groups = PERMISSION_GROUPS.map((group) => ({
    domain: group.domain,
    rows: group.permissions.map((permission): UserPermissionRow => {
      const override = overrideMap.get(permission) ?? null;
      const isInherited = inherited.has(permission);
      return {
        permission,
        description: PERMISSIONS[permission],
        inherited: isInherited,
        override,
        effective: user.isSuperAdmin
          || (override === 'ALLOW' ? true : override === 'DENY' ? false : isInherited),
      };
    }),
  }));

  return {
    user: {
      id: user.id,
      name: user.displayName ?? `${user.firstName} ${user.lastName}`.trim(),
      email: user.email,
      status: user.status,
      isSuperAdmin: user.isSuperAdmin,
    },
    groups,
    overrideCount: user.permissionOverrides.length,
  };
}

export async function setUserPermissionOverride(
  actor: PermissionOverrideActor,
  userId: string,
  permission: string,
  effect: 'ALLOW' | 'DENY' | null,
): Promise<void> {
  await requirePermissionAdmin(actor);
  if (!ALL_PERMISSIONS.includes(permission as Permission)) {
    throw new DomainError('unknown_permission', 'Permission inconnue du catalogue.');
  }
  const target = await db.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, deletedAt: null },
    select: { id: true, isSuperAdmin: true },
  });
  if (!target) throw notFound('Utilisateur');
  if (target.isSuperAdmin) {
    throw forbidden(
      'Le compte fondateur contourne déjà toutes les permissions : les surcharges seraient sans effet.',
    );
  }
  const before = await db.userPermissionOverride.findUnique({
    where: { userId_permission: { userId: target.id, permission } },
    select: { effect: true },
  });

  if (effect === null) {
    await db.userPermissionOverride.deleteMany({
      where: { userId: target.id, permission },
    });
  } else {
    await db.userPermissionOverride.upsert({
      where: { userId_permission: { userId: target.id, permission } },
      create: {
        userId: target.id,
        permission,
        effect,
        createdById: actor.id,
      },
      update: { effect },
    });
  }

  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'user.permission_override',
    subjectType: 'user',
    subjectId: target.id,
    data: {
      permission,
      before: before?.effect ?? null,
      after: effect,
    },
  });
}
