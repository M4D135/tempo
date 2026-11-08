/**
 * Réinitialisation exceptionnelle demandée par l'opérateur.
 *
 * Requiert TEMPO_RESET_PASSWORD et ne touche jamais les comptes disposant de
 * l'administration des utilisateurs.
 * Le secret n'est ni affiché, ni écrit dans l'audit.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { hashPassword } from '../src/server/auth-password';
import { audit } from '../src/server/services/audit';
import { confirmWriteTarget } from './lib/write-target';

async function main() {
  confirmWriteTarget('TEMPO_CONFIRM_PASSWORD_RESET');
  const password = process.env.TEMPO_RESET_PASSWORD;
  if (!password || password.length < 10 || password.length > 128) {
    throw new Error('TEMPO_RESET_PASSWORD doit contenir entre 10 et 128 caractères.');
  }

  const users = await db.user.findMany({
    select: {
      id: true,
      organizationId: true,
      role: true,
      isSuperAdmin: true,
      organization: {
        select: { _count: { select: { aclRoles: true } } },
      },
      roleAssignments: {
        select: { role: { select: { organizationId: true, permissions: true } } },
      },
    },
  });
  const targets = users.filter((user) => {
    if (user.isSuperAdmin) return false;
    const hasUserAdministration = user.roleAssignments.some((assignment) => (
      assignment.role.organizationId === user.organizationId
      && Array.isArray(assignment.role.permissions)
      && assignment.role.permissions.includes('user.manage')
    ));
    if (hasUserAdministration) return false;
    return !(
      user.organization._count.aclRoles === 0
      && user.role === 'ADMIN'
    );
  });
  const targetIds = targets.map((target) => target.id);
  const passwordHash = await hashPassword(password);

  await db.$transaction(async (tx) => {
    if (targetIds.length > 0) {
      await tx.user.updateMany({
        where: { id: { in: targetIds } },
        data: {
          passwordHash,
          mustChangePassword: true,
        },
      });
      await tx.session.deleteMany({
        where: { userId: { in: targetIds } },
      });
    }

    const countByOrganization = new Map<string, number>();
    for (const target of targets) {
      countByOrganization.set(
        target.organizationId,
        (countByOrganization.get(target.organizationId) ?? 0) + 1,
      );
    }
    for (const [organizationId, count] of countByOrganization) {
      await audit({
        organizationId,
        action: 'user.bulk_password_reset',
        subjectType: 'organization',
        subjectId: organizationId,
        data: {
          count,
          adminsExcluded: true,
          sessionsRevoked: true,
          forcedChange: true,
        },
      }, tx);
    }
  });

  console.log(
    `${targets.length} compte(s) non administrateur(s) réinitialisé(s); ` +
    'administrateurs exclus, changement obligatoire, sessions révoquées.',
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
