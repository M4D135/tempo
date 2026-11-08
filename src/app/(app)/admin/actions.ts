'use server';

import { periodBoundsForYear } from '@/server/domain/period';
import { organizationLeavePeriod } from '@/server/services/leave-period';

// Actions d'administration. Chaque action revérifie le rôle côté serveur.

import { revalidatePath } from 'next/cache';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { actionDate, actionId } from '@/server/action-input';
import {
  bulkAllocationScopeKey,
  bulkAllocationSourceKey,
  bulkAllocationSourceKeyMatchesPrefix,
  bulkAllocationSourceKeyPrefix,
  canonicalBulkAllocationPayload,
  clampEffectiveDate,
  type BulkAllocationPayload,
} from '@/server/domain/bulk-allocation';
import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import { saveSkillDefinition } from '@/server/services/skills-validity';
import { loadFamilyLeaveCatalog } from '@/server/services/family-leave-catalog';
import { hashPassword, invalidateRevocationCache } from '@/server/auth';
import {
  LOCAL_ONLY_MUTATION_MESSAGE,
  changeAccountEmail,
  compensateOrphanSubject,
  detachAccountIdentity,
  provisionIdentityForNewAccount,
  setAccountPassword,
  setAccountStatus,
} from '@/server/services/identity-admin';
import {
  getFreshEffectivePermissions,
  resolveAssignedRolePermissions,
  requireAllPermissions,
  requirePermission,
} from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { adjustBalance, ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { DomainError } from '@/server/services/errors';
import { offboardUser, type OffboardingResult } from '@/server/services/offboarding';
import {
  closeYear, previewCloseout, type CloseYearResult, type CloseoutPreview,
} from '@/server/services/closeout';
import { isValidISODate, todayISO } from '@/lib/dates';
import { birthDateValidationError } from '@/server/domain/birthdays';
import { carryoverLimitError } from '@/server/domain/carryover-limit';
import { randomDefaultAvatar } from '@/server/default-avatar';
import { randomDefaultTeamAvatar } from '@/server/default-team-avatar';
import {
  isFrenchHolidayZone,
  validateHolidayYearRange,
} from '@/server/domain/french-holidays';
import { syncFrenchHolidayCalendar } from '@/server/services/holiday-catalog';
import {
  addSchoolHolidayPeriod,
  generateOfficialSchoolHolidays,
  removeSchoolHolidayPeriod,
  setSchoolHolidaysZone,
} from '@/server/services/school-holidays';
import { isSchoolHolidayZone } from '@/server/domain/school-holidays';
import { userBelongsToTeamWhere } from '@/server/services/team-scope';
import { canManageProtectedAccount } from '@/server/domain/account-protection';
import {
  primaryRoleFor,
  replaceSystemRoleAssignments,
  roleForSystemSortOrder,
  SystemRoleConfigurationError,
} from '@/server/acl/system-roles';
import { buildTeamRuleEditorAssignments } from '@/server/domain/team-rule-editors';
import { personDisplayName } from '@/server/domain/person-name';
import { removeStoredAvatarImage } from '@/server/services/stored-avatar';

export type AdminResult =
  | { ok: true; message?: string; secret?: string }
  | { ok: false; error: string };

/** Constat S6 : arguments nus validés en tête ; refus lisible, sans exception. */
const INVALID_INPUT = { ok: false as const, error: 'La demande envoyée est invalide. Rechargez la page puis recommencez.' };
const invalid = (schema: z.ZodType, value: unknown) => !schema.safeParse(value).success;

function fail(e: unknown): AdminResult {
  if (e instanceof DomainError) return { ok: false, error: e.message };
  if (e instanceof SystemRoleConfigurationError) {
    return { ok: false, error: e.message };
  }
  if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2002') {
    return { ok: false, error: 'Un enregistrement identique existe déjà (doublon).' };
  }
  throw e;
}

function tempPassword(): string {
  return randomBytes(9).toString('base64url');
}

function protectedAccountError(
  actor: { isSuperAdmin: boolean },
  target: { isSuperAdmin: boolean },
): { ok: false; error: string } | null {
  if (!canManageProtectedAccount(actor.isSuperAdmin, target.isSuperAdmin)) {
    return {
      ok: false,
      error: 'Seul un super-administrateur plateforme peut modifier ce compte protégé.',
    };
  }
  return null;
}

// ── Utilisateurs ────────────────────────────────────────────────────────────

const userSchema = z.object({
  email: z.string().trim().toLowerCase().email('Email invalide.'),
  firstName: z.string().trim().min(1, 'Prénom requis.').max(80),
  lastName: z.string().trim().max(80),
  birthDate: z.string().trim().optional(),
  birthdayVisible: z.boolean().optional(),
  autoApprove: z.boolean().optional(),
  temporaryContract: z.boolean().optional(),
  systemRoles: z.array(z.enum(['EMPLOYEE', 'MANAGER', 'ADMIN', 'AUDITOR'])),
  primaryTeamId: z.string().optional(),
  managerId: z.string().optional(),
  workScheduleId: z.string().optional(),
  siteId: z.string().optional(),
}).superRefine((value, ctx) => {
  const error = birthDateValidationError(value.birthDate ?? '', todayISO());
  if (error) {
    ctx.addIssue({ code: 'custom', path: ['birthDate'], message: error });
  }
});

async function userReferenceError(
  organizationId: string,
  input: Pick<
    z.infer<typeof userSchema>,
    'primaryTeamId' | 'managerId' | 'workScheduleId' | 'siteId'
  >,
): Promise<string | null> {
  const [team, manager, schedule, site] = await Promise.all([
    input.primaryTeamId
      ? db.team.findFirst({
          where: { id: input.primaryTeamId, organizationId },
          select: { id: true },
        })
      : null,
    input.managerId
      ? db.user.findFirst({
          where: { id: input.managerId, organizationId, status: 'ACTIVE' },
          select: {
            id: true,
            organizationId: true,
            role: true,
            organization: {
              select: { _count: { select: { aclRoles: true } } },
            },
            roleAssignments: {
              where: {
                role: {
                  organizationId,
                },
              },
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
          },
        })
      : null,
    input.workScheduleId
      ? db.workSchedule.findFirst({
          where: { id: input.workScheduleId, organizationId, active: true },
          select: { id: true },
        })
      : null,
    input.siteId
      ? db.site.findFirst({
          where: { id: input.siteId, organizationId, active: true },
          select: { id: true },
        })
      : null,
  ]);
  if (input.primaryTeamId && !team) return 'Équipe introuvable dans votre organisation.';
  if (input.managerId) {
    const canManage = manager
      && (
        manager.organization._count.aclRoles === 0
          ? manager.role === 'MANAGER'
          : resolveAssignedRolePermissions(
              manager.organizationId,
              manager.roleAssignments.map((assignment) => assignment.role),
            ).has('request.approve.team')
      );
    if (!canManage) {
      return 'Le grade effectif du responsable hiérarchique doit autoriser le management d’équipe.';
    }
  }
  if (input.workScheduleId && !schedule) return 'Rythme de travail introuvable dans votre organisation.';
  if (input.siteId && !site) return 'Site introuvable dans votre organisation.';
  return null;
}

export async function createUserAction(input: z.input<typeof userSchema>): Promise<AdminResult> {
  const admin = await requireAllPermissions(['user.manage', 'role.manage']);
  const parsed = userSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  if (d.systemRoles.length === 0) {
    return { ok: false, error: 'Sélectionnez au moins un profil pour créer le compte.' };
  }
  const primaryRole = primaryRoleFor(d.systemRoles);
  const displayName = personDisplayName(d.firstName, d.lastName);
  try {
    const referenceError = await userReferenceError(admin.organizationId, d);
    if (referenceError) return { ok: false, error: referenceError };
    const password = tempPassword();
    const avatar = randomDefaultAvatar();
    const passwordHash = await hashPassword(password);
    // Identité commune créée AVANT la ligne locale : une adresse déjà prise est
    // refusée (aucun sujet réutilisé) et l'échec de la transaction locale compense
    // le sujet tout juste créé (aucun orphelin silencieux).
    const identity = await provisionIdentityForNewAccount({ email: d.email, password });
    try {
      await db.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            organizationId: admin.organizationId,
            email: d.email,
            firstName: d.firstName,
            lastName: d.lastName,
            displayName,
            birthDate: d.birthDate || null,
            birthdayVisible: !!d.birthDate && d.birthdayVisible === true,
            autoApprove: d.autoApprove === true,
            temporaryContract: d.temporaryContract === true,
            role: primaryRole,
            passwordHash,
            mustChangePassword: true,
            ...avatar,
            primaryTeamId: d.primaryTeamId || null,
            managerId: d.managerId || null,
            workScheduleId: d.workScheduleId || null,
            siteId: d.siteId || null,
            identitySubjectId: identity.subjectId,
            identitySource: identity.subjectId ? 'shared' : 'local',
          },
        });
        await replaceSystemRoleAssignments(tx, {
          organizationId: admin.organizationId,
          userId: created.id,
          roles: d.systemRoles,
        });
        await audit({
          organizationId: admin.organizationId, actorId: admin.id,
          action: 'user.create', subjectType: 'user', subjectId: created.id,
          data: { email: d.email, role: primaryRole, systemRoles: d.systemRoles, autoApprove: d.autoApprove === true, temporaryContract: d.temporaryContract === true },
        }, tx);
        return created;
      });
    } catch (e) {
      await compensateOrphanSubject(identity.subjectId, {
        organizationId: admin.organizationId, actorId: admin.id,
      });
      throw e;
    }
    revalidatePath('/admin/utilisateurs');
    return {
      ok: true,
      message: `Compte créé pour ${displayName}.`,
      secret: password,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function updateUserAction(userId: string, input: z.input<typeof userSchema>): Promise<AdminResult> {
  if (invalid(actionId, userId)) return INVALID_INPUT;
  const admin = await requireAllPermissions(['user.manage', 'role.manage']);
  const parsed = userSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  if (d.managerId === userId) {
    return { ok: false, error: 'Une personne ne peut pas être son propre responsable hiérarchique.' };
  }
  try {
    const [target, referenceError, systemRoleDefinitions] = await Promise.all([
      db.user.findFirst({
        where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
        select: {
          id: true,
          role: true,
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
          organization: {
            select: { _count: { select: { aclRoles: true } } },
          },
          roleAssignments: {
            where: {
              role: {
                organizationId: admin.organizationId,
              },
            },
            select: {
              role: {
                select: {
                  organizationId: true,
                  permissions: true,
                  kind: true,
                  level: true,
                  isSystem: true,
                  sortOrder: true,
                },
              },
            },
          },
        },
      }),
      userReferenceError(admin.organizationId, d),
      db.aclRole.findMany({
        where: {
          organizationId: admin.organizationId,
          isSystem: true,
        },
        select: {
          organizationId: true,
          permissions: true,
          kind: true,
          level: true,
          isSystem: true,
          sortOrder: true,
        },
      }),
    ]);
    if (!target) return { ok: false, error: 'Utilisateur introuvable dans votre organisation.' };
    const protectedError = protectedAccountError(admin, target);
    if (protectedError) return protectedError;
    if (referenceError) return { ok: false, error: referenceError };
    const projectedRoles = [
      ...target.roleAssignments
        .map((assignment) => assignment.role)
        .filter((role) => !role.isSystem),
      ...systemRoleDefinitions.filter((role) => {
        const systemRole = roleForSystemSortOrder(role.sortOrder);
        return systemRole !== null && d.systemRoles.includes(systemRole);
      }),
    ];
    const keepsManagerCapability = systemRoleDefinitions.length === 0
      ? d.systemRoles.includes('MANAGER')
      : resolveAssignedRolePermissions(
          admin.organizationId,
          projectedRoles,
        ).has('request.approve.team');
    if (
      !keepsManagerCapability
      && (
        target._count.managedTeams > 0
        || target._count.reports > 0
        || target._count.teamRuleEditorAssignments > 0
      )
    ) {
      return {
        ok: false,
        error: 'Réattribuez d’abord les responsabilités d’équipe, de suppléance et hiérarchiques avant de retirer le profil Manager.',
      };
    }
    const targetWasOrganizationAdmin =
      target.roleAssignments.some(
        (assignment) =>
          assignment.role.isSystem
          && roleForSystemSortOrder(assignment.role.sortOrder) === 'ADMIN',
      )
      || (
        target.organization._count.aclRoles === 0
        && target.roleAssignments.length === 0
        && target.role === 'ADMIN'
      );
    if (
      userId === admin.id
      && targetWasOrganizationAdmin
      && !d.systemRoles.includes('ADMIN')
    ) {
      return {
        ok: false,
        error: 'Vous ne pouvez pas retirer votre propre accès Administration.',
      };
    }
    const primaryRole = d.systemRoles.length > 0
      ? primaryRoleFor(d.systemRoles)
      : target.role;
    const displayName = personDisplayName(d.firstName, d.lastName);
    await db.$transaction(async (tx) => {
      // L'adresse partagée est d'abord changée auprès de l'autorité, dans la même
      // transaction : sans cela, la personne perdait l'accès à son compte après un
      // changement d'email, et l'ancienne adresse libérée pouvait être réattribuée.
      await changeAccountEmail({ userId: target.id, organizationId: admin.organizationId, email: d.email, tx });
      await tx.user.update({
        where: { id: target.id },
        data: {
          email: d.email,
          firstName: d.firstName,
          lastName: d.lastName,
          displayName,
          birthDate: d.birthDate || null,
          birthdayVisible: !!d.birthDate && d.birthdayVisible === true,
          autoApprove: d.autoApprove === true,
          role: primaryRole,
          primaryTeamId: d.primaryTeamId || null,
          managerId: d.managerId || null,
          workScheduleId: d.workScheduleId || null,
          siteId: d.siteId || null,
        },
      });
      // Contrat temporaire : bascule conditionnelle, pour ne tracer qu'un vrai
      // changement avec sa valeur précédente. Le filtre sur l'ancienne valeur
      // rend la lecture et l'écriture atomiques, même si deux administrateurs
      // enregistrent la fiche en même temps. Champ omis : valeur conservée.
      const nextTemporaryContract = d.temporaryContract;
      let temporaryContractChange: { from: boolean; to: boolean } | null = null;
      if (nextTemporaryContract !== undefined) {
        const switched = await tx.user.updateMany({
          where: {
            id: target.id,
            organizationId: admin.organizationId,
            temporaryContract: !nextTemporaryContract,
          },
          data: { temporaryContract: nextTemporaryContract },
        });
        if (switched.count === 1) {
          temporaryContractChange = { from: !nextTemporaryContract, to: nextTemporaryContract };
        }
      }
      await replaceSystemRoleAssignments(tx, {
        organizationId: admin.organizationId,
        userId: target.id,
        roles: d.systemRoles,
      });
      // L'équipe principale et un rattachement secondaire à cette même équipe
      // sont mutuellement exclusifs.
      if (d.primaryTeamId) {
        await tx.teamMembership.deleteMany({
          where: {
            userId: target.id,
            teamId: d.primaryTeamId,
          },
        });
      }
      await audit({
        organizationId: admin.organizationId, actorId: admin.id,
        action: 'user.update', subjectType: 'user', subjectId: userId,
        data: { role: primaryRole, systemRoles: d.systemRoles, autoApprove: d.autoApprove === true, ...(temporaryContractChange ? { temporaryContract: temporaryContractChange } : {}) },
      }, tx);
    });
    revalidatePath('/admin/utilisateurs');
    return { ok: true, message: 'Utilisateur mis à jour.' };
  } catch (e) {
    return fail(e);
  }
}

export async function setUserStatusAction(userId: string, active: boolean): Promise<AdminResult> {
  if (invalid(z.object({ userId: actionId, active: z.boolean() }), { userId, active })) return INVALID_INPUT;
  const admin = await requireAllPermissions(['user.manage', 'role.manage']);
  if (userId === admin.id) return { ok: false, error: 'Vous ne pouvez pas désactiver votre propre compte.' };
  try {
    const target = await db.user.findFirst({
      where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
      select: { id: true, isSuperAdmin: true },
    });
    if (!target) return { ok: false, error: 'Utilisateur introuvable dans votre organisation.' };
    const protectedError = protectedAccountError(admin, target);
    if (protectedError) return protectedError;
    let localOnly = false;
    await db.$transaction(async (tx) => {
      // Sur l'hôte, le sujet partagé bascule avec la ligne locale. Dans un
      // environnement client (DEV), l'opération reste strictement locale : elle ne
      // peut ni bloquer la connexion d'une personne en PROD, ni la réactiver.
      const status = await setAccountStatus({
        userId: target.id,
        organizationId: admin.organizationId,
        active,
        tx,
      });
      localOnly = status.localOnly;
      if (!active) {
        await tx.session.deleteMany({ where: { userId: target.id } });
        // Un compte désactivé ne reçoit plus de validations par délégation.
        await tx.delegation.updateMany({
          where: {
            delegateId: target.id,
            delegate: { organizationId: admin.organizationId },
            active: true,
          },
          data: { active: false },
        });
      }
      await audit({
        organizationId: admin.organizationId, actorId: admin.id,
        action: active ? 'user.reactivate' : 'user.deactivate',
        subjectType: 'user', subjectId: userId,
        data: localOnly ? { scope: 'local' } : undefined,
      }, tx);
    });
    invalidateRevocationCache();
    revalidatePath('/admin/utilisateurs');
    const scope = localOnly ? ` ${LOCAL_ONLY_MUTATION_MESSAGE}` : '';
    return {
      ok: true,
      message: `${active ? 'Compte réactivé.' : 'Compte désactivé — sessions coupées, historique conservé.'}${scope}`,
    };
  } catch (e) {
    return fail(e);
  }
}

const adminPasswordSchema = z.string()
  .min(10, 'Le mot de passe doit contenir au moins 10 caractères.')
  .max(128, 'Le mot de passe est trop long.');

export async function setPasswordAction(userId: string, password: string): Promise<AdminResult> {
  if (invalid(actionId, userId)) return INVALID_INPUT;
  const admin = await requireAllPermissions(['user.manage', 'role.manage']);
  const parsed = adminPasswordSchema.safeParse(password);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Mot de passe invalide.' };
  try {
    const target = await db.user.findFirst({
      where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
      select: { id: true, email: true, isSuperAdmin: true },
    });
    if (!target) return { ok: false, error: 'Utilisateur introuvable dans votre organisation.' };
    const protectedError = protectedAccountError(admin, target);
    if (protectedError) return protectedError;
    await db.$transaction(async (tx) => {
      // Un mot de passe partagé n'est jamais posé depuis un environnement client :
      // setAccountPassword le refuse (403) avant toute écriture locale.
      await setAccountPassword({
        userId: target.id,
        organizationId: admin.organizationId,
        password: parsed.data,
        mustChangePassword: target.id !== admin.id,
        tx,
      });
      await tx.session.deleteMany({ where: { userId } });
      await audit({
        organizationId: admin.organizationId, actorId: admin.id,
        action: 'user.set_password', subjectType: 'user', subjectId: userId,
        data: { targetEmail: target.email, sessionsRevoked: true },
      }, tx);
    });
    invalidateRevocationCache();
    return { ok: true, message: 'Mot de passe défini. Les anciennes sessions ont été déconnectées.' };
  } catch (e) {
    return fail(e);
  }
}

const deleteUserSchema = z.object({
  userId: z.string().min(1, 'Utilisateur manquant.'),
  confirmation: z.string().trim().min(1, 'Recopiez le nom de la personne pour confirmer.'),
});

/**
 * Efface irréversiblement l'identité et les accès d'un compte déjà désactivé.
 * La ligne User est conservée sous un libellé neutre afin de ne pas casser les
 * historiques légaux de congés, de validations et de mouvements de soldes.
 */
export async function deleteUserAction(input: z.infer<typeof deleteUserSchema>): Promise<AdminResult> {
  const admin = await requireAllPermissions(['user.manage', 'role.manage']);
  const parsed = deleteUserSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Confirmation invalide.' };
  }
  const { userId, confirmation } = parsed.data;
  if (userId === admin.id) {
    return { ok: false, error: 'Vous ne pouvez pas supprimer votre propre compte.' };
  }

  try {
    const target = await db.user.findFirst({
      where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
      select: {
        id: true,
        email: true,
        status: true,
        firstName: true,
        lastName: true,
        displayName: true,
        avatarImage: true,
        isSuperAdmin: true,
        offboardingProcessedAt: true,
        _count: {
          select: {
            managedTeams: true,
            reports: true,
            teamRuleEditorAssignments: {
              where: { team: { organizationId: admin.organizationId } },
            },
          },
        },
      },
    });
    if (!target) {
      return { ok: false, error: 'Utilisateur introuvable dans votre organisation.' };
    }
    const protectedError = protectedAccountError(admin, target);
    if (protectedError) return protectedError;
    if (target.status !== 'DISABLED') {
      return {
        ok: false,
        error: 'Désactivez d’abord ce compte afin de réattribuer ses responsabilités en toute sécurité.',
      };
    }
    if (
      target._count.managedTeams > 0
      || target._count.reports > 0
      || target._count.teamRuleEditorAssignments > 0
    ) {
      return {
        ok: false,
        error: 'Réattribuez d’abord ses équipes, ses collaborateurs directs et ses responsabilités de continuité.',
      };
    }
    const expectedName = target.displayName
      ?? personDisplayName(target.firstName, target.lastName);
    if (confirmation !== expectedName) {
      return { ok: false, error: `Recopiez exactement « ${expectedName} » pour confirmer.` };
    }

    // Répare aussi les anciens comptes désactivés avant l'arrivée du parcours
    // d'offboarding, sans envoyer de nouveau message nominatif au manager.
    if (!target.offboardingProcessedAt) {
      await offboardUser(target.id, admin.id, admin.organizationId, {
        reason: 'Suppression définitive du compte',
        suppressNotification: true,
      });
    }

    const deletedAt = new Date();
    let identityLocalOnly = false;
    await db.$transaction(async (tx) => {
      // Identité : sur l'hôte le sujet est supprimé dans la même transaction que
      // l'anonymisation locale (jamais l'un sans l'autre). En DEV, la ligne est
      // seulement détachée — l'identité réelle de PROD reste intacte.
      const detached = await detachAccountIdentity({
        userId: target.id,
        organizationId: admin.organizationId,
        tx,
      });
      identityLocalOnly = detached.localOnly;
      // Relations facultatives et données de confort sans valeur historique.
      await tx.leaveRequest.updateMany({
        where: { backupUserId: target.id, organizationId: admin.organizationId },
        data: { backupUserId: null },
      });
      await tx.userPermissionOverride.updateMany({
        where: { createdById: target.id },
        data: { createdById: null },
      });

      await tx.session.deleteMany({ where: { userId: target.id } });
      await tx.notification.deleteMany({ where: { userId: target.id } });
      await tx.calendarSubscription.deleteMany({ where: { userId: target.id } });
      await tx.teamMembership.deleteMany({ where: { userId: target.id } });
      await tx.teamRuleEditor.deleteMany({ where: { userId: target.id } });
      await tx.userSkill.deleteMany({ where: { userId: target.id } });
      await tx.userAclRole.deleteMany({ where: { userId: target.id } });
      await tx.userPermissionOverride.deleteMany({ where: { userId: target.id } });
      await tx.delegation.deleteMany({
        where: { OR: [{ delegatorId: target.id }, { delegateId: target.id }] },
      });
      await tx.teamResponsibilityRequest.deleteMany({
        where: {
          organizationId: admin.organizationId,
          OR: [{ fromManagerId: target.id }, { toManagerId: target.id }],
        },
      });
      await tx.message.deleteMany({
        where: {
          organizationId: admin.organizationId,
          OR: [{ senderId: target.id }, { recipientId: target.id }],
        },
      });

      // Constat R5 : plus rien ne doit permettre de retrouver la personne.
      // Sa demande de compte (nom, courriel, message) disparaît…
      await tx.accountRequest.deleteMany({
        where: { organizationId: admin.organizationId, email: { equals: target.email, mode: 'insensitive' } },
      });
      // … son courriel est retiré des données d'audit, y compris des échecs de
      // connexion sans organisation (le courriel est unique sur la plateforme)…
      const emailPattern = target.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await tx.$executeRaw`
        UPDATE "AuditEvent"
        SET data = regexp_replace(data::text, ${emailPattern}, '[adresse effacée]', 'gi')::jsonb
        WHERE ("organizationId" = ${admin.organizationId} OR "organizationId" IS NULL)
          AND data::text ~* ${emailPattern}`;
      // … et les textes libres qui la concernent sont vidés ; dates, durées et
      // décisions restent pour l'historique légal.
      await tx.leaveRequest.updateMany({
        where: { organizationId: admin.organizationId, userId: target.id },
        data: { privateReason: null, publicComment: null },
      });
      await tx.approvalStep.updateMany({
        where: { leaveRequest: { organizationId: admin.organizationId, userId: target.id } },
        data: { comment: null },
      });
      await tx.$executeRaw`
        UPDATE "LeaveRequestEvent" e
        SET data = e.data - 'comment' - 'reason' - 'note' - 'message'
        FROM "LeaveRequest" r
        WHERE r.id = e."requestId" AND r."organizationId" = ${admin.organizationId} AND r."userId" = ${target.id}
          AND e.data ?| array['comment', 'reason', 'note', 'message']`;
      await tx.leaveHandover.updateMany({
        where: {
          organizationId: admin.organizationId,
          OR: [{ backupUserId: target.id }, { request: { userId: target.id } }],
        },
        data: { handoverNote: null },
      });
      await tx.attendanceCorrection.updateMany({
        where: { organizationId: admin.organizationId, OR: [{ userId: target.id }, { requestedById: target.id }] },
        data: { reason: '', reviewComment: null },
      });
      await tx.shiftSwapRequest.updateMany({
        where: { organizationId: admin.organizationId, OR: [{ requesterId: target.id }, { recipientId: target.id }] },
        data: { message: null },
      });
      await tx.balanceAdjustmentRequest.updateMany({
        where: { organizationId: admin.organizationId, requesterId: target.id },
        data: { reason: '', decisionComment: null },
      });

      const anonymized = await tx.user.updateMany({
        where: {
          id: target.id,
          organizationId: admin.organizationId,
          deletedAt: null,
        },
        data: {
          email: `deleted-${target.id}@tempo.invalid`,
          firstName: 'Utilisateur',
          lastName: 'supprimé',
          displayName: 'Utilisateur supprimé',
          role: 'EMPLOYEE',
          status: 'DISABLED',
          passwordHash: null,
          mustChangePassword: false,
          locale: 'fr-FR',
          timezone: 'Europe/Paris',
          birthDate: null,
          birthdayVisible: false,
          avatarEmoji: null,
          avatarColor: null,
          avatarImage: null,
          avatarZoom: 1,
          avatarOffsetX: 0,
          avatarOffsetY: 0,
          notifyDecisions: false,
          notifyApprovals: false,
          notifyReminders: false,
          calendarView: 'planning',
          autoApprove: false,
          temporaryContract: false,
          calendarTeamId: null,
          managerId: null,
          primaryTeamId: null,
          siteId: null,
          workScheduleId: null,
          deactivatedAt: deletedAt,
          offboardingProcessedAt: deletedAt,
          deletedAt,
        },
      });
      if (anonymized.count !== 1) {
        throw new DomainError('user_already_deleted', 'Ce compte a déjà été supprimé.', 409);
      }
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'user.delete',
        subjectType: 'user',
        subjectId: target.id,
        data: {
          identityErased: true,
          accessRevoked: true,
          businessHistoryPreserved: true,
          freeTextErased: true,
        },
      }, tx);
    });

    await removeStoredAvatarImage(target.avatarImage);
    invalidateRevocationCache();
    revalidatePath('/admin/utilisateurs');
    revalidatePath('/', 'layout');
    return {
      ok: true,
      message: `${expectedName} a été supprimé. Son identité et ses accès ont été effacés ; l’historique métier reste anonymisé.${identityLocalOnly ? ` ${LOCAL_ONLY_MUTATION_MESSAGE}` : ''}`,
    };
  } catch (e) {
    return fail(e);
  }
}

// ── Demandes de compte ──────────────────────────────────────────────────────

export async function decideAccountRequestAction(
  requestId: string,
  approve: boolean,
  options?: { teamId?: string; note?: string },
): Promise<AdminResult> {
  if (invalid(z.object({ requestId: actionId, approve: z.boolean(), options: z.object({ teamId: actionId.optional(), note: z.string().max(2000).optional() }).optional() }), { requestId, approve, options })) return INVALID_INPUT;
  const admin = await requirePermission('account.manage');
  try {
    const request = await db.accountRequest.findFirst({
      where: { id: requestId, organizationId: admin.organizationId },
    });
    if (!request || request.status !== 'PENDING') {
      return { ok: false, error: 'Cette demande a déjà été traitée.' };
    }
    if (!approve) {
      await db.accountRequest.update({
        where: { id: request.id },
        data: { status: 'REJECTED', decidedById: admin.id, decidedAt: new Date(), decisionNote: options?.note ?? null },
      });
      await audit({
        organizationId: admin.organizationId, actorId: admin.id,
        action: 'account_request.reject', subjectType: 'account_request', subjectId: requestId,
      });
      revalidatePath('/admin/comptes');
      return { ok: true, message: 'Demande refusée.' };
    }
    const existing = await db.user.findUnique({ where: { email: request.email } });
    if (existing) return { ok: false, error: 'Un compte existe déjà avec cet email.' };
    const team = options?.teamId
      ? await db.team.findFirst({
          where: { id: options.teamId, organizationId: admin.organizationId },
          select: {
            id: true,
            managerId: true,
            manager: { select: { organizationId: true, status: true } },
          },
        })
      : null;
    if (options?.teamId && !team) {
      return { ok: false, error: 'Équipe introuvable dans votre organisation.' };
    }
    const password = tempPassword();
    const avatar = randomDefaultAvatar();
    const passwordHash = await hashPassword(password);
    // La demande de compte passe par le MÊME service que la création manuelle et
    // l'import : en mode partagé, l'identité est créée par l'hôte (ou refusée),
    // jamais par une empreinte locale qui ne pourrait jamais se connecter.
    const identity = await provisionIdentityForNewAccount({ email: request.email, password });
    try {
      await db.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          organizationId: admin.organizationId,
          email: request.email,
          firstName: request.firstName,
          lastName: request.lastName,
          displayName: `${request.firstName} ${request.lastName}`,
          role: 'EMPLOYEE',
          passwordHash,
          mustChangePassword: true,
          ...avatar,
          primaryTeamId: team?.id ?? null,
          managerId:
            team?.manager?.organizationId === admin.organizationId
            && team.manager.status === 'ACTIVE'
              ? team.managerId
              : null,
          identitySubjectId: identity.subjectId,
          identitySource: identity.subjectId ? 'shared' : 'local',
        },
      });
      await replaceSystemRoleAssignments(tx, {
        organizationId: admin.organizationId,
        userId: created.id,
        roles: ['EMPLOYEE'],
      });
      await tx.accountRequest.update({
        where: { id: request.id },
        data: {
          status: 'APPROVED',
          decidedById: admin.id,
          decidedAt: new Date(),
          decisionNote: options?.note ?? null,
        },
      });
      await audit({
        organizationId: admin.organizationId, actorId: admin.id,
        action: 'account_request.approve', subjectType: 'user', subjectId: created.id,
        data: { email: request.email, systemRoles: ['EMPLOYEE'] },
      }, tx);
        return created;
      });
    } catch (e) {
      await compensateOrphanSubject(identity.subjectId, {
        organizationId: admin.organizationId, actorId: admin.id,
      });
      throw e;
    }
    // Pas de revalidatePath ici : le mot de passe provisoire doit rester affiché
    // jusqu'à ce que l'administrateur clique OK (le client rafraîchit alors).
    return {
      ok: true,
      message: `Compte créé pour ${request.firstName} ${request.lastName} (${request.email}).`,
      secret: password,
    };
  } catch (e) {
    return fail(e);
  }
}

// ── Soldes ──────────────────────────────────────────────────────────────────

const adjustSchema = z.object({
  userId: z.string().min(1),
  leaveTypeId: z.string().min(1),
  year: z.coerce.number().int().min(2000).max(2100),
  effectiveDate: z.string().refine(isValidISODate, "Date d'effet invalide."),
  quantity: z.coerce.number().refine((q) => q !== 0 && Math.round(q * 2) === q * 2, 'Quantité invalide (granularité 0,5).'),
  reason: z.string().trim().min(3, 'Une justification est obligatoire.').max(500),
  clientRequestId: z.string().regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'Identifiant de soumission invalide.',
  ),
  allowProtectedPeriod: z.boolean().optional().default(false),
});

export async function adjustBalanceAction(input: z.input<typeof adjustSchema>): Promise<AdminResult> {
  const admin = await requirePermission('balance.adjust');
  const parsed = adjustSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    await adjustBalance({
      organizationId: admin.organizationId,
      actorId: admin.id,
      userId: d.userId,
      leaveTypeId: d.leaveTypeId,
      year: d.year,
      quantity: d.quantity,
      effectiveDate: d.effectiveDate,
      reason: d.reason,
      clientRequestId: d.clientRequestId,
      allowProtectedPeriod: d.allowProtectedPeriod,
    });
    revalidatePath('/admin/soldes');
    return { ok: true, message: 'Ajustement enregistré au grand livre.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Jours fériés ────────────────────────────────────────────────────────────

export async function generateHolidaysAction(
  calendarId: string,
  startYear: number,
  endYear = startYear,
  requestedZone?: string,
): Promise<AdminResult> {
  // Divers (A §7) : arguments validés par safeParse, jamais d'exception zod.
  if (invalid(z.object({ calendarId: actionId, startYear: z.number().int(), endYear: z.number().int(), requestedZone: z.string().max(40).optional() }), { calendarId, startYear, endYear, requestedZone })) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  const range = { startYear, endYear };
  const rangeError = validateHolidayYearRange(range);
  if (rangeError) return { ok: false, error: rangeError };
  try {
    let zone = requestedZone;
    if (!zone) {
      const calendar = await db.holidayCalendar.findFirst({
        where: { id: calendarId, organizationId: admin.organizationId },
        select: { zone: true },
      });
      if (!calendar) return { ok: false, error: 'Calendrier introuvable dans votre organisation.' };
      zone = calendar.zone;
    }
    if (!isFrenchHolidayZone(zone)) {
      return { ok: false, error: 'Zone française inconnue. Choisissez une zone dans la liste.' };
    }
    const result = await syncFrenchHolidayCalendar({
      organizationId: admin.organizationId,
      actorId: admin.id,
      calendarId,
      range,
      zone,
    });
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    const period = startYear === endYear ? String(startYear) : `${startYear}–${endYear}`;
    return {
      ok: true,
      message: `${result.calendarName} · ${result.zoneLabel} · ${period} : ${result.created} créé(s), ${result.updated} corrigé(s), ${result.unchanged} déjà à jour${result.removed > 0 ? `, ${result.removed} retiré(s)` : ''}.`,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function addHolidayAction(calendarId: string, date: string, name: string): Promise<AdminResult> {
  if (invalid(z.object({ calendarId: actionId, date: z.string().max(10), name: z.string().max(200) }), { calendarId, date, name })) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  if (!isValidISODate(date)) return { ok: false, error: 'Date invalide.' };
  if (!name.trim()) return { ok: false, error: 'Nom requis.' };
  if (name.trim().length > 80) return { ok: false, error: 'Le nom est limité à 80 caractères.' };
  try {
    const calendar = await db.holidayCalendar.findFirst({
      where: { id: calendarId, organizationId: admin.organizationId },
      select: { id: true },
    });
    if (!calendar) return { ok: false, error: 'Calendrier introuvable dans votre organisation.' };
    await db.$transaction(async (tx) => {
      await tx.holiday.create({
        data: {
          holidayCalendarId: calendar.id,
          date,
          name: name.trim(),
          source: 'MANUAL',
        },
      });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'holidays.add',
        subjectType: 'holiday_calendar',
        subjectId: calendar.id,
        data: { date, name: name.trim() },
      }, tx);
    });
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return { ok: true, message: 'Jour ajouté.' };
  } catch (e) {
    return fail(e);
  }
}

export async function removeHolidayAction(holidayId: string): Promise<AdminResult> {
  if (invalid(actionId, holidayId)) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  try {
    const holiday = await db.holiday.findFirst({
      where: {
        id: holidayId,
        holidayCalendar: { organizationId: admin.organizationId },
      },
      select: {
        id: true,
        date: true,
        holidayCalendarId: true,
      },
    });
    if (!holiday) return { ok: false, error: 'Jour férié introuvable dans votre organisation.' };
    await db.$transaction(async (tx) => {
      await tx.holiday.delete({ where: { id: holiday.id } });
      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: 'holidays.remove',
        subjectType: 'holiday_calendar',
        subjectId: holiday.holidayCalendarId,
        data: { date: holiday.date },
      }, tx);
    });
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return { ok: true, message: 'Jour retiré.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Vacances scolaires ──────────────────────────────────────────────────────

export async function setSchoolHolidaysZoneAction(zone: string | null): Promise<AdminResult> {
  if (invalid(z.string().max(40).nullable(), zone)) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  try {
    if (zone !== null && !isSchoolHolidayZone(zone)) {
      return { ok: false, error: 'Zone de vacances scolaires inconnue.' };
    }
    await setSchoolHolidaysZone(admin, zone);
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return { ok: true, message: zone ? `Zone ${zone === 'CORSE' ? 'Corse' : zone} enregistrée.` : 'Vacances scolaires désactivées.' };
  } catch (e) {
    return fail(e);
  }
}

export async function generateSchoolHolidaysAction(schoolYear: number): Promise<AdminResult> {
  if (invalid(z.number().int(), schoolYear)) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  if (!Number.isInteger(schoolYear) || schoolYear < 2000 || schoolYear > 2100) {
    return { ok: false, error: 'Année scolaire invalide.' };
  }
  try {
    const result = await generateOfficialSchoolHolidays(admin, schoolYear);
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return {
      ok: true,
      message: `Année scolaire ${schoolYear}-${schoolYear + 1} · ${result.zone === 'CORSE' ? 'Corse' : `zone ${result.zone}`} : ${result.created} période(s) créée(s), ${result.updated} mise(s) à jour, ${result.unchanged} déjà à jour.`,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function addSchoolHolidayPeriodAction(input: {
  name: string;
  startDate: string;
  endDate: string;
}): Promise<AdminResult> {
  // Divers (A §7) : arguments validés par safeParse, jamais d'exception zod.
  if (invalid(z.object({ name: z.string().max(200), startDate: actionDate, endDate: actionDate }), input)) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  try {
    await addSchoolHolidayPeriod(admin, input);
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return { ok: true, message: 'Période ajoutée.' };
  } catch (e) {
    return fail(e);
  }
}

export async function removeSchoolHolidayPeriodAction(periodId: string): Promise<AdminResult> {
  if (invalid(actionId, periodId)) return INVALID_INPUT;
  const admin = await requirePermission('holiday.manage');
  try {
    await removeSchoolHolidayPeriod(admin, periodId);
    revalidatePath('/admin/feries');
    revalidatePath('/calendrier');
    return { ok: true, message: 'Période retirée.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Équipes ─────────────────────────────────────────────────────────────────

const teamSchema = z.object({
  name: z.string().trim().min(1, 'Nom requis.').max(80),
  description: z.string().trim().max(400).optional(),
  managerId: z.string().optional(),
  continuityOwnerId: z.string().optional(),
  continuityDeputyId: z.string().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur invalide.'),
  minimumAvailable: z.coerce.number().int().min(0).max(500),
  coverageThresholdType: z.enum(['ABSOLUTE', 'PERCENT']),
  minimumAvailablePercent: z.coerce.number().int().min(0).max(100),
  coverageMode: z.enum(['OFF', 'WARN', 'BLOCK']),
  active: z.boolean(),
});

export async function upsertTeamAction(teamId: string | null, input: z.input<typeof teamSchema>): Promise<AdminResult> {
  if (invalid(actionId.nullable(), teamId)) return INVALID_INPUT;
  const admin = await requirePermission('team.manage');
  const parsed = teamSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  const editorSelection = buildTeamRuleEditorAssignments({
    ownerId: d.continuityOwnerId,
    deputyId: d.continuityDeputyId,
  });
  if (!editorSelection.ok) return { ok: false, error: editorSelection.error };

  try {
    await db.$transaction(async (tx) => {
      const [current, manager, activeEditors, usedTeamAvatars] = await Promise.all([
        teamId
          ? tx.team.findFirst({
              where: { id: teamId, organizationId: admin.organizationId },
              select: {
                id: true,
                managerId: true,
                ruleEditors: {
                  orderBy: [{ role: 'asc' }, { userId: 'asc' }],
                  select: { userId: true, role: true },
                },
              },
            })
          : null,
        d.managerId
          ? tx.user.findFirst({
              where: {
                id: d.managerId,
                organizationId: admin.organizationId,
                status: 'ACTIVE',
              },
              select: {
                id: true,
                organizationId: true,
                role: true,
                organization: {
                  select: { _count: { select: { aclRoles: true } } },
                },
                roleAssignments: {
                  where: {
                    role: {
                      organizationId: admin.organizationId,
                    },
                  },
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
              },
            })
          : null,
        editorSelection.assignments.length > 0
          ? tx.user.findMany({
              where: {
                id: { in: editorSelection.assignments.map((editor) => editor.userId) },
                organizationId: admin.organizationId,
                status: 'ACTIVE',
              },
              select: { id: true },
            })
          : [],
        teamId
          ? []
          : tx.team.findMany({
              where: {
                organizationId: admin.organizationId,
                avatarKind: 'EMOJI',
                avatarValue: { not: null },
              },
              select: { avatarValue: true },
            }),
      ]);

      if (teamId && !current) {
        throw new DomainError(
          'team_not_found',
          'Équipe introuvable dans votre organisation.',
          404,
        );
      }
      if (d.managerId) {
        const canManage = manager
          && (
            manager.organization._count.aclRoles === 0
              ? manager.role === 'MANAGER'
              : resolveAssignedRolePermissions(
                  manager.organizationId,
                  manager.roleAssignments.map((assignment) => assignment.role),
                ).has('request.approve.team')
          );
        if (!canManage) {
          throw new DomainError(
            'invalid_team_manager',
            'Le grade effectif du responsable d’équipe doit autoriser le management.',
          );
        }
      }
      if (activeEditors.length !== editorSelection.assignments.length) {
        throw new DomainError(
          'invalid_team_rule_editor',
          'Le référent et le suppléant de continuité doivent être des comptes actifs de votre organisation.',
        );
      }

      const data = {
        name: d.name,
        description: d.description || null,
        managerId: d.managerId || null,
        color: d.color,
        minimumAvailable: d.minimumAvailable,
        coverageThresholdType: d.coverageThresholdType,
        minimumAvailablePercent: d.minimumAvailablePercent,
        coverageMode: d.coverageMode,
        active: d.active,
      };
      const savedTeam = current
        ? await tx.team.update({ where: { id: current.id }, data })
        : await tx.team.create({
            data: {
              ...data,
              ...randomDefaultTeamAvatar(new Set(
                usedTeamAvatars
                  .map((team) => team.avatarValue)
                  .filter((value): value is string => value !== null),
              )),
              organizationId: admin.organizationId,
            },
          });
      if (!current) {
        await tx.dailyMessageConfig.create({
          data: {
            organizationId: admin.organizationId,
            teamId: savedTeam.id,
          },
        });
      }

      await tx.teamRuleEditor.deleteMany({ where: { teamId: savedTeam.id } });
      if (editorSelection.assignments.length > 0) {
        await tx.teamRuleEditor.createMany({
          data: editorSelection.assignments.map((editor) => ({
            teamId: savedTeam.id,
            userId: editor.userId,
            role: editor.role,
          })),
        });
      }

      await audit({
        organizationId: admin.organizationId,
        actorId: admin.id,
        action: teamId ? 'team.update' : 'team.create',
        subjectType: 'team',
        subjectId: savedTeam.id,
        data: {
          name: d.name,
          manager: {
            before: current?.managerId ?? null,
            after: d.managerId || null,
          },
          continuityEditors: {
            before: current?.ruleEditors ?? [],
            after: editorSelection.assignments,
          },
        },
      }, tx);

      return savedTeam;
    });

    revalidatePath('/admin/equipes');
    revalidatePath('/admin/continuite');
    return { ok: true, message: teamId ? 'Équipe mise à jour.' : 'Équipe créée.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Compétences ─────────────────────────────────────────────────────────────

const skillSchema = z.object({
  name: z.string().trim().min(1, 'Nom requis.').max(80),
  description: z.string().trim().max(400).optional(),
  criticality: z.coerce.number().int().min(1).max(3),
  minimumAvailable: z.coerce.number().int().min(0).max(100),
  mode: z.enum(['OFF', 'WARN', 'BLOCK']),
  active: z.boolean(),
  holderIds: z.array(z.string()),
});

export async function upsertSkillAction(skillId: string | null, input: z.input<typeof skillSchema>): Promise<AdminResult> {
  if (invalid(actionId.nullable(), skillId)) return INVALID_INPUT;
  const admin = await requirePermission('skill.manage');
  const parsed = skillSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    await saveSkillDefinition(admin, skillId, d);
    revalidatePath('/admin/competences');
    return { ok: true, message: skillId ? 'Compétence mise à jour.' : 'Compétence créée.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Périodes sensibles ──────────────────────────────────────────────────────

const periodSchema = z.object({
  title: z.string().trim().min(1, 'Titre requis.').max(120),
  description: z.string().trim().max(600).optional(),
  startDate: z.string().refine(isValidISODate, 'Date invalide.'),
  endDate: z.string().refine(isValidISODate, 'Date invalide.'),
  mode: z.enum(['OFF', 'WARN', 'BLOCK']),
  active: z.boolean(),
  teamIds: z.array(z.string()),
}).refine((d) => d.startDate <= d.endDate, { message: 'La fin doit suivre le début.', path: ['endDate'] });

export async function upsertSensitivePeriodAction(
  periodId: string | null,
  input: z.input<typeof periodSchema>,
): Promise<AdminResult> {
  if (invalid(actionId.nullable(), periodId)) return INVALID_INPUT;
  const admin = await requirePermission('period.manage');
  const parsed = periodSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    const teamIds = [...new Set(d.teamIds)];
    const [current, teamCount] = await Promise.all([
      periodId
        ? db.sensitivePeriod.findFirst({
            where: { id: periodId, organizationId: admin.organizationId },
            select: { id: true },
          })
        : null,
      teamIds.length > 0
        ? db.team.count({
            where: { id: { in: teamIds }, organizationId: admin.organizationId },
          })
        : 0,
    ]);
    if (periodId && !current) return { ok: false, error: 'Période introuvable dans votre organisation.' };
    if (teamCount !== teamIds.length) {
      return { ok: false, error: 'Une équipe est introuvable dans votre organisation.' };
    }
    const period = await db.$transaction(async (tx) => {
      const data = {
        title: d.title, description: d.description || null,
        startDate: d.startDate, endDate: d.endDate, mode: d.mode, active: d.active,
      };
      const p = current
        ? await tx.sensitivePeriod.update({ where: { id: current.id }, data })
        : await tx.sensitivePeriod.create({ data: { ...data, organizationId: admin.organizationId } });
      await tx.sensitivePeriodTeam.deleteMany({ where: { sensitivePeriodId: p.id } });
      if (teamIds.length > 0) {
        await tx.sensitivePeriodTeam.createMany({
          data: teamIds.map((teamId) => ({ sensitivePeriodId: p.id, teamId })),
        });
      }
      return p;
    });
    await audit({
      organizationId: admin.organizationId, actorId: admin.id,
      action: periodId ? 'sensitive_period.update' : 'sensitive_period.create',
      subjectType: 'sensitive_period', subjectId: period.id, data: { title: d.title },
    });
    revalidatePath('/admin/periodes');
    return { ok: true, message: periodId ? 'Période mise à jour.' : 'Période créée.' };
  } catch (e) {
    return fail(e);
  }
}

// ── Types d'absence et politiques ───────────────────────────────────────────

const policySchema = z.object({
  label: z.string().trim().min(1, 'Libellé requis.').max(80),
  description: z.string().trim().max(300).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur invalide.'),
  privacyLevel: z.enum(['PUBLIC', 'MASKED', 'SENSITIVE']),
  requiresBalance: z.boolean(),
  countsAsRest: z.boolean(),
  active: z.boolean(),
  balanceRequired: z.boolean(),
  allowNegative: z.boolean(),
  negativeLimit: z.coerce.number().min(0).max(365),
  reserveOnSubmit: z.boolean(),
  minimumNoticeDays: z.coerce.number().int().min(0).max(365),
  maximumConsecutiveDays: z.coerce.number().min(0).max(365).optional(),
  extraApprovalThresholdDays: z.coerce.number().min(0).max(365).optional(),
  carryoverLimit: z.number().nullable().optional(),
}).refine((data) => !data.countsAsRest || data.privacyLevel === 'PUBLIC', {
  path: ['countsAsRest'],
  message: 'Seul un type public peut compter comme pause planifiée.',
}).superRefine((data, ctx) => {
  const error = carryoverLimitError(data.carryoverLimit ?? null);
  if (error) ctx.addIssue({ code: 'custom', path: ['carryoverLimit'], message: error });
});

export async function updateLeaveTypeAction(
  leaveTypeId: string,
  input: z.input<typeof policySchema>,
): Promise<AdminResult> {
  if (invalid(actionId, leaveTypeId)) return INVALID_INPUT;
  const admin = await requireAllPermissions(['type.manage', 'policy.manage']);
  const parsed = policySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    const leaveType = await db.leaveType.findFirst({
      where: { id: leaveTypeId, organizationId: admin.organizationId },
      select: { id: true },
    });
    if (!leaveType) return { ok: false, error: 'Type introuvable dans votre organisation.' };
    await db.$transaction(async (tx) => {
      await tx.leaveType.update({
        where: { id: leaveType.id },
        data: {
          label: d.label, description: d.description || null, color: d.color,
          privacyLevel: d.privacyLevel, requiresBalance: d.requiresBalance,
          countsAsRest: d.countsAsRest, active: d.active,
        },
      });
      const existing = await tx.leavePolicy.findFirst({
        where: { leaveTypeId: leaveType.id, active: true },
        orderBy: { id: 'desc' },
      });
      const policyData = {
        balanceRequired: d.balanceRequired,
        allowNegative: d.allowNegative,
        negativeLimit: d.negativeLimit,
        reserveOnSubmit: d.reserveOnSubmit,
        minimumNoticeDays: d.minimumNoticeDays,
        maximumConsecutiveDays: d.maximumConsecutiveDays || null,
        extraApprovalThresholdDays: d.extraApprovalThresholdDays || null,
        // Le plafond en vigueur le jour de la clôture est enregistré par elle.
        carryoverLimit: d.carryoverLimit ?? null,
        requireComment: false,
      };
      if (existing) {
        await tx.leavePolicy.update({ where: { id: existing.id }, data: policyData });
      } else {
        await tx.leavePolicy.create({
          data: { ...policyData, leaveTypeId: leaveType.id, name: `Politique ${d.label}` },
        });
      }
    });
    await audit({
      organizationId: admin.organizationId, actorId: admin.id,
      action: 'leave_type.update', subjectType: 'leave_type', subjectId: leaveType.id,
      data: { label: d.label, countsAsRest: d.countsAsRest, carryoverLimit: d.carryoverLimit ?? null },
    });
    revalidatePath('/admin/types');
    return { ok: true, message: 'Type et politique mis à jour.' };
  } catch (e) {
    return fail(e);
  }
}

const createTypeSchema = z.object({
  code: z.string().trim().min(1, 'Code requis.').max(12).regex(/^[A-Z0-9_-]+$/i, 'Code invalide (lettres, chiffres).'),
  label: z.string().trim().min(1, 'Libellé requis.').max(80),
  description: z.string().trim().max(300).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur invalide.'),
  privacyLevel: z.enum(['PUBLIC', 'MASKED', 'SENSITIVE']).default('PUBLIC'),
  requiresBalance: z.boolean().default(false),
  countsAsRest: z.boolean().default(false),
  sortOrder: z.coerce.number().int().min(0).max(999).default(100),
}).refine((data) => !data.countsAsRest || data.privacyLevel === 'PUBLIC', {
  path: ['countsAsRest'],
  message: 'Seul un type public peut compter comme pause planifiée.',
});

// Crée un nouveau type d'absence + sa politique par défaut.
export async function loadFamilyCatalogAction(): Promise<AdminResult> {
  const admin = await requireAllPermissions(['type.manage', 'policy.manage']);
  try {
    const result = await loadFamilyLeaveCatalog(admin);
    const raised = result.raised.length > 0
      ? ` Plafond(s) relevé(s) à la durée légale : ${result.raised.map((row) => `${row.code} ${row.from ?? '—'} → ${row.to} j`).join(', ')}.`
      : '';
    return {
      ok: true,
      message: (result.created.length > 0
        ? `Catalogue légal chargé : ${result.created.length} type(s) créé(s)${result.skipped.length > 0 ? `, ${result.skipped.length} déjà présent(s)` : ''}.`
        : 'Catalogue déjà complet — aucun type à créer.') + raised,
    };
  } catch (error) {
    return fail(error);
  }
}

export async function createLeaveTypeAction(input: z.input<typeof createTypeSchema>): Promise<AdminResult> {
  const admin = await requireAllPermissions(['type.manage', 'policy.manage']);
  const parsed = createTypeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    const code = d.code.toUpperCase();
    const created = await db.leaveType.create({
      data: {
        organizationId: admin.organizationId,
        code,
        label: d.label,
        description: d.description || null,
        color: d.color,
        privacyLevel: d.privacyLevel,
        requiresBalance: d.requiresBalance,
        countsAsRest: d.countsAsRest,
        sortOrder: d.sortOrder,
        policies: {
          create: { name: `Politique ${d.label}`, balanceRequired: d.requiresBalance },
        },
      },
    });
    await audit({
      organizationId: admin.organizationId, actorId: admin.id,
      action: 'leave_type.create', subjectType: 'leave_type', subjectId: created.id,
      data: {
        code,
        label: d.label,
        requiresBalance: d.requiresBalance,
        countsAsRest: d.countsAsRest,
      },
    });
    revalidatePath('/admin/types');
    revalidatePath('/admin/soldes');
    return { ok: true, message: `Type « ${d.label} » créé.` };
  } catch (e) {
    return fail(e);
  }
}

const allocateFields = z.object({
  leaveTypeId: z.string().min(1, 'Type requis.'),
  year: z.coerce.number().int().min(2000).max(2100),
  quantity: z.coerce.number().refine((n) => n > 0 && n <= 366 && Math.round(n * 2) === n * 2, {
    message: 'Indiquez un nombre de jours positif, par pas de 0,5. Une reprise de jours se fait par correction individuelle.',
  }),
  reason: z.string().trim().min(3, 'Justification requise.').max(500),
  teamId: z.string().optional(), // optionnel : limiter à une équipe, sinon tout le monde
  userIds: z.array(z.string().min(1)).min(1, 'Sélectionnez au moins une personne.').max(500, 'Sélection limitée à 500 personnes.').optional(),
  effectiveDate: actionDate.optional(), // date civile d'attribution (bornée à l'exercice, non future)
  clientRequestId: z.string().uuid('Rechargez la page avant de soumettre l’allocation.'),
});
const notBothScopes = (value: { teamId?: string; userIds?: string[] }) => !(value.teamId && value.userIds);
const SCOPE_MESSAGE = 'Choisissez une équipe ou une sélection de personnes.';
const previewSchema = allocateFields.refine(notBothScopes, SCOPE_MESSAGE);
// Aperçu OBLIGATOIRE : la confirmation exige le hash renvoyé par l'aperçu.
const allocateSchema = allocateFields
  .extend({ previewHash: z.string().length(64, 'Aperçu requis : prévisualisez avant de confirmer.') })
  .refine(notBothScopes, SCOPE_MESSAGE);

type BulkTx = Prisma.TransactionClient;
interface BulkResolvedTarget { id: string; name: string; willCredit: boolean; skipReason: string | null }
type BulkResolution =
  | {
      ok: true;
      leaveTypeLabel: string;
      effectiveDate: string;
      scopeKey: string;
      teamId: string | null;
      targets: BulkResolvedTarget[];
      payloadHash: string;
    }
  | { ok: false; error: string };

function closedExerciseError(year: number, status: 'COMPLETED' | 'PENDING'): string {
  return `L’exercice ${year} est ${status === 'PENDING' ? 'en cours de clôture' : 'clos'} : allouez ces jours sur l’exercice ouvert (${year + 1}).`;
}

// Résolution PARTAGÉE par l'aperçu et la confirmation, exécutée DANS la
// transaction sérialisable : permission effective fraîche, type/équipe actifs du
// tenant, bénéficiaires actifs résolus à la DATE D'ATTRIBUTION, exercice
// clos/en clôture refusé, gelés/verrouillés classés avec un motif, et hash
// canonique lié à l'ensemble EXACT des bénéficiaires ET à leur éligibilité.
async function resolveBulkAllocationTx(
  tx: BulkTx,
  admin: { id: string; organizationId: string },
  d: z.infer<typeof allocateFields>,
): Promise<BulkResolution> {
  const permissions = await getFreshEffectivePermissions(admin.id, tx);
  if (!permissions || !permissions.has('balance.allocate')) {
    return { ok: false, error: 'Permission refusée : rechargez la page.' };
  }
  const [leaveType, team] = await Promise.all([
    tx.leaveType.findFirst({
      where: { id: d.leaveTypeId, organizationId: admin.organizationId, active: true },
      select: { id: true, label: true },
    }),
    d.teamId
      ? tx.team.findFirst({
          where: { id: d.teamId, organizationId: admin.organizationId, active: true },
          select: { id: true },
        })
      : null,
  ]);
  if (!leaveType) return { ok: false, error: 'Type introuvable dans votre organisation.' };
  if (d.teamId && !team) return { ok: false, error: 'Équipe introuvable dans votre organisation.' };
  const period = await organizationLeavePeriod(tx, admin.organizationId);
  const today = todayISO(period.timezone);
  const bounds = periodBoundsForYear(d.year, period.config);
  const dated = clampEffectiveDate(today, d.effectiveDate, bounds);
  if (!dated.ok) return { ok: false, error: dated.error };
  const effectiveDate = dated.effectiveDate;
  // Une clôture en cours ou terminée est refusée dès l'APERÇU, avec la même
  // décision qu'à la confirmation. Un run FAILED n'empêche pas les crédits :
  // seuls les comptes qu'il a laissés verrouillés seront ignorés plus bas.
  const closeout = await tx.closeoutRun.findUnique({
    where: { organizationId_year: { organizationId: admin.organizationId, year: d.year } },
    select: { status: true },
  });
  if (closeout?.status === 'COMPLETED' || closeout?.status === 'PENDING') {
    return { ok: false, error: closedExerciseError(d.year, closeout.status) };
  }
  const uniqueUserIds = d.userIds ? [...new Set(d.userIds)] : null;
  const targets = await tx.user.findMany({
    where: {
      organizationId: admin.organizationId,
      status: 'ACTIVE',
      deletedAt: null,
      ...(uniqueUserIds ? { id: { in: uniqueUserIds } } : {}),
      ...(team ? userBelongsToTeamWhere(team.id, { start: effectiveDate, end: effectiveDate }) : {}),
    },
    select: { id: true, firstName: true, lastName: true, displayName: true },
  });
  if (targets.length === 0) return { ok: false, error: 'Aucun collaborateur éligible.' };
  if (uniqueUserIds && targets.length !== uniqueUserIds.length) {
    return { ok: false, error: 'Une personne sélectionnée est inactive ou hors de votre organisation. Actualisez la sélection.' };
  }
  const beneficiaryIds = targets.map((u) => u.id);
  const accounts = await tx.leaveBalanceAccount.findMany({
    where: { leaveTypeId: leaveType.id, userId: { in: beneficiaryIds }, periodStart: bounds.periodStart },
    select: { userId: true, frozen: true, locked: true },
  });
  const skipByUser = new Map(
    accounts.filter((a) => a.frozen || a.locked).map((a) => [a.userId, 'compte gelé ou verrouillé']),
  );
  const resolvedTargets: BulkResolvedTarget[] = targets.map((u) => {
    const skipReason = skipByUser.get(u.id) ?? null;
    return { id: u.id, name: u.displayName ?? personDisplayName(u.firstName, u.lastName), willCredit: skipReason === null, skipReason };
  });
  const scopeKey = bulkAllocationScopeKey({ teamId: d.teamId ?? null, userIds: d.userIds ?? null });
  const payload: BulkAllocationPayload = {
    organizationId: admin.organizationId,
    actorId: admin.id,
    leaveTypeId: leaveType.id,
    year: d.year,
    quantity: d.quantity,
    effectiveDate,
    reason: d.reason,
    beneficiaryIds,
    eligibility: resolvedTargets.map((target) => ({ id: target.id, willCredit: target.willCredit })),
  };
  const payloadHash = createHash('sha256').update(canonicalBulkAllocationPayload(payload)).digest('hex');
  return {
    ok: true,
    leaveTypeLabel: leaveType.label,
    effectiveDate,
    scopeKey,
    teamId: team?.id ?? null,
    targets: resolvedTargets,
    payloadHash,
  };
}

export interface BulkAllocationPreview {
  leaveTypeLabel: string;
  year: number;
  quantity: number;
  effectiveDate: string;
  scopeLabel: string;
  beneficiaries: Array<BulkResolvedTarget & { quantity: number }>;
  total: number;
  creditableCount: number;
  ignoredCount: number;
  previewHash: string;
}

/** Aperçu à effet nul : bénéficiaires réellement crédités, ignorés + motifs,
 *  total honnête (hors gelés/verrouillés), et hash lié à la résolution exacte. */
export async function previewBulkAllocateAction(
  input: z.input<typeof previewSchema>,
): Promise<{ ok: true; preview: BulkAllocationPreview } | { ok: false; error: string }> {
  const admin = await requirePermission('balance.allocate');
  const parsed = previewSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  const resolved = await withSerializable((tx) => resolveBulkAllocationTx(tx, admin, d), { timeout: 30_000 });
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const creditable = resolved.targets.filter((t) => t.willCredit);
  return {
    ok: true,
    preview: {
      leaveTypeLabel: resolved.leaveTypeLabel,
      year: d.year,
      quantity: d.quantity,
      effectiveDate: resolved.effectiveDate,
      scopeLabel: resolved.teamId ? 'équipe' : resolved.scopeKey === 'all' ? 'tous les actifs' : 'sélection',
      beneficiaries: resolved.targets.map((t) => ({ ...t, quantity: t.willCredit ? d.quantity : 0 })),
      total: Math.round(d.quantity * creditable.length * 2) / 2,
      creditableCount: creditable.length,
      ignoredCount: resolved.targets.length - creditable.length,
      previewHash: resolved.payloadHash,
    },
  };
}

function isSourceKeyUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; meta?: unknown };
  return candidate.code === 'P2002' && JSON.stringify(candidate.meta ?? {}).includes('sourceKey');
}

// Alloue une quantité de jours (CP, RTT…) à plusieurs personnes, une équipe ou
// tous les actifs, à une date d'attribution bornée à l'exercice choisi et non
// future (sauf le début de N+1 pour le préfinancer). Aperçu OBLIGATOIRE (hash
// revérifié) ; résolution et permission relues DANS la transaction sérialisable ;
// idempotence liée au payload (clientRequestId réutilisé avec une autre saisie →
// refus, même soumission concurrente → une seule série d'écritures) ; comptes
// gelés/verrouillés ignorés, exercice clos ou en clôture refusé.
export async function allocateBulkAction(input: z.input<typeof allocateSchema>): Promise<AdminResult> {
  const admin = await requirePermission('balance.allocate');
  const parsed = allocateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const d = parsed.data;
  try {
    const prefix = bulkAllocationSourceKeyPrefix({
      organizationId: admin.organizationId, actorId: admin.id, clientRequestId: d.clientRequestId,
    });

    const outcome = await withSerializable(async (tx) => {
      // Sérialise les confirmations d'UNE MÊME soumission : la seconde attend le
      // commit de la première, puis constate les sourceKey déjà écrites (rejeu)
      // au lieu de tenter un doublon concurrent.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix}, 0))`;
      const resolved = await resolveBulkAllocationTx(tx, admin, d);
      if (!resolved.ok) throw new DomainError('bulk_invalid', resolved.error, 400);
      if (resolved.payloadHash !== d.previewHash) {
        throw new DomainError('preview_stale', 'L’aperçu ne correspond plus à la saisie ou aux comptes éligibles. Reprenez l’aperçu avant de confirmer.', 409);
      }
      // Le clientRequestId a déjà servi pour une AUTRE saisie : refus plutôt
      // qu'un second jeu d'écritures ambiguës (preuve d'idempotence hors UI).
      const prior = await tx.leaveBalanceTransaction.findFirst({
        where: { sourceKey: { startsWith: prefix } },
        select: { sourceKey: true },
      });
      if (prior?.sourceKey && !bulkAllocationSourceKeyMatchesPrefix(prior.sourceKey, prefix, resolved.payloadHash)) {
        throw new DomainError('payload_changed', 'Cette soumission a déjà été utilisée avec une autre saisie. Rechargez la page et recommencez.', 409);
      }
      let allocated = 0;
      let replayed = 0;
      const skipped: string[] = [];
      for (const target of resolved.targets) {
        if (!target.willCredit) { skipped.push(target.name); continue; }
        const sourceKey = bulkAllocationSourceKey(prefix, resolved.payloadHash, target.id);
        if (await tx.leaveBalanceTransaction.findUnique({ where: { sourceKey }, select: { id: true } })) { replayed++; continue; }
        const account = await ensureAccount(tx, target.id, d.leaveTypeId, d.year);
        // Même décision qu'à l'aperçu ; le contrôle couvre une création de compte
        // devenue verrouillée sans changer la résolution.
        if (account.frozen || account.locked) { skipped.push(target.name); continue; }
        await postTransaction(tx, {
          accountId: account.id, sourceKey, type: 'ALLOCATION', quantity: d.quantity,
          effectiveDate: resolved.effectiveDate, reason: d.reason, createdById: admin.id,
        });
        allocated++;
      }
      if (allocated > 0) {
        await audit(
          {
            organizationId: admin.organizationId, actorId: admin.id,
            action: 'balance.allocate_bulk', subjectType: 'leave_type', subjectId: d.leaveTypeId,
            data: {
              year: d.year, quantity: d.quantity, effectiveDate: resolved.effectiveDate,
              allocated, replayed, frozenSkipped: skipped.length, teamId: resolved.teamId,
              clientRequestId: d.clientRequestId, payloadHash: resolved.payloadHash,
            },
          },
          tx,
        );
      }
      return { allocated, replayed, skipped };
    }, { timeout: 60_000 });

    revalidatePath('/admin/soldes');
    const parts = [`${outcome.allocated} allocation(s) enregistrée(s) au grand livre.`];
    if (outcome.replayed) parts.push(`${outcome.replayed} déjà enregistrée(s) par cette même soumission.`);
    if (outcome.skipped.length) parts.push(`${outcome.skipped.length} compte(s) gelé(s) ou verrouillé(s) ignoré(s) : ${outcome.skipped.join(', ')}.`);
    return { ok: true, message: parts.join(' ') };
  } catch (e) {
    // Course entre deux confirmations identiques : l'une a inséré les clés du
    // lot, l'autre s'est heurtée à leur unicité. Le lot a été validé en entier
    // par la première : c'est un rejeu, pas une erreur.
    if (isSourceKeyUniqueConflict(e)) {
      revalidatePath('/admin/soldes');
      return { ok: true, message: 'Allocation déjà enregistrée par cette même soumission.' };
    }
    return fail(e);
  }
}


// ── Offboarding (spec 02) ───────────────────────────────────────────────────

const offboardSchema = z.object({
  userId: z.string().min(1),
  reason: z.string().trim().max(500).optional(),
  effectiveDate: z.string().refine(isValidISODate, 'Date d’effet invalide.').optional(),
});

export interface OffboardingPreview {
  pendingApprovals: number;
  pendingBalanceAdjustments: number;
  futureRequests: number;
  straddlingRequests: number;
  activeDelegations: number;
  balanceAccounts: number;
  managerName: string | null;
}

/** Aperçu à effet nul des conséquences d'un offboarding (lecture seule). */
export async function previewOffboardingAction(
  userId: string,
  effectiveDate?: string,
): Promise<{ ok: true; preview: OffboardingPreview } | { ok: false; error: string }> {
  if (invalid(z.object({ userId: actionId, effectiveDate: z.string().max(10).optional() }), { userId, effectiveDate })) return { ok: false, error: 'La demande envoyée est invalide. Rechargez la page puis recommencez.' };
  const admin = await requirePermission('user.manage');
  if (!userId) return { ok: false, error: 'Utilisateur manquant.' };
  if (effectiveDate !== undefined && !isValidISODate(effectiveDate)) return { ok: false, error: 'Date d’effet invalide.' };
  // Mêmes bornes que l'offboarding : à partir de la date d'effet choisie.
  const from = effectiveDate ?? todayISO(admin.timezone);
  const target = await db.user.findFirst({
    where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
    select: {
      id: true,
      isSuperAdmin: true,
      manager: {
        select: {
          organizationId: true,
          firstName: true,
          lastName: true,
          displayName: true,
          status: true,
        },
      },
    },
  });
  if (!target) return { ok: false, error: 'Utilisateur introuvable.' };
  const protectedError = protectedAccountError(admin, target);
  if (protectedError) return { ok: false, error: protectedError.error };
  const [
    pendingApprovals,
    pendingBalanceAdjustments,
    futureRequests,
    straddlingRequests,
    activeDelegations,
    balanceAccounts,
  ] = await Promise.all([
    db.approvalStep.count({
      where: {
        approverUserId: userId,
        status: 'PENDING',
        leaveRequest: { organizationId: admin.organizationId },
      },
    }),
    db.balanceAdjustmentRequest.count({
      where: {
        organizationId: admin.organizationId,
        approverUserId: userId,
        status: 'PENDING',
      },
    }),
    db.leaveRequest.count({
      where: {
        organizationId: admin.organizationId,
        userId,
        status: { in: ['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
        startDate: { gte: from },
      },
    }),
    db.leaveRequest.count({
      where: {
        organizationId: admin.organizationId,
        userId,
        status: { in: ['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
        startDate: { lt: from },
        endDate: { gte: from },
      },
    }),
    db.delegation.count({
      where: {
        active: true,
        delegator: { organizationId: admin.organizationId },
        delegate: { organizationId: admin.organizationId },
        OR: [{ delegatorId: userId }, { delegateId: userId }],
      },
    }),
    db.leaveBalanceAccount.count({
      where: {
        userId,
        user: { organizationId: admin.organizationId },
        leaveType: { organizationId: admin.organizationId },
        frozen: false,
      },
    }),
  ]);
  const manager =
    target.manager?.organizationId === admin.organizationId
    && target.manager.status === 'ACTIVE'
      ? target.manager
      : null;
  return {
    ok: true,
    preview: {
      pendingApprovals,
      pendingBalanceAdjustments,
      futureRequests,
      straddlingRequests,
      activeDelegations,
      balanceAccounts,
      managerName: manager ? (manager.displayName ?? `${manager.firstName} ${manager.lastName}`) : null,
    },
  };
}

/** Désactive un utilisateur et traite tous les effets de bord (spec 02). */
export async function offboardUserAction(
  input: z.infer<typeof offboardSchema>,
): Promise<AdminResult & { result?: OffboardingResult }> {
  const admin = await requirePermission('user.manage');
  const parsed = offboardSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Données invalides.' };
  if (parsed.data.userId === admin.id) {
    return { ok: false, error: 'Vous ne pouvez pas désactiver votre propre compte.' };
  }
  try {
    const target = await db.user.findFirst({
      where: {
        id: parsed.data.userId,
        organizationId: admin.organizationId,
        deletedAt: null,
      },
      select: { isSuperAdmin: true },
    });
    if (!target) return { ok: false, error: 'Utilisateur introuvable dans votre organisation.' };
    const protectedError = protectedAccountError(admin, target);
    if (protectedError) return protectedError;
    const result = await offboardUser(parsed.data.userId, admin.id, admin.organizationId, {
      reason: parsed.data.reason,
      effectiveDate: parsed.data.effectiveDate,
    });
    revalidatePath('/admin/utilisateurs');
    return {
      ok: true,
      message: `Utilisateur désactivé : ${result.cancelledRequests} absence(s) à venir annulée(s) et restituée(s)` +
        `${result.straddlingRequests.length > 0 ? `, ${result.straddlingRequests.length} absence(s) déjà commencée(s) à traiter` : ''}, ` +
        `${result.frozenAccounts} compte(s) gelé(s), ${result.orphanApprovalSteps} approbation(s) et ` +
        `${result.reassignedBalanceAdjustments} correction(s) de solde réaffectée(s)` +
        `${result.orphanedBalanceAdjustments > 0 ? `, ${result.orphanedBalanceAdjustments} à reconfigurer` : ''}.`,
      result,
    };
  } catch (e) {
    return fail(e);
  }
}

// ── Clôture annuelle (spec 01) ──────────────────────────────────────────────

const closeoutYearSchema = z.coerce.number().int().min(2000).max(2100);

/** Aperçu dry-run de la clôture : aucun calcul n'écrit en base. */
export async function previewCloseoutAction(
  year: number,
): Promise<{ ok: true; preview: CloseoutPreview } | { ok: false; error: string }> {
  const admin = await requireAllPermissions(['balance.adjust', 'balance.allocate']);
  const parsed = closeoutYearSchema.safeParse(year);
  if (!parsed.success) return { ok: false, error: 'Année invalide.' };
  try {
    const preview = await previewCloseout(admin.organizationId, parsed.data);
    return { ok: true, preview };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

/** Lance la clôture réelle (idempotente : un run COMPLETED est un no-op). */
export async function runCloseoutAction(
  year: number,
): Promise<{ ok: true; message: string; result?: CloseYearResult } | { ok: false; error: string }> {
  const admin = await requireAllPermissions(['balance.adjust', 'balance.allocate']);
  const parsed = closeoutYearSchema.safeParse(year);
  if (!parsed.success) return { ok: false, error: 'Année invalide.' };
  try {
    const result = await closeYear(admin.organizationId, parsed.data, admin.id);
    revalidatePath('/admin/cloture');
    revalidatePath('/admin/soldes');
    return {
      ok: true,
      message: `Clôture ${parsed.data} terminée : ${result.accounts} compte(s) clôturé(s), ` +
        `${result.expired} expiration(s), ${result.carried} report(s), ${result.skipped} ignoré(s).`,
      result,
    };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}
