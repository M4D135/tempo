import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { User } from '@/generated/prisma/client';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { applyShiftReplacement, previewShiftReplacement } from '@/server/services/shift-exchanges';
import { publishTeamPlanningDraft, simulateTeamPlanningDraft } from '@/server/services/team-planning';

// Relecture croisée de la vague 3 (constat R2, lot 16) : la série de jours
// travaillés d'affilée ne doit pas être tronquée par la fenêtre de lecture
// des services voisins quand le repère réglé dépasse 8 jours (jusqu'à 31).
// Dates relatives au jour d'exécution, assez loin pour rester à venir.
describe.skipIf(!process.env.DATABASE_URL)('constat R2 : fenêtre de lecture des jours d’affilée sur PostgreSQL', () => {
  let organizationId: string;
  let teamId: string;
  let manager: User;
  let a: User;
  let b: User;
  const future = addDays(todayISO(), 40);
  const target = addDays(future, (8 - isoWeekday(future)) % 7);
  const effectiveFrom = addDays(target, -45);
  const settings = (maxConsecutiveDays: number) => JSON.parse(JSON.stringify({ ...defaultTeamPlanningSettings(effectiveFrom, 'UTC'), mode: 'CYCLE', respectHolidays: false,
    coverageWeekdays: [1, 2, 3, 4, 5, 6, 7], slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20 }],
    positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { M: 0 } }], cycle: { anchorDate: effectiveFrom, days: ['M'] },
    maxConsecutiveDays, minWeeklyRestMinutes: 0, changeNoticeDays: 0 }));

  beforeEach(async () => {
    const run = `r2-window-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    [manager, a, b] = await Promise.all(['manager', 'a', 'b'].map((name) => db.user.create({ data: {
      organizationId, email: `${run}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE' } })));
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe fenêtre R2', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { primaryTeamId: teamId } });
  });
  afterEach(async () => {
    if (!organizationId) return;
    const where = { organizationId };
    await db.notification.deleteMany({ where: { user: where } });
    await db.auditEvent.deleteMany({ where });
    await db.teamShift.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where });
    await db.teamCycleAssignment.deleteMany({ where });
    await db.teamPlanningConfig.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.delete({ where: { id: organizationId } });
  });

  async function configure(maxConsecutiveDays: number, extra: object = {}) {
    const value = { ...settings(maxConsecutiveDays), ...extra };
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom, mode: 'CYCLE', timeZone: 'UTC', settings: value } });
    return { revisions: [{ version: 1, effectiveFrom, settings: value }] };
  }
  async function draft(snapshot: object, startDate: string, endDate: string, status: 'DRAFT' | 'PUBLISHED') {
    return db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: manager.id, startDate, endDate, configVersion: 1, settingsSnapshot: snapshot, status,
      ...(status === 'PUBLISHED' ? { publishedAt: new Date() } : {}) } });
  }
  const shift = (draftId: string, userId: string, date: string, active: boolean) => db.teamShift.create({ data: { organizationId, teamId, draftId, userId, date,
    slotCode: 'M', positionCode: 'GENERAL', startMinute: 360, endMinute: 780, breakMinutes: 20, timeZone: 'UTC',
    startsAt: new Date(`${date}T06:00:00Z`), endsAt: new Date(`${date}T13:00:00Z`), requiredSkillIds: [], active } });

  // [repère, premier jour, dernier jour] : la série compte toujours repère + 1 jours.
  // Les témoins à ±8 jours restaient visibles avant correction.
  const cases: [number, number, number][] = [[12, -8, 4], [12, -9, 3], [12, -3, 9], [31, -31, 0], [31, 0, 31]];

  it.each(cases)('remplacement : repère %i, série de J%i à J+%i signalée', async (max, from, to) => {
    const snapshot = await configure(max);
    const published = await draft(snapshot, addDays(target, from), addDays(target, to), 'PUBLISHED');
    for (let day = from; day <= to; day++) if (day !== 0) await shift(published.id, b.id, addDays(target, day), true);
    const replaced = await shift(published.id, a.id, target, true);
    const preview = await previewShiftReplacement(manager, replaced.id, b.id);
    expect(preview.issues.map((issue) => issue.code)).toContain('consecutive_days');
    expect(preview.issues.find((issue) => issue.code === 'consecutive_days')!.message).toBe(`${max + 1} jours travaillés d’affilée, au-delà du repère de ${max} jours.`);
  });

  it.each(cases.filter(([, from]) => from < 0))('simulation d’un brouillon : repère %i, publié depuis J%i, brouillon jusqu’à J+%i', async (max, from, to) => {
    const snapshot = await configure(max);
    const published = await draft(snapshot, addDays(target, from), addDays(target, -1), 'PUBLISHED');
    for (let day = from; day < 0; day++) await shift(published.id, b.id, addDays(target, day), true);
    const next = await draft(snapshot, target, addDays(target, to), 'DRAFT');
    for (let day = 0; day <= to; day++) await shift(next.id, b.id, addDays(target, day), false);
    const simulation = await simulateTeamPlanningDraft(manager, next.id, next.version);
    expect(simulation.issues.filter((issue) => issue.code === 'consecutive_days').map((issue) => issue.message))
      .toEqual([`${max + 1} jours travaillés d’affilée, au-delà du repère de ${max} jours.`]);
  });
  it.each(['WARN', 'BLOCK'] as const)('moyenne sur douze semaines : publication %s, historique au-delà de huit jours', async (severity) => {
    const snapshot = await configure(0, { minBreakMinutes: 0, averageWeeklyHoursSeverity: severity });
    const first = addDays(target, -77);
    const prior = await draft(snapshot, first, addDays(target, -1), 'PUBLISHED');
    await addElevenWeeks(prior.id, first);
    const next = await draft(snapshot, target, target, 'DRAFT');
    await shift(next.id, b.id, target, false);
    const simulation = await simulateTeamPlanningDraft(manager, next.id, next.version);
    expect(simulation.issues.filter((issue) => issue.code === 'average_weekly_hours')).toEqual([
      expect.objectContaining({ userId: b.id, level: severity === 'BLOCK' ? 'block' : 'warn' }),
    ]);
    const reason = 'Charge exceptionnelle examinée pour ces services de test.';
    if (severity === 'BLOCK') {
      await expect(publishTeamPlanningDraft(manager, next.id, next.version, simulation.hash, reason)).rejects.toMatchObject({ code: 'blocked_planning' });
    } else {
      await expect(publishTeamPlanningDraft(manager, next.id, next.version, simulation.hash)).rejects.toMatchObject({ code: 'exception_reason_required' });
      await publishTeamPlanningDraft(manager, next.id, next.version, simulation.hash, reason);
      const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: next.id } });
      expect(event.data).toMatchObject({ exceptionReason: reason, acceptedWarnings: expect.arrayContaining([expect.objectContaining({ code: 'average_weekly_hours', userId: b.id })]) });
    }
  });

  it.each(['WARN', 'BLOCK'] as const)('moyenne sur douze semaines : remplacement %s, voisins futurs et relecture au moment de décider', async (severity) => {
    const snapshot = await configure(0, { minBreakMinutes: 0, averageWeeklyHoursSeverity: severity });
    const published = await draft(snapshot, target, addDays(target, 83), 'PUBLISHED');
    await addElevenWeeks(published.id, addDays(target, 7));
    const replaced = await shift(published.id, a.id, target, true);
    const preview = await previewShiftReplacement(manager, replaced.id, b.id);
    const averages = preview.issues.filter((issue) => issue.code === 'average_weekly_hours');
    expect(averages).toHaveLength(1);
    expect(averages[0].level ?? 'block').toBe(severity === 'BLOCK' ? 'block' : 'warn');
    expect(preview.eligible).toBe(severity === 'WARN');
    const input = { shiftId: replaced.id, candidateId: b.id, version: replaced.version };
    if (severity === 'BLOCK') {
      await expect(applyShiftReplacement(manager, { ...input, exceptionReason: 'Contrôle du blocage explicite.' })).rejects.toThrow();
      expect((await db.teamShift.findUniqueOrThrow({ where: { id: replaced.id } })).userId).toBe(a.id);
    } else {
      await expect(applyShiftReplacement(manager, input)).rejects.toMatchObject({ code: 'exception_reason_required' });
      await applyShiftReplacement(manager, { ...input, exceptionReason: 'Charge examinée sur les douze semaines.' });
      const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning.replacement', subjectId: replaced.id } });
      expect(event.data).toMatchObject({ acceptedWarnings: expect.arrayContaining([expect.objectContaining({ code: 'average_weekly_hours' })]) });
    }
  });

  async function addElevenWeeks(draftId: string, first: string) {
    await db.teamShift.createMany({ data: Array.from({ length: 66 }, (_, index) => {
      const date = addDays(first, 7 * Math.floor(index / 6) + index % 6);
      return { organizationId, teamId, draftId, userId: b.id, date, slotCode: 'M', positionCode: 'GENERAL', startMinute: 360, endMinute: 840,
        breakMinutes: 0, timeZone: 'UTC', startsAt: new Date(`${date}T06:00:00Z`), endsAt: new Date(`${date}T14:00:00Z`), requiredSkillIds: [], active: true };
    }) });
  }

});
