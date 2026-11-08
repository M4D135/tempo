'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { actionId } from '@/server/action-input';
import { db } from '@/server/db';
import {
  requirePermission,
  resolveAssignedRolePermissions,
} from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { ALL_PERMISSIONS, type Permission } from '@/server/acl/permissions';
import { DomainError } from '@/server/services/errors';
import { canManageProtectedAccount } from '@/server/domain/account-protection';

export type AdminResult =
  | { ok: true; message?: string }
  | { ok: false; error: string };

type AssignedRoleSnapshot = {
  id: string;
  organizationId: string;
  permissions: unknown;
  kind: 'GRADE' | 'APP';
  level: number;
};

function fail(e: unknown): AdminResult {
  if (e instanceof DomainError) return { ok: false, error: e.message };
  if (e && typeof e === 'object' && 'code' in e) {
    const code = (e as { code: string }).code;
    if (code === 'P2002') {
      return { ok: false, error: 'Ce rôle ou cette assignation existe déjà.' };
    }
  }
  throw e;
}

function keepsRoleManagement(
  organizationId: string,
  projectedRoles: readonly AssignedRoleSnapshot[],
): boolean {
  return resolveAssignedRolePermissions(organizationId, projectedRoles)
    .has('role.manage');
}

const roleSchema = z.object({
  name: z.string().trim().min(1, 'Nom requis.').max(80),
  description: z.string().trim().max(400).optional(),
  icon: z.string().max(40).default('shield'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur invalide.'),
  kind: z.enum(['GRADE', 'APP']),
  level: z.coerce.number().int().min(0).max(1000),
  permissions: z.array(z.string()).refine(
    (permissions) =>
      permissions.every((permission) =>
        ALL_PERMISSIONS.includes(permission as Permission),
      ),
    { message: 'Permission inconnue.' },
  ),
});

export type RoleInput = z.input<typeof roleSchema>;

/** Constat S6 : identifiants et valeurs nus validés en tête. */
const INVALID_INPUT = { ok: false as const, error: 'La demande envoyée est invalide. Rechargez la page puis recommencez.' };
const invalid = (schema: z.ZodType, value: unknown) => !schema.safeParse(value).success;

export async function upsertRoleAction(
  roleId: string | null,
  input: RoleInput,
): Promise<AdminResult> {
  if (invalid(actionId.nullable(), roleId)) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  const parsed = roleSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Saisie invalide.',
    };
  }
  const submitted = parsed.data;
  const permissions = [...new Set(submitted.permissions)];
  const data = {
    name: submitted.name,
    description: submitted.description || null,
    icon: submitted.icon,
    color: submitted.color,
    kind: submitted.kind,
    level: submitted.kind === 'APP' ? 0 : submitted.level,
    permissions,
  };

  try {
    const result = await db.$transaction(async (tx) => {
      const [current, actorAssignments] = await Promise.all([
        roleId
          ? tx.aclRole.findFirst({
              where: {
                id: roleId,
                organizationId: admin.organizationId,
              },
              select: {
                id: true,
                name: true,
                isSystem: true,
                organizationId: true,
                permissions: true,
                kind: true,
                level: true,
              },
            })
          : null,
        roleId && !admin.isSuperAdmin
          ? tx.userAclRole.findMany({
              where: {
                userId: admin.id,
                role: { organizationId: admin.organizationId },
              },
              select: {
                role: {
                  select: {
                    id: true,
                    organizationId: true,
                    permissions: true,
                    kind: true,
                    level: true,
                  },
                },
              },
            })
          : [],
      ]);

      if (roleId && !current) {
        return {
          ok: false,
          error: 'Rôle introuvable dans votre organisation.',
        } as const;
      }
      if (current?.isSystem) {
        return {
          ok: false,
          error: 'Un rôle système ne peut pas changer de nom, de type ou de permissions.',
        } as const;
      }

      if (current && !admin.isSuperAdmin) {
        const assignedRoles = actorAssignments.map(({ role }) => role);
        if (assignedRoles.some((role) => role.id === current.id)) {
          const projectedRoles = assignedRoles.map((role) =>
            role.id === current.id
              ? {
                  id: current.id,
                  organizationId: admin.organizationId,
                  permissions: data.permissions,
                  kind: data.kind,
                  level: data.level,
                }
              : role,
          );
          if (!keepsRoleManagement(admin.organizationId, projectedRoles)) {
            return {
              ok: false,
              error: 'Cette modification retirerait votre propre accès à la gestion des rôles.',
            } as const;
          }
        }
      }

      if (current) {
        const responsibleUsers = await tx.user.findMany({
          where: {
            organizationId: admin.organizationId,
            roleAssignments: { some: { roleId: current.id } },
            OR: [
              { managedTeams: { some: { organizationId: admin.organizationId } } },
              { reports: { some: { organizationId: admin.organizationId } } },
              {
                teamRuleEditorAssignments: {
                  some: { team: { organizationId: admin.organizationId } },
                },
              },
            ],
          },
          select: {
            id: true,
            roleAssignments: {
              where: { role: { organizationId: admin.organizationId } },
              select: {
                role: {
                  select: {
                    id: true,
                    organizationId: true,
                    permissions: true,
                    kind: true,
                    level: true,
                  },
                },
              },
            },
          },
        });
        const breaksResponsibleUser = responsibleUsers.some((user) => {
          const projectedRoles = user.roleAssignments.map(({ role }) =>
            role.id === current.id
              ? {
                  id: current.id,
                  organizationId: admin.organizationId,
                  permissions: data.permissions,
                  kind: data.kind,
                  level: data.level,
                }
              : role,
          );
          return !resolveAssignedRolePermissions(
            admin.organizationId,
            projectedRoles,
          ).has('request.approve.team');
        });
        if (breaksResponsibleUser) {
          return {
            ok: false,
              error: 'Cette modification retirerait la capacité Manager d’une personne ayant encore une équipe, une suppléance ou des collaborateurs sous sa responsabilité.',
          } as const;
        }
      }

      const role = current
        ? await tx.aclRole.update({
            where: { id: current.id },
            data,
          })
        : await tx.aclRole.create({
            data: {
              ...data,
              organizationId: admin.organizationId,
            },
          });

      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: roleId ? 'role.update' : 'role.create',
        subjectType: 'role',
        subjectId: role.id,
        data: {
          name: data.name,
          kind: data.kind,
          level: data.level,
          permissions: data.permissions.length,
          previous: current
            ? {
                name: current.name,
                kind: current.kind,
                level: current.level,
              }
            : null,
        },
      }, tx);

      return {
        ok: true,
        message: roleId ? 'Rôle mis à jour.' : 'Rôle créé.',
      } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) revalidatePath('/admin/roles');
    return result;
  } catch (e) {
    return fail(e);
  }
}

const systemGradeLevelSchema = z.coerce.number().int().min(0).max(1000);

export async function updateSystemGradeLevelAction(
  roleId: string,
  level: number,
): Promise<AdminResult> {
  if (invalid(actionId, roleId)) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  const parsedLevel = systemGradeLevelSchema.safeParse(level);
  if (!parsedLevel.success) {
    return {
      ok: false,
      error: parsedLevel.error.issues[0]?.message ?? 'Niveau invalide.',
    };
  }

  try {
    const result = await db.$transaction(async (tx) => {
      const [role, actorAssignments] = await Promise.all([
        tx.aclRole.findFirst({
          where: {
            id: roleId,
            organizationId: admin.organizationId,
            isSystem: true,
            kind: 'GRADE',
          },
          select: {
            id: true,
            name: true,
            organizationId: true,
            permissions: true,
            kind: true,
            level: true,
          },
        }),
        !admin.isSuperAdmin
          ? tx.userAclRole.findMany({
              where: {
                userId: admin.id,
                role: { organizationId: admin.organizationId },
              },
              select: {
                role: {
                  select: {
                    id: true,
                    organizationId: true,
                    permissions: true,
                    kind: true,
                    level: true,
                  },
                },
              },
            })
          : [],
      ]);

      if (!role) {
        return {
          ok: false,
          error: 'Grade système introuvable dans votre organisation.',
        } as const;
      }

      if (!admin.isSuperAdmin) {
        const assignedRoles = actorAssignments.map((assignment) => assignment.role);
        if (assignedRoles.some((assignedRole) => assignedRole.id === role.id)) {
          const projectedRoles = assignedRoles.map((assignedRole) =>
            assignedRole.id === role.id
              ? { ...assignedRole, level: parsedLevel.data }
              : assignedRole,
          );
          if (!keepsRoleManagement(admin.organizationId, projectedRoles)) {
            return {
              ok: false,
              error: 'Ce niveau retirerait votre propre accès à la gestion des rôles.',
            } as const;
          }
        }
      }

      const responsibleUsers = await tx.user.findMany({
        where: {
          organizationId: admin.organizationId,
          roleAssignments: { some: { roleId: role.id } },
          OR: [
            { managedTeams: { some: { organizationId: admin.organizationId } } },
            { reports: { some: { organizationId: admin.organizationId } } },
            {
              teamRuleEditorAssignments: {
                some: { team: { organizationId: admin.organizationId } },
              },
            },
          ],
        },
        select: {
          roleAssignments: {
            where: { role: { organizationId: admin.organizationId } },
            select: {
              role: {
                select: {
                  id: true,
                  organizationId: true,
                  permissions: true,
                  kind: true,
                  level: true,
                },
              },
            },
          },
        },
      });
      const breaksResponsibleUser = responsibleUsers.some((user) => {
        const projectedRoles = user.roleAssignments.map(({ role: assignedRole }) =>
          assignedRole.id === role.id
            ? { ...assignedRole, level: parsedLevel.data }
            : assignedRole,
        );
        return !resolveAssignedRolePermissions(
          admin.organizationId,
          projectedRoles,
        ).has('request.approve.team');
      });
      if (breaksResponsibleUser) {
        return {
          ok: false,
          error: 'Ce niveau retirerait la capacité Manager d’une personne ayant encore une équipe, une suppléance ou des collaborateurs sous sa responsabilité.',
        } as const;
      }

      await tx.aclRole.update({
        where: { id: role.id },
        data: { level: parsedLevel.data },
      });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'role.grade_level.update',
        subjectType: 'role',
        subjectId: role.id,
        data: {
          name: role.name,
          before: role.level,
          after: parsedLevel.data,
        },
      }, tx);

      return {
        ok: true,
        message: `Niveau du grade ${role.name} mis à jour.`,
      } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) revalidatePath('/admin/roles');
    return result;
  } catch (e) {
    return fail(e);
  }
}

/**
 * Les profils système restent verrouillés, à l'exception de ce choix produit
 * explicite. L'action ne peut ajouter ou retirer aucune autre permission.
 */
export async function updateSystemCalendarVisibilityAction(
  roleId: string,
  enabled: boolean,
): Promise<AdminResult> {
  if (invalid(z.object({ roleId: actionId, enabled: z.boolean() }), { roleId, enabled })) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  if (!roleId || typeof enabled !== 'boolean') {
    return { ok: false, error: 'Choix de visibilité invalide.' };
  }

  try {
    const result = await db.$transaction(async (tx) => {
      const role = await tx.aclRole.findFirst({
        where: {
          id: roleId,
          organizationId: admin.organizationId,
          isSystem: true,
        },
        select: {
          id: true,
          name: true,
          permissions: true,
        },
      });
      if (!role) {
        return {
          ok: false,
          error: 'Profil système introuvable dans votre organisation.',
        } as const;
      }
      if (
        !Array.isArray(role.permissions)
        || !role.permissions.every((permission) => typeof permission === 'string')
      ) {
        return {
          ok: false,
          error: 'Les permissions de ce profil sont invalides.',
        } as const;
      }

      const currentPermissions = [...new Set(role.permissions)];
      const wasEnabled = currentPermissions.includes('calendar.view.all');
      const retainsTeamScope = currentPermissions.includes('calendar.view.team');
      if (wasEnabled === enabled) {
        return {
          ok: true,
          message: enabled
            ? 'Tous les calendriers sont déjà visibles.'
            : retainsTeamScope
              ? 'La visibilité reste limitée au périmètre d’équipe.'
              : 'Ce profil n’a pas accès aux calendriers d’équipe.',
        } as const;
      }

      const permissions = enabled
        ? [...currentPermissions, 'calendar.view.all']
        : currentPermissions.filter(
            (permission) => permission !== 'calendar.view.all',
          );
      await tx.aclRole.update({
        where: { id: role.id },
        data: { permissions },
      });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'role.calendar_visibility.update',
        subjectType: 'role',
        subjectId: role.id,
        data: {
          name: role.name,
          before: wasEnabled,
          after: enabled,
        },
      }, tx);

      return {
        ok: true,
        message: enabled
          ? 'Tous les calendriers d’équipe sont maintenant visibles.'
          : retainsTeamScope
            ? 'La visibilité est revenue au périmètre d’équipe.'
            : 'L’accès aux calendriers d’équipe est désactivé pour ce profil.',
      } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) {
      revalidatePath('/admin/roles');
      revalidatePath('/calendrier');
      revalidatePath('/profil');
    }
    return result;
  } catch (e) {
    return fail(e);
  }
}

export async function deleteRoleAction(roleId: string): Promise<AdminResult> {
  if (invalid(actionId, roleId)) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  try {
    const result = await db.$transaction(async (tx) => {
      const role = await tx.aclRole.findFirst({
        where: { id: roleId, organizationId: admin.organizationId },
        include: { _count: { select: { assignments: true } } },
      });
      if (!role) {
        return { ok: false, error: 'Rôle introuvable.' } as const;
      }
      if (role.isSystem) {
        return {
          ok: false,
          error: 'Ce rôle système ne peut pas être supprimé.',
        } as const;
      }
      if (role._count.assignments > 0) {
        return {
          ok: false,
          error: 'Retirez ce rôle de tous les utilisateurs avant de le supprimer.',
        } as const;
      }

      await tx.aclRole.delete({ where: { id: role.id } });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'role.delete',
        subjectType: 'role',
        subjectId: role.id,
        data: {
          name: role.name,
          kind: role.kind,
          level: role.level,
        },
      }, tx);
      return { ok: true, message: 'Rôle supprimé.' } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) revalidatePath('/admin/roles');
    return result;
  } catch (e) {
    return fail(e);
  }
}

export async function assignRoleAction(
  userId: string,
  roleId: string,
): Promise<AdminResult> {
  if (invalid(z.object({ userId: actionId, roleId: actionId }), { userId, roleId })) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  try {
    const result = await db.$transaction(async (tx) => {
      const [user, role, existingAssignment] = await Promise.all([
        tx.user.findFirst({
          where: {
            id: userId,
            organizationId: admin.organizationId,
            status: 'ACTIVE',
          },
          select: {
            id: true,
            isSuperAdmin: true,
            _count: {
              select: {
                managedTeams: true,
                reports: true,
                teamRuleEditorAssignments: {
                  where: {
                    team: { organizationId: admin.organizationId },
                  },
                },
              },
            },
          },
        }),
        tx.aclRole.findFirst({
          where: { id: roleId, organizationId: admin.organizationId },
          select: {
            id: true,
            organizationId: true,
            permissions: true,
            kind: true,
            level: true,
          },
        }),
        tx.userAclRole.findFirst({
          where: {
            userId,
            roleId,
            user: { organizationId: admin.organizationId },
            role: { organizationId: admin.organizationId },
          },
          select: { id: true },
        }),
      ]);

      if (!user || !role) {
        return {
          ok: false,
          error: 'Utilisateur actif ou rôle introuvable dans votre organisation.',
        } as const;
      }
      if (existingAssignment) {
        return { ok: true, message: 'Rôle déjà assigné.' } as const;
      }
      if (!canManageProtectedAccount(admin.isSuperAdmin, user.isSuperAdmin)) {
        return {
          ok: false,
          error: 'Seul un super-administrateur plateforme peut modifier ce compte protégé.',
        } as const;
      }

      const currentAssignments = await tx.userAclRole.findMany({
        where: {
          userId: user.id,
          role: { organizationId: admin.organizationId },
        },
        select: {
          role: {
            select: {
              id: true,
              organizationId: true,
              permissions: true,
              kind: true,
              level: true,
            },
          },
        },
      });
      const projectedRoles = [
        ...currentAssignments.map((assignment) => assignment.role),
        role,
      ];
      if (
        (
          user._count.managedTeams > 0
          || user._count.reports > 0
          || user._count.teamRuleEditorAssignments > 0
        )
        && !resolveAssignedRolePermissions(
          admin.organizationId,
          projectedRoles,
        ).has('request.approve.team')
      ) {
        return {
          ok: false,
          error: 'Cette assignation masquerait le grade Manager d’une personne ayant encore une équipe, une suppléance ou des collaborateurs sous sa responsabilité.',
        } as const;
      }
      if (user.id === admin.id && !admin.isSuperAdmin) {
        if (!keepsRoleManagement(admin.organizationId, projectedRoles)) {
          return {
            ok: false,
            error: 'Cette assignation retirerait votre propre accès à la gestion des rôles.',
          } as const;
        }
      }

      await tx.userAclRole.create({ data: { userId: user.id, roleId: role.id } });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'role.assign',
        subjectType: 'user',
        subjectId: user.id,
        data: { roleId: role.id },
      }, tx);
      return { ok: true, message: 'Rôle assigné.' } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) revalidatePath('/admin/roles');
    return result;
  } catch (e) {
    return fail(e);
  }
}

export async function unassignRoleAction(
  userId: string,
  roleId: string,
): Promise<AdminResult> {
  if (invalid(z.object({ userId: actionId, roleId: actionId }), { userId, roleId })) return INVALID_INPUT;
  const admin = await requirePermission('role.manage');
  try {
    const result = await db.$transaction(async (tx) => {
      const assignment = await tx.userAclRole.findFirst({
        where: {
          userId,
          roleId,
          user: { organizationId: admin.organizationId },
          role: { organizationId: admin.organizationId },
        },
        select: {
          id: true,
          user: {
            select: {
              id: true,
              isSuperAdmin: true,
              _count: {
                select: {
                  managedTeams: true,
                  reports: true,
                  teamRuleEditorAssignments: {
                    where: {
                      team: { organizationId: admin.organizationId },
                    },
                  },
                },
              },
            },
          },
          role: {
            select: {
              id: true,
              isSystem: true,
              sortOrder: true,
              organizationId: true,
              permissions: true,
              kind: true,
              level: true,
            },
          },
        },
      });
      if (!assignment) {
        return {
          ok: false,
          error: 'Assignation introuvable dans votre organisation.',
        } as const;
      }
      if (
        !canManageProtectedAccount(
          admin.isSuperAdmin,
          assignment.user.isSuperAdmin,
        )
      ) {
        return {
          ok: false,
          error: 'Seul un super-administrateur plateforme peut modifier ce compte protégé.',
        } as const;
      }

      const targetAssignments = await tx.userAclRole.findMany({
        where: {
          userId: assignment.user.id,
          role: { organizationId: admin.organizationId },
        },
        select: {
          role: {
            select: {
              id: true,
              organizationId: true,
              permissions: true,
              kind: true,
              level: true,
            },
          },
        },
      });
      const projectedRoles = targetAssignments
        .map((targetAssignment) => targetAssignment.role)
        .filter((role) => role.id !== assignment.role.id);
      if (
        (
          assignment.user._count.managedTeams > 0
          || assignment.user._count.reports > 0
          || assignment.user._count.teamRuleEditorAssignments > 0
        )
        && !resolveAssignedRolePermissions(
          admin.organizationId,
          projectedRoles,
        ).has('request.approve.team')
      ) {
        return {
          ok: false,
          error: 'Réattribuez d’abord les responsabilités d’équipe, de suppléance et hiérarchiques, ou assignez un autre grade Manager effectif.',
        } as const;
      }
      if (assignment.user.id === admin.id && !admin.isSuperAdmin) {
        if (!keepsRoleManagement(admin.organizationId, projectedRoles)) {
          return {
            ok: false,
            error: 'Vous ne pouvez pas retirer votre dernier accès effectif à la gestion des rôles.',
          } as const;
        }
      }

      await tx.userAclRole.delete({ where: { id: assignment.id } });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'role.unassign',
        subjectType: 'user',
        subjectId: userId,
        data: { roleId },
      }, tx);
      return { ok: true, message: 'Rôle retiré.' } as const;
    }, { isolationLevel: 'Serializable' });

    if (result.ok) revalidatePath('/admin/roles');
    return result;
  } catch (e) {
    return fail(e);
  }
}
