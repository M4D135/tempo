import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import type { Prisma, TeamShift, User } from '@/generated/prisma/client';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { applyShiftReplacement, getShiftEquity, getShiftExchangeDashboard, previewShiftReplacement,
  proposeShiftSwap, respondShiftSwap, suggestPublishedShiftReplacements, expireShiftSwaps } from '@/server/services/shift-exchanges';
import { publishTeamPlanningDraft, simulateTeamPlanningDraft } from '@/server/services/team-planning';

describe.skipIf(!process.env.DATABASE_URL)('échanges et remplacements PostgreSQL', () => {
  let organizationId: string;
  let foreignOrgId: string;
  let manager: User;
  let a: User;
  let b: User;
  let c: User;
  let outsider: User;
  let foreign: User;
  let teamId: string;
  let draftId: string;
  let skillId: string;
  let leaveTypeId: string;
  let offered: TeamShift;
  let requested: TeamShift;
  const future = addDays(todayISO('UTC'), 40);
  const start = addDays(future, (8 - isoWeekday(future)) % 7);
  const end = addDays(start, 13);

  beforeEach(async () => {
    const run = `swap-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrgId = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    const role = await db.aclRole.create({ data: { organizationId, name: 'Responsable de planning', permissions: ['coverage.rule.manage.assigned'] } });
    [manager, a, b, c, outsider] = await Promise.all(['manager', 'a', 'b', 'c', 'outsider'].map((name) => db.user.create({ data: {
      organizationId, email: `${run}-${name}@test.local`, firstName: name, lastName: 'Synthétique', timezone: 'UTC',
    } })));
    foreign = await db.user.create({ data: { organizationId: foreignOrgId, email: `${run}-foreign@test.local`, firstName: 'Foreign', lastName: 'Synthetic', isSuperAdmin: true } });
    await db.userAclRole.createMany({ data: [{ userId: manager.id, roleId: role.id }, { userId: outsider.id, roleId: role.id }] });
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe synthétique', managerId: manager.id } })).id;
    await db.user.updateMany({ where: { id: { in: [manager.id, a.id, b.id, c.id] } }, data: { primaryTeamId: teamId } });
    [manager, a, b, c] = await Promise.all([manager.id, a.id, b.id, c.id].map((id) => db.user.findUniqueOrThrow({ where: { id } })));
    skillId = (await db.skill.create({ data: { organizationId, name: 'Poste synthétique', criticality: 3 } })).id;
    await db.userSkill.createMany({ data: [manager, a, b, c].map((user) => ({ userId: user.id, skillId })) });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'TYPE_PRIVE_SYNTHETIQUE', requiresBalance: false } })).id;
    const settings = { ...defaultTeamPlanningSettings(start, 'UTC'), mode: 'CYCLE', respectHolidays: false,
      slots: [{ code: 'DAY', label: 'Journée', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 30 }],
      positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [skillId], minimumBySlot: { DAY: 0 } }], cycle: { anchorDate: start, days: ['DAY', null] } };
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, createdById: manager.id, effectiveFrom: addDays(start, -5), mode: 'CYCLE', timeZone: 'UTC', settings: settings as Prisma.InputJsonValue } });
    draftId = (await db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: manager.id, startDate: start, endDate: end, configVersion: 1,
      settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: addDays(start, -5), settings }] }, status: 'PUBLISHED', publishedAt: new Date() } })).id;
    offered = await createShift(a.id, start);
    requested = await createShift(b.id, addDays(start, 2));
  });

  afterEach(async () => {
    vi.useRealTimers();
    const organizations = [organizationId, foreignOrgId].filter(Boolean);
    if (!organizations.length) return;
    const where = { organizationId: { in: organizations } };
    await db.notification.deleteMany({ where: { user: where } });
    await db.emailOutbox.deleteMany({ where });
    await db.auditEvent.deleteMany({ where });
    await db.shiftSwapRequest.deleteMany({ where });
    await db.teamShift.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where });
    await db.teamPlanningConfig.deleteMany({ where });
    await db.leaveRequest.deleteMany({ where });
    await db.leaveType.deleteMany({ where });
    await db.userSkill.deleteMany({ where: { user: where } });
    await db.skill.deleteMany({ where });
    await db.userAclRole.deleteMany({ where: { user: where } });
    await db.aclRole.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: organizations } } });
  });

  async function createShift(userId: string, date: string, extra: Partial<Prisma.TeamShiftUncheckedCreateInput> = {}) {
    return db.teamShift.create({ data: { organizationId, teamId, draftId, userId, date, slotCode: 'DAY', positionCode: 'GENERAL',
      startMinute: 480, endMinute: 960, breakMinutes: 30, timeZone: 'UTC', startsAt: new Date(`${date}T08:00:00Z`), endsAt: new Date(`${date}T16:00:00Z`), requiredSkillIds: [skillId], active: true, ...extra } });
  }
  const propose = () => proposeShiftSwap(a, { offeredShiftId: offered.id, requestedShiftId: requested.id, offeredVersion: offered.version, requestedVersion: requested.version, message: 'Message partagé synthétique.' });
  const readShift = (id: string) => db.teamShift.findUniqueOrThrow({ where: { id } });
  const readSwap = (id: string) => db.shiftSwapRequest.findUniqueOrThrow({ where: { id } });

  it('réserve le retrait au destinataire et ne permet plus de valider ensuite', async () => {
    const swap = await propose();
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    for (const other of [a, manager, c, foreign]) {
      await expect(respondShiftSwap(other, { id: swap.id, version: 2, action: 'peer_retract' })).rejects.toMatchObject({ status: other === foreign ? 404 : 403 });
    }
    await respondShiftSwap(b, { id: swap.id, version: 2, action: 'peer_retract' });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'DECLINED', version: 3 });
    await expect(respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' })).rejects.toMatchObject({ status: 409 });
    expect((await readShift(offered.id)).userId).toBe(a.id);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning.swap_peer_retract' } })).toBe(1);
  });

  it('arbitre atomiquement un retrait et une validation concurrents', async () => {
    const swap = await propose();
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    const results = await Promise.allSettled([
      respondShiftSwap(b, { id: swap.id, version: 2, action: 'peer_retract' }),
      respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const final = await readSwap(swap.id);
    expect(final.version).toBe(3);
    expect((await readShift(offered.id)).userId).toBe(final.status === 'APPROVED' ? b.id : a.id);
    expect((await readShift(requested.id)).userId).toBe(final.status === 'APPROVED' ? a.id : b.id);
  });

  it('persiste une expiration et la rejoue sans doubler audit ni notifications', async () => {
    const swap = await propose();
    expect(await expireShiftSwaps(foreignOrgId, { now: offered.startsAt })).toEqual({ examined: 0, invalidated: 0, failed: 0 });
    expect(await expireShiftSwaps(organizationId, { now: new Date(offered.startsAt.getTime() - 1) })).toEqual({ examined: 0, invalidated: 0, failed: 0 });
    expect(await expireShiftSwaps(organizationId, { now: offered.startsAt })).toEqual({ examined: 1, invalidated: 1, failed: 0 });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'STALE', invalidationReason: 'STARTED', invalidatedAt: offered.startsAt, version: 2 });
    expect(await expireShiftSwaps(organizationId, { now: offered.startsAt })).toEqual({ examined: 0, invalidated: 0, failed: 0 });
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning.swap_invalidated' } })).toBe(1);
    expect(await db.notification.count({ where: { user: { organizationId }, type: 'planning_swap_invalidated' } })).toBe(2);
    expect((await readShift(offered.id)).userId).toBe(a.id);
  });

  it('distingue un service modifié et un service commencé sans écrire lors du GET', async () => {
    const swap = await propose();
    await db.teamShift.update({ where: { id: offered.id }, data: { active: false, version: { increment: 1 } } });
    const dashboard = await getShiftExchangeDashboard(a, { teamId, start, end });
    expect(dashboard.swaps[0]).toMatchObject({ status: 'STALE', invalidationReason: 'MODIFIED' });
    expect((await readSwap(swap.id)).status).toBe('PEER_PENDING');
    expect(await expireShiftSwaps(organizationId)).toEqual({ examined: 1, invalidated: 1, failed: 0 });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'STALE', invalidationReason: 'MODIFIED' });
  });

  it('la course expiration/décision au début du service ne peut plus changer les affectations', async () => {
    const swap = await propose();
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(offered.startsAt);
    const [decision, expiry] = await Promise.allSettled([
      respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' }),
      expireShiftSwaps(organizationId),
    ]);
    expect(decision.status).toBe('rejected');
    expect(expiry.status).toBe('fulfilled');
    expect(await readSwap(swap.id)).toMatchObject({ status: 'STALE', invalidationReason: 'STARTED', version: 3 });
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning.swap_invalidated' } })).toBe(1);
    expect((await readShift(offered.id)).userId).toBe(a.id);
  });

  it('permet de finir un échange déjà proposé mais bloque toute nouvelle proposition après désactivation', async () => {
    const swap = await proposeShiftSwap(a, { offeredShiftId: offered.id, requestedShiftId: requested.id, offeredVersion: offered.version, requestedVersion: requested.version });
    const config = await getFeatureConfiguration(manager, { teamId });
    await updateFeatureConfiguration(manager, { teamId, expectedVersion: config.version, expectedOrganizationVersion: config.organizationVersion, changes: { shift_swaps: false } });
    await expect(proposeShiftSwap(a, { offeredShiftId: offered.id, requestedShiftId: requested.id, offeredVersion: offered.version, requestedVersion: requested.version })).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: offered.version })).rejects.toMatchObject({ code: 'feature_disabled' });
    expect((await getShiftExchangeDashboard(manager, { teamId, start, end })).canCreate).toBe(false);
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    await respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' });
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } })).status).toBe('APPROVED');
    expect((await db.teamShift.findUniqueOrThrow({ where: { id: offered.id } })).userId).toBe(b.id);
  });

  // Constat G10 : deux remplacements directs ne contournent plus la garde
  // d'auto-validation d'un échange.
  it('exige un autre responsable pour remplacer son propre service ou s’y affecter', async () => {
    const own = await createShift(manager.id, addDays(start, 4));
    await expect(applyShiftReplacement(manager, { shiftId: own.id, candidateId: c.id, version: own.version })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Un autre responsable') });
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: manager.id, version: offered.version })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Un autre responsable') });
    expect(await readShift(own.id)).toMatchObject({ userId: manager.id, version: 1 });
    expect(await readShift(offered.id)).toMatchObject({ userId: a.id, version: 1 });
  });

  it('prévisualise sans écrire puis remplace réellement avec audit et notifications internes atomiques', async () => {
    const before = await readShift(offered.id);
    expect(await previewShiftReplacement(manager, offered.id, c.id)).toMatchObject({ eligible: true, version: 1, weekMinutesAfter: 450 });
    expect(await readShift(offered.id)).toEqual(before);
    expect(await db.notification.count({ where: { user: { organizationId } } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
    await applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1 });
    expect(await readShift(offered.id)).toMatchObject({ userId: c.id, version: 2, active: true });
    expect(await db.notification.count({ where: { user: { organizationId }, type: 'planning_replacement' } })).toBe(2);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'planning.replacement' } })).toBe(1);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: a.id, version: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('refuse lecture et mutation étrangères même superadmin et gestion non affectée à cette équipe', async () => {
    await expect(previewShiftReplacement(foreign, offered.id, c.id)).rejects.toMatchObject({ status: 404 });
    await expect(previewShiftReplacement(manager, offered.id, foreign.id)).rejects.toMatchObject({ status: 404 });
    await expect(applyShiftReplacement(outsider, { shiftId: offered.id, candidateId: c.id, version: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(getShiftExchangeDashboard(foreign, { teamId, start, end })).rejects.toMatchObject({ status: 404 });
    await expect(getShiftEquity(a, { teamId, start, end })).rejects.toMatchObject({ status: 403 });
    expect(await readShift(offered.id)).toMatchObject({ userId: a.id, version: 1 });
  });

  it('impose l’accord pair puis applique ensemble les deux créneaux après validation manager', async () => {
    const swap = await propose();
    await expect(respondShiftSwap(manager, { id: swap.id, version: 1, action: 'manager_approve' })).rejects.toMatchObject({ status: 409 });
    await expect(respondShiftSwap(c, { id: swap.id, version: 1, action: 'peer_accept' })).rejects.toMatchObject({ status: 403 });
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'MANAGER_PENDING', version: 2 });
    expect(await readShift(offered.id)).toMatchObject({ userId: a.id, version: 1 });
    await respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'APPROVED', version: 3, decidedById: manager.id });
    expect(await readShift(offered.id)).toMatchObject({ userId: b.id, version: 2 });
    expect(await readShift(requested.id)).toMatchObject({ userId: a.id, version: 2 });
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId } } } })).toBe(0);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
  });

  it('une proposition et une décision concurrentes ne produisent qu’un résultat métier chacune', async () => {
    const proposals = await Promise.allSettled([propose(), propose()]);
    expect(proposals.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const swap = await db.shiftSwapRequest.findFirstOrThrow({ where: { organizationId } });
    const replies = await Promise.allSettled([respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' }), respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_decline' })]);
    expect(replies.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await readSwap(swap.id)).toMatchObject({ version: 2 });
    expect(await db.auditEvent.count({ where: { organizationId, action: { in: ['planning.swap_peer_accept', 'planning.swap_peer_decline'] } } })).toBe(1);
  });

  it('revalide absence, compétences et affectation au moment de la validation finale', async () => {
    const swap = await propose();
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    const absence = await db.leaveRequest.create({ data: { organizationId, userId: b.id, leaveTypeId, startDate: start, endDate: start, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5, status: 'PENDING', privateReason: 'MOTIF_PRIVE_SYNTHETIQUE' } });
    await expect(respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' })).rejects.toMatchObject({ code: 'unavailable_replacement' });
    await db.leaveRequest.delete({ where: { id: absence.id } });
    await db.userSkill.delete({ where: { userId_skillId: { userId: b.id, skillId } } });
    await expect(respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' })).rejects.toMatchObject({ code: 'unavailable_replacement' });
    await db.userSkill.create({ data: { userId: b.id, skillId } });
    await db.user.update({ where: { id: b.id }, data: { primaryTeamId: null } });
    await expect(respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' })).rejects.toMatchObject({ code: 'unavailable_replacement' });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'MANAGER_PENDING', version: 2 });
    expect(await readShift(offered.id)).toMatchObject({ userId: a.id, version: 1 });
  });

  it('invalide l’échange si un remplacement intervient avant la réponse du pair', async () => {
    const swap = await propose();
    await applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1 });
    expect(await readSwap(swap.id)).toMatchObject({ status: 'STALE', version: 2 });
    await expect(respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' })).rejects.toMatchObject({ status: 409 });
  });

  it('ne masque pas un conflit publié dans une autre équipe du même salarié', async () => {
    const team = await db.team.create({ data: { organizationId, name: 'Autre équipe', managerId: manager.id } });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId: team.id, createdById: manager.id, startDate: start, endDate: end, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED' } });
    await createShift(c.id, start, { teamId: team.id, draftId: draft.id });
    // Constat R2 : les heures cumulées peuvent aussi avertir ; le chevauchement reste le point bloquant.
    expect(await previewShiftReplacement(manager, offered.id, c.id)).toMatchObject({ eligible: false, issues: expect.arrayContaining([{ code: 'overlap', message: expect.any(String) }]) });
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1 })).rejects.toMatchObject({ code: 'unavailable_replacement' });
  });

  it('la lecture personnelle n’expose pas les propositions d’autres salariés ni les données privées', async () => {
    const third = await createShift(c.id, addDays(start, 4));
    const swap = await proposeShiftSwap(b, { offeredShiftId: requested.id, requestedShiftId: third.id, offeredVersion: 1, requestedVersion: 1, message: 'MESSAGE_B_C_NON_PARTAGE' });
    const dashboard = await getShiftExchangeDashboard(a, { teamId, start, end });
    expect(dashboard.swaps).toEqual([]);
    expect(dashboard.members).toEqual([]);
    const serialized = JSON.stringify(dashboard);
    for (const value of [a.email, b.email, 'MESSAGE_B_C_NON_PARTAGE', 'requiredSkillIds', 'passwordHash']) expect(serialized).not.toContain(value);
    const before = await readSwap(swap.id);
    await db.teamShift.update({ where: { id: third.id }, data: { version: { increment: 1 } } });
    const own = await getShiftExchangeDashboard(b, { teamId, start, end });
    expect(own.swaps.find((entry) => entry.id === swap.id)).toMatchObject({ status: 'STALE' });
    expect(await readSwap(swap.id)).toEqual(before);
  });

  it('une lecture de pair reste limitée aux dates de son rattachement', async () => {
    await db.user.update({ where: { id: a.id }, data: { primaryTeamId: null } });
    await db.teamMembership.create({ data: { userId: a.id, teamId, startDate: new Date(`${start}T00:00:00Z`), endDate: new Date(`${start}T23:59:59.999Z`) } });
    const dashboard = await getShiftExchangeDashboard(a, { teamId, start, end });
    expect(dashboard.shifts.map((shift) => shift.id)).toEqual([offered.id]);
    await expect(propose()).rejects.toMatchObject({ code: 'unavailable_replacement' });
  });

  it('un participant manager ne valide pas son propre échange', async () => {
    const managerShift = await createShift(manager.id, addDays(start, 4));
    const swap = await proposeShiftSwap(manager, { offeredShiftId: managerShift.id, requestedShiftId: requested.id, offeredVersion: 1, requestedVersion: 1 });
    await respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' });
    await expect(respondShiftSwap(manager, { id: swap.id, version: 2, action: 'manager_approve' })).rejects.toMatchObject({ status: 403 });
  });

  it('l’équité conserve les personnes sans créneau et utilise les seules affectations publiées', async () => {
    const rows = await getShiftEquity(manager, { teamId, start, end });
    expect(rows.find((row) => row.userId === c.id)).toMatchObject({ shifts: 0, minutes: 0 });
    expect(rows.find((row) => row.userId === a.id)).toMatchObject({ shifts: 1, minutes: 450, nights: 0, weekends: 0 });
    expect(rows.find((row) => row.userId === b.id)).toMatchObject({ shifts: 1, minutes: 450 });
  });

  it('une nouvelle publication rend une ancienne proposition périmée sans réactiver ses affectations', async () => {
    const swap = await propose();
    const previousDraft = await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: draftId } });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: manager.id, startDate: start, endDate: end, configVersion: 1, settingsSnapshot: previousDraft.settingsSnapshot as Prisma.InputJsonValue } });
    await createShift(a.id, start, { draftId: draft.id, active: false });
    await createShift(b.id, addDays(start, 2), { draftId: draft.id, active: false });
    const simulation = await simulateTeamPlanningDraft(manager, draft.id, 1);
    await publishTeamPlanningDraft(manager, draft.id, 1, simulation.hash);
    await expect(respondShiftSwap(b, { id: swap.id, version: 1, action: 'peer_accept' })).rejects.toMatchObject({ status: 409 });
    expect(await readShift(offered.id)).toMatchObject({ active: false, userId: a.id });
  });
  it('classe les remplaçants du publié sans écrire ni exposer les données privées, et revalide les compétences à la décision', async () => {
    const before = await readShift(offered.id);
    const suggestions = await suggestPublishedShiftReplacements(manager, offered.id);
    expect(suggestions).toMatchObject({ shiftId: offered.id, version: 1, historyStart: addDays(start, -90), historyEnd: start });
    expect(suggestions.candidates.find((row) => row.userId === c.id)).toMatchObject({ eligible: true, weekMinutesAfter: 450 });
    expect(suggestions.candidates.some((row) => [a.id, outsider.id, foreign.id].includes(row.userId))).toBe(false);
    const serialized = JSON.stringify(suggestions);
    for (const privateValue of [a.email, b.email, c.email, 'passwordHash', 'requiredSkillIds']) expect(serialized).not.toContain(privateValue);
    expect(await readShift(offered.id)).toEqual(before);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
    expect(await db.notification.count({ where: { user: { organizationId } } })).toBe(0);
    await expect(suggestPublishedShiftReplacements(foreign, offered.id)).rejects.toMatchObject({ status: 404 });
    await expect(suggestPublishedShiftReplacements(outsider, offered.id)).rejects.toMatchObject({ status: 403 });
    await db.userSkill.update({ where: { userId_skillId: { userId: c.id, skillId } }, data: { validity: [{ startsOn: null, endsOn: addDays(start, -1) }], version: { increment: 1 } } });
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1 })).rejects.toMatchObject({ code: 'unavailable_replacement' });
    const refreshed = await suggestPublishedShiftReplacements(manager, offered.id);
    expect(refreshed.candidates.find((row) => row.userId === c.id)).toMatchObject({ eligible: false, issues: expect.arrayContaining([expect.objectContaining({ code: 'missing_skill' })]) });
    expect(await readShift(offered.id)).toEqual(before);
  });

  it('exige un motif audité pour une limite configurée en avertissement et ne contourne pas une limite bloquante', async () => {
    const config = await db.teamPlanningConfig.findFirstOrThrow({ where: { organizationId, teamId } });
    const settings = { ...(config.settings as Prisma.InputJsonObject), maxWeekMinutes: 300, weeklyHoursSeverity: 'WARN' };
    await db.teamPlanningConfig.update({ where: { id: config.id }, data: { settings } });
    const preview = await previewShiftReplacement(manager, offered.id, c.id);
    expect(preview).toMatchObject({ eligible: true, issues: expect.arrayContaining([expect.objectContaining({ code: 'weekly_limit', level: 'warn' })]) });
    await expect(applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1 })).rejects.toMatchObject({ code: 'exception_reason_required' });
    expect(await readShift(offered.id)).toMatchObject({ userId: a.id, version: 1 });
    await applyShiftReplacement(manager, { shiftId: offered.id, candidateId: c.id, version: 1, exceptionReason: 'Renfort synthétique exceptionnel validé par le responsable.' });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning.replacement' } });
    expect(audit.data).toMatchObject({ exceptionReason: 'Renfort synthétique exceptionnel validé par le responsable.', acceptedWarnings: expect.arrayContaining([expect.objectContaining({ code: 'weekly_limit' })]) });
    await db.teamPlanningConfig.update({ where: { id: config.id }, data: { settings: { ...settings, weeklyHoursSeverity: 'BLOCK' } } });
    await expect(applyShiftReplacement(manager, { shiftId: requested.id, candidateId: a.id, version: 1, exceptionReason: 'Ce motif ne doit jamais permettre de contourner un blocage.' })).rejects.toMatchObject({ code: 'unavailable_replacement' });
    expect(await readShift(requested.id)).toMatchObject({ userId: b.id, version: 1 });
  });

});
