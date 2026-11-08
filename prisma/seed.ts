// Fixtures de développement : organisation NovaTech, équipes IT et comptes test.
// Les dates sont relatives à la date d'exécution pour rester pertinentes.
// Les flux récents passent par les vrais services (soumission, décision) :
// le seed est aussi un test de bout en bout du moteur.

import 'dotenv/config';
import { db } from '../src/server/db';
import { hashPassword } from '../src/server/auth-password';
import { randomDefaultAvatar } from '../src/server/default-avatar';
import { TEAM_AVATAR_EMOJIS } from '../src/server/default-team-avatar';
import { addDays, isoWeekday, todayISO, yearOf } from '../src/lib/dates';
import { frenchHolidays } from '../src/server/domain/french-holidays';
import { officialSchoolHolidayPeriods } from '../src/server/domain/school-holidays';
import { submitRequest, decideRequest, createRequest, requestCancellation } from '../src/server/services/leave-requests';
import { defaultPermissionsForRole, SYSTEM_ROLES } from '../src/server/acl/profiles';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';
import { purgeDevelopmentDatabase } from '../src/server/services/dev-purge';
import type { User } from '../src/generated/prisma/client';
import {
  DEFAULT_DAILY_MESSAGES,
  DEFAULT_DAILY_MESSAGES_ENABLED,
} from '../src/server/domain/tenant-template';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'tempo-dev';

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL manquant.');
  assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);

  const existing = await db.organization.findFirst();
  if (existing && process.env.TEMPO_DEV_SEED_FORCE !== '1') {
    console.log('seed dev : une organisation existe déjà — données conservées. Utilisez une nouvelle base vierge pour réinitialiser le jeu de test.');
    return;
  }

  console.log('seed: vérification de la base vierge…');
  // Aucun effacement implicite, même avec TEMPO_DEV_SEED_FORCE.
  await purgeDevelopmentDatabase(db);

  const today = todayISO();
  const year = yearOf(today);

  console.log('seed: organisation…');
  const org = await db.organization.create({
    data: {
      name: 'NovaTech',
      slug: 'novatech',
      locale: 'fr-FR',
      timezone: 'Europe/Paris',
      dailyMessagesEnabled: DEFAULT_DAILY_MESSAGES_ENABLED,
      schoolHolidaysZone: 'B',
      settings: { productName: 'Tempo', signature: 'Les congés, sans le tableur.' },
    },
  });
  await db.teamEventType.create({
    data: {
      organizationId: org.id,
      label: 'Événement d’équipe',
      emoji: '📅',
      color: '#5B5BD6',
      sortOrder: 100,
    },
  });
  await db.teamEventReminderOption.createMany({
    data: [
      { organizationId: org.id, daysBefore: 0, label: 'Le jour même', sortOrder: 10 },
      { organizationId: org.id, daysBefore: 1, label: '1 jour avant', sortOrder: 20 },
      { organizationId: org.id, daysBefore: 2, label: '2 jours avant', sortOrder: 30 },
      { organizationId: org.id, daysBefore: 7, label: '1 semaine avant', sortOrder: 40 },
      { organizationId: org.id, daysBefore: 14, label: '2 semaines avant', sortOrder: 50 },
    ],
  });

  // Jours fériés France sur trois ans
  const calendar = await db.holidayCalendar.create({
    data: {
      organizationId: org.id,
      name: 'France métropolitaine',
      countryCode: 'FR',
      zone: 'metropole',
      holidays: {
        create: [year - 1, year, year + 1].flatMap((y) =>
          frenchHolidays(y).map((holiday) => ({
            ...holiday,
            source: 'OFFICIAL_FR' as const,
          }))),
      },
    },
  });
  await db.schoolHolidayPeriod.createMany({
    data: [year - 1, year].flatMap((schoolYear) =>
      officialSchoolHolidayPeriods('B', schoolYear).map((period) => ({
        ...period,
        organizationId: org.id,
        zone: 'B',
        source: 'official_fr',
      }))),
  });

  const paris = await db.site.create({
    data: { organizationId: org.id, name: 'Paris', holidayCalendarId: calendar.id },
  });
  const lyon = await db.site.create({
    data: { organizationId: org.id, name: 'Lyon', holidayCalendarId: calendar.id },
  });

  // Rythmes de travail
  const fullTime = await db.workSchedule.create({
    data: {
      organizationId: org.id,
      name: 'Temps plein (lun–ven)',
      days: {
        create: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          working: weekday <= 5,
          morningWorking: weekday <= 5,
          afternoonWorking: weekday <= 5,
        })),
      },
    },
  });
  const partTime = await db.workSchedule.create({
    data: {
      organizationId: org.id,
      name: 'Temps partiel 80 % (sans mercredi)',
      days: {
        create: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          working: weekday <= 5 && weekday !== 3,
          morningWorking: weekday <= 5 && weekday !== 3,
          afternoonWorking: weekday <= 5 && weekday !== 3,
        })),
      },
    },
  });

  // Types d'absence + politiques
  console.log('seed: types et politiques…');
  const types = await Promise.all(
    [
      { code: 'CP', label: 'Congés payés', icon: 'sun', color: '#5457D6', description: 'Congés annuels', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 1 },
      { code: 'RTT', label: 'RTT', icon: 'clock', color: '#0EA5A0', description: 'Réduction du temps de travail', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 2 },
      { code: 'RECUP', label: 'Récupération', icon: 'rotate-ccw', color: '#7C5CE0', description: 'Heures ou jours à récupérer', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 3 },
      { code: 'CSS', label: 'Congé sans solde', icon: 'pause', color: '#8B8FA3', description: 'Absence non rémunérée', requiresBalance: false, countsAsRest: false, privacyLevel: 'PUBLIC', sortOrder: 4 },
      { code: 'MAL', label: 'Maladie', icon: 'heart-pulse', color: '#E05C6E', description: 'Arrêt maladie', requiresBalance: false, countsAsRest: false, privacyLevel: 'SENSITIVE', sortOrder: 5 },
      { code: 'FAM', label: 'Événement familial', icon: 'users', color: '#D68A2E', description: 'Mariage, naissance, deuil…', requiresBalance: false, countsAsRest: false, privacyLevel: 'MASKED', sortOrder: 6 },
      { code: 'FORM', label: 'Formation', icon: 'graduation-cap', color: '#2F7FD0', description: 'Formation professionnelle', requiresBalance: false, countsAsRest: false, privacyLevel: 'PUBLIC', sortOrder: 7 },
      { code: 'AUTRE', label: 'Autre absence', icon: 'circle-ellipsis', color: '#6B7180', description: 'Autre motif', requiresBalance: false, countsAsRest: false, privacyLevel: 'MASKED', sortOrder: 8 },
    ].map((t) =>
      db.leaveType.create({
        data: { ...t, organizationId: org.id, privacyLevel: t.privacyLevel as 'PUBLIC' | 'MASKED' | 'SENSITIVE' },
      }),
    ),
  );
  const byCode = Object.fromEntries(types.map((t) => [t.code, t]));

  await db.leavePolicy.createMany({
    data: [
      {
        leaveTypeId: byCode.CP.id, name: 'Politique CP', balanceRequired: true, allowNegative: false,
        reserveOnSubmit: true, minimumNoticeDays: 0, extraApprovalThresholdDays: 10, requireComment: false,
      },
      {
        leaveTypeId: byCode.RTT.id, name: 'Politique RTT', balanceRequired: true, allowNegative: true,
        negativeLimit: 1, reserveOnSubmit: true, minimumNoticeDays: 0, maximumConsecutiveDays: 5,
      },
      {
        leaveTypeId: byCode.RECUP.id, name: 'Politique récupération', balanceRequired: true,
        reserveOnSubmit: true,
      },
      {
        leaveTypeId: byCode.CSS.id, name: 'Politique sans solde', balanceRequired: false,
        reserveOnSubmit: false, minimumNoticeDays: 14, requireComment: false,
      },
      { leaveTypeId: byCode.MAL.id, name: 'Politique maladie', balanceRequired: false, reserveOnSubmit: false },
      { leaveTypeId: byCode.FAM.id, name: 'Politique événement familial', balanceRequired: false, reserveOnSubmit: false, requireComment: false },
      { leaveTypeId: byCode.FORM.id, name: 'Politique formation', balanceRequired: false, reserveOnSubmit: false },
      { leaveTypeId: byCode.AUTRE.id, name: 'Politique autre', balanceRequired: false, reserveOnSubmit: false, requireComment: false },
    ],
  });

  // Équipes
  console.log('seed: équipes et personnes…');
  const teamDefs = [
    { name: 'Plateforme', color: '#5457D6', minimumAvailable: 2, coverageMode: 'WARN' as const },
    { name: 'Support', color: '#0EA5A0', minimumAvailable: 2, coverageMode: 'BLOCK' as const },
    { name: 'Cybersécurité', color: '#E05C6E', minimumAvailable: 1, coverageMode: 'WARN' as const },
    { name: 'Data', color: '#D68A2E', minimumAvailable: 1, coverageMode: 'WARN' as const },
  ];
  const teams = await Promise.all(
    teamDefs.map((t, index) => db.team.create({
      data: {
        ...t,
        organizationId: org.id,
        avatarKind: 'EMOJI',
        avatarValue: TEAM_AVATAR_EMOJIS[index % TEAM_AVATAR_EMOJIS.length],
      },
    })),
  );
  const [plateforme, support, cyber, data] = teams;
  await db.dailyMessage.createMany({
    data: DEFAULT_DAILY_MESSAGES.map((message) => ({
      ...message,
      organizationId: org.id,
    })),
  });
  await db.dailyMessageConfig.createMany({
    data: teams.map((team) => ({
      organizationId: org.id,
      teamId: team.id,
    })),
  });

  const password = await hashPassword(DEV_SEED_PASSWORD);
  async function mkUser(input: {
    email: string; firstName: string; lastName: string; role?: 'EMPLOYEE' | 'MANAGER' | 'ADMIN' | 'AUDITOR';
    teamId?: string; managerId?: string; siteId?: string; scheduleId?: string; birthDate?: string;
  }): Promise<User> {
    const avatar = randomDefaultAvatar();
    return db.user.create({
      data: {
        organizationId: org.id,
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: `${input.firstName} ${input.lastName}`,
        birthDate: input.birthDate ?? null,
        // Les profils fictifs du jeu de développement sont explicitement opt-in.
        birthdayVisible: input.birthDate !== undefined,
        role: input.role ?? 'EMPLOYEE',
        passwordHash: password,
        // Les comptes de développement sont réinitialisés à chaque seed forcé.
        mustChangePassword: false,
        ...avatar,
        primaryTeamId: input.teamId ?? null,
        managerId: input.managerId ?? null,
        siteId: input.siteId ?? paris.id,
        workScheduleId: input.scheduleId ?? fullTime.id,
      },
    });
  }

  // ACL : profils système
  console.log('seed: rôles ACL…');
  const systemRoleIds: Record<string, string> = {};
  for (const sr of SYSTEM_ROLES) {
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
        sortOrder: ['ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'].indexOf(sr.legacyRole) * 100,
      },
    });
    systemRoleIds[sr.legacyRole] = role.id;
  }

  // Comptes de développement + effectif
  const admin = await mkUser({ email: 'admin@tempo.local', firstName: 'Claire', lastName: 'Fontaine', role: 'ADMIN', birthDate: '1985-01-14' });
  const manager = await mkUser({ email: 'manager@tempo.local', firstName: 'Nicolas', lastName: 'Bertrand', role: 'MANAGER', teamId: plateforme.id, managerId: admin.id, birthDate: '1987-08-12' });
  const manager2 = await mkUser({ email: 'sophie.marchand@tempo.local', firstName: 'Sophie', lastName: 'Marchand', role: 'MANAGER', teamId: support.id, managerId: admin.id, birthDate: '1990-04-03' });
  const employee = await mkUser({ email: 'collaborateur@tempo.local', firstName: 'Léa', lastName: 'Robin', teamId: plateforme.id, managerId: manager.id, birthDate: '1994-08-17' });
  const auditor = await mkUser({ email: 'auditeur@tempo.local', firstName: 'Marc', lastName: 'Ferrand', role: 'AUDITOR', birthDate: '1978-11-26' });

  const nino = await mkUser({ email: 'hugo.vincent@tempo.local', firstName: 'Hugo', lastName: 'Vincent', teamId: plateforme.id, managerId: manager.id, birthDate: '1992-02-29' });
  const awa = await mkUser({ email: 'camille.roux@tempo.local', firstName: 'Camille', lastName: 'Roux', teamId: plateforme.id, managerId: manager.id, birthDate: '1993-06-08' });
  const theo = await mkUser({ email: 'theo.lambert@tempo.local', firstName: 'Théo', lastName: 'Lambert', teamId: plateforme.id, managerId: manager.id, scheduleId: partTime.id, birthDate: '1996-10-21' });
  const ines = await mkUser({ email: 'julie.mercier@tempo.local', firstName: 'Julie', lastName: 'Mercier', teamId: support.id, managerId: manager2.id, birthDate: '1990-12-05' });
  const bruno = await mkUser({ email: 'bruno.petit@tempo.local', firstName: 'Bruno', lastName: 'Petit', teamId: support.id, managerId: manager2.id, birthDate: '1984-03-19' });
  const jade = await mkUser({ email: 'jade.morel@tempo.local', firstName: 'Jade', lastName: 'Morel', teamId: support.id, managerId: manager2.id, siteId: lyon.id, birthDate: '1997-07-30' });
  const omar = await mkUser({ email: 'antoine.leroy@tempo.local', firstName: 'Antoine', lastName: 'Leroy', teamId: cyber.id, managerId: manager.id, birthDate: '1989-09-11' });
  const elsa = await mkUser({ email: 'sarah.lemoine@tempo.local', firstName: 'Sarah', lastName: 'Lemoine', teamId: data.id, managerId: manager2.id, birthDate: '1995-05-24' });

  await db.team.update({ where: { id: plateforme.id }, data: { managerId: manager.id } });
  await db.team.update({ where: { id: support.id }, data: { managerId: manager2.id } });
  await db.team.update({ where: { id: cyber.id }, data: { managerId: manager.id } });
  await db.team.update({ where: { id: data.id }, data: { managerId: manager2.id } });

  // Assigner les rôles ACL aux utilisateurs selon leur rôle legacy
  const allUsers = [admin, manager, manager2, employee, auditor, nino, awa, theo, ines, bruno, jade, omar, elsa];
  for (const u of allUsers) {
    const roleId = systemRoleIds[u.role];
    if (roleId) {
      await db.userAclRole.create({ data: { userId: u.id, roleId } }).catch(() => {});
    }
  }
  // Super-admin pour le compte admin
  await db.user.update({ where: { id: admin.id }, data: { isSuperAdmin: true } });

  // Compétences critiques
  console.log('seed: compétences…');
  const k8s = await db.skill.create({
    data: { organizationId: org.id, name: 'Kubernetes', description: 'Administration du cluster', criticality: 3, minimumAvailable: 1, mode: 'WARN' },
  });
  const pgSkill = await db.skill.create({
    data: { organizationId: org.id, name: 'PostgreSQL', description: 'Bases de données de production', criticality: 3, minimumAvailable: 1, mode: 'WARN' },
  });
  const reseau = await db.skill.create({
    data: { organizationId: org.id, name: 'Réseau', description: 'Infrastructure réseau et VPN', criticality: 2, minimumAvailable: 1, mode: 'WARN' },
  });
  const n3 = await db.skill.create({
    data: { organizationId: org.id, name: 'Support N3', description: 'Escalade niveau 3', criticality: 2, minimumAvailable: 1, mode: 'BLOCK' },
  });
  await db.userSkill.createMany({
    data: [
      { userId: employee.id, skillId: k8s.id, primary: true },
      { userId: nino.id, skillId: k8s.id, primary: false },
      { userId: awa.id, skillId: pgSkill.id, primary: true },
      { userId: employee.id, skillId: pgSkill.id, primary: false },
      { userId: omar.id, skillId: reseau.id, primary: true },
      { userId: bruno.id, skillId: n3.id, primary: true },
      { userId: ines.id, skillId: n3.id, primary: false },
    ],
  });

  // Soldes : allocations année courante et suivante
  console.log('seed: soldes…');
  const everyone = [manager, manager2, employee, nino, awa, theo, ines, bruno, jade, omar, elsa, admin];
  for (const u of everyone) {
    for (const y of [year, year + 1]) {
      for (const [typeId, qty] of [
        [byCode.CP.id, 25],
        [byCode.RTT.id, 10],
        [byCode.RECUP.id, 0],
      ] as const) {
        const account = await db.leaveBalanceAccount.create({
          data: { userId: u.id, leaveTypeId: typeId, periodStart: `${y}-01-01`, periodEnd: `${y}-12-31` },
        });
        if (qty > 0) {
          await db.leaveBalanceTransaction.create({
            data: {
              accountId: account.id, type: 'ALLOCATION', quantity: qty,
              effectiveDate: `${y}-01-01`, reason: `Allocation annuelle ${y}`, createdById: admin.id,
            },
          });
        }
      }
    }
  }
  // Un peu de récupération pour Léa + un report CP pour Théo
  const leaRecup = await db.leaveBalanceAccount.findUniqueOrThrow({
    where: { userId_leaveTypeId_periodStart: { userId: employee.id, leaveTypeId: byCode.RECUP.id, periodStart: `${year}-01-01` } },
  });
  await db.leaveBalanceTransaction.create({
    data: { accountId: leaRecup.id, type: 'ALLOCATION', quantity: 2, effectiveDate: today, reason: 'Astreinte du 14 juillet', createdById: admin.id },
  });
  const theoCp = await db.leaveBalanceAccount.findUniqueOrThrow({
    where: { userId_leaveTypeId_periodStart: { userId: theo.id, leaveTypeId: byCode.CP.id, periodStart: `${year}-01-01` } },
  });
  await db.leaveBalanceTransaction.create({
    data: { accountId: theoCp.id, type: 'CARRYOVER', quantity: 3, effectiveDate: `${year}-01-01`, reason: `Report ${year - 1}`, createdById: admin.id },
  });

  // Période sensible + délégation
  const sp = await db.sensitivePeriod.create({
    data: {
      organizationId: org.id,
      title: 'Migration ERP — gel des changements',
      description: 'Bascule du nouvel ERP : présence renforcée attendue côté Plateforme.',
      startDate: addDays(today, 20),
      endDate: addDays(today, 27),
      mode: 'WARN',
    },
  });
  await db.sensitivePeriodTeam.create({ data: { sensitivePeriodId: sp.id, teamId: plateforme.id } });

  await db.delegation.create({
    data: {
      delegatorId: manager2.id,
      delegateId: manager.id,
      startsAt: new Date(Date.now() - 86400_000),
      endsAt: new Date(Date.now() + 7 * 86400_000),
      active: true,
    },
  });

  // ── Demandes via les vrais services (test de bout en bout) ────────────────
  console.log('seed: demandes…');

  // Premier lundi ouvré non férié à partir de `from`, avec fenêtre de jours ouvrés non fériés si nécessaire.
  async function nextWorkingMonday(from: string, consecutiveDays = 1): Promise<string> {
    const holidays = new Set((await db.holiday.findMany({ where: { holidayCalendar: { organizationId: org.id } }, select: { date: true } })).map((holiday) => holiday.date));
    let start = from;
    while (Number(new Date(`${start}T00:00:00Z`).getUTCDay()) !== 1) start = addDays(start, 1);
    for (let shift = 0; shift < 365; shift += 7) {
      const candidate = addDays(start, shift);
      const dates = Array.from({ length: consecutiveDays }, (_, index) => addDays(candidate, index));
      if (dates.every((date) => isoWeekday(date) <= 5 && !holidays.has(date))) return candidate;
    }
    throw new Error('Aucun lundi ouvré non férié disponible pour le seed.');
  }

  // 1. Léa : demande approuvée à venir (lun → ven dans ~5 semaines)
  const leaStart = await nextWorkingMonday(addDays(today, 33), 5);
  const r1 = await createRequest(employee, {
    leaveTypeId: byCode.CP.id, startDate: leaStart, endDate: addDays(leaStart, 4),
    startPart: 'FULL', endPart: 'FULL',
    publicComment: 'Vacances en famille.', backupUserId: nino.id,
    handoverNote: 'Nino reprend l’astreinte Kubernetes. Tickets urgents réassignés.',
  });
  await submitRequest(employee, r1.id);
  await decideRequest(manager, r1.id, (await db.leaveRequest.findUniqueOrThrow({ where: { id: r1.id } })).version, 'approve', 'Bon repos !');

  // 2. Léa : demande en attente (2 jours dans ~2 semaines)
  const leaStart2 = await nextWorkingMonday(addDays(today, 12), 2);
  const r2 = await createRequest(employee, {
    leaveTypeId: byCode.RTT.id, startDate: leaStart2, endDate: addDays(leaStart2, 1),
    startPart: 'FULL', endPart: 'FULL', publicComment: 'Pont personnel.',
  });
  await submitRequest(employee, r2.id);

  // 3. Nino : demande en attente qui chevauche la période sensible (alerte pour le manager)
  const ninoStart = addDays(today, 21);
  const r3 = await createRequest(nino, {
    leaveTypeId: byCode.CP.id, startDate: ninoStart, endDate: addDays(ninoStart, 3),
    startPart: 'FULL', endPart: 'FULL', publicComment: 'Long week-end prolongé.',
  });
  await submitRequest(nino, r3.id);

  // 4. Awa : demi-journée approuvée la semaine prochaine
  const awaDate = await nextWorkingMonday(addDays(today, 5), 1);
  const r4 = await createRequest(awa, {
    leaveTypeId: byCode.RTT.id, startDate: awaDate, endDate: awaDate,
    startPart: 'AFTERNOON', endPart: 'AFTERNOON', publicComment: 'Rendez-vous administratif.',
  });
  await submitRequest(awa, r4.id);
  await decideRequest(manager, r4.id, (await db.leaveRequest.findUniqueOrThrow({ where: { id: r4.id } })).version, 'approve');

  // 5. Théo (temps partiel) : demande refusée
  const theoStart = await nextWorkingMonday(addDays(today, 8), 5);
  const r5 = await createRequest(theo, {
    leaveTypeId: byCode.CP.id, startDate: theoStart, endDate: addDays(theoStart, 4),
    startPart: 'FULL', endPart: 'FULL', publicComment: 'Semaine de randonnée.',
  });
  await submitRequest(theo, r5.id);
  await decideRequest(
    manager, r5.id,
    (await db.leaveRequest.findUniqueOrThrow({ where: { id: r5.id } })).version,
    'reject', 'Deux membres de l’équipe sont déjà absents cette semaine-là — peux-tu décaler d’une semaine ?',
  );

  // 6. Inès : demande approuvée par la délégation (Sophie → Karim), puis demande d'annulation
  const inesStart = await nextWorkingMonday(addDays(today, 15), 3);
  const r6 = await createRequest(ines, {
    leaveTypeId: byCode.CP.id, startDate: inesStart, endDate: addDays(inesStart, 2),
    startPart: 'FULL', endPart: 'FULL', publicComment: 'Déménagement.',
  });
  await submitRequest(ines, r6.id);
  await decideRequest(manager, r6.id, (await db.leaveRequest.findUniqueOrThrow({ where: { id: r6.id } })).version, 'approve');
  await requestCancellation(ines, r6.id);

  // 7. Léa : brouillon en cours
  const leaDraftStart = await nextWorkingMonday(addDays(today, 60), 1);
  await createRequest(employee, {
    leaveTypeId: byCode.CP.id,
    startDate: leaDraftStart, endDate: addDays(leaDraftStart, 9),
    startPart: 'FULL', endPart: 'FULL',
  });

  // 8. Historique : absences passées approuvées (créées directement, hors services)
  console.log('seed: historique…');
  async function pastApproved(u: User, typeCode: string, start: string, end: string, qty: number) {
    const req = await db.leaveRequest.create({
      data: {
        organizationId: org.id, userId: u.id, leaveTypeId: byCode[typeCode].id,
        startDate: start, endDate: end, startPart: 'FULL', endPart: 'FULL',
        chargedQuantity: qty, status: 'APPROVED',
        submittedAt: new Date(`${addDays(start, -20)}T09:00:00Z`),
        decidedAt: new Date(`${addDays(start, -18)}T09:00:00Z`),
        version: 2,
      },
    });
    const account = await db.leaveBalanceAccount.findFirst({
      where: { userId: u.id, leaveTypeId: byCode[typeCode].id, periodStart: `${yearOf(start)}-01-01` },
    });
    if (account) {
      await db.leaveBalanceTransaction.create({
        data: { accountId: account.id, requestId: req.id, type: 'CONSUMPTION', quantity: -qty, effectiveDate: start, createdById: u.managerId ?? admin.id },
      });
    }
    await db.approvalStep.create({
      data: {
        leaveRequestId: req.id, sequence: 1, approverUserId: u.managerId ?? admin.id,
        status: 'APPROVED', actedById: u.managerId ?? admin.id,
        actedAt: new Date(`${addDays(start, -18)}T09:00:00Z`), requestVersion: 1,
      },
    });
    await db.leaveRequestEvent.createMany({
      data: [
        { requestId: req.id, type: 'submitted', actorId: u.id, createdAt: new Date(`${addDays(start, -20)}T09:00:00Z`) },
        { requestId: req.id, type: 'approved', actorId: u.managerId ?? admin.id, createdAt: new Date(`${addDays(start, -18)}T09:00:00Z`) },
      ],
    });
  }
  await pastApproved(employee, 'CP', addDays(today, -75), addDays(today, -69), 5);
  await pastApproved(employee, 'RTT', addDays(today, -30), addDays(today, -30), 1);
  await pastApproved(manager, 'CP', addDays(today, -50), addDays(today, -46), 3);
  await pastApproved(bruno, 'CP', addDays(today, -40), addDays(today, -36), 3);
  await pastApproved(jade, 'RTT', addDays(today, -12), addDays(today, -11), 2);
  await pastApproved(omar, 'CP', addDays(today, -20), addDays(today, -16), 3);

  // 9. Demande de compte en attente (fixture du flux d'inscription)
  await db.accountRequest.create({
    data: {
      organizationId: org.id,
      email: 'paul.girard@novatech.example',
      firstName: 'Paul',
      lastName: 'Girard',
      message: 'Nouveau développeur dans l’équipe Data à partir du mois prochain.',
    },
  });

  console.log('seed: terminé.');
  console.log(`
Comptes de développement (mot de passe : ${DEV_SEED_PASSWORD}) :
  admin@tempo.local          Claire Fontaine — administratrice
  manager@tempo.local        Nicolas Bertrand — manager Plateforme
  collaborateur@tempo.local  Léa Robin — collaboratrice Plateforme
  auditeur@tempo.local       Marc Ferrand — auditeur lecture seule
`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
