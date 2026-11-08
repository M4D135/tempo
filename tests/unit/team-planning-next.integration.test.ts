import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import type { Prisma, User } from '@/generated/prisma/client';
import { addDays } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { copyPublishedTeamPlanningDraft, createTodayPlanningAdjustment, generateTeamPlanningDraft, getTeamPlanningDraftReplacementSuggestions, getTeamPlanningWorkspace, manageTeamPlanningDraft,
  publishTeamPlanningDraft, saveTeamCycleAssignment, saveTeamPlanningConfig, simulateTeamPlanningDraft, updateTeamPlanningDraftShift } from '@/server/services/team-planning';

import { applyTeamRotationGroup, getTeamRotationGroups, saveTeamRotationGroup } from '@/server/services/team-rotation-groups';

const start = '2030-04-08';
const end = addDays(start, 1);
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

describe.skipIf(!process.env.DATABASE_URL)('nouveaux parcours planning : PostgreSQL isolé', () => {
  let organizationId: string;
  let teamId: string;
  let manager: User;
  let employee: User;
  let colleague: User;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-04-01T08:00:00Z'));
    const suffix = `planning-next-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: suffix, slug: suffix } })).id;
    [manager, employee, colleague] = await Promise.all(['manager', 'employee', 'colleague'].map((name) => db.user.create({ data: { organizationId,
      email: `${suffix}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE', timezone: 'Europe/Paris' } })));
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe synthétique', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { organizationId, id: { in: [employee.id, colleague.id] } }, data: { primaryTeamId: teamId } });
    await saveTeamPlanningConfig(manager, teamId, 0, start, defaultTeamPlanningSettings(start));
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (!organizationId) return;
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.teamPlanningDraft.deleteMany({ where: { organizationId } });
    await db.teamCycleAssignment.deleteMany({ where: { organizationId } });
    await db.teamRotationApplication.deleteMany({ where: { organizationId } });
    await db.teamRotationGroup.deleteMany({ where: { organizationId } });
    await db.teamPlanningConfig.deleteMany({ where: { organizationId } });
    await db.user.updateMany({ where: { organizationId }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.skill.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });
  const create = (name?: string, startDate = start, endDate = end, configVersion = 1) => generateTeamPlanningDraft(manager, teamId, { startDate, endDate, configVersion, name });
  const publish = async (draft: { id: string; version: number }, reason?: string) => {
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.canPublish).toBe(true);
    return publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason);
  };

  it('retrouve un scénario au-delà des dix premiers par pagination, recherche et filtre de période', async () => {
    const oldest = await create('Renfort été');
    await db.teamPlanningDraft.update({ where: { id: oldest.id }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    const others: string[] = [];
    for (let index = 0; index < 12; index++) others.push((await create(`Scénario ${index + 1}`)).id);
    const firstPage = await getTeamPlanningWorkspace(manager, teamId, start, end);
    expect(firstPage.drafts).toHaveLength(10);
    expect(firstPage.draftQuery).toMatchObject({ page: 1, hasNext: true });
    expect(firstPage.drafts.map((draft) => draft.id)).not.toContain(oldest.id);
    const secondPage = await getTeamPlanningWorkspace(manager, teamId, start, end, { page: 2 });
    expect(secondPage.drafts).toHaveLength(3);
    expect(secondPage.draftQuery.hasNext).toBe(false);
    expect(new Set([...firstPage.drafts, ...secondPage.drafts].map((draft) => draft.id))).toEqual(new Set([oldest.id, ...others]));
    const searched = await getTeamPlanningWorkspace(manager, teamId, start, end, { search: 'RENFORT' });
    expect(searched.drafts.map((draft) => draft.id)).toEqual([oldest.id]);
    expect((await getTeamPlanningWorkspace(manager, teamId, addDays(end, 1), addDays(end, 2), { search: 'renfort', periodOnly: true })).drafts).toEqual([]);
    expect((await getTeamPlanningWorkspace(employee, teamId, start, end)).drafts).toEqual([]);
  });

  it('nomme, archive et restaure le scénario sans toucher ses services, avec contrôle de version et du tenant', async () => {
    const draft = await create('À préparer');
    const before = await db.teamShift.findMany({ where: { draftId: draft.id }, orderBy: { id: 'asc' } });
    await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    await expect(manageTeamPlanningDraft(employee, draft.id, draft.version, { status: 'ARCHIVED' })).rejects.toMatchObject({ status: 403 });
    await expect(manageTeamPlanningDraft({ ...manager, organizationId: 'foreign-tenant' }, draft.id, draft.version, { status: 'ARCHIVED' })).rejects.toMatchObject({ status: 404 });
    const archived = await manageTeamPlanningDraft(manager, draft.id, draft.version, { name: '  Renfort été  ', status: 'ARCHIVED' });
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ name: 'Renfort été', status: 'ARCHIVED', version: archived.version, simulationHash: null });
    expect((await getTeamPlanningWorkspace(manager, teamId, start, end)).drafts).toEqual([]);
    expect((await getTeamPlanningWorkspace(manager, teamId, start, end, { status: 'ARCHIVED', search: 'renfort' })).drafts.map((row) => row.id)).toEqual([draft.id]);
    await expect(manageTeamPlanningDraft(manager, draft.id, draft.version, { status: 'DRAFT' })).rejects.toMatchObject({ code: 'stale_draft' });
    const restored = await manageTeamPlanningDraft(manager, draft.id, archived.version, { status: 'DRAFT' });
    expect(restored.version).toBe(draft.version + 2);
    expect(await db.teamShift.findMany({ where: { draftId: draft.id }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.auditEvent.count({ where: { organizationId, subjectId: draft.id, action: 'planning_draft_managed' } })).toBe(2);
  });

  it('n’accepte qu’une modification concurrente et interdit l’archivage d’une publication', async () => {
    const draft = await create();
    const results = await Promise.allSettled(['A', 'B'].map((name) => manageTeamPlanningDraft(manager, draft.id, draft.version, { name })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const current = await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draft.id } });
    const published = await publish(current);
    await expect(manageTeamPlanningDraft(manager, draft.id, published.version, { status: 'ARCHIVED' })).rejects.toMatchObject({ code: 'stale_draft' });
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'PUBLISHED', version: published.version });
  });

  it('conserve les services déjà commencés lors de l’ajustement puis de la publication du jour', async () => {
    const original = await create(undefined, start, start);
    await publish(original);
    const originalRows = await db.teamShift.findMany({ where: { draftId: original.id }, orderBy: { id: 'asc' } });
    vi.setSystemTime(new Date('2030-04-08T08:30:00Z')); // 10 h 30 Paris : matin commencé, après-midi encore modifiable.
    const adjustment = await createTodayPlanningAdjustment(manager, teamId, 1);
    const stored = await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: adjustment.id } });
    const copied = await db.teamShift.findMany({ where: { draftId: adjustment.id }, orderBy: { id: 'asc' } });
    const protectedRows = originalRows.filter((row) => row.slotCode === 'AM');
    expect(stored).toMatchObject({ name: `Ajustement du ${start}`, startDate: start, endDate: start });
    expect(stored.settingsSnapshot).toMatchObject({ todayAdjustment: { protectedShiftIds: protectedRows.map((row) => row.id) } });
    expect(copied).toHaveLength(2);
    expect(copied.every((row) => row.slotCode === 'PM' && !row.active)).toBe(true);
    expect(copied.map((row) => row.userId).sort()).toEqual([employee.id, colleague.id].sort());
    await expect(updateTeamPlanningDraftShift(manager, adjustment.id, adjustment.version, { shiftId: protectedRows[0].id, remove: true })).rejects.toMatchObject({ status: 404 });
    await expect(updateTeamPlanningDraftShift(manager, adjustment.id, adjustment.version, { userId: employee.id, date: start, slotCode: 'AM', positionCode: 'GENERAL' })).rejects.toMatchObject({ code: 'started_shift' });
    await publish(adjustment);
    expect(await db.teamShift.findMany({ where: { id: { in: protectedRows.map((row) => row.id) } }, orderBy: { id: 'asc' } })).toEqual(protectedRows);
    expect(await db.teamShift.count({ where: { draftId: original.id, slotCode: 'PM', active: false } })).toBe(2);
    expect(await db.teamShift.count({ where: { draftId: adjustment.id, active: true } })).toBe(2);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { organizationId, subjectId: adjustment.id, action: 'planning_published' } });
    expect(audit.data).toMatchObject({ protectedShiftIds: protectedRows.map((row) => row.id), replacedShifts: 2 });
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId } } } })).toBe(0);
  });

  it('requiert un motif exploitable pour accepter les avertissements et conserve leur détail dans l’audit', async () => {
    const config = defaultTeamPlanningSettings(start);
    config.positions[0].minimumBySlot = { AM: 3, PM: 3 };
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    const draft = await create(undefined, start, start, 2);
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.canPublish).toBe(true);
    expect(simulation.issues.every((issue) => issue.level === 'warn')).toBe(true);
    for (const reason of [undefined, 'court', 'x'.repeat(1001)]) {

      await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason)).rejects.toMatchObject({ code: 'exception_reason_required' });
    }
    expect(await db.teamShift.count({ where: { draftId: draft.id, active: true } })).toBe(0);
    const reason = '  Activité réduite, couverture exceptionnelle validée.  ';
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: draft.id } });
    expect(audit.data).toMatchObject({ warnings: simulation.issues.length, acceptedWarnings: simulation.issues, exceptionReason: reason.trim() });
  });

  it('accepte encore une reprise historique dont l’empreinte ne contenait pas plannedBreaks: []', async () => {
    const original = await create(undefined, start, start);
    await publish(original);
    const rows = await db.teamShift.findMany({ where: { organizationId, draftId: original.id, active: true }, orderBy: { id: 'asc' } });
    // Format historique réel, reproduit sans la nouvelle propriété de pauses.
    const historicalFingerprint = createHash('sha256').update(JSON.stringify([...rows].sort((a, b) => a.id.localeCompare(b.id)).map((row) => ({
      id: row.id, version: row.version, userId: row.userId, date: row.date, slotCode: row.slotCode, positionCode: row.positionCode,
      startMinute: row.startMinute, endMinute: row.endMinute, endDayOffset: row.endDayOffset, breakMinutes: row.breakMinutes,
      startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), timeZone: row.timeZone, requiredSkillIds: row.requiredSkillIds,
    })))).digest('hex');
    const copied = await copyPublishedTeamPlanningDraft(manager, teamId, { startDate: start, endDate: start, configVersion: 1 });
    const stored = await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: copied.id } });
    expect(stored.settingsSnapshot).toMatchObject({ source: { fingerprint: historicalFingerprint } });
    const snapshot = stored.settingsSnapshot as Prisma.JsonObject;
    await db.teamPlanningDraft.update({ where: { id: copied.id }, data: { settingsSnapshot: json({ ...snapshot, source: { kind: 'published', fingerprint: historicalFingerprint } }) } });
    expect((await simulateTeamPlanningDraft(manager, copied.id, copied.version)).canPublish).toBe(true);
    await publish(copied);
  });
  it('refuse la publication si un service modifiable a commencé pendant la préparation', async () => {
    const original = await create(undefined, start, start);
    await publish(original);
    const before = await db.teamShift.findMany({ where: { draftId: original.id }, orderBy: { id: 'asc' } });
    vi.setSystemTime(new Date('2030-04-08T08:30:00Z'));
    const adjustment = await createTodayPlanningAdjustment(manager, teamId, 1);
    await simulateTeamPlanningDraft(manager, adjustment.id, adjustment.version);
    vi.setSystemTime(new Date('2030-04-08T11:01:00Z')); // Le service de 13 h a commencé.
    const fresh = await simulateTeamPlanningDraft(manager, adjustment.id, adjustment.version);
    await expect(publishTeamPlanningDraft(manager, adjustment.id, adjustment.version, fresh.hash)).rejects.toMatchObject({ code: 'started_shift' });
    expect(await db.teamShift.findMany({ where: { draftId: original.id }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: adjustment.id } })).toMatchObject({ status: 'DRAFT', version: adjustment.version });
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning_published', subjectId: adjustment.id } })).toBe(0);
  });

  it('bloque une qualification expirant au milieu de la nuit et prend en compte son renouvellement daté', async () => {
    const skill = await db.skill.create({ data: { organizationId, name: 'Habilitation nocturne synthétique' } });
    await db.userSkill.create({ data: { userId: employee.id, skillId: skill.id, validity: [{ startsOn: null, endsOn: start }] } });
    await db.userSkill.create({ data: { userId: colleague.id, skillId: skill.id } });
    const config = defaultTeamPlanningSettings(start);
    config.mode = 'CYCLE'; config.respectHolidays = false;
    config.slots = [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0 }];
    config.positions = [{ code: 'GENERAL', label: 'Poste de nuit', skillIds: [skill.id], minimumBySlot: { N: 1 } }];
    config.cycle = { anchorDate: start, days: ['N'] };
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    for (const person of [employee, colleague]) await saveTeamCycleAssignment(manager, teamId, { userId: person.id, startDate: start, endDate: start, offset: 0, positionCode: 'GENERAL' });
    const draft = await create(undefined, start, start, 2);
    const blocked = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(blocked.canPublish).toBe(false);
    expect(blocked.issues).toContainEqual(expect.objectContaining({ code: 'missing_skill', level: 'block', userId: employee.id }));
    expect(blocked.issues.some((issue) => issue.code === 'missing_skill' && issue.userId === colleague.id)).toBe(false);
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, blocked.hash)).rejects.toMatchObject({ code: 'blocked_planning' });
    await db.userSkill.update({ where: { userId_skillId: { userId: employee.id, skillId: skill.id } }, data: { validity: [{ startsOn: null, endsOn: start }, { startsOn: end, endsOn: null }], version: { increment: 1 } } });
    const renewed = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(renewed.canPublish).toBe(true);
    expect(renewed.hash).not.toBe(blocked.hash);
    // Constat R2 : la nuit de 8 h sans pause avertit ; le motif accepte ce repère.
    await publishTeamPlanningDraft(manager, draft.id, draft.version, renewed.hash, 'Nuit sans pause positionnée, repère vérifié avec l’équipe.');
  });

  it('persiste le cycle choisi dans une affectation individuelle et une application de groupe', async () => {
    const config = defaultTeamPlanningSettings(start);
    config.mode = 'CYCLE'; config.respectHolidays = false;
    config.namedCycles = [{ code: 'bureau', label: 'Bureau matin', anchorDate: start, days: ['AM', 'AM', 'AM', 'AM', 'AM', null, null] },
      { code: 'alternance', label: 'Alternance après-midi', anchorDate: start, days: ['PM', null] }];
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    const individual = await saveTeamCycleAssignment(manager, teamId, { userId: employee.id, startDate: start, endDate: end, offset: 0, positionCode: 'GENERAL', cycleCode: 'bureau' });
    const group = await saveTeamRotationGroup(manager, teamId, { name: 'Groupe alternant', userIds: [colleague.id] });
    const applied = await applyTeamRotationGroup(manager, teamId, { groupId: group.id, expectedVersion: group.version, configVersion: 2,
      startDate: start, endDate: end, firstCycleDay: 2, positionCode: 'GENERAL', cycleCode: 'alternance' });
    expect(await db.teamCycleAssignment.findUniqueOrThrow({ where: { id: individual.id } })).toMatchObject({ userId: employee.id, cycleCode: 'bureau' });
    expect(await db.teamRotationApplication.findUniqueOrThrow({ where: { id: applied.applicationId } })).toMatchObject({ cycleCode: 'alternance', firstCycleDay: 2, offset: 1 });
    expect(await db.teamCycleAssignment.findFirstOrThrow({ where: { organizationId, rotationApplicationId: applied.applicationId } })).toMatchObject({ userId: colleague.id, cycleCode: 'alternance', offset: 1 });
    const draft = await create(undefined, start, end, 2);
    const rows = await db.teamShift.findMany({ where: { draftId: draft.id }, orderBy: [{ userId: 'asc' }, { date: 'asc' }] });
    expect(rows.filter((row) => row.userId === employee.id).map((row) => [row.date, row.slotCode])).toEqual([[start, 'AM'], [end, 'AM']]);
    expect(rows.filter((row) => row.userId === colleague.id).map((row) => [row.date, row.slotCode])).toEqual([[end, 'PM']]);
    const history = await getTeamRotationGroups(manager, teamId);
    expect(history.history).toContainEqual(expect.objectContaining({ id: applied.applicationId, cycleCode: 'alternance' }));
  });

  it('conserve les pauses positionnées dans le brouillon, la publication et la reprise', async () => {
    const config = defaultTeamPlanningSettings(start);
    const initialBreak = [{ startMinute: 600, dayOffset: 0 as const, durationMinutes: 15 }];
    config.slots[0] = { ...config.slots[0], breakMinutes: 15, plannedBreaks: initialBreak };
    config.coverageOverrides = [{ id: 'peak', startDate: start, endDate: start, slotCode: 'AM', positionCode: 'GENERAL', required: 1, startMinute: 600, endMinute: 615, endDayOffset: 0 }];
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    const original = await create(undefined, start, start, 2);
    const before = await simulateTeamPlanningDraft(manager, original.id, original.version);
    expect(before.coverage.find((item) => item.coverageId === 'peak')).toMatchObject({ available: 0, below: true });
    const colleagueShift = await db.teamShift.findFirstOrThrow({ where: { draftId: original.id, userId: colleague.id, slotCode: 'AM' } });
    const laterBreak = [{ startMinute: 615, dayOffset: 0 as const, durationMinutes: 15 }];
    const edited = await updateTeamPlanningDraftShift(manager, original.id, original.version, { shiftId: colleagueShift.id, userId: colleague.id, date: start, slotCode: 'AM', positionCode: 'GENERAL',
      timing: { startMinute: 540, endMinute: 720, endDayOffset: 0, breakMinutes: 15, plannedBreaks: laterBreak } });
    const valid = await simulateTeamPlanningDraft(manager, original.id, edited.version);
    expect(valid.coverage.find((item) => item.coverageId === 'peak')).toMatchObject({ available: 1, below: false });
    await publishTeamPlanningDraft(manager, original.id, edited.version, valid.hash);
    const workspace = await getTeamPlanningWorkspace(manager, teamId, start, start);
    expect(workspace.published.find((shift) => shift.id === colleagueShift.id)?.plannedBreaks).toEqual(laterBreak);
    const copied = await copyPublishedTeamPlanningDraft(manager, teamId, { startDate: start, endDate: start, configVersion: 2 });
    const copiedShift = await db.teamShift.findFirstOrThrow({ where: { draftId: copied.id, userId: colleague.id, slotCode: 'AM' } });
    expect(copiedShift.plannedBreaks).toEqual(laterBreak);
    const copyEdit = await updateTeamPlanningDraftShift(manager, copied.id, copied.version, { shiftId: copiedShift.id, userId: colleague.id, date: start, slotCode: 'AM', positionCode: 'GENERAL',
      timing: { startMinute: 540, endMinute: 720, endDayOffset: 0, breakMinutes: 15, plannedBreaks: [{ ...laterBreak[0], startMinute: 630 }] } });
    expect((await simulateTeamPlanningDraft(manager, copied.id, copyEdit.version)).canPublish).toBe(true);
    expect((await db.teamShift.findUniqueOrThrow({ where: { id: colleagueShift.id } })).plannedBreaks).toEqual(laterBreak);
  });

  it('ajuste la journée locale de l’équipe et expire à son minuit malgré le fuseau du responsable', async () => {
    const config = defaultTeamPlanningSettings(start, 'America/New_York');
    config.slots[1] = { ...config.slots[1], startMinute: 1140, endMinute: 1200 };
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    const original = await create(undefined, start, start, 2);
    await publish(original);
    // Une révision de fuseau programmée pour plus tard ne doit pas faire
    // avancer prématurément la journée locale actuelle de cette équipe.
    await saveTeamPlanningConfig(manager, teamId, 2, addDays(start, 2), { ...config, timezone: 'Asia/Tokyo' });
    vi.setSystemTime(new Date('2030-04-08T22:30:00Z')); // Paris 9/4 00 h 30, New York 8/4 18 h 30.
    const adjustment = await createTodayPlanningAdjustment(manager, teamId, 3);
    expect(adjustment).toMatchObject({ date: start, timeZone: 'America/New_York' });
    const stored = await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: adjustment.id } });
    expect(stored).toMatchObject({ startDate: start, endDate: start });
    expect(stored.settingsSnapshot).toMatchObject({ todayAdjustment: { timeZone: 'America/New_York' } });
    expect((stored.settingsSnapshot as { revisions: { version: number }[] }).revisions.map((revision) => revision.version)).toEqual([1, 2]);
    expect(await db.teamShift.count({ where: { draftId: adjustment.id, slotCode: 'PM' } })).toBe(2);
    expect((await simulateTeamPlanningDraft({ ...manager, timezone: 'Asia/Tokyo' }, adjustment.id, adjustment.version)).canPublish).toBe(true);
    // Compatibilité des premiers snapshots ne contenant pas encore timeZone.
    const snapshot = stored.settingsSnapshot as Prisma.JsonObject;
    const legacy = snapshot.todayAdjustment as Prisma.JsonObject;
    const protectedShiftIds = legacy.protectedShiftIds;
    await db.teamPlanningDraft.update({ where: { id: adjustment.id }, data: { settingsSnapshot: json({ ...snapshot, todayAdjustment: { protectedShiftIds } }) } });
    expect((await simulateTeamPlanningDraft(manager, adjustment.id, adjustment.version)).canPublish).toBe(true);
    vi.setSystemTime(new Date('2030-04-09T04:01:00Z')); // Minuit à New York est passé.
    await expect(simulateTeamPlanningDraft(manager, adjustment.id, adjustment.version)).rejects.toMatchObject({ code: 'expired_adjustment' });
  });

  it('écarte un remplaçant encore occupé par un service protégé de l’ajustement du jour', async () => {
    const config = defaultTeamPlanningSettings(start);
    config.mode = 'CYCLE'; config.respectHolidays = false; config.minRestMinutes = 0;
    config.cycle = { anchorDate: start, days: ['AM'] };
    config.positions[0].minimumBySlot = { AM: 0, PM: 0 };
    await saveTeamPlanningConfig(manager, teamId, 1, start, config);
    for (const person of [employee, colleague]) await saveTeamCycleAssignment(manager, teamId, { userId: person.id, startDate: start, endDate: start, offset: 0, positionCode: 'GENERAL' });
    const original = await create(undefined, start, start, 2);
    const colleagueMorning = await db.teamShift.findFirstOrThrow({ where: { draftId: original.id, userId: colleague.id, slotCode: 'AM' } });
    const extended = await updateTeamPlanningDraftShift(manager, original.id, original.version, { shiftId: colleagueMorning.id, userId: colleague.id, date: start, slotCode: 'AM', positionCode: 'GENERAL',
      timing: { startMinute: 540, endMinute: 840, endDayOffset: 0, breakMinutes: 0 } });
    const afternoon = await updateTeamPlanningDraftShift(manager, original.id, extended.version, { userId: employee.id, date: start, slotCode: 'PM', positionCode: 'GENERAL' });
    await publish({ id: original.id, version: afternoon.version });
    vi.setSystemTime(new Date('2030-04-08T08:30:00Z')); // Le collègue reste occupé jusqu’à 14 h.
    const adjustment = await createTodayPlanningAdjustment(manager, teamId, 2);
    const futureShift = await db.teamShift.findFirstOrThrow({ where: { draftId: adjustment.id, userId: employee.id } });
    const suggestions = await getTeamPlanningDraftReplacementSuggestions(manager, adjustment.id, adjustment.version, futureShift.id);
    expect(suggestions.candidates).toContainEqual(expect.objectContaining({ userId: colleague.id, eligible: false, plannedMinutes: 240,
      issues: expect.arrayContaining([expect.objectContaining({ code: 'overlap', level: 'block' })]) }));
    expect((await db.teamShift.findUniqueOrThrow({ where: { id: colleagueMorning.id } })).active).toBe(true);
  });

});
