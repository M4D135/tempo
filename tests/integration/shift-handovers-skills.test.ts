import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { saveShiftHandover, publishShiftHandover, getShiftHandoverWorkspace, acknowledgeShiftHandover, listShiftHandoverTeams, withdrawShiftHandoverRevision, handoverContentDigest } from '@/server/services/shift-handovers';
import { listPlanningTeams } from '@/server/services/team-planning';
import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { saveSkillDefinition, updateSkillValidity } from '@/server/services/skills-validity';
import { skillValidOn } from '@/server/domain/skills-validity';

describe.skipIf(!process.env.DATABASE_URL)('relève et compétences datées — transactions et isolation réelles', () => {
  let org = ''; let otherOrg = ''; let team = ''; let otherTeam = ''; let admin: User; let employee: User; let outsider: User; let stranger: User;
  const date = addDays(todayISO(), 1);
  const content = { title: 'Relève synthétique de nuit', instructions: 'Surveiller la cuve fictive.', incidents: '', followUp: 'Contrôler le relevé demain.' };
  const configure = async (enabled: boolean) => {
    const config = await getFeatureConfiguration(admin);
    await updateFeatureConfiguration(admin, { expectedVersion: config.version, changes: { shift_handovers: enabled } });
  };
  beforeEach(async () => {
    const key = randomUUID();
    org = (await db.organization.create({ data: { name: 'Relèves synthétiques', slug: `handover-${key}` } })).id;
    otherOrg = (await db.organization.create({ data: { name: 'Entreprise synthétique étrangère', slug: `handover-other-${key}` } })).id;
    [admin, employee, outsider] = await Promise.all(['admin', 'employee', 'outsider'].map((name) => db.user.create({ data: { organizationId: org, email: `${name}-${key}@example.invalid`, firstName: name, lastName: 'Synthétique', isSuperAdmin: name === 'admin' } })));
    stranger = await db.user.create({ data: { organizationId: otherOrg, email: `stranger-${key}@example.invalid`, firstName: 'Stranger', lastName: 'Synthétique', isSuperAdmin: true } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe de relève' } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: otherOrg, name: 'Équipe étrangère' } })).id;
    await db.user.update({ where: { id: employee.id }, data: { primaryTeamId: team } });
    await db.userPermissionOverride.createMany({ data: [{ userId: employee.id, permission: 'calendar.view.team', effect: 'ALLOW' }, { userId: employee.id, permission: 'team.manage', effect: 'DENY' },
      { userId: outsider.id, permission: 'calendar.view.all', effect: 'DENY' }, { userId: outsider.id, permission: 'team.manage', effect: 'DENY' }] });
    await configure(true);
  });
  afterEach(async () => {
    const scope = { organizationId: { in: [org, otherOrg] } };
    await db.shiftHandover.deleteMany({ where: scope });
    await db.userSkillRevision.deleteMany({ where: scope });
    await db.userSkill.deleteMany({ where: { skill: scope } });
    await db.skill.deleteMany({ where: scope });
    await db.notification.deleteMany({ where: { user: scope } });
    await db.userPermissionOverride.deleteMany({ where: { user: scope } });
    await db.auditEvent.deleteMany({ where: scope });
    await db.user.updateMany({ where: scope, data: { primaryTeamId: null } });
    await db.teamShift.deleteMany({ where: scope });
    await db.teamPlanningDraft.deleteMany({ where: scope });
    await db.team.deleteMany({ where: scope });
    await db.user.deleteMany({ where: scope });
    await db.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
  });

  it('cache les brouillons puis conserve chaque texte publié et sa lecture explicite', async () => {
    const saved = await saveShiftHandover(admin, team, { workDate: date, content });
    expect((await getShiftHandoverWorkspace(employee, team, date)).notes).toHaveLength(0);
    const published = await publishShiftHandover(admin, saved.id, 1);
    const first = (await getShiftHandoverWorkspace(employee, team, date)).notes[0].revisions[0];
    expect(first.instructions).toBe(content.instructions);
    expect(first.readAt).toBeNull();
    expect(await db.shiftHandoverRead.count({ where: { revisionId: published.id } })).toBe(0);
    await expect(acknowledgeShiftHandover(employee, first.id, 'autre-texte')).rejects.toMatchObject({ code: 'unread_handover' });
    await acknowledgeShiftHandover(employee, first.id, first.digest);
    expect(await acknowledgeShiftHandover(employee, first.id, first.digest)).toEqual({ replayed: true });
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'shift_handover.read' } })).toBe(1);
    await saveShiftHandover(admin, team, { id: saved.id, expectedVersion: 1, workDate: date, content: { ...content, instructions: 'Nouvelle consigne fictive.' } });
    expect((await getShiftHandoverWorkspace(employee, team, date)).notes[0].revisions[0].instructions).toBe(content.instructions);
    await publishShiftHandover(admin, saved.id, 2);
    const versions = (await getShiftHandoverWorkspace(employee, team, date)).notes[0].revisions;
    expect(versions.map((revision) => revision.version)).toEqual([2, 1]);
    expect(versions[0].readAt).toBeNull();
    expect(versions[1].readAt).not.toBeNull();
    expect(versions[1].instructions).toBe(content.instructions);
    expect(await publishShiftHandover(admin, saved.id, 2)).toMatchObject({ replayed: true });
    expect(await db.notification.count({ where: { userId: employee.id, type: 'shift_handover_published' } })).toBe(2);
  });

  // Constat G9 (suite) : un responsable retire une version publiée ; elle n'est
  // plus servie à l'équipe, l'audit garde la trace sans le texte.
  it('retire une version publiée, auditée, et ne la sert plus à l’équipe', async () => {
    const saved = await saveShiftHandover(admin, team, { workDate: date, content });
    const published = await publishShiftHandover(admin, saved.id, 1);
    await expect(withdrawShiftHandoverRevision(employee, published.id)).rejects.toMatchObject({ status: 403 });
    await withdrawShiftHandoverRevision(admin, published.id);
    expect((await getShiftHandoverWorkspace(employee, team, date)).notes).toHaveLength(0);
    expect((await getShiftHandoverWorkspace(admin, team, date)).notes[0].revisions[0]).toMatchObject({ id: published.id, withdrawnAt: expect.any(String) });
    await expect(acknowledgeShiftHandover(employee, published.id, handoverContentDigest({ ...content, slotCode: null, slotLabel: null }))).rejects.toMatchObject({ status: 404 });
    await expect(withdrawShiftHandoverRevision(admin, published.id)).rejects.toMatchObject({ code: 'handover_withdrawn', status: 409 });
    const events = await db.auditEvent.findMany({ where: { organizationId: org, action: 'shift_handover.withdrawn' } });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0].data)).not.toContain(content.instructions);
  });

  it('réserve le cahier de relève à l’équipe : calendar.view.all ne suffit plus (décision D3)', async () => {
    const make = (name: string) => db.user.create({ data: { organizationId: org, email: `${name}-${randomUUID()}@example.invalid`, firstName: name, lastName: 'Synthétique' } });
    const [viewer, onDuty] = await Promise.all([make('viewer'), make('onduty')]);
    await db.userPermissionOverride.createMany({ data: [{ userId: viewer.id, permission: 'calendar.view.all', effect: 'ALLOW' }, { userId: viewer.id, permission: 'team.manage', effect: 'DENY' },
      { userId: onDuty.id, permission: 'calendar.view.all', effect: 'DENY' }, { userId: onDuty.id, permission: 'team.manage', effect: 'DENY' }] });
    // Hors équipe, mais en service publié ce jour-là dans l'équipe.
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: admin.id, publishedById: admin.id, publishedAt: new Date() } });
    await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: onDuty.id, date, slotCode: 'J', positionCode: 'TEST', startMinute: 480, endMinute: 960, endDayOffset: 0, timeZone: 'Europe/Paris', startsAt: new Date(`${date}T07:00:00Z`), endsAt: new Date(`${date}T15:00:00Z`), active: true } });
    const saved = await saveShiftHandover(admin, team, { workDate: date, content });
    await publishShiftHandover(admin, saved.id, 1);
    await expect(getShiftHandoverWorkspace(viewer, team, date)).rejects.toMatchObject({ status: 403 });
    expect((await listShiftHandoverTeams(viewer)).map((row) => row.id)).not.toContain(team);
    expect((await listPlanningTeams(viewer)).map((row) => row.id)).toContain(team);
    expect(await db.notification.count({ where: { userId: viewer.id, type: 'shift_handover_published' } })).toBe(0);
    expect((await getShiftHandoverWorkspace(employee, team, date)).notes).toHaveLength(1);
    expect((await getShiftHandoverWorkspace(onDuty, team, date)).notes).toHaveLength(1);
    expect((await listShiftHandoverTeams(onDuty)).map((row) => row.id)).toContain(team);
  });

  it('refuse un tenant étranger, le faux tenant superadmin, le salarié rédacteur et les écritures périmées', async () => {
    await expect(saveShiftHandover(employee, team, { workDate: date, content })).rejects.toMatchObject({ status: 403 });
    await expect(saveShiftHandover(admin, otherTeam, { workDate: date, content })).rejects.toMatchObject({ status: 404 });
    await expect(saveShiftHandover({ ...stranger, organizationId: org }, team, { workDate: date, content })).rejects.toMatchObject({ status: 404 });
    const saved = await saveShiftHandover(admin, team, { workDate: date, content });
    await saveShiftHandover(admin, team, { id: saved.id, expectedVersion: 1, workDate: date, content: { ...content, title: 'Version suivante' } });
    await expect(publishShiftHandover(admin, saved.id, 1)).rejects.toMatchObject({ code: 'stale_handover' });
    await expect(saveShiftHandover(admin, team, { id: saved.id, expectedVersion: 1, workDate: date, content })).rejects.toMatchObject({ code: 'stale_handover' });
    await db.user.update({ where: { id: admin.id }, data: { status: 'DISABLED' } });
    await expect(publishShiftHandover(admin, saved.id, 2)).rejects.toMatchObject({ status: 403 });
  });

  it('garde le publié et sa lecture quand le module est coupé, sans autoriser de nouvelle relève', async () => {
    const saved = await saveShiftHandover(admin, team, { workDate: date, content });
    await publishShiftHandover(admin, saved.id, 1);
    await configure(false);
    await expect(saveShiftHandover(admin, team, { workDate: date, content })).rejects.toMatchObject({ code: 'feature_disabled' });
    const workspace = await getShiftHandoverWorkspace(employee, team, date);
    expect(workspace.enabled).toBe(false);
    const revision = workspace.notes[0].revisions[0];
    await acknowledgeShiftHandover(employee, revision.id, revision.digest);
    await expect(acknowledgeShiftHandover(outsider, revision.id, revision.digest)).rejects.toMatchObject({ status: 403 });
    await expect(acknowledgeShiftHandover(stranger, revision.id, revision.digest)).rejects.toMatchObject({ status: 404 });
  });

  it('borne la relève au service réellement publié et photographie son libellé', async () => {
    await expect(saveShiftHandover(admin, team, { workDate: date, slotCode: 'N', content })).rejects.toMatchObject({ code: 'invalid_handover_slot' });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: admin.id } });
    await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: employee.id, date, slotCode: 'N', positionCode: 'P', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0, timeZone: 'Europe/Paris', startsAt: new Date(`${date}T20:00:00Z`), endsAt: new Date(`${addDays(date, 1)}T04:00:00Z`), requiredSkillIds: [], active: true } });
    const saved = await saveShiftHandover(admin, team, { workDate: date, slotCode: 'N', content });
    await publishShiftHandover(admin, saved.id, 1);
    const revision = (await getShiftHandoverWorkspace(employee, team, date)).notes[0].revisions[0];
    expect(revision.slotCode).toBe('N');
    expect(revision.slotLabel).toBe('N · 22:00 → 06:00 (+1 j)');
  });

  const skillInput = () => ({ name: 'Habilitation synthétique', description: '', criticality: 3, minimumAvailable: 1, mode: 'BLOCK' as const, active: true, holderIds: [employee.id] });
  const legacySkill = async () => {
    const skill = await db.skill.create({ data: { organizationId: org, name: 'Habilitation synthétique', criticality: 3, minimumAvailable: 1, mode: 'BLOCK' } });
    await db.userSkill.create({ data: { userId: employee.id, skillId: skill.id } });
    return skill;
  };
  it('une nouvelle attribution commence aujourd’hui sans qualifier les anciens services', async () => {
    const skill = await saveSkillDefinition(admin, null, skillInput());
    const row = await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } });
    expect(row.validity).toEqual([{ startsOn: todayISO(admin.timezone), endsOn: null }]);
    expect(skillValidOn(row.validity, addDays(todayISO(admin.timezone), -1))).toBe(false);
    expect(skillValidOn(row.validity, todayISO(admin.timezone))).toBe(true);
    const revision = await db.userSkillRevision.findUniqueOrThrow({ where: { userId_skillId_version: { userId: employee.id, skillId: skill.id, version: 1 } } });
    expect(revision.validity).toEqual(row.validity);
  });
  it('préserve les anciennes attributions et archive leurs périodes avant chaque changement', async () => {
    const skill = await legacySkill();
    await saveSkillDefinition(admin, skill.id, skillInput());
    const original = await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } });
    expect(original.validity).toBeNull();
    const today = todayISO(admin.timezone);
    const validity = [{ startsOn: addDays(today, -120), endsOn: addDays(today, -31) }, { startsOn: addDays(today, -29), endsOn: addDays(today, 30) }];
    await updateSkillValidity(admin, { userId: employee.id, skillId: skill.id, expectedVersion: 1, validity });
    await saveSkillDefinition(admin, skill.id, { ...skillInput(), description: 'Nom métier corrigé sans toucher aux dates.' });
    expect((await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } })).validity).toEqual(validity);
    const history = await db.userSkillRevision.findMany({ where: { userId: employee.id, skillId: skill.id }, orderBy: { version: 'asc' } });
    expect(history.map((revision) => revision.validity)).toEqual([null, validity]);
    await expect(updateSkillValidity(admin, { userId: employee.id, skillId: skill.id, expectedVersion: 1, validity: null })).rejects.toMatchObject({ code: 'stale_skill_validity' });
  });

  // Constat G11 : l'écran ne coche que les comptes actifs ; un détenteur
  // suspendu n'est pas « décoché » par un simple renommage.
  it('garde la qualification d’un détenteur désactivé pendant un renommage', async () => {
    const skill = await legacySkill();
    await db.user.update({ where: { id: employee.id }, data: { status: 'DISABLED' } });
    await saveSkillDefinition(admin, skill.id, { ...skillInput(), name: 'Habilitation renommée', holderIds: [] });
    await db.user.update({ where: { id: employee.id }, data: { status: 'ACTIVE' } });
    const kept = await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } });
    expect(skillValidOn(kept.validity, todayISO())).toBe(true);
  });

  it('clôture puis renouvelle sans effacer les périodes révolues', async () => {
    const skill = await legacySkill();
    await saveSkillDefinition(admin, skill.id, { ...skillInput(), holderIds: [] });
    const closed = await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } });
    expect(skillValidOn(closed.validity, addDays(todayISO(), -1))).toBe(true);
    expect(skillValidOn(closed.validity, todayISO())).toBe(false);
    await saveSkillDefinition(admin, skill.id, skillInput());
    const renewed = await db.userSkill.findUniqueOrThrow({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } } });
    expect(skillValidOn(renewed.validity, todayISO())).toBe(true);
    expect(renewed.validity).toHaveLength(2);
    expect(await db.userSkillRevision.count({ where: { userId: employee.id, skillId: skill.id } })).toBe(3);
  });

  it('refuse les modifications de validité étrangères, non autorisées et incohérentes', async () => {
    const skill = await saveSkillDefinition(admin, null, skillInput());
    const input = { userId: employee.id, skillId: skill.id, expectedVersion: 1, validity: [] };
    await expect(updateSkillValidity(employee, input)).rejects.toMatchObject({ status: 403 });
    await expect(updateSkillValidity(stranger, input)).rejects.toMatchObject({ status: 404 });
    await expect(updateSkillValidity({ ...stranger, organizationId: org }, input)).rejects.toMatchObject({ status: 403 });
    await expect(updateSkillValidity(admin, { ...input, validity: [{ startsOn: '2026-02-30', endsOn: null }] })).rejects.toMatchObject({ code: 'invalid_skill_validity' });
    expect(await db.userSkillRevision.count({ where: { userId: employee.id, skillId: skill.id } })).toBe(1);
  });
});
