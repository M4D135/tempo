import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { getTeamPlanningWorkspace, simulateTeamPlanningDraft } from '@/server/services/team-planning';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { getTeamRotationGroups, saveTeamRotationGroup, applyTeamRotationGroup } from '@/server/services/team-rotation-groups';
import { generateTeamPlanningDraft, saveTeamCycleAssignment, saveTeamPlanningConfig } from '@/server/services/team-planning';
import { civilDateToStorage } from '@/server/services/team-scope';

describe.skipIf(!process.env.DATABASE_URL)('groupes de rotation : transactions réelles et historique', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let foreignTeam = '';
  let manager: User; let a: User; let b: User; let outsider: User; let foreign: User; let admin: User;
  const start = addDays(todayISO(), 10);
  const end = addDays(start, 3);
  const settings = { ...defaultTeamPlanningSettings(addDays(start, -2)), mode: 'CYCLE' as const, respectHolidays: false,
    minRestMinutes: 0, maxWeekMinutes: 10080, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
    cycle: { anchorDate: addDays(start, -2), days: ['AM', 'PM', null] } };
  beforeEach(async () => {
    const key = `rotation-${randomUUID()}`;
    org = (await db.organization.create({ data: { slug: key, name: 'Organisation synthétique' } })).id;
    foreignOrg = (await db.organization.create({ data: { slug: `${key}-foreign`, name: 'Autre organisation synthétique' } })).id;
    const person = (name: string, organizationId = org) => db.user.create({ data: { organizationId, email: `${key}-${name}@example.invalid`, firstName: name, lastName: 'Synthétique' } });
    [manager, a, b, outsider, foreign] = await Promise.all([person('manager'), person('A'), person('B'), person('outsider'), person('foreign', foreignOrg)]);
    admin = await db.user.create({ data: { organizationId: org, email: `${key}-admin@example.invalid`, firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [{ userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }, { userId: manager.id, permission: 'team.manage', effect: 'DENY' }] });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: manager.id } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    await db.user.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { primaryTeamId: team } });
    await saveTeamPlanningConfig(manager, team, 0, start, settings);
  });
  afterEach(async () => {
    if (!org) return;
    const scope = { organizationId: { in: [org, foreignOrg] } };
    await db.notification.deleteMany({ where: { user: scope } });
    await db.auditEvent.deleteMany({ where: scope });
    await db.teamPlanningDraft.deleteMany({ where: scope });
    await db.teamCycleAssignment.deleteMany({ where: scope });
    await db.teamRotationApplication.deleteMany({ where: scope });
    await db.teamRotationGroup.deleteMany({ where: scope });
    await db.teamPlanningConfig.deleteMany({ where: scope });
    await db.user.updateMany({ where: scope, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: scope });
    await db.user.deleteMany({ where: scope });
    await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
    org = '';
  });
  const group = (userIds?: string[]) => saveTeamRotationGroup(manager, team, { name: 'Groupe A', userIds: userIds ?? [a.id, b.id] });
  const input = (g: { id: string; version: number }, extra: Record<string, unknown> = {}) => ({ groupId: g.id, expectedVersion: g.version, configVersion: 1, startDate: start, endDate: end, firstCycleDay: 2, positionCode: 'GENERAL', ...extra });

  it('arrête les nouvelles intentions de planning sans supprimer les groupes et brouillons existants', async () => {
    const g = await group();
    await applyTeamRotationGroup(manager, team, input(g));
    const draft = await generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
    const config = await getFeatureConfiguration(admin, { teamId: team });
    await updateFeatureConfiguration(admin, { teamId: team, expectedVersion: config.version, expectedOrganizationVersion: config.organizationVersion, changes: { team_planning: false } });
    await expect(generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 })).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(simulateTeamPlanningDraft(manager, draft.id, draft.version)).rejects.toMatchObject({ code: 'feature_disabled' });
    expect((await getTeamRotationGroups(manager, team)).groups).toHaveLength(1);
    expect((await getTeamPlanningWorkspace(manager, team, start, end)).drafts.map((row) => row.id)).toContain(draft.id);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(2);
  });

  it('enregistre un groupe vide, refuse de l’appliquer et réserve son nom dans l’équipe', async () => {
    const g = await group([]);
    expect((await getTeamRotationGroups(manager, team)).groups).toEqual([{ id: g.id, version: 1, name: 'Groupe A', active: true, userIds: [] }]);
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ code: 'empty_rotation_group' });
    await expect(saveTeamRotationGroup(manager, team, { name: ' GROUPE A ', userIds: [] })).rejects.toMatchObject({ code: 'rotation_group_name_used' });
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(0);
  });

  it('applique tout le groupe au premier jour choisi et le moteur génère ces affectations sans changer le publié', async () => {
    const published = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: start, endDate: end, status: 'PUBLISHED', configVersion: 1, settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: start, settings }] }, createdById: manager.id } });
    await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: published.id, userId: a.id, date: start, slotCode: 'AM', positionCode: 'GENERAL', startMinute: 540, endMinute: 720, timeZone: 'Europe/Paris', startsAt: new Date(`${start}T07:00:00Z`), endsAt: new Date(`${start}T10:00:00Z`), active: true } });
    const original = await db.teamShift.findMany({ where: { draftId: published.id } });
    const g = await group();
    const applied = await applyTeamRotationGroup(manager, team, input(g));
    expect(applied).toMatchObject({ count: 2, groupVersion: 2 });
    const assignments = await db.teamCycleAssignment.findMany({ where: { rotationApplicationId: applied.applicationId }, orderBy: { userId: 'asc' } });
    expect(assignments.map((row) => row.userId)).toEqual([a.id, b.id].sort());
    expect(assignments.every((row) => row.offset === 2 && row.startDate === start && row.endDate === end && row.version === 1)).toBe(true);
    const draft = await generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
    expect(await db.teamShift.findMany({ where: { draftId: draft.id, date: start }, select: { slotCode: true } })).toEqual([{ slotCode: 'PM' }, { slotCode: 'PM' }]);
    expect(await db.teamShift.findMany({ where: { draftId: published.id } })).toEqual(original);
    expect(await db.notification.count({ where: { user: { organizationId: org } } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'rotation_group.applied' } })).toBe(1);
  });

  it('conserve composition et nom historiques après recomposition ou archivage du groupe', async () => {
    const g = await group();
    const applied = await applyTeamRotationGroup(manager, team, input(g));
    const before = await db.teamRotationApplication.findUniqueOrThrow({ where: { id: applied.applicationId } });
    const assignments = await db.teamCycleAssignment.findMany({ where: { rotationApplicationId: applied.applicationId } });
    const changed = await saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: applied.groupVersion, name: 'Groupe B', userIds: [b.id], active: false });
    const state = await getTeamRotationGroups(manager, team);
    expect(state.groups[0]).toMatchObject({ name: 'Groupe B', active: false, version: changed.version, userIds: [b.id] });
    expect(state.history[0]).toMatchObject({ id: applied.applicationId, groupName: 'Groupe A', userIds: [a.id, b.id].sort(), assignmentCount: 2 });
    expect(await db.teamRotationApplication.findUniqueOrThrow({ where: { id: applied.applicationId } })).toEqual(before);
    expect(await db.teamCycleAssignment.findMany({ where: { rotationApplicationId: applied.applicationId } })).toEqual(assignments);
    await expect(applyTeamRotationGroup(manager, team, input({ id: g.id, version: changed.version }))).rejects.toMatchObject({ status: 403 });
  });

  it('annule toute application si une seule personne possède une affectation qui se chevauche', async () => {
    const g = await group();
    const manual = await saveTeamCycleAssignment(manager, team, { userId: b.id, startDate: addDays(start, 1), endDate: null, offset: 0, positionCode: 'GENERAL' });
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ code: 'overlapping_assignment' });
    expect(await db.teamCycleAssignment.findMany({ where: { organizationId: org }, select: { id: true } })).toEqual([{ id: manual.id }]);
    expect(await db.teamRotationApplication.count({ where: { organizationId: org } })).toBe(0);
    expect((await db.teamRotationGroup.findUniqueOrThrow({ where: { id: g.id } })).version).toBe(1);
  });

  it('archive le roster existant après transfert sans pouvoir y ajouter une personne extérieure', async () => {
    const g = await group();
    await db.user.update({ where: { id: b.id }, data: { primaryTeamId: null } });
    await expect(saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: 1, name: 'Groupe A', userIds: [a.id, b.id, outsider.id], active: false })).rejects.toMatchObject({ status: 403 });
    const archived = await saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: 1, name: 'Groupe A', userIds: [a.id, b.id], active: false });
    expect((await getTeamRotationGroups(manager, team)).groups[0]).toMatchObject({ active: false, userIds: [a.id, b.id].sort() });
    await expect(applyTeamRotationGroup(manager, team, input(archived))).rejects.toMatchObject({ status: 403 });
    await expect(saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: archived.version, name: 'Groupe A', userIds: [a.id, b.id], active: true })).rejects.toMatchObject({ status: 403 });
  });

  it('refuse un trou de rattachement puis applique une période couverte, y compris sans fin', async () => {
    await db.user.update({ where: { id: b.id }, data: { primaryTeamId: null } });
    const membership = await db.teamMembership.create({ data: { teamId: team, userId: b.id, startDate: civilDateToStorage(start), endDate: civilDateToStorage(addDays(start, 1)) } });
    const g = await group();
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ status: 403 });
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(0);
    await db.teamMembership.update({ where: { id: membership.id }, data: { endDate: null } });
    expect(await applyTeamRotationGroup(manager, team, input(g, { endDate: null }))).toMatchObject({ count: 2 });
    expect((await db.teamCycleAssignment.findMany({ where: { organizationId: org } })).every((row) => row.endDate === null)).toBe(true);
  });

  it('vérifie tenant, responsabilité réelle et comptes actifs côté serveur, même pour un superadmin', async () => {
    const g = await group();
    await expect(getTeamRotationGroups(a, team)).rejects.toMatchObject({ status: 403 });
    await expect(saveTeamRotationGroup(outsider, team, { name: 'X', userIds: [] })).rejects.toMatchObject({ status: 403 });
    await expect(saveTeamRotationGroup(manager, team, { name: 'X', userIds: [foreign.id] })).rejects.toMatchObject({ status: 404 });
    await expect(getTeamRotationGroups(admin, foreignTeam)).rejects.toMatchObject({ status: 404 });
    await expect(getTeamRotationGroups({ ...admin, organizationId: foreignOrg }, foreignTeam)).rejects.toMatchObject({ status: 403 });
    await expect(applyTeamRotationGroup(a, team, input(g))).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: b.id }, data: { status: 'DISABLED' } });
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ status: 403 });
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(0);
  });

  it('refuse versions périmées de composition et paramètres sans créer de données partielles', async () => {
    const g = await group();
    await saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: 1, name: 'Groupe A', userIds: [a.id] });
    await expect(applyTeamRotationGroup(manager, team, input(g))).rejects.toMatchObject({ code: 'stale_rotation_group' });
    await expect(saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: 1, name: 'X', userIds: [] })).rejects.toMatchObject({ code: 'stale_rotation_group' });
    await saveTeamPlanningConfig(manager, team, 1, start, settings);
    await expect(applyTeamRotationGroup(manager, team, input({ id: g.id, version: 2 }))).rejects.toMatchObject({ code: 'stale_config' });
    expect(await db.teamRotationApplication.count({ where: { organizationId: org } })).toBe(0);
  });

  it('une double application concurrente crée une seule série d’affectations', async () => {
    const g = await group();
    const results = await Promise.allSettled([applyTeamRotationGroup(manager, team, input(g)), applyTeamRotationGroup(manager, team, input(g))]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected').map((result) => result.reason.code)).toEqual(['stale_rotation_group']);
    expect(await db.teamRotationApplication.count({ where: { organizationId: org } })).toBe(1);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(2);
  });

  it('une édition concurrente du roster et son application produisent un historique complet ou un refus', async () => {
    const g = await group();
    const results = await Promise.allSettled([
      applyTeamRotationGroup(manager, team, input(g)),
      saveTeamRotationGroup(manager, team, { id: g.id, expectedVersion: g.version, name: 'Nouveau groupe', userIds: [a.id] }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const history = await db.teamRotationApplication.findMany({ where: { organizationId: org } });
    expect(history).toHaveLength(results[0].status === 'fulfilled' ? 1 : 0);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(history.length * 2);
    if (history.length) expect(history[0].snapshot).toEqual({ groupName: 'Groupe A', userIds: [a.id, b.id].sort() });
  });

  it('une affectation individuelle concurrente ne peut chevaucher l’application du groupe', async () => {
    const g = await group();
    const results = await Promise.allSettled([
      applyTeamRotationGroup(manager, team, input(g)),
      saveTeamCycleAssignment(manager, team, { userId: a.id, startDate: start, endDate: end, offset: 0, positionCode: 'GENERAL' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected').map((result) => result.reason.code)).toEqual(['overlapping_assignment']);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org, userId: a.id } })).toBe(1);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(results[0].status === 'fulfilled' ? 2 : 1);
  });

  it('deux créations concurrentes du même nom ne produisent qu’un groupe', async () => {
    const results = await Promise.allSettled([group(), group()]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected').map((result) => result.reason.code)).toEqual(['rotation_group_name_used']);
    expect(await db.teamRotationGroup.count({ where: { organizationId: org } })).toBe(1);
  });

  it('applique 500 personnes en un lot atomique sans publication ni notification', async () => {
    const ids = Array.from({ length: 500 }, () => randomUUID());
    await db.user.createMany({ data: ids.map((id, index) => ({ id, organizationId: org, email: `${id}@example.invalid`, firstName: `Lot${index}`, lastName: 'Synthétique', primaryTeamId: team })) });
    const g = await group(ids);
    expect(await applyTeamRotationGroup(manager, team, input(g))).toMatchObject({ count: 500 });
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(500);
    expect(await db.teamShift.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.notification.count({ where: { user: { organizationId: org } } })).toBe(0);
  });
});
