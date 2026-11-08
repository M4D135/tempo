import type { Prisma } from '@/generated/prisma/client';
import type { Role } from '@/generated/prisma/enums';

export const SYSTEM_ROLE_SORT_ORDER: Record<Role, number> = {
  ADMIN: 0,
  MANAGER: 100,
  EMPLOYEE: 200,
  AUDITOR: 300,
};

const PRIMARY_ROLE_PRIORITY: readonly Role[] = [
  'ADMIN',
  'MANAGER',
  'AUDITOR',
  'EMPLOYEE',
];

type SystemRoleTx = Pick<Prisma.TransactionClient, 'aclRole' | 'userAclRole'>;

export class SystemRoleConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SystemRoleConfigurationError';
  }
}

export function roleForSystemSortOrder(sortOrder: number): Role | null {
  const entry = Object.entries(SYSTEM_ROLE_SORT_ORDER)
    .find(([, configuredSortOrder]) => configuredSortOrder === sortOrder);
  return (entry?.[0] as Role | undefined) ?? null;
}

export function primaryRoleFor(systemRoles: readonly Role[]): Role {
  return PRIMARY_ROLE_PRIORITY.find((role) => systemRoles.includes(role)) ?? 'EMPLOYEE';
}

/**
 * Remplace uniquement les profils système d'un utilisateur. Les rôles ACL
 * personnalisés restent intacts, ce qui permet notamment de cumuler
 * Administration et Manager sans confondre les deux responsabilités.
 *
 * Une organisation historique sans aucun profil ACL continue temporairement
 * d'utiliser le champ legacy `User.role`. En revanche, dès que les profils ACL
 * existent, une configuration système incomplète est refusée explicitement.
 */
export async function replaceSystemRoleAssignments(
  tx: SystemRoleTx,
  input: {
    organizationId: string;
    userId: string;
    roles: readonly Role[];
  },
): Promise<{ usedLegacyFallback: boolean }> {
  const roles = [...new Set(input.roles)];

  const systemRoles = await tx.aclRole.findMany({
    where: {
      organizationId: input.organizationId,
      isSystem: true,
    },
    select: { id: true, sortOrder: true },
  });

  if (systemRoles.length === 0) {
    return { usedLegacyFallback: true };
  }

  const roleIdsByLegacyRole = new Map<Role, string>();
  for (const role of systemRoles) {
    const legacyRole = roleForSystemSortOrder(role.sortOrder);
    if (legacyRole) roleIdsByLegacyRole.set(legacyRole, role.id);
  }
  const missing = roles.filter((role) => !roleIdsByLegacyRole.has(role));
  if (missing.length > 0) {
    throw new SystemRoleConfigurationError(
      `Profil système introuvable : ${missing.join(', ')}.`,
    );
  }

  await tx.userAclRole.deleteMany({
    where: {
      userId: input.userId,
      role: {
        organizationId: input.organizationId,
        isSystem: true,
      },
    },
  });
  for (const role of roles) {
    await tx.userAclRole.create({
      data: {
        userId: input.userId,
        roleId: roleIdsByLegacyRole.get(role)!,
      },
    });
  }

  return { usedLegacyFallback: false };
}
