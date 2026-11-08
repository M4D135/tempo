import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { Prisma, User } from '@/generated/prisma/client';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { applyShiftReplacement, previewShiftReplacement } from '@/server/services/shift-exchanges';
import { generateTeamPlanningDraft, publishTeamPlanningDraft, saveTeamCycleAssignment, saveTeamPlanningConfig, simulateTeamPlanningDraft } from '@/server/services/team-planning';

// Constat R2 (lot 16) : repères de durée du travail en avertissement motivé,
// y compris pour un paramétrage enregistré avant leur ajout.
describe.skipIf(!process.env.DATABASE_URL)('constat R2 : repères de durée du travail sur PostgreSQL', () => {
  let organizationId: string;
  let teamId: string;
  let manager: User;
  let a: User;
  let b: User;
  // Un lundi au moins vingt jours plus tard : toute la semaine est future.
  const future = addDays(todayISO(), 20);
  const start = addDays(future, (8 - isoWeekday(future)) % 7);
  const end = addDays(start, 6);
  const reason = 'Journées longues validées avec l’équipe pour la période.';
  // Paramétrage enregistré avant le lot 16 : aucune des nouvelles clés.
  const legacy = (timezone = 'Europe/Paris') => JSON.parse(JSON.stringify({ ...defaultTeamPlanningSettings(start, timezone), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
    slots: [{ code: 'L', label: 'Journée longue', startMinute: 420, endMinute: 1140, endDayOffset: 0, breakMinutes: 0 }],
    positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { L: 0 } }], cycle: { anchorDate: start, days: ['L', 'L', 'L', 'L', null, null, null] } })) as Prisma.InputJsonObject;

  beforeEach(async () => {
    const run = `r2-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    [manager, a, b] = await Promise.all(['manager', 'a', 'b'].map((name) => db.user.create({ data: {
      organizationId, email: `${run}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE' } })));
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe R2', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { primaryTeamId: teamId } });
  });
  afterEach(async () => {
    if (!organizationId) return;
    const where = { organizationId };
    await db.notification.deleteMany({ where: { user: where } });
    await db.auditEvent.deleteMany({ where });
    await db.shiftSwapRequest.deleteMany({ where });
    await db.teamShift.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where });
    await db.teamCycleAssignment.deleteMany({ where });
    await db.teamPlanningConfig.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('lit un ancien paramétrage, avertit des journées de 12 h sans pause et exige un motif tracé à la publication', async () => {
    const stored = legacy();
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom: start, mode: 'CYCLE', timeZone: 'Europe/Paris', settings: stored } });
    await saveTeamCycleAssignment(manager, teamId, { userId: a.id, startDate: start, endDate: end, offset: 0, positionCode: 'GENERAL' });
    await db.user.update({ where: { id: b.id }, data: { primaryTeamId: null } });
    const draft = await generateTeamPlanningDraft(manager, teamId, { startDate: start, endDate: end, configVersion: 1 });
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.canPublish).toBe(true);
    const r2 = simulation.issues.filter((issue) => ['day_hours', 'consecutive_days', 'weekly_rest', 'break'].includes(issue.code));
    expect(r2.map((issue) => `${issue.level}:${issue.code}`).sort()).toEqual([...Array(4).fill('warn:break'), ...Array(4).fill('warn:day_hours')]);
    expect(r2.every((issue) => issue.userId === a.id)).toBe(true);
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash)).rejects.toMatchObject({ code: 'exception_reason_required' });
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: draft.id } });
    const data = event.data as { exceptionReason: string; acceptedWarnings: { code: string; userId: string }[] };
    expect(data.exceptionReason).toBe(reason);
    expect(new Set(data.acceptedWarnings.map((warning) => warning.code))).toEqual(new Set(['day_hours', 'break']));
    expect(JSON.stringify(data)).not.toContain(a.email);
    // Le paramétrage enregistré n'est pas réécrit pour ajouter les nouvelles clés.
    expect((await db.teamPlanningConfig.findFirstOrThrow({ where: { organizationId, teamId } })).settings).toEqual(stored);
  });

  it('enregistre une sévérité bloquante explicite et refuse alors la publication', async () => {
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom: start, mode: 'CYCLE', timeZone: 'Europe/Paris', settings: legacy() } });
    await saveTeamPlanningConfig(manager, teamId, 1, start, { ...legacy(), dayHoursSeverity: 'BLOCK', maxDayMinutes: 660 });
    for (const user of [a, b]) await saveTeamCycleAssignment(manager, teamId, { userId: user.id, startDate: start, endDate: end, offset: 0, positionCode: 'GENERAL' });
    const draft = await generateTeamPlanningDraft(manager, teamId, { startDate: start, endDate: end, configVersion: 2 });
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.canPublish).toBe(false);
    expect(simulation.issues).toContainEqual(expect.objectContaining({ code: 'day_hours', level: 'block', message: expect.stringContaining('au-delà du repère de 11 h') }));
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason)).rejects.toMatchObject({ code: 'blocked_planning' });
  });

  it('cas H : remplacer un septième jour d’affilée avertit et exige un motif conservé dans l’audit', async () => {
    const settings = { ...legacy('UTC'), slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20 }],
      positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { M: 0 } }], cycle: { anchorDate: start, days: ['M'] } };
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom: addDays(start, -5), mode: 'CYCLE', timeZone: 'UTC', settings } });
    const published = await db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: manager.id, startDate: start, endDate: end, configVersion: 1,
      settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: addDays(start, -5), settings }] }, status: 'PUBLISHED', publishedAt: new Date() } });
    const shift = (userId: string, date: string) => db.teamShift.create({ data: { organizationId, teamId, draftId: published.id, userId, date, slotCode: 'M', positionCode: 'GENERAL',
      startMinute: 360, endMinute: 780, breakMinutes: 20, timeZone: 'UTC', startsAt: new Date(`${date}T06:00:00Z`), endsAt: new Date(`${date}T13:00:00Z`), requiredSkillIds: [], active: true } });
    for (let day = 0; day < 6; day++) await shift(b.id, addDays(start, day));
    const sunday = await shift(a.id, end);
    const preview = await previewShiftReplacement(manager, sunday.id, b.id);
    // Décision R2 : la semaine travaillée sept jours sur sept n'a plus de repos hebdomadaire.
    expect(preview).toMatchObject({ eligible: true, issues: [{ code: 'consecutive_days', level: 'warn', message: '7 jours travaillés d’affilée, au-delà du repère de 6 jours.' },
      { code: 'weekly_rest', level: 'warn', message: 'Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 17 h).' }] });
    await expect(applyShiftReplacement(manager, { shiftId: sunday.id, candidateId: b.id, version: 1 })).rejects.toMatchObject({ code: 'exception_reason_required' });
    await applyShiftReplacement(manager, { shiftId: sunday.id, candidateId: b.id, version: 1, exceptionReason: reason });
    expect((await db.teamShift.findUniqueOrThrow({ where: { id: sunday.id } })).userId).toBe(b.id);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning.replacement', subjectId: sunday.id } });
    expect(event.data).toMatchObject({ exceptionReason: reason, acceptedWarnings: [expect.objectContaining({ code: 'consecutive_days', level: 'warn' }), expect.objectContaining({ code: 'weekly_rest', level: 'warn' })] });
  });
});
