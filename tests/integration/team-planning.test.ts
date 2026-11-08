import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import type { User } from '@/generated/prisma/client';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { simulateForUser } from '@/server/services/coverage-loader';
import { expectedAttendanceForDay, generateTeamPlanningDraft, getTeamPlanningWorkspace, listPlanningTeams, publishTeamPlanningDraft, requirePlanningTeam, saveTeamCycleAssignment, saveTeamPlanningConfig,
  simulatePublishedAbsenceImpact, simulateTeamPlanningDraft, updateTeamPlanningDraftShift } from '@/server/services/team-planning';

const hasDb = !!process.env.DATABASE_URL;
describe.skipIf(!hasDb)('planning d’équipe : PostgreSQL, tenant et publications atomiques', () => {
  let org: string;
  let team: string;
  let manager: User;
  let owner: User;
  let colleague: User;
  let type: string;
  const future = addDays(todayISO(), 20);
  const start = addDays(future, (8 - isoWeekday(future)) % 7);
  const end = addDays(start, 1);
  const config = () => defaultTeamPlanningSettings(start);
  beforeEach(async () => {
    const suffix = `planning-${randomUUID()}`;
    org = (await db.organization.create({ data: { name: suffix, slug: suffix } })).id;
    [manager, owner, colleague] = await Promise.all(['manager', 'owner', 'colleague'].map((name) => db.user.create({ data: { organizationId: org, email: `${suffix}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE' } })));
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe de test', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [owner.id, colleague.id] }, organizationId: org }, data: { primaryTeamId: team } });
    type = (await db.leaveType.create({ data: { organizationId: org, code: 'TEST', label: 'Absence de test', requiresBalance: false } })).id;
    await saveTeamPlanningConfig(manager, team, 0, start, config());
  });
  afterEach(async () => {
    if (!org) return;
    await db.notification.deleteMany({ where: { user: { organizationId: org } } });
    await db.auditEvent.deleteMany({ where: { organizationId: org } });
    await db.leaveRequest.deleteMany({ where: { organizationId: org } });
    await db.teamPlanningDraft.deleteMany({ where: { organizationId: org } });
    await db.teamCycleAssignment.deleteMany({ where: { organizationId: org } });
    await db.teamPlanningConfig.deleteMany({ where: { organizationId: org } });
    await db.user.updateMany({ where: { organizationId: org }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId: org } });
    await db.user.deleteMany({ where: { organizationId: org } });
    await db.leaveType.deleteMany({ where: { organizationId: org } });
    await db.skill.deleteMany({ where: { organizationId: org } });
    await db.organization.delete({ where: { id: org } });
  });
  const draft = (version = 1) => generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: version });
  const approve = async (id: string, version: number, reason?: string) => { const simulation = await simulateTeamPlanningDraft(manager, id, version); expect(simulation.canPublish).toBe(true); return publishTeamPlanningDraft(manager, id, version, simulation.hash, reason); };
  const absence = (status: 'PENDING' | 'APPROVED' = 'PENDING') => db.leaveRequest.create({ data: { organizationId: org, userId: owner.id, leaveTypeId: type, startDate: start, endDate: start, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5, status } });
  const springCycle = async (breakMinutes: number, generateInvalid = true) => {
    let date = `${Number(start.slice(0, 4)) + 1}-03-31`;
    while (isoWeekday(date) !== 7) date = addDays(date, -1);
    const settings = config();
    settings.mode = 'CYCLE'; settings.respectHolidays = false; settings.coverageWeekdays = [1, 2, 3, 4, 5, 6, 7];
    settings.slots = [{ code: 'SHORT', label: 'Passage à l’heure d’été', startMinute: 90, endMinute: 210, endDayOffset: 0, breakMinutes },
      { code: 'VALID', label: 'Service valide', startMinute: 300, endMinute: 360, endDayOffset: 0, breakMinutes: 0 }];
    settings.positions[0].minimumBySlot = { SHORT: 0, VALID: 0 };
    settings.cycle = { anchorDate: date, days: [generateInvalid ? 'SHORT' : 'VALID'] };
    await saveTeamPlanningConfig(manager, team, 1, date, settings);
    for (const person of [owner, colleague]) await saveTeamCycleAssignment(manager, team, { userId: person.id, startDate: date, endDate: date, offset: 0, positionCode: 'GENERAL' });
    return date;
  };

  it('génère un brouillon invisible au salarié puis publie et notifie une seule fois', async () => {
    const created = await draft();
    expect((await getTeamPlanningWorkspace(owner, team, start, end)).published).toEqual([]);
    expect((await getTeamPlanningWorkspace(owner, team, start, end)).drafts).toEqual([]);
    const before = await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: org } } } });
    await approve(created.id, created.version);
    expect((await getTeamPlanningWorkspace(owner, team, start, end)).published).toHaveLength(8);
    expect(await db.notification.count({ where: { userId: { in: [owner.id, colleague.id] }, type: 'planning_published' } })).toBe(2);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: org } } } })).toBe(before);
    await expect(approve(created.id, created.version)).rejects.toMatchObject({ code: 'stale_draft' });
  });
  it('rejette une simulation périmée quand un congé arrive avant publication', async () => {
    const created = await draft(); const preview = await simulateTeamPlanningDraft(manager, created.id, created.version);
    await absence();
    await expect(publishTeamPlanningDraft(manager, created.id, created.version, preview.hash)).rejects.toMatchObject({ code: 'stale_simulation' });
    expect(await db.teamShift.count({ where: { organizationId: org, active: true } })).toBe(0);
  });
  it('bloque une absence confirmée et permet de corriger le brouillon sans changer le solde', async () => {
    await absence('APPROVED'); const created = await draft();
    const preview = await simulateTeamPlanningDraft(manager, created.id, created.version);
    expect(preview.canPublish).toBe(false);
    const shift = await db.teamShift.findFirstOrThrow({ where: { draftId: created.id, userId: owner.id, date: start, slotCode: 'AM' } });
    await updateTeamPlanningDraftShift(manager, created.id, created.version, { shiftId: shift.id, remove: true });
    await expect(publishTeamPlanningDraft(manager, created.id, created.version, preview.hash)).rejects.toMatchObject({ code: 'stale_draft' });
    await approve(created.id, created.version + 1);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: org } } } })).toBe(0);
  });
  it('détecte une autre publication entre simulation et validation', async () => {
    const a = await draft(); const b = await draft();
    const previewB = await simulateTeamPlanningDraft(manager, b.id, b.version);
    await approve(a.id, a.version);
    await expect(publishTeamPlanningDraft(manager, b.id, b.version, previewB.hash)).rejects.toMatchObject({ code: 'stale_simulation' });
    await approve(b.id, b.version);
    expect(await db.teamShift.count({ where: { organizationId: org, active: true } })).toBe(8);
    expect(await db.teamShift.count({ where: { organizationId: org, draftId: a.id, active: false } })).toBe(8);
  });
  it('une seule publication concurrente du même brouillon réussit', async () => {
    const created = await draft(); const preview = await simulateTeamPlanningDraft(manager, created.id, created.version);
    const results = await Promise.allSettled([publishTeamPlanningDraft(manager, created.id, created.version, preview.hash), publishTeamPlanningDraft(manager, created.id, created.version, preview.hash)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'planning_published' } })).toBe(1);
  });
  it('applique une nouvelle révision à sa date sans modifier les horaires déjà publiés', async () => {
    const original = await draft(); await approve(original.id, original.version);
    const newSettings = config(); newSettings.slots[0].startMinute = 600;
    await saveTeamPlanningConfig(manager, team, 1, end, newSettings);
    const next = await draft(2);
    const rows = await db.teamShift.findMany({ where: { draftId: next.id, userId: owner.id, slotCode: 'AM' }, orderBy: { date: 'asc' } });
    expect(rows.map((row) => row.startMinute)).toEqual([540, 600]);
    expect((await db.teamShift.findFirstOrThrow({ where: { draftId: original.id, userId: owner.id, slotCode: 'AM', date: end } })).startMinute).toBe(540);
    await expect(saveTeamPlanningConfig(manager, team, 1, end, newSettings)).rejects.toMatchObject({ code: 'stale_config' });
  });
  it('rejette tenant étranger, utilisateur supprimé et droit de gestion retiré', async () => {
    await expect(requirePlanningTeam({ ...manager, organizationId: 'foreign' }, team, 'manage')).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: manager.id }, data: { deletedAt: new Date() } });
    await expect(draft()).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: manager.id }, data: { deletedAt: null, role: 'EMPLOYEE' } });
    await expect(draft()).rejects.toMatchObject({ status: 403 });
  });
  it('limite la lecture des collègues aux dates du rattachement secondaire du lecteur', async () => {
    const created = await draft(); await approve(created.id, created.version);
    const viewer = await db.user.create({ data: { organizationId: org, email: `viewer-${randomUUID()}@test.local`, firstName: 'Lecteur', lastName: 'Daté' } });
    const role = await db.aclRole.create({ data: { organizationId: org, name: 'Lecture équipe', permissions: ['calendar.view.team'] } });
    await db.userAclRole.create({ data: { userId: viewer.id, roleId: role.id } });
    await db.teamMembership.create({ data: { teamId: team, userId: viewer.id, startDate: civilTimeToUtc(start), endDate: civilTimeToUtc(start) } });
    const result = await getTeamPlanningWorkspace(viewer, team, start, end);
    expect(result.published).toHaveLength(4);
    expect(result.published.every((row) => row.date === start)).toBe(true);
    await db.teamMembership.updateMany({ where: { userId: viewer.id }, data: { startDate: civilTimeToUtc(addDays(todayISO(), -5)), endDate: civilTimeToUtc(addDays(todayISO(), -1)) } });
    expect(await listPlanningTeams(viewer)).toEqual([]);
  });
  it('ne permet pas de contourner les compétences via une correction manuelle du brouillon', async () => {
    const skill = await db.skill.create({ data: { organizationId: org, name: 'Habilitation' } });
    const nextConfig = config(); nextConfig.positions[0].skillIds = [skill.id];
    await saveTeamPlanningConfig(manager, team, 1, start, nextConfig);
    const created = await draft(2);
    expect((await simulateTeamPlanningDraft(manager, created.id, created.version)).issues.some((issue) => issue.code === 'missing_skill')).toBe(true);
  });
  it('signale les besoins actuels après une absence acceptée postérieure à la publication', async () => {
    const created = await draft(); await approve(created.id, created.version); await absence('APPROVED');
    const workspace = await getTeamPlanningWorkspace(manager, team, start, end);
    expect(workspace.currentSimulation?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'confirmed_absence', userId: owner.id })]));
  });
  it('ne bloque une absence que sur le poste publié qu’elle aggrave et exclut sa propre demande', async () => {
    const strict = config(); strict.coverageMode = 'BLOCK'; strict.positions[0].minimumBySlot.AM = 2;
    await saveTeamPlanningConfig(manager, team, 1, start, strict);
    const created = await draft(2); await approve(created.id, created.version);
    const request = await absence();
    const alerts = await simulatePublishedAbsenceImpact({ organizationId: org, userId: owner.id, startDate: start, endDate: start, startPart: 'MORNING', endPart: 'MORNING', excludeRequestId: request.id });
    expect(alerts).toHaveLength(1); expect(alerts[0]).toMatchObject({ level: 'block', code: 'planning_position' });
    expect(await simulatePublishedAbsenceImpact({ organizationId: org, userId: owner.id, startDate: start, endDate: start, startPart: 'AFTERNOON', endPart: 'AFTERNOON', excludeRequestId: request.id })).toEqual([]);
  });
  it('conserve la distinction entre aucun planning, repos planifié et congé partiel', async () => {
    expect(await expectedAttendanceForDay({ organizationId: org, teamId: team, userId: owner.id, workDate: start })).toMatchObject({ expectedMinutes: null, source: 'none' });
    const created = await draft(); await approve(created.id, created.version);
    expect(await expectedAttendanceForDay({ organizationId: org, teamId: team, userId: owner.id, workDate: start })).toMatchObject({ expectedMinutes: 420, source: 'published_planning' });
    await absence('APPROVED');
    expect(await expectedAttendanceForDay({ organizationId: org, teamId: team, userId: owner.id, workDate: start })).toMatchObject({ expectedMinutes: 240 });
  });
  it.each([60, 90])('ne crée aucun brouillon si la pause de %i min atteint ou dépasse les 60 min réelles au changement d’heure', async (breakMinutes) => {
    const date = await springCycle(breakMinutes);
    await expect(generateTeamPlanningDraft(manager, team, { startDate: date, endDate: date, configVersion: 2 })).rejects.toMatchObject({ code: 'invalid_shift_duration' });
    expect(await db.teamPlanningDraft.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.teamShift.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'planning_draft_generated' } })).toBe(0);
  });
  it.each(['ajout', 'remplacement'] as const)('empêche le contournement manuel de la durée réelle par %s', async (mode) => {
    const date = await springCycle(90, false);
    const created = await generateTeamPlanningDraft(manager, team, { startDate: date, endDate: date, configVersion: 2 });
    const original = await db.teamShift.findFirstOrThrow({ where: { draftId: created.id, userId: owner.id } });
    await expect(updateTeamPlanningDraftShift(manager, created.id, created.version, { ...(mode === 'remplacement' ? { shiftId: original.id } : {}),
      userId: owner.id, date, slotCode: 'SHORT', positionCode: 'GENERAL' })).rejects.toMatchObject({ code: 'invalid_shift_duration' });
    expect(await db.teamShift.count({ where: { draftId: created.id } })).toBe(2);
    expect(await db.teamShift.findUniqueOrThrow({ where: { id: original.id } })).toEqual(original);
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ version: created.version });
  });
  it('conserve un ancien brouillon incohérent pour correction mais interdit sa publication', async () => {
    const date = await springCycle(90, false);
    const created = await generateTeamPlanningDraft(manager, team, { startDate: date, endDate: date, configVersion: 2 });
    // Fixture historique synthétique : reproduit le créneau qu’acceptait l’ancien moteur.
    await db.teamShift.updateMany({ where: { draftId: created.id, userId: owner.id }, data: { slotCode: 'SHORT', startMinute: 90, endMinute: 210, breakMinutes: 90,
      startsAt: civilTimeToInstant(date, 90, 'Europe/Paris'), endsAt: civilTimeToInstant(date, 210, 'Europe/Paris') } });
    const simulation = await simulateTeamPlanningDraft(manager, created.id, created.version);
    expect(simulation).toMatchObject({ canPublish: false, totalMinutes: 60, shiftCount: 2 });
    expect(simulation.issues).toContainEqual(expect.objectContaining({ code: 'invalid_shift_duration', level: 'block' }));
    await expect(publishTeamPlanningDraft(manager, created.id, created.version, simulation.hash)).rejects.toMatchObject({ code: 'blocked_planning' });
    expect(await db.teamShift.count({ where: { organizationId: org, active: true } })).toBe(0);
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ status: 'DRAFT', version: created.version });
  });
  it('empreinte le planning de manière stable et détecte un changement de poste ou de version à durée identique', async () => {
    const input = { organizationId: org, teamId: team, userId: owner.id, workDate: start };
    const unknown = await expectedAttendanceForDay(input);
    expect(await expectedAttendanceForDay(input)).toEqual(unknown);
    expect(unknown.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const created = await draft(); await approve(created.id, created.version);
    const before = await expectedAttendanceForDay(input);
    expect(await expectedAttendanceForDay(input)).toEqual(before);
    expect(before.sourceFingerprint).not.toBe(unknown.sourceFingerprint);
    const row = await db.teamShift.findFirstOrThrow({ where: { draftId: created.id, userId: owner.id, date: start, slotCode: 'AM' } });
    await db.teamShift.update({ where: { id: row.id }, data: { positionCode: 'OTHER', version: { increment: 1 } } });
    const after = await expectedAttendanceForDay(input);
    expect({ ...after, sourceFingerprint: before.sourceFingerprint }).toEqual(before);
    expect(after.sourceFingerprint).not.toBe(before.sourceFingerprint);
    await db.teamShift.update({ where: { id: row.id }, data: { version: { increment: 1 } } });
    expect((await expectedAttendanceForDay(input)).sourceFingerprint).not.toBe(after.sourceFingerprint);
  });
  it('empreinte les absences contributives sans exposer leur motif et ignore les demandes sans intersection', async () => {
    const created = await draft(); await approve(created.id, created.version);
    const input = { organizationId: org, teamId: team, userId: owner.id, workDate: start };
    const before = await expectedAttendanceForDay(input);
    await db.leaveRequest.create({ data: { organizationId: org, userId: owner.id, leaveTypeId: type, startDate: end, endDate: end, startPart: 'FULL', endPart: 'FULL', chargedQuantity: 1, status: 'APPROVED' } });
    expect(await expectedAttendanceForDay(input)).toEqual(before);
    const request = await absence('APPROVED');
    const partial = await expectedAttendanceForDay(input);
    expect(partial).toMatchObject({ expectedMinutes: 240 });
    await db.leaveRequest.update({ where: { id: request.id }, data: { privateReason: 'CONFIDENTIEL_SYNTHETIQUE' } });
    expect(await expectedAttendanceForDay(input)).toEqual(partial);
    expect(JSON.stringify(partial)).not.toContain('CONFIDENTIEL');
    expect(Object.keys(partial).sort()).toEqual(['expectedMinutes', 'plannedEndAt', 'plannedStartAt', 'source', 'sourceFingerprint']);
    await db.leaveRequest.update({ where: { id: request.id }, data: { status: 'CANCELLATION_PENDING', version: { increment: 1 } } });
    const changed = await expectedAttendanceForDay(input);
    expect(changed.expectedMinutes).toBe(partial.expectedMinutes);
    expect(changed.sourceFingerprint).not.toBe(partial.sourceFingerprint);
  });
  it('inclut les fenêtres de repos publiées et le tenant dans les sources sans exposer celles d’une autre organisation', async () => {
    const input = { organizationId: org, teamId: team, userId: owner.id, workDate: start };
    const created = await draft();
    await db.teamShift.deleteMany({ where: { draftId: created.id } });
    await approve(created.id, created.version, 'Fermeture exceptionnelle de l’équipe synthétique, repos collectif décidé.');
    const empty = await expectedAttendanceForDay(input);
    expect(empty).toMatchObject({ expectedMinutes: 0, source: 'published_planning' });
    const next = await draft();
    await db.teamShift.deleteMany({ where: { draftId: next.id } });
    await approve(next.id, next.version, 'Repos collectif synthétique confirmé pour cette fenêtre publiée.');
    const replaced = await expectedAttendanceForDay(input);
    expect(replaced.expectedMinutes).toBe(0);
    expect(replaced.sourceFingerprint).not.toBe(empty.sourceFingerprint);
    const foreign = await expectedAttendanceForDay({ ...input, organizationId: 'foreign-organization' });
    expect(foreign).toMatchObject({ expectedMinutes: null, source: 'none' });
    expect(foreign.sourceFingerprint).not.toBe(replaced.sourceFingerprint);
  });
  it('refuse les affectations qui se chevauchent et autorise une clôture future explicite', async () => {
    const assignment = await saveTeamCycleAssignment(manager, team, { userId: owner.id, startDate: start, endDate: null, offset: 0, positionCode: 'GENERAL' });
    await expect(saveTeamCycleAssignment(manager, team, { userId: owner.id, startDate: end, endDate: null, offset: 1, positionCode: 'GENERAL' })).rejects.toMatchObject({ code: 'overlapping_assignment' });
    await saveTeamCycleAssignment(manager, team, { id: assignment.id, expectedVersion: 1, userId: owner.id, startDate: start, endDate: start, offset: 0, positionCode: 'GENERAL' });
    await saveTeamCycleAssignment(manager, team, { userId: owner.id, startDate: end, endDate: null, offset: 1, positionCode: 'GENERAL' });
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org, userId: owner.id } })).toBe(2);
  });
  it('publie un cycle de nuit avec durée réelle puis lie le congé du lendemain au poste et au pointage', async () => {
    // Prochain changement d'heure européen, calculé depuis une année future pour rester pérenne.
    const year = Number(start.slice(0, 4)) + 1;
    let sunday = `${year}-10-31`;
    while (isoWeekday(sunday) !== 7) sunday = addDays(sunday, -1);
    const serviceDate = addDays(sunday, -1);
    const night = config(); night.mode = 'CYCLE'; night.respectHolidays = false; night.coverageWeekdays = [1, 2, 3, 4, 5, 6, 7]; night.coverageMode = 'BLOCK';
    night.slots = [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0 }];
    night.positions = [{ code: 'NIGHT', label: 'Poste de nuit', skillIds: [], minimumBySlot: { N: 2 } }]; night.cycle = { anchorDate: serviceDate, days: ['N', null] };
    await saveTeamPlanningConfig(manager, team, 1, serviceDate, night);
    for (const person of [owner, colleague]) await saveTeamCycleAssignment(manager, team, { userId: person.id, startDate: serviceDate, endDate: serviceDate, offset: 0, positionCode: 'NIGHT' });
    const created = await generateTeamPlanningDraft(manager, team, { startDate: serviceDate, endDate: serviceDate, configVersion: 2 });
    // Constat R2 : 9 h réelles sans pause avertissent ; le motif accepte ce repère.
    await approve(created.id, created.version, 'Nuit sans pause positionnée, repère vérifié avec l’équipe.');
    expect(await expectedAttendanceForDay({ organizationId: org, teamId: team, userId: owner.id, workDate: serviceDate })).toMatchObject({ expectedMinutes: 540 });
    expect(await simulatePublishedAbsenceImpact({ organizationId: org, userId: owner.id, startDate: sunday, endDate: sunday, startPart: 'MORNING', endPart: 'MORNING' })).toEqual([expect.objectContaining({ level: 'block', code: 'planning_position' })]);
    await db.leaveRequest.create({ data: { organizationId: org, userId: owner.id, leaveTypeId: type, startDate: sunday, endDate: sunday, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5, status: 'APPROVED' } });
    expect(await expectedAttendanceForDay({ organizationId: org, teamId: team, userId: owner.id, workDate: serviceDate })).toMatchObject({ expectedMinutes: 120 });
  });
  // Constat G6 : une révision qui déplace l'ancre ou la séquence d'un cycle
  // suivi par une affectation en cours demande une confirmation.
  it('demande une confirmation avant de décaler les affectations d’un cycle en cours', async () => {
    const cycle = { ...config(), mode: 'CYCLE' as const, cycle: { anchorDate: addDays(start, 1), days: ['AM', 'AM', null] } };
    await saveTeamPlanningConfig(manager, team, 1, addDays(start, 1), cycle);
    await saveTeamCycleAssignment(manager, team, { userId: owner.id, startDate: addDays(start, 1), endDate: null, offset: 0, positionCode: 'GENERAL' });
    const moved = { ...cycle, cycle: { anchorDate: addDays(start, 3), days: ['AM', 'AM', null] } };
    await expect(saveTeamPlanningConfig(manager, team, 2, addDays(start, 5), moved)).rejects.toMatchObject({ code: 'revision_confirmation', message: expect.stringContaining('1 affectation(s) en cours') });
    const relabelled = { ...cycle, slots: cycle.slots.map((slot, index) => index ? slot : { ...slot, label: 'Matin renommé' }) };
    await expect(saveTeamPlanningConfig(manager, team, 2, addDays(start, 5), relabelled)).resolves.toMatchObject({ version: 3 });
    await expect(saveTeamPlanningConfig(manager, team, 3, addDays(start, 6), moved, { confirm: true })).resolves.toMatchObject({ version: 4 });
    const audit = await db.auditEvent.findFirst({ where: { organizationId: org, action: 'planning_config_created' }, orderBy: { createdAt: 'desc' } });
    expect(audit?.data).toMatchObject({ version: 4, confirmedWarnings: [expect.stringContaining('décalés')] });
  });

  // Révisions datées (D §13) : avertir quand une révision déjà programmée
  // reprendra la main ; une révision hors période ne périme pas un brouillon.
  it('avertit qu’une révision programmée plus tard reprendra la main', async () => {
    await saveTeamPlanningConfig(manager, team, 1, addDays(start, 30), config());
    await expect(saveTeamPlanningConfig(manager, team, 2, addDays(start, 10), config())).rejects.toMatchObject({ code: 'revision_confirmation', message: expect.stringContaining('reprendra la main') });
    await expect(saveTeamPlanningConfig(manager, team, 2, addDays(start, 10), config(), { confirm: true })).resolves.toMatchObject({ version: 3 });
  });

  it('ne périme un brouillon que pour une révision qui touche sa période', async () => {
    const generated = await draft();
    await saveTeamPlanningConfig(manager, team, 1, addDays(end, 10), config());
    await expect(simulateTeamPlanningDraft(manager, generated.id, generated.version)).resolves.toMatchObject({ hash: expect.any(String) });
    const relabelled = { ...config(), slots: config().slots.map((slot, index) => index ? slot : { ...slot, label: 'Matin renommé' }) };
    await saveTeamPlanningConfig(manager, team, 2, end, relabelled, { confirm: true });
    await expect(simulateTeamPlanningDraft(manager, generated.id, generated.version)).rejects.toMatchObject({ code: 'stale_config' });
  });

  // Constat G12 : la fin d'un rattachement secondaire, stockée à 00:00 UTC, se
  // lit comme une date civile, quel que soit le fuseau du responsable.
  it('garde le dernier jour d’un rattachement secondaire pour un responsable à l’ouest de Greenwich', async () => {
    const west = await db.user.update({ where: { id: manager.id }, data: { timezone: 'America/Martinique' } });
    await db.user.update({ where: { id: colleague.id }, data: { primaryTeamId: null } });
    await db.teamMembership.create({ data: { teamId: team, userId: colleague.id, startDate: civilTimeToUtc(start), endDate: civilTimeToUtc(start) } });
    const generated = await generateTeamPlanningDraft(west, team, { startDate: start, endDate: end, configVersion: 1 });
    const shifts = await db.teamShift.findMany({ where: { draftId: generated.id, userId: colleague.id }, select: { date: true } });
    expect([...new Set(shifts.map((shift) => shift.date))]).toEqual([start]);
  });

  it('ne compte plus un détenteur de compétence après la fin de son rattachement secondaire dans la simulation partagée', async () => {
    const skill = await db.skill.create({ data: { organizationId: org, name: 'Compétence datée', minimumAvailable: 1, mode: 'BLOCK' } });
    await db.userSkill.createMany({ data: [{ userId: owner.id, skillId: skill.id }, { userId: colleague.id, skillId: skill.id }] });
    await db.user.update({ where: { id: colleague.id }, data: { primaryTeamId: null } });
    await db.teamMembership.create({ data: { teamId: team, userId: colleague.id, startDate: civilTimeToUtc(start), endDate: civilTimeToUtc(start) } });
    const firstDay = await simulateForUser(owner.id, start, start);
    expect(firstDay.blocked).toBe(false);
    expect(firstDay.alerts.some((alert) => alert.code === 'skill_coverage')).toBe(false);
    const bothDays = await simulateForUser(owner.id, start, end);
    expect(bothDays.blocked).toBe(true);
    expect(bothDays.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'skill_coverage', level: 'block', message: expect.stringContaining('Compétence datée') })]));
  });
});

// Frontières de stockage historiques des rattachements, via le helper civil du projet.
import { civilDateStartInTimeZone } from '@/lib/dates';
function civilTimeToUtc(date: string) { return civilDateStartInTimeZone(date, 'UTC'); }
