import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { Prisma, User } from '@/generated/prisma/client';
import { addDays, todayISO } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { defaultTeamPlanningSettings, type TeamPlanningSettings } from '@/server/domain/team-planning';
import { applyShiftReplacement, previewShiftReplacement } from '@/server/services/shift-exchanges';
import { copyPublishedTeamPlanningDraft, generateTeamPlanningDraft, publishTeamPlanningDraft, saveTeamCycleAssignment, saveTeamPlanningConfig,
  simulateTeamPlanningDraft, updateTeamPlanningDraftShift } from '@/server/services/team-planning';

// Constat R6 (lot 16) : un service publié qui change dans le délai de
// prévenance (sept jours par défaut) demande un motif, conservé dans l'audit.
// Décision de David : une première publication dans ce délai aussi, avec son
// propre libellé. Le délai se compte depuis maintenant : les dates sont donc
// relatives au jour d'exécution, avec une marge d'au moins deux jours de part
// et d'autre des bornes du délai.
describe.skipIf(!process.env.DATABASE_URL)('constat R6 : délai de prévenance sur PostgreSQL', () => {
  let organizationId: string;
  let teamId: string;
  let manager: User;
  let a: User;
  let b: User;
  let c: User;
  const today = todayISO();
  const start = addDays(today, 2);
  const end = addDays(today, 12);
  const near = addDays(today, 3);
  const far = addDays(today, 11);
  const reason = 'Remplacement d’un service suite à une réorganisation urgente.';
  const firstReason = 'Planning des prochains jours publié tardivement, équipe prévenue.';
  const firstPublication = 'Service publié moins de 7 jours avant son début (première publication, délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de cette publication tardive.';
  const bodies = async (user: User) => (await db.notification.findMany({ where: { userId: user.id, type: 'planning_published' }, orderBy: { createdAt: 'asc' } })).map((item) => item.body);
  const settings = (over: Partial<TeamPlanningSettings> = {}): TeamPlanningSettings => ({ ...defaultTeamPlanningSettings(start), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
    slots: [{ code: 'D', label: 'Journée', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 30 }],
    positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { D: 0 } }], cycle: { anchorDate: start, days: ['D', 'D', 'D', 'D', 'D', null, null] }, ...over });

  beforeEach(async () => {
    const run = `r6-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    [manager, a, b, c] = await Promise.all(['manager', 'a', 'b', 'c'].map((name) => db.user.create({ data: {
      organizationId, email: `${run}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE' } })));
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe R6', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [a.id, b.id, c.id] } }, data: { primaryTeamId: teamId } });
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

  /** Première publication de la période. Décision R6 : ses services des
   * sept prochains jours sont publiés dans le délai et demandent un motif ;
   * aucune autre alerte. */
  async function publishFirst(config: TeamPlanningSettings) {
    await saveTeamPlanningConfig(manager, teamId, 0, start, config);
    // c est au repos le jour proche : candidat de remplacement sans autre alerte.
    for (const [user, offset] of [[a, 0], [b, 0], [c, 4]] as const) await saveTeamCycleAssignment(manager, teamId, { userId: user.id, startDate: start, endDate: end, offset, positionCode: 'GENERAL' });
    const draft = await generateTeamPlanningDraft(manager, teamId, { startDate: start, endDate: end, configVersion: 1 });
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    const noticeEnd = addDays(today, config.changeNoticeDays ?? 7);
    expect(simulation.issues.every((issue) => issue.code === 'short_notice' && issue.firstPublication && issue.date < noticeEnd)).toBe(true);
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, simulation.issues.length ? firstReason : undefined);
  }
  /** Brouillon d'un seul jour où seule a travaille (b et c sont au repos dans le cycle). */
  async function singleDay(day: string, config: TeamPlanningSettings) {
    await saveTeamPlanningConfig(manager, teamId, 0, day, { ...config, cycle: { anchorDate: day, days: ['D', null] } });
    for (const [user, offset] of [[a, 0], [b, 1], [c, 1]] as const) await saveTeamCycleAssignment(manager, teamId, { userId: user.id, startDate: day, endDate: day, offset, positionCode: 'GENERAL' });
    const draft = await generateTeamPlanningDraft(manager, teamId, { startDate: day, endDate: day, configVersion: 1 });
    const row = await db.teamShift.findFirstOrThrow({ where: { organizationId, draftId: draft.id } });
    expect(row.userId).toBe(a.id);
    return { draft, row, simulation: await simulateTeamPlanningDraft(manager, draft.id, draft.version) };
  }
  /** Reprend le publié et retire les services de a aux dates données. */
  async function removeFromCopy(dates: string[]) {
    let draft = await copyPublishedTeamPlanningDraft(manager, teamId, { startDate: start, endDate: end, configVersion: 1 });
    for (const date of dates) {
      const row = await db.teamShift.findFirstOrThrow({ where: { organizationId, draftId: draft.id, userId: a.id, date } });
      draft = { ...draft, ...await updateTeamPlanningDraftShift(manager, draft.id, draft.version, { shiftId: row.id, remove: true }) };
    }
    return draft;
  }

  it('alerte un service publié retiré à moins de sept jours, exige un motif et le trace sans donnée sensible', async () => {
    await publishFirst(settings());
    const draft = await removeFromCopy([near, far]);
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.canPublish).toBe(true);
    expect(simulation.issues).toEqual([{ code: 'short_notice', level: 'warn', date: near, userId: a.id,
      message: 'Service publié modifié moins de 7 jours avant son début (délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de ce changement.' }]);
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash)).rejects.toMatchObject({ code: 'exception_reason_required' });
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, reason);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: draft.id } });
    expect(event.data).toMatchObject({ exceptionReason: reason, shortNoticeChanges: 1, acceptedWarnings: [{ code: 'short_notice', userId: a.id, date: near }] });
    for (const value of [a.email, b.email, 'passwordHash', 'privateReason']) expect(JSON.stringify(event.data)).not.toContain(value);
    expect((await bodies(a)).at(-1)).toContain('Un de vos services des prochains jours a changé : vérifiez vos horaires.');
    expect((await bodies(b)).at(-1)).not.toContain('a changé');
    expect(await db.teamShift.count({ where: { organizationId, userId: a.id, date: { in: [near, far] }, active: true } })).toBe(0);
  });

  // Relecture : les dates déjà publiées sont lues en base. Un service ajouté
  // après la première publication (publishFirst) sur une date publiée, à moins
  // de sept jours, alerte la personne ajoutée comme un changement.
  it('alerte un service ajouté sur une date déjà publiée, dans le délai', async () => {
    await publishFirst(settings());
    let draft = await copyPublishedTeamPlanningDraft(manager, teamId, { startDate: start, endDate: end, configVersion: 1 });
    for (const date of [near, far]) draft = { ...draft, ...await updateTeamPlanningDraftShift(manager, draft.id, draft.version, { userId: c.id, date, slotCode: 'D', positionCode: 'GENERAL' }) };
    const added = await db.teamShift.findFirstOrThrow({ where: { organizationId, draftId: draft.id, userId: c.id, date: near } });
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.issues.filter((issue) => issue.code === 'short_notice')).toEqual([{ code: 'short_notice', level: 'warn', date: near, userId: c.id, shiftId: added.id,
      message: 'Service publié modifié moins de 7 jours avant son début (délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de ce changement.' }]);
  });

  it('un délai réglé à zéro désactive l’alerte', async () => {
    await publishFirst(settings({ changeNoticeDays: 0 }));
    const draft = await removeFromCopy([near, far]);
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    expect(simulation.issues).toEqual([]);
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash);
  });

  it('un changement au-delà du délai de sept jours n’alerte pas', async () => {
    await publishFirst(settings());
    const draft = await removeFromCopy([far]);
    expect((await simulateTeamPlanningDraft(manager, draft.id, draft.version)).issues).toEqual([]);
  });

  it('décision R6 : une première publication à J+2 exige un motif, conservé dans l’audit, et prévient la personne', async () => {
    const day = addDays(today, 2);
    const { draft, row, simulation } = await singleDay(day, settings());
    expect(simulation.canPublish).toBe(true);
    expect(simulation.issues).toEqual([{ code: 'short_notice', level: 'warn', date: day, userId: a.id, shiftId: row.id, firstPublication: true, message: firstPublication }]);
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash)).rejects.toMatchObject({ code: 'exception_reason_required' });
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, firstReason);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: draft.id } });
    expect(event.data).toMatchObject({ exceptionReason: firstReason, shortNoticeChanges: 0, shortNoticePublications: 1,
      acceptedWarnings: [{ code: 'short_notice', userId: a.id, date: day, shiftId: row.id, firstPublication: true }] });
    for (const value of [a.email, 'passwordHash', 'privateReason']) expect(JSON.stringify(event.data)).not.toContain(value);
    expect(await bodies(a)).toEqual([`Période du ${day} au ${day}. Un de vos services des prochains jours vient d’être publié : vérifiez vos horaires.`]);
  });

  it('décision R6 : une première publication à J+9 ne demande aucun motif', async () => {
    const day = addDays(today, 9);
    const { draft, simulation } = await singleDay(day, settings());
    expect(simulation.issues).toEqual([]);
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash);
    expect(await bodies(a)).toEqual([`Période du ${day} au ${day}.`]);
  });

  it('décision R6 : un délai réglé à zéro désactive l’alerte de première publication', async () => {
    const day = addDays(today, 2);
    const { draft, simulation } = await singleDay(day, settings({ changeNoticeDays: 0 }));
    expect(simulation.issues).toEqual([]);
    await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning_published', subjectId: draft.id } });
    expect(event.data).toMatchObject({ warnings: 0, exceptionReason: null, shortNoticeChanges: 0, shortNoticePublications: 0 });
  });

  // Une date passée n'atteint jamais la prévenance : la garde de période
  // refuse sa simulation et sa publication. La règle du moteur (aucune alerte
  // pour une régularisation) est couverte par les tests unitaires.
  it('décision R6 : une date passée (régularisation) ne demande aucun motif de prévenance', async () => {
    const day = addDays(today, -1);
    const config = JSON.parse(JSON.stringify(settings({ cycle: { anchorDate: day, days: ['D'] } }))) as Prisma.InputJsonObject;
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom: day, mode: 'CYCLE', timeZone: 'Europe/Paris', settings: config } });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: manager.id, startDate: day, endDate: day, configVersion: 1,
      settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: day, settings: config }] } } });
    await db.teamShift.create({ data: { organizationId, teamId, draftId: draft.id, userId: a.id, date: day, slotCode: 'D', positionCode: 'GENERAL', startMinute: 480, endMinute: 960, breakMinutes: 30,
      timeZone: 'Europe/Paris', startsAt: civilTimeToInstant(day, 480, 'Europe/Paris'), endsAt: civilTimeToInstant(day, 960, 'Europe/Paris'), requiredSkillIds: [], active: false } });
    await expect(simulateTeamPlanningDraft(manager, draft.id, draft.version)).rejects.toMatchObject({ code: 'past_planning' });
    await expect(publishTeamPlanningDraft(manager, draft.id, draft.version, 'empreinte', firstReason)).rejects.toMatchObject({ code: 'past_planning' });
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning_published' } })).toBe(0);
  });

  it('un remplacement imposé dans le délai demande un motif conservé dans l’audit', async () => {
    await publishFirst(settings());
    const shift = await db.teamShift.findFirstOrThrow({ where: { organizationId, userId: a.id, date: near, active: true } });
    const preview = await previewShiftReplacement(manager, shift.id, c.id);
    expect(preview).toMatchObject({ eligible: true, issues: [{ code: 'short_notice', level: 'warn' }] });
    await expect(applyShiftReplacement(manager, { shiftId: shift.id, candidateId: c.id, version: shift.version })).rejects.toMatchObject({ code: 'exception_reason_required' });
    await applyShiftReplacement(manager, { shiftId: shift.id, candidateId: c.id, version: shift.version, exceptionReason: reason });
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning.replacement', subjectId: shift.id } });
    expect(event.data).toMatchObject({ exceptionReason: reason, acceptedWarnings: [{ code: 'short_notice', level: 'warn' }] });
    const later = await db.teamShift.findFirstOrThrow({ where: { organizationId, userId: a.id, date: far, active: true } });
    expect((await previewShiftReplacement(manager, later.id, c.id)).issues.map((issue) => issue.code)).not.toContain('short_notice');
  });
});
