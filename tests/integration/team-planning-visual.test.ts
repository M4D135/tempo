import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import type { User } from '@/generated/prisma/client';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { copyPublishedTeamPlanningDraft, generateTeamPlanningDraft, getTeamPlanningDraftReplacementSuggestions, publishTeamPlanningDraft,
  saveTeamPlanningConfig, simulateTeamPlanningDraft, updateTeamPlanningDraftShift } from '@/server/services/team-planning';

const hasDb = !!process.env.DATABASE_URL;
describe.skipIf(!hasDb)('planning visuel : édition atomique et reprise du publié', () => {
  let org: string; let team: string; let manager: User; let owner: User; let peer: User;
  const future = addDays(todayISO(), 30);
  const start = addDays(future, (8 - isoWeekday(future)) % 7);
  const end = addDays(start, 1);
  beforeEach(async () => {
    const suffix = `visual-${randomUUID()}`;
    org = (await db.organization.create({ data: { name: suffix, slug: suffix } })).id;
    [manager, owner, peer] = await Promise.all(['manager', 'owner', 'peer'].map((name) => db.user.create({ data: { organizationId: org, email: `${suffix}-${name}@test.local`, firstName: name, lastName: 'Synthétique', role: name === 'manager' ? 'ADMIN' : 'EMPLOYEE' } })));
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe visuelle', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [owner.id, peer.id] } }, data: { primaryTeamId: team } });
    await saveTeamPlanningConfig(manager, team, 0, start, defaultTeamPlanningSettings(start));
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
  const generate = () => generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
  const publish = async (id: string, version: number) => { const simulated = await simulateTeamPlanningDraft(manager, id, version); expect(simulated.canPublish).toBe(true); return publishTeamPlanningDraft(manager, id, version, simulated.hash); };
  const firstShift = (draftId: string) => db.teamShift.findFirstOrThrow({ where: { draftId, userId: owner.id, date: start, slotCode: 'AM' } });
  const input = (shiftId: string) => ({ shiftId, userId: owner.id, date: start, slotCode: 'AM', positionCode: 'GENERAL', timing: { startMinute: 570, endMinute: 720, endDayOffset: 0 as const, breakMinutes: 15 } });

  it('modifie personne, date et horaires sous le même ID, invalide la simulation et préserve les cycles', async () => {
    const draft = await generate(); const shift = await firstShift(draft.id);
    const configBefore = await db.teamPlanningConfig.findMany({ where: { organizationId: org } });
    await simulateTeamPlanningDraft(manager, draft.id, draft.version);
    await updateTeamPlanningDraftShift(manager, draft.id, draft.version, { ...input(shift.id), userId: peer.id, date: end });
    expect(await db.teamShift.count({ where: { draftId: draft.id } })).toBe(8);
    expect(await db.teamShift.findUniqueOrThrow({ where: { id: shift.id } })).toMatchObject({ userId: peer.id, date: end, startMinute: 570, endMinute: 720, breakMinutes: 15, version: 2, active: false });
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ version: 2, simulationHash: null, status: 'DRAFT' });
    expect(await db.teamPlanningConfig.findMany({ where: { organizationId: org } })).toEqual(configBefore);
    expect(await db.teamCycleAssignment.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: org } } } })).toBe(0);
  });

  it('une seule modification concurrente réussit, sans suppression ni doublon', async () => {
    const draft = await generate(); const shift = await firstShift(draft.id);
    const result = await Promise.allSettled([updateTeamPlanningDraftShift(manager, draft.id, 1, input(shift.id)), updateTeamPlanningDraftShift(manager, draft.id, 1, { ...input(shift.id), date: end })]);
    expect(result.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(await db.teamShift.count({ where: { draftId: draft.id } })).toBe(8);
    expect(await db.teamShift.findUniqueOrThrow({ where: { id: shift.id } })).toMatchObject({ version: 2 });
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'planning_draft_edited' } })).toBe(1);
  });

  it.each(['date', 'pause', 'half', 'member'] as const)('annule entièrement une modification invalide (%s)', async (failure) => {
    const draft = await generate(); const shift = await firstShift(draft.id); const change = input(shift.id);
    if (failure === 'date') change.date = addDays(end, 1);
    if (failure === 'pause') change.timing.breakMinutes = 150;
    if (failure === 'half') change.timing.endMinute = 780;
    if (failure === 'member') change.userId = manager.id;
    await expect(updateTeamPlanningDraftShift(manager, draft.id, 1, change)).rejects.toBeTruthy();
    expect(await db.teamShift.findUniqueOrThrow({ where: { id: shift.id } })).toEqual(shift);
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ version: 1 });
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'planning_draft_edited' } })).toBe(0);
  });

  it('refuse salarié, tenant étranger et mutation du publié', async () => {
    const draft = await generate(); const shift = await firstShift(draft.id);
    await expect(updateTeamPlanningDraftShift(owner, draft.id, 1, input(shift.id))).rejects.toMatchObject({ status: 403 });
    await expect(updateTeamPlanningDraftShift({ ...manager, organizationId: 'foreign' }, draft.id, 1, input(shift.id))).rejects.toMatchObject({ status: 404 });
    await publish(draft.id, 1);
    await expect(updateTeamPlanningDraftShift(manager, draft.id, 2, input(shift.id))).rejects.toMatchObject({ code: 'stale_draft' });
    expect(await db.teamShift.findUniqueOrThrow({ where: { id: shift.id } })).toMatchObject({ startMinute: 540, active: true });
  });

  it('reprend les horaires ponctuels exactement sans toucher au publié puis les republie après simulation', async () => {
    const initial = await generate(); const shift = await firstShift(initial.id);
    await updateTeamPlanningDraftShift(manager, initial.id, 1, input(shift.id));
    await publish(initial.id, 2);
    const before = await db.teamShift.findMany({ where: { draftId: initial.id }, orderBy: { id: 'asc' } });
    const notifications = await db.notification.count({ where: { user: { organizationId: org } } });
    const copied = await copyPublishedTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
    const rows = await db.teamShift.findMany({ where: { draftId: copied.id } });
    expect(rows).toHaveLength(8);
    expect(rows.find((row) => row.date === start && row.userId === owner.id && row.slotCode === 'AM')).toMatchObject({ startMinute: 570, endMinute: 720, breakMinutes: 15, active: false, version: 1 });
    expect(rows.every((row) => before.every((original) => original.id !== row.id))).toBe(true);
    expect(await db.teamShift.findMany({ where: { draftId: initial.id }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.notification.count({ where: { user: { organizationId: org } } })).toBe(notifications);
    await expect(publishTeamPlanningDraft(manager, copied.id, copied.version, 'invented')).rejects.toMatchObject({ code: 'stale_simulation' });
    await publish(copied.id, copied.version);
    expect(await db.teamShift.count({ where: { draftId: initial.id, active: true } })).toBe(0);
    expect(await db.teamShift.count({ where: { draftId: copied.id, active: true } })).toBe(8);
  });

  it('détecte une modification du publié depuis sa reprise, même avant la première simulation', async () => {
    const initial = await generate(); await publish(initial.id, 1);
    const copy = await copyPublishedTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
    const replacement = await generate(); await publish(replacement.id, 1);
    await expect(simulateTeamPlanningDraft(manager, copy.id, 1)).rejects.toMatchObject({ code: 'published_source_changed' });
  });

  it('refuse la reprise non autorisée, passée ou traversant une journée non publiée', async () => {
    const initial = await generate(); await publish(initial.id, 1);
    await expect(copyPublishedTeamPlanningDraft(owner, team, { startDate: start, endDate: end, configVersion: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(copyPublishedTeamPlanningDraft(manager, team, { startDate: todayISO(), endDate: todayISO(), configVersion: 1 })).rejects.toMatchObject({ code: 'past_planning' });
    await expect(copyPublishedTeamPlanningDraft(manager, team, { startDate: start, endDate: addDays(end, 1), configVersion: 1 })).rejects.toMatchObject({ code: 'unpublished_period' });
    expect(await db.teamPlanningDraft.count({ where: { organizationId: org, status: 'DRAFT' } })).toBe(0);
  });

  it('propose un remplaçant libre puis l’écarte après une absence confirmée, sans fuite de motif', async () => {
    const draft = await generate(); const shift = await firstShift(draft.id);
    const occupied = await db.teamShift.findFirstOrThrow({ where: { draftId: draft.id, userId: peer.id, date: start, slotCode: 'AM' } });
    await updateTeamPlanningDraftShift(manager, draft.id, 1, { shiftId: occupied.id, remove: true });
    const suggestions = await getTeamPlanningDraftReplacementSuggestions(manager, draft.id, 2, shift.id);
    expect(suggestions.candidates.find((candidate) => candidate.userId === peer.id)).toMatchObject({ eligible: true, issues: [] });
    const type = await db.leaveType.create({ data: { organizationId: org, code: 'TEST', label: 'Secret médical', requiresBalance: false } });
    await db.leaveRequest.create({ data: { organizationId: org, userId: peer.id, leaveTypeId: type.id, startDate: start, endDate: start, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5, status: 'APPROVED', privateReason: 'Raison privée' } });
    const latest = await getTeamPlanningDraftReplacementSuggestions(manager, draft.id, 2, shift.id);
    expect(latest.candidates.find((candidate) => candidate.userId === peer.id)).toMatchObject({ eligible: false, issues: [{ code: 'confirmed_absence' }] });
    expect(JSON.stringify(latest)).not.toMatch(/Secret médical|Raison privée|leaveType|requestId/);
    await expect(getTeamPlanningDraftReplacementSuggestions(owner, draft.id, 2, shift.id)).rejects.toMatchObject({ status: 403 });
    await expect(getTeamPlanningDraftReplacementSuggestions(manager, draft.id, 1, shift.id)).rejects.toMatchObject({ code: 'stale_draft' });
  });
});
