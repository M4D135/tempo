// Lot 18 (rapport F, « Faits demandés ») : la barre mobile propose la
// badgeuse aux personnes dont l'équipe a le pointage web à la date du jour,
// selon la règle datée de l'équipe et ses modules, dans leur organisation.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { personalWebClockTeam } from '@/server/services/attendance';

const hasPersonalWebClock = async (actor: SafeUser, now: Date) => (await personalWebClockTeam(actor, now)) !== null;

const run = `mobile-clock-${randomUUID()}`;
const date = '2030-01-08'; // mardi, choisi explicitement
const at = (day: string) => new Date(`${day}T10:00:00Z`);

describe.skipIf(!process.env.DATABASE_URL)('badgeuse dans la barre mobile', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let quietTeam = ''; let foreignTeam = '';
  let manager: SafeUser; let member: SafeUser; let formerMember: SafeUser; let outsider: SafeUser; let quietMember: SafeUser; let strayed: SafeUser; let mixed: SafeUser;
  const person = (key: string, organizationId = org) => db.user.create({ data: { organizationId, email: `${run}-${key}@example.invalid`, firstName: key, lastName: 'Synthétique' } });
  const policy = (teamId: string, organizationId: string, effectiveFrom: string, version: number, webClockEnabled = true) => db.teamAttendancePolicy.create({ data: {
    organizationId, teamId, createdById: manager.id, effectiveFrom, version, timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled,
  } });

  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-autre`, slug: `${run}-autre` } })).id;
    manager = await person('responsable');
    team = (await db.team.create({ data: { organizationId: org, name: 'Atelier synthétique', managerId: manager.id } })).id;
    quietTeam = (await db.team.create({ data: { organizationId: org, name: 'Bureau synthétique', managerId: manager.id } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    member = await db.user.update({ where: { id: (await person('membre')).id }, data: { primaryTeamId: team } });
    formerMember = await person('ancien');
    await db.teamMembership.create({ data: { teamId: team, userId: formerMember.id, startDate: new Date('2029-01-01T00:00:00Z'), endDate: new Date('2030-01-05T00:00:00Z') } });
    outsider = await person('sans-equipe');
    quietMember = await db.user.update({ where: { id: (await person('bureau')).id }, data: { primaryTeamId: quietTeam } });
    // Donnée incohérente : équipe principale prise dans une autre organisation.
    strayed = await db.user.update({ where: { id: (await person('egare')).id }, data: { primaryTeamId: foreignTeam } });
    // Équipe principale sans pointage web, rattachement secondaire qui l'a.
    mixed = await db.user.update({ where: { id: (await person('mixte')).id }, data: { primaryTeamId: quietTeam } });
    await db.teamMembership.create({ data: { teamId: team, userId: mixed.id } });
    await policy(team, org, '2029-01-01', 1);
    await policy(quietTeam, org, '2029-01-01', 1, false);
    await policy(foreignTeam, foreignOrg, '2029-01-01', 1);
  });

  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.teamFeatureConfig.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where });
    await db.teamMembership.deleteMany({ where: { teamId: { in: [team, quietTeam, foreignTeam] } } });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });

  it('la propose au membre d’une équipe dont la règle du jour autorise le pointage web', async () => {
    expect(await hasPersonalWebClock(member, at(date))).toBe(true);
  });

  it('ne la propose ni au responsable non membre, ni à un ancien membre, ni sans équipe', async () => {
    expect(await hasPersonalWebClock(manager, at(date))).toBe(false);
    expect(await hasPersonalWebClock(formerMember, at(date))).toBe(false);
    // Pendant son rattachement, la même personne y avait droit.
    expect(await hasPersonalWebClock(formerMember, at('2030-01-04'))).toBe(true);
    expect(await hasPersonalWebClock(outsider, at(date))).toBe(false);
  });

  it('ne la propose pas quand la règle de l’équipe n’autorise pas le pointage web', async () => {
    expect(await hasPersonalWebClock(quietMember, at(date))).toBe(false);
  });

  it('suit la révision applicable à la date du jour', async () => {
    const created = [
      await policy(team, org, '2030-01-09', 2, false),
      await policy(team, org, '2030-01-10', 3, true),
    ];
    try {
      expect(await hasPersonalWebClock(member, at('2030-01-08'))).toBe(true);
      expect(await hasPersonalWebClock(member, at('2030-01-09'))).toBe(false);
      expect(await hasPersonalWebClock(member, at('2030-01-10'))).toBe(true);
      // Avant la première règle de l’équipe, rien n’est proposé.
      expect(await hasPersonalWebClock(member, at('2028-12-31'))).toBe(false);
    } finally {
      await db.teamAttendancePolicy.deleteMany({ where: { id: { in: created.map((row) => row.id) } } });
    }
  });

  it.each(['attendance', 'attendance_web'] as const)('respecte le module %s de l’équipe', async (key) => {
    await db.teamFeatureConfig.create({ data: { organizationId: org, teamId: team, overrides: { [key]: false } } });
    try {
      expect(await hasPersonalWebClock(member, at(date))).toBe(false);
    } finally {
      await db.teamFeatureConfig.deleteMany({ where: { teamId: team } });
    }
  });

  it('désigne l’équipe à ouvrir quand l’équipe principale n’a pas le pointage web (relecture)', async () => {
    // L'équipe principale est celle que la badgeuse ouvre déjà par défaut.
    expect(await personalWebClockTeam(member, at(date))).toEqual({ teamId: team, primary: true });
    // Sinon le lien de la barre doit désigner l'équipe qui a le pointage web.
    expect(await personalWebClockTeam(mixed, at(date))).toEqual({ teamId: team, primary: false });
  });

  it('ignore une équipe d’une autre organisation', async () => {
    expect(await hasPersonalWebClock(strayed, at(date))).toBe(false);
  });
});
