// Module serveur (accès DB + auth) — ne pas importer depuis un Client Component.
import { cache } from 'react';
import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import { requireUser, AuthError, type SessionUser } from '@/server/auth';
import type { Permission } from './permissions';
import { ALL_PERMISSIONS } from './permissions';
import { defaultPermissionsForRole } from './profiles';

export { type Permission };

type PermissionSet = Set<Permission>;

type EffectiveRole = {
  organizationId: string;
  permissions: unknown;
  kind: 'GRADE' | 'APP';
  level: number;
};

/**
 * Résout les rôles d'un tenant sans ambiguïté :
 * - toutes les responsabilités APP sont cumulatives ;
 * - parmi les grades, seul le niveau maximal est effectif ;
 * - plusieurs grades ex æquo au niveau maximal se cumulent ;
 * - un rôle étranger, inconnu ou une permission hors catalogue est ignoré.
 *
 * Cette fonction pure garde la règle hiérarchique testable indépendamment de
 * Prisma et évite que les différentes surfaces calculent les accès elles-mêmes.
 */
/**
 * Ordre de résolution, de la base au sommet :
 *   1. rôles du tenant uniquement (organisation étrangère = ignorée) ;
 *   2. parmi les GRADE, seul le niveau MAXIMAL compte (ex æquo cumulés) ;
 *   3. les APP se cumulent toujours par-dessus ;
 *   4. les surcharges de compte (applyPermissionOverrides) viennent en dernier.
 * Le super-administrateur plateforme court-circute tout (getFresh…).
 */
export function resolveAssignedRolePermissions(
  organizationId: string,
  roles: readonly EffectiveRole[],
): PermissionSet {
  const tenantRoles = roles.filter(
    (role) =>
      role.organizationId === organizationId
      && (role.kind === 'APP' || role.kind === 'GRADE'),
  );
  const gradeLevels = tenantRoles
    .filter((role) => role.kind === 'GRADE')
    .map((role) => role.level);
  const highestGradeLevel = gradeLevels.length > 0
    ? Math.max(...gradeLevels)
    : null;

  const permissions = new Set<Permission>();
  for (const role of tenantRoles) {
    const applies = role.kind === 'APP'
      || (highestGradeLevel !== null && role.level === highestGradeLevel);
    if (!applies || !Array.isArray(role.permissions)) continue;
    for (const permission of role.permissions) {
      if (
        typeof permission === 'string'
        && ALL_PERMISSIONS.includes(permission as Permission)
      ) {
        permissions.add(permission as Permission);
      }
    }
  }
  return permissions;
}

/**
 * Surcharge individuelle (ACE Active Directory) appliquée APRÈS la
 * résolution des rôles : DENY retire, ALLOW accorde. Une clé hors catalogue
 * est ignorée, comme pour les rôles.
 */
export interface PermissionOverrideEntry {
  permission: unknown;
  effect: unknown;
}

export function applyPermissionOverrides(
  base: PermissionSet,
  overrides: readonly PermissionOverrideEntry[] | null | undefined,
): PermissionSet {
  for (const override of overrides ?? []) {
    if (
      typeof override?.permission !== 'string'
      || !ALL_PERMISSIONS.includes(override.permission as Permission)
    ) continue;
    if (override.effect === 'DENY') base.delete(override.permission as Permission);
    else if (override.effect === 'ALLOW') base.add(override.permission as Permission);
  }
  return base;
}

/**
 * Relit les permissions directement en base.
 *
 * Les accès sans session longue durée (par exemple un abonnement ICS) doivent
 * utiliser cette variante afin qu'une modification de rôle ou une surcharge
 * individuelle soit effective dès la requête suivante. `null` signifie que le
 * compte n'existe plus ou n'est plus actif.
 */
export async function getFreshEffectivePermissions(
  userId: string,
  tx: Prisma.TransactionClient = db,
): Promise<PermissionSet | null> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      status: true,
      isSuperAdmin: true,
      organizationId: true,
      organization: {
        select: {
          _count: {
            select: { aclRoles: true },
          },
        },
      },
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
        select: {
          permission: true,
          effect: true,
        },
      },
    },
  });
  if (!user || user.status !== 'ACTIVE') return null;
  if (user.isSuperAdmin) return new Set(ALL_PERMISSIONS as Permission[]);

  const base = user.roleAssignments.length === 0
    ? (user.organization._count.aclRoles === 0
        ? new Set(defaultPermissionsForRole(user.role))
        : new Set<Permission>())
    : resolveAssignedRolePermissions(
        user.organizationId,
        user.roleAssignments.map((assignment) => assignment.role),
      );
  // Les surcharges individuelles s'appliquent en dernier : un refus explicite
  // l'emporte sur n'importe quel rôle, une autorisation explicite débloque un
  // compte sans créer un profil dédié.
  return applyPermissionOverrides(base, user.permissionOverrides);
}

/**
 * Comptes ACTIFS d'une organisation qui détiennent réellement une permission
 * (rôles, niveau de grade, surcharges ALLOW/DENY et super-administration
 * résolus comme pour une décision). Un pré-filtre SQL écarte les comptes qui
 * ne peuvent pas la détenir ; chaque candidat est ensuite vérifié par l'ACL
 * effective, dans la transaction fournie.
 */
export async function listActiveUserIdsWithPermission(
  organizationId: string,
  permission: Permission,
  tx: Prisma.TransactionClient = db,
): Promise<string[]> {
  const candidates = await tx.user.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      deletedAt: null,
      OR: [
        { isSuperAdmin: true },
        { roleAssignments: { some: { role: { organizationId, permissions: { array_contains: [permission] } } } } },
        { permissionOverrides: { some: { permission, effect: 'ALLOW' } } },
        // Organisation sans profils ACL : rôle historique et permissions par défaut.
        { roleAssignments: { none: {} }, organization: { aclRoles: { none: {} } } },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  const holders: string[] = [];
  for (const candidate of candidates) {
    if ((await getFreshEffectivePermissions(candidate.id, tx))?.has(permission)) holders.push(candidate.id);
  }
  return holders;
}

const _getEffectivePermissions = cache(async (userId: string): Promise<PermissionSet> => {
  return (await getFreshEffectivePermissions(userId)) ?? new Set();
});

export const getEffectivePermissions = _getEffectivePermissions;

export async function checkPermission(userId: string, permission: Permission): Promise<boolean> {
  const perms = await getEffectivePermissions(userId);
  return perms.has(permission);
}

export async function checkAnyPermission(
  userId: string,
  permissions: readonly Permission[],
): Promise<boolean> {
  const effective = await getEffectivePermissions(userId);
  return permissions.some((permission) => effective.has(permission));
}

export async function requirePermission(permission: Permission): Promise<SessionUser> {
  const user = await requireUser();
  const has = await checkPermission(user.id, permission);
  if (!has) throw new AuthError(403, 'Accès refusé — permission « ' + permission + ' » requise.');
  return user;
}

export async function requireAnyPermission(
  permissions: readonly Permission[],
): Promise<SessionUser> {
  const user = await requireUser();
  if (!(await checkAnyPermission(user.id, permissions))) {
    throw new AuthError(403, 'Accès refusé — permission insuffisante.');
  }
  return user;
}

export async function requireAllPermissions(
  permissions: readonly Permission[],
): Promise<SessionUser> {
  const user = await requireUser();
  const effective = await getEffectivePermissions(user.id);
  if (!permissions.every((permission) => effective.has(permission))) {
    throw new AuthError(403, 'Accès refusé — permissions insuffisantes.');
  }
  return user;
}

export async function getRoleAssignments(userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      organizationId: true,
    },
  });
  if (!user) return [];
  const scoped = await db.user.findUnique({
    where: { id: userId },
    include: {
      roleAssignments: {
        where: { role: { organizationId: user.organizationId } },
        include: { role: true },
      },
    },
  });
  return scoped?.roleAssignments ?? [];
}
