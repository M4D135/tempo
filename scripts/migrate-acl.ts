/**
 * Migration ACL : crée les rôles système et assigne les utilisateurs existants.
 *
 * Usage :
 *   npx tsx scripts/migrate-acl.ts
 *
 * Opération métier ponctuelle, jamais rejouée par le déploiement normal.
 * Évite certains doublons, mais peut recréer des profils et ajouter des
 * assignations : examiner les effets souhaités avant une exécution manuelle.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { defaultPermissionsForRole, SYSTEM_ROLES } from '../src/server/acl/profiles';
import { confirmWriteTarget } from './lib/write-target';

async function main() {
  confirmWriteTarget('TEMPO_CONFIRM_ACL_MIGRATION');
  const orgs = await db.organization.findMany({ select: { id: true, name: true } });
  if (orgs.length === 0) {
    console.log('Aucune organisation trouvée.');
    return;
  }

  for (const org of orgs) {
    console.log(`\nOrganisation : ${org.name} (${org.id})`);

    // 1. Créer les rôles système manquants
    const existingRoles = await db.aclRole.findMany({
      where: { organizationId: org.id },
      select: { name: true, id: true, isSystem: true, sortOrder: true },
    });
    const roleIds: Record<string, string> = {};
    for (const sr of SYSTEM_ROLES) {
      const sortOrder = ['ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR']
        .indexOf(sr.legacyRole) * 100;
      const existing = existingRoles.find(
        (role) => role.isSystem && role.sortOrder === sortOrder,
      );
      if (existing) {
        // La migration SQL initialise kind/level une seule fois. Une valeur
        // ensuite administrée doit rester souveraine lors des redéploiements.
        roleIds[sr.legacyRole] = existing.id;
        console.log(`  Rôle préservé : ${existing.name}`);
      } else {
        const role = await db.aclRole.create({
          data: {
            organizationId: org.id,
            name: sr.name,
            description: sr.description,
            icon: sr.icon,
            color: sr.color,
            permissions: defaultPermissionsForRole(sr.legacyRole) as string[],
            kind: sr.kind,
            level: sr.level,
            isSystem: true,
            sortOrder,
          },
        });
        roleIds[sr.legacyRole] = role.id;
        console.log(`  Rôle créé : ${sr.name}`);
      }
    }

    // 2. Assigner les utilisateurs
    const users = await db.user.findMany({
      where: { organizationId: org.id, status: 'ACTIVE' },
      select: {
        id: true,
        email: true,
        role: true,
        _count: {
          select: {
            roleAssignments: {
              where: { role: { organizationId: org.id } },
            },
          },
        },
      },
    });

    let assigned = 0;
    let skipped = 0;
    for (const u of users) {
      // Dès qu'un compte a été configuré dans l'ACL, son champ legacy ne doit
      // plus jamais rajouter un rôle retiré, même lors d'un futur déploiement.
      if (u._count.roleAssignments > 0) {
        skipped++;
        continue;
      }
      const roleId = roleIds[u.role];
      if (!roleId) {
        console.log(`  Aucun rôle pour ${u.role} — ignoré : ${u.email}`);
        skipped++;
        continue;
      }
      await db.userAclRole.create({ data: { userId: u.id, roleId } });
      assigned++;
      console.log(`  Assigné ${u.role} → ${u.email}`);
    }

    // 3. Matérialiser les responsabilités opérationnelles déjà présentes.
    // Une relation Team.managerId/User.managerId implique le profil Manager ;
    // elle ne transforme jamais le profil Administration lui-même.
    const managerRoleId = roleIds.MANAGER;
    if (managerRoleId) {
      const operationalManagers = await db.user.findMany({
        where: {
          organizationId: org.id,
          status: 'ACTIVE',
          OR: [
            { managedTeams: { some: { organizationId: org.id } } },
            { reports: { some: { organizationId: org.id } } },
          ],
        },
        select: {
          id: true,
          email: true,
          roleAssignments: {
            where: {
              roleId: managerRoleId,
              role: { organizationId: org.id },
            },
            select: { id: true },
          },
        },
      });
      for (const manager of operationalManagers) {
        if (manager.roleAssignments.length > 0) continue;
        await db.userAclRole.create({
          data: { userId: manager.id, roleId: managerRoleId },
        });
        assigned++;
        console.log(`  Manager explicite → ${manager.email}`);
      }
    }

    // Administration est une responsabilité d'application, pas un grade.
    // Les administrateurs sans aucun grade reçoivent donc le grade Employé :
    // ils restent simples collaborateurs tant qu'un grade supérieur ne leur
    // est pas explicitement assigné. Les auditeurs ne sont pas concernés afin
    // de préserver leur lecture seule stricte.
    const adminRoleId = roleIds.ADMIN;
    const employeeRoleId = roleIds.EMPLOYEE;
    if (adminRoleId && employeeRoleId) {
      const administratorsWithoutGrade = await db.user.findMany({
        where: {
          organizationId: org.id,
          status: 'ACTIVE',
          roleAssignments: {
            some: {
              roleId: adminRoleId,
              role: { organizationId: org.id },
            },
          },
          NOT: {
            roleAssignments: {
              some: {
                role: {
                  organizationId: org.id,
                  kind: 'GRADE',
                },
              },
            },
          },
        },
        select: { id: true, email: true },
      });
      for (const administrator of administratorsWithoutGrade) {
        await db.userAclRole.create({
          data: {
            userId: administrator.id,
            roleId: employeeRoleId,
          },
        });
        assigned++;
        console.log(`  Grade Employé pour l’administrateur → ${administrator.email}`);
      }
    }

    // Important : le rôle ACL Administration reste strictement tenant.
    // isSuperAdmin est un drapeau fondateur préexistant et ne doit JAMAIS être
    // dérivé d'un rôle, sinon chaque admin client obtient les accès plateforme.
    console.log(`  Résultat : ${assigned} assigné(s), ${skipped} ignoré(s)`);
  }

  console.log('\nMigration ACL terminée.');
}

main()
  .catch((e) => {
    console.error('Erreur :', e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
