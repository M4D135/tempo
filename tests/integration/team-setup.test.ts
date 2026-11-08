import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getTeamSetup } from '@/server/services/team-setup';

describe.skipIf(!process.env.DATABASE_URL)('configuration guidée : périmètre et lecture sans écriture', () => {
  let organizationId: string; let otherOrg: string; let teamId: string; let otherTeam: string;
  let admin: User; let manager: User; let person: User;
  beforeEach(async () => {
    const key = randomUUID();
    organizationId = (await db.organization.create({ data: { name: 'Configuration synthétique', slug: key } })).id;
    otherOrg = (await db.organization.create({ data: { name: 'Autre entreprise', slug: `${key}-other` } })).id;
    [admin, manager, person] = await Promise.all(['admin', 'manager', 'person'].map((name) => db.user.create({ data: { organizationId, email: `${key}-${name}@example.invalid`, firstName: name, lastName: 'Test', isSuperAdmin: name === 'admin' } })));
    await db.userPermissionOverride.createMany({ data: [{ userId: manager.id, permission: 'team.manage', effect: 'DENY' }, { userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }] });
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe gérée', managerId: manager.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: otherOrg, name: 'Équipe étrangère' } })).id;
    await db.teamMembership.create({ data: { teamId, userId: person.id, startDate: new Date('2030-05-07T00:00:00Z'), endDate: new Date('2030-05-07T00:00:00Z') } });
  });
  afterEach(async () => {
    const scope = { organizationId: { in: [organizationId, otherOrg] } };
    await db.teamMembership.deleteMany({ where: { team: scope } });
    await db.team.deleteMany({ where: scope });
    await db.user.deleteMany({ where: scope });
    await db.organization.deleteMany({ where: { id: { in: [organizationId, otherOrg] } } });
  });
  it('réserve le diagnostic aux responsables du bon tenant', async () => {
    await expect(getTeamSetup(person, teamId, '2030-05-06')).rejects.toMatchObject({ status: 403 });
    await expect(getTeamSetup(admin, otherTeam, '2030-05-06')).rejects.toMatchObject({ status: 404 });
    await expect(getTeamSetup({ ...admin, organizationId: otherOrg }, otherTeam, '2030-05-06')).rejects.toMatchObject({ status: 403 });
    expect((await getTeamSetup(manager, teamId, '2030-05-06')).team.id).toBe(teamId);
  });
  it('relit le rattachement à la date demandée et ne crée aucun réglage ni audit', async () => {
    expect((await getTeamSetup(manager, teamId, '2030-05-06')).checks.find((check) => check.step === 'rotations')?.label).toBe('Aucun membre actif à cette date');
    expect((await getTeamSetup(manager, teamId, '2030-05-07')).checks.find((check) => check.step === 'rotations')?.label).toBe('Définir les horaires en premier');
    expect(await db.teamPlanningConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.teamAttendancePolicy.count({ where: { organizationId } })).toBe(0);
    expect(await db.teamFeatureConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.organizationFeatureConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
  });
});
