/**
 * Configuration idempotente de l'organisation Service SAUGE.
 *
 * Ce script ne supprime aucune demande ni aucun compte. Il remplace l'ancienne
 * équipe unique par les activités confirmées avec Nicolas, configure les deux
 * règles connues et simplifie les types visibles. Toute adresse future ou
 * inconnue est placée dans « À affecter » au lieu d'être classée au hasard.
 */

import 'dotenv/config';
import { db } from '../src/server/db';
import { TEAM_AVATAR_EMOJIS } from '../src/server/default-team-avatar';
import { confirmWriteTarget } from './lib/write-target';

const ORGANIZATION_SLUG = 'service-sauge';
const NICOLAS_EMAIL = 'nicolas@tempo.local';
const DAMIEN_EMAIL = 'damien@tempo.local';

type ActivityDefinition = {
  name: string;
  description: string;
  color: string;
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailable: number;
  minimumAvailablePercent: number;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  emails: readonly string[];
};

const ACTIVITIES: readonly ActivityDefinition[] = [
  {
    name: 'Management',
    description: 'Pilotage du service et continuité managériale.',
    color: '#7C5CE0',
    coverageThresholdType: 'ABSOLUTE',
    minimumAvailable: 1,
    minimumAvailablePercent: 0,
    coverageMode: 'WARN',
    emails: [NICOLAS_EMAIL, DAMIEN_EMAIL],
  },
  {
    name: 'Expertise technique & coordination',
    description: 'Expertise technique transverse et coordination.',
    color: '#2F7FD0',
    coverageThresholdType: 'ABSOLUTE',
    minimumAvailable: 0,
    minimumAvailablePercent: 0,
    coverageMode: 'OFF',
    emails: [
      'martial@tempo.local',
      'stephane.m@tempo.local',
      'admin@estrasse.fr',
    ],
  },
  {
    name: 'SAM',
    description: 'Activité SAM.',
    color: '#E05C6E',
    coverageThresholdType: 'ABSOLUTE',
    minimumAvailable: 2,
    minimumAvailablePercent: 0,
    coverageMode: 'WARN',
    emails: [
      'laurent@tempo.local',
      'norbert@tempo.local',
      'patrick@tempo.local',
      'henri@tempo.local',
      'santa@tempo.local',
    ],
  },
  {
    name: 'Agence',
    description: 'Activité Agence.',
    color: '#0EA5A0',
    coverageThresholdType: 'PERCENT',
    minimumAvailable: 0,
    minimumAvailablePercent: 30,
    coverageMode: 'WARN',
    emails: [
      'carine@tempo.local',
      'christophe@tempo.local',
      'deborah@tempo.local',
      'jean.baptiste@tempo.local',
      'mag@tempo.local',
      'marc@tempo.local',
      'michel@tempo.local',
      'nicolas.r@tempo.local',
      'stephane.p@tempo.local',
      'thomas@tempo.local',
      'timothee@tempo.local',
    ],
  },
  {
    name: 'Gestion IHM, téléphonie & commandes',
    description: 'Gestion des IHM, de la téléphonie et des commandes.',
    color: '#D68A2E',
    coverageThresholdType: 'ABSOLUTE',
    minimumAvailable: 0,
    minimumAvailablePercent: 0,
    coverageMode: 'OFF',
    emails: [
      'marion@tempo.local',
      'sabrina@tempo.local',
    ],
  },
  {
    name: 'À affecter',
    description: 'Personnes dont l’activité reste à confirmer.',
    color: '#8B8FA3',
    coverageThresholdType: 'ABSOLUTE',
    minimumAvailable: 0,
    minimumAvailablePercent: 0,
    coverageMode: 'OFF',
    emails: [],
  },
] as const;

async function main() {
  confirmWriteTarget('TEMPO_CONFIRM_SAUGE_ACTIVITIES');
  const organization = await db.organization.findUnique({
    where: { slug: ORGANIZATION_SLUG },
    select: { id: true, name: true },
  });
  if (!organization) {
    console.log(`Configuration SAUGE ignorée : organisation ${ORGANIZATION_SLUG} absente.`);
    return;
  }

  const users = await db.user.findMany({
    where: { organizationId: organization.id },
    select: { id: true, email: true, status: true },
  });
  const userByEmail = new Map(users.map((user) => [user.email.toLowerCase(), user]));
  const nicolas = userByEmail.get(NICOLAS_EMAIL);
  const damien = userByEmail.get(DAMIEN_EMAIL);
  if (!nicolas || !damien) {
    throw new Error('Nicolas ou Damien est introuvable dans Service SAUGE.');
  }

  const explicitlyAssigned = new Map<string, string>();
  for (const activity of ACTIVITIES) {
    for (const email of activity.emails) {
      if (explicitlyAssigned.has(email)) {
        throw new Error(`Adresse affectée deux fois : ${email}.`);
      }
      explicitlyAssigned.set(email, activity.name);
    }
  }
  const missingEmails = [...explicitlyAssigned.keys()]
    .filter((email) => !userByEmail.has(email));
  if (missingEmails.length > 0) {
    throw new Error(`Comptes attendus introuvables : ${missingEmails.join(', ')}.`);
  }

  const summary = await db.$transaction(async (tx) => {
    const teamsByName = new Map<string, { id: string; name: string }>();
    for (const [activityIndex, activity] of ACTIVITIES.entries()) {
      const team = await tx.team.upsert({
        where: {
          organizationId_name: {
            organizationId: organization.id,
            name: activity.name,
          },
        },
        create: {
          organizationId: organization.id,
          name: activity.name,
          description: activity.description,
          managerId: nicolas.id,
          color: activity.color,
          avatarKind: 'EMOJI',
          avatarValue: TEAM_AVATAR_EMOJIS[
            activityIndex % TEAM_AVATAR_EMOJIS.length
          ],
          coverageThresholdType: activity.coverageThresholdType,
          minimumAvailable: activity.minimumAvailable,
          minimumAvailablePercent: activity.minimumAvailablePercent,
          coverageMode: activity.coverageMode,
          active: true,
        },
        update: {
          description: activity.description,
          managerId: nicolas.id,
          color: activity.color,
          active: true,
        },
        select: { id: true, name: true },
      });
      teamsByName.set(team.name, team);
    }

    const activityTeamIds = [...teamsByName.values()].map((team) => team.id);
    await tx.team.updateMany({
      where: {
        organizationId: organization.id,
        id: { notIn: activityTeamIds },
      },
      data: { active: false },
    });

    const fallbackTeam = teamsByName.get('À affecter');
    if (!fallbackTeam) throw new Error('Équipe de repli introuvable.');

    for (const user of users) {
      const activityName = explicitlyAssigned.get(user.email.toLowerCase()) ?? 'À affecter';
      const team = teamsByName.get(activityName);
      if (!team) throw new Error(`Activité ${activityName} introuvable.`);
      await tx.user.update({
        where: { id: user.id },
        data: {
          primaryTeamId: team.id,
          calendarTeamId: null,
          managerId: user.id === nicolas.id ? null : nicolas.id,
        },
      });
    }

    // Nicolas reste chef opérationnel ; Damien reçoit le profil Manager sans
    // aucun droit d'administration structurelle.
    const managerRole = await tx.aclRole.findFirst({
      where: {
        organizationId: organization.id,
        isSystem: true,
        sortOrder: 100,
      },
      select: { id: true },
    });
    if (!managerRole) throw new Error('Profil système Manager introuvable.');
    for (const manager of [nicolas, damien]) {
      await tx.user.update({
        where: { id: manager.id },
        data: { role: 'MANAGER' },
      });
      await tx.userAclRole.upsert({
        where: {
          userId_roleId: {
            userId: manager.id,
            roleId: managerRole.id,
          },
        },
        create: { userId: manager.id, roleId: managerRole.id },
        update: {},
      });
    }

    // Tous deux peuvent régler la continuité des activités. Cette relation est
    // distincte du rôle Administration et de la chaîne de pré-validation.
    await tx.teamRuleEditor.deleteMany({
      where: {
        teamId: { in: activityTeamIds },
        userId: { notIn: [nicolas.id, damien.id] },
      },
    });
    for (const team of teamsByName.values()) {
      for (const [userId, role] of [
        [nicolas.id, 'OWNER'],
        [damien.id, 'DEPUTY'],
      ] as const) {
        await tx.teamRuleEditor.upsert({
          where: { teamId_userId: { teamId: team.id, userId } },
          create: { teamId: team.id, userId, role },
          update: { role },
        });
      }
    }

    // Le binôme Management devient aussi une compétence critique : si l'un
    // pose une absence alors que l'autre est absent, l'alerte de suppléance
    // remonte dans la simulation par demi-journée.
    const managementBackup = await tx.skill.upsert({
      where: {
        organizationId_name: {
          organizationId: organization.id,
          name: 'Suppléance Management',
        },
      },
      create: {
        organizationId: organization.id,
        name: 'Suppléance Management',
        description: 'Nicolas et Damien assurent la continuité managériale.',
        criticality: 3,
        minimumAvailable: 1,
        mode: 'WARN',
        active: true,
      },
      update: {
        description: 'Nicolas et Damien assurent la continuité managériale.',
        criticality: 3,
        minimumAvailable: 1,
        mode: 'WARN',
        active: true,
      },
      select: { id: true },
    });
    await tx.userSkill.deleteMany({
      where: {
        skillId: managementBackup.id,
        userId: { notIn: [nicolas.id, damien.id] },
      },
    });
    for (const userId of [nicolas.id, damien.id]) {
      await tx.userSkill.upsert({
        where: { userId_skillId: { userId, skillId: managementBackup.id } },
        create: { userId, skillId: managementBackup.id, primary: true },
        update: { primary: true },
      });
    }

    // Trois choix utiles seulement. Les codes et l'historique restent intacts.
    await tx.leaveType.updateMany({
      where: { organizationId: organization.id, code: 'CP' },
      data: {
        label: 'Congé',
        description: null,
        active: true,
        sortOrder: 1,
      },
    });
    await tx.leaveType.updateMany({
      where: { organizationId: organization.id, code: 'FORM' },
      data: {
        label: 'Formation',
        description: null,
        active: true,
        sortOrder: 2,
      },
    });
    await tx.leaveType.updateMany({
      where: { organizationId: organization.id, code: 'MAL' },
      data: {
        label: 'Maladie',
        description: null,
        active: true,
        sortOrder: 3,
      },
    });
    await tx.leaveType.updateMany({
      where: {
        organizationId: organization.id,
        code: { in: ['RECUP', 'AUTRE'] },
      },
      data: { active: false },
    });

    await tx.auditEvent.create({
      data: {
        organizationId: organization.id,
        actorId: nicolas.id,
        action: 'organization.activities.configure',
        subjectType: 'organization',
        subjectId: organization.id,
        data: {
          source: 'nicolas-dialogue-2026-07-30',
          activities: ACTIVITIES.map((activity) => activity.name),
          managers: [nicolas.id, damien.id],
        },
      },
    });

    return {
      teams: teamsByName.size,
      users: users.length,
      activeUsers: users.filter((user) => user.status === 'ACTIVE').length,
      fallbackUsers: users.filter(
        (user) => !explicitlyAssigned.has(user.email.toLowerCase()),
      ).length,
    };
  });

  console.log(
    `Service SAUGE configuré : ${summary.teams} activités, `
    + `${summary.users} comptes (${summary.activeUsers} actifs), `
    + `${summary.fallbackUsers} à affecter.`,
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
