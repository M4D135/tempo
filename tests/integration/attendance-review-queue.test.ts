import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getAttendanceReviewQueue } from '@/server/services/attendance-review-queue';
import { approveAttendanceDay, getAttendanceDay } from '@/server/services/attendance';

const run = `attendance-review-${randomUUID()}`;
const date = '2020-01-07';
const today = '2020-01-08';
const now = new Date(`${today}T10:00:00Z`);
const at = (time: string, day = date) => new Date(`${day}T${time}:00Z`);

describe.skipIf(!process.env.DATABASE_URL)('file des pointages à examiner : PostgreSQL synthétique', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let otherTeam = ''; let foreignTeam = ''; let policyId = ''; let typeId = '';
  let manager: SafeUser; let staff: SafeUser; let colleague: SafeUser; let admin: SafeUser;
  async function person(name: string, organizationId = org) {
    return db.user.create({ data: { organizationId, email: `${run}-${name}@example.invalid`, firstName: name, lastName: 'Synthétique' } });
  }
  async function clear() {
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where }); await db.leaveRequest.deleteMany({ where });
  }
  async function published(userId = staff.id, day = date, from = '08:00', to = '16:00', end = day, targetTeam = team, organizationId = org) {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId: targetTeam, startDate: day, endDate: day, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id, publishedAt: at('06:00', day) } });
    return db.teamShift.create({ data: { organizationId, teamId: targetTeam, userId, draftId: draft.id, date: day, slotCode: 'DAY', positionCode: 'TEST',
      startMinute: Number(from.slice(0, 2)) * 60 + Number(from.slice(3)), endMinute: Number(to.slice(0, 2)) * 60 + Number(to.slice(3)), endDayOffset: end === day ? 0 : 1,
      startsAt: at(from, day), endsAt: at(to, end), timeZone: 'UTC', active: true } });
  }
  async function punch(kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, userId = staff.id, day = date, targetTeam = team) {
    return db.attendancePunch.create({ data: { organizationId: org, teamId: targetTeam, userId, kind, occurredAt: at(time, day), recordedAt: at(time, day), workDate: day, timeZone: 'UTC',
      source: 'WEB', sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId } });
  }
  async function correction(userId = staff.id, day = date, status: 'PENDING' | 'APPROVED' = 'PENDING', sourcePunchIds: string[] = [], points: Array<{ kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END'; at: number }> = []) {
    return db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId, requestedById: userId, workDate: day, timeZone: 'UTC', status,
      reason: 'MOTIF_CORRECTION_CONFIDENTIEL', reviewComment: 'COMMENTAIRE_CONFIDENTIEL', sourceFingerprint: 'fixture', proposedPunches: { points, sourcePunchIds },
      ...(status === 'APPROVED' ? { reviewedById: manager.id, reviewedAt: at('19:00', day) } : {}) } });
  }
  const queue = (input: Parameters<typeof getAttendanceReviewQueue>[1] = {}) => getAttendanceReviewQueue(manager, { teamId: team, from: date, to: today, ...input }, now);
  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    manager = await person('Responsable'); staff = await person('Léa'); colleague = await person('Hugo'); admin = await person('Admin');
    admin = await db.user.update({ where: { id: admin.id }, data: { isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [{ userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }, { userId: manager.id, permission: 'team.manage', effect: 'DENY' }] });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: manager.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'ÉQUIPE_NON_AUTORISÉE' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    await db.user.updateMany({ where: { id: { in: [staff.id, colleague.id] } }, data: { primaryTeamId: team } });
    policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: manager.id, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, attendanceToleranceMinutes: 10 } })).id;
    typeId = (await db.leaveType.create({ data: { organizationId: org, code: 'PRIVATE', label: 'TYPE_CONFIDENTIEL', requiresBalance: false } })).id;
  });
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.teamAttendancePolicy.deleteMany({ where }); await db.leaveType.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } }); await db.team.deleteMany({ where }); await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });
  it('retrouve sortie ouverte et prévu terminé sans pointage, avec leurs sources distinctes', async () => {
    await published(); await punch('IN', '08:00'); await published(colleague.id);
    const result = await queue();
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: staff.id, type: 'OPEN_SESSION', workedMilliseconds: 0 }),
      expect.objectContaining({ userId: colleague.id, type: 'NO_PUNCH', expectedMinutes: 480 }),
    ]));
    expect(result.total).toBe(2); expect(result.checkedDays).toBe(2);
  });
  it('ne signale pas une nuit active, même si elle a commencé la veille', async () => {
    await published(staff.id, date, '22:00', '11:00', today); await punch('IN', '22:00');
    await published(colleague.id, date, '22:00', '11:00', today);
    expect((await queue()).rows).toEqual([]);
    expect((await getAttendanceReviewQueue(manager, { teamId: team, from: date, to: today }, at('12:00', today))).total).toBe(2);
  });
  it('applique les absences confirmées aux demi-journées sans lire les motifs', async () => {
    await published(); await punch('IN', '12:00'); await punch('OUT', '16:00');
    await db.leaveRequest.create({ data: { organizationId: org, userId: staff.id, leaveTypeId: typeId, startDate: date, endDate: date, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5,
      status: 'CANCELLATION_PENDING', privateReason: 'MOTIF_ABSENCE_CONFIDENTIEL', handoverNote: 'RELAIS_CONFIDENTIEL' } });
    expect((await queue()).rows).toEqual([]);
    await punch('OUT', '17:00');
    const result = await queue();
    expect(result.rows[0]).toMatchObject({ type: 'INCOMPLETE', expectedMinutes: 240 });
    expect(JSON.stringify(result)).not.toMatch(/CONFIDENTIEL|privateReason|leaveTypeId|handoverNote/);
  });
  it('réutilise la correction approuvée exacte puis conserve les nouveaux pointages', async () => {
    await published(); const raw = await punch('IN', '08:00');
    // Pause de 30 minutes : huit heures d'affilée seraient signalées par le repère de pause (constat R2).
    await correction(staff.id, date, 'APPROVED', [raw.id], [{ kind: 'IN', at: at('08:00').getTime() }, { kind: 'BREAK_START', at: at('12:00').getTime() },
      { kind: 'BREAK_END', at: at('12:30').getTime() }, { kind: 'OUT', at: at('16:30').getTime() }]);
    expect((await queue()).rows).toEqual([]);
    await punch('IN', '17:00');
    const result = await queue();
    expect(result.rows[0]).toMatchObject({ type: 'OPEN_SESSION', corrected: true, workedMilliseconds: 480 * 60_000 });
    expect(JSON.stringify(result)).not.toMatch(/MOTIF_CORRECTION|COMMENTAIRE_CONFIDENTIEL|sourcePunchIds|proposedPunches/);
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(2);
  });
  it('retire une validation réellement actuelle et la fait réapparaître si la source du planning change', async () => {
    const shift = await published(); await punch('IN', '08:00'); await punch('OUT', '15:00');
    expect((await queue()).rows[0]?.type).toBe('DURATION_VARIANCE');
    const day = await getAttendanceDay(manager, team, staff.id, date);
    await approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 0 });
    expect((await queue()).rows).toEqual([]);
    await db.teamShift.update({ where: { id: shift.id }, data: { version: { increment: 1 }, positionCode: 'OTHER' } });
    expect((await queue()).rows[0]).toMatchObject({ type: 'DURATION_VARIANCE', previousApproval: true });
  });
  it('ne relit pas le passé avec une révision de tolérance postérieure au pointage', async () => {
    await published(); await punch('IN', '08:00'); await punch('OUT', '15:00');
    const next = await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: manager.id, version: 2, effectiveFrom: date, timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, attendanceToleranceMinutes: 120 } });
    expect((await queue()).rows[0]).toMatchObject({ type: 'DURATION_VARIANCE', toleranceMinutes: 10 });
    await db.teamAttendancePolicy.delete({ where: { id: next.id } });
  });
  it('retrouve les corrections archivées, exclut ses propres décisions et ignore les dates hors période', async () => {
    const archived = await person('Archivé'); await db.user.update({ where: { id: archived.id }, data: { deletedAt: now, status: 'DISABLED' } });
    await correction(archived.id); await correction(manager.id); await correction(staff.id, '2019-11-01');
    const result = await queue();
    expect(result.rows).toEqual([expect.objectContaining({ userId: archived.id, type: 'PENDING_CORRECTION' })]);
    expect((await getAttendanceDay(manager, team, archived.id, date)).workDate).toBe(date);
  });
  it('ne réclame rien sur un planning sans rattachement daté et conserve les traces historiques légitimes', async () => {
    await db.user.update({ where: { id: colleague.id }, data: { primaryTeamId: null } });
    const membership = await db.teamMembership.create({ data: { teamId: team, userId: colleague.id, startDate: at('00:00', today) } });
    await published(colleague.id);
    expect((await queue()).rows).toEqual([]);
    await punch('IN', '08:00', colleague.id);
    expect((await queue()).rows[0]).toMatchObject({ userId: colleague.id, type: 'OPEN_SESSION' });
    await db.teamMembership.delete({ where: { id: membership.id } });
    await db.user.update({ where: { id: colleague.id }, data: { primaryTeamId: team } });
  });
  it('préserve tenant et permissions effectives pour chaque accès', async () => {
    await published();
    for (const [actor, requested] of [[staff, team], [manager, otherTeam], [admin, foreignTeam], [{ ...admin, organizationId: foreignOrg }, foreignTeam]] as const) {
      await expect(getAttendanceReviewQueue(actor, { teamId: requested, from: date, to: today }, now)).rejects.toMatchObject({ status: 403 });
    }
    await db.userPermissionOverride.update({ where: { userId_permission: { userId: manager.id, permission: 'coverage.rule.manage.assigned' } }, data: { effect: 'DENY' } });
    await expect(queue()).rejects.toMatchObject({ status: 403 });
    await db.userPermissionOverride.update({ where: { userId_permission: { userId: manager.id, permission: 'coverage.rule.manage.assigned' } }, data: { effect: 'ALLOW' } });
  });
  it('signale un repos court mesuré depuis la veille hors période, sans bloquer la validation (constat R2)', async () => {
    // Lundi 6 janvier 2020, hors période : fin à 23 h. Mardi 7 : reprise à 8 h, sans planning publié.
    for (const [kind, time] of [['IN', '14:00'], ['BREAK_START', '18:00'], ['BREAK_END', '18:30'], ['OUT', '23:00']] as const) await punch(kind, time, staff.id, '2020-01-06');
    for (const [kind, time] of [['IN', '08:00'], ['BREAK_START', '12:00'], ['BREAK_END', '12:30'], ['OUT', '16:30']] as const) await punch(kind, time);
    // Ses propres journées restent hors de la file, repères compris.
    for (const [kind, time] of [['IN', '06:00'], ['OUT', '18:00']] as const) await punch(kind, time, manager.id);
    const result = await queue();
    expect(result.rows).toEqual([expect.objectContaining({ userId: staff.id, workDate: date, type: 'WORKING_TIME', expectedMinutes: null, markers: [{ code: 'SHORT_REST', minutes: 540 }] })]);
    expect(result.counts.WORKING_TIME).toBe(1);
    expect(result.exportsEnabled).toBe(true);
    const day = await getAttendanceDay(manager, team, staff.id, date);
    await approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 0 });
    expect((await queue()).rows).toEqual([]);
  });
  it('ajoute les repères au motif existant d’une journée longue', async () => {
    await published(); await punch('IN', '06:00'); await punch('OUT', '17:00');
    expect((await queue()).rows).toEqual([expect.objectContaining({ type: 'DURATION_VARIANCE', deltaMinutes: 180,
      markers: [{ code: 'LONG_DAY', minutes: 660 }, { code: 'NO_BREAK', minutes: 660 }] })]);
  });
  it('borne dates, recherche et pagination avant toute présentation', async () => {
    await expect(queue({ from: '2019-01-01' })).rejects.toMatchObject({ code: 'review_period' });
    await expect(queue({ to: '2020-01-09' })).rejects.toMatchObject({ code: 'review_period' });
    await expect(queue({ query: 'x'.repeat(101) })).rejects.toMatchObject({ code: 'review_search' });
    await expect(queue({ page: '-1' })).rejects.toMatchObject({ code: 'review_page' });
  });
  it('filtre et pagine des centaines de journées avec un nombre constant de lectures', async () => {
    await punch('IN', '08:00'); await queue();
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    try {
      await queue(); const baseline = spy.mock.calls.length;
      const ids = Array.from({ length: 99 }, () => randomUUID());
      await db.user.createMany({ data: ids.map((id, index) => ({ id, organizationId: org, email: `${run}-lot-${index}@example.invalid`, firstName: `Lot ${index}`, lastName: 'Synthétique', primaryTeamId: team })) });
      await db.attendancePunch.createMany({ data: ids.map((id) => ({ organizationId: org, teamId: team, userId: id, kind: 'IN' as const, occurredAt: at('08:00'), recordedAt: at('08:00'), workDate: date, timeZone: 'UTC', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'fixture', policyId })) });
      spy.mockClear(); const result = await queue({ query: 'lot', page: '2' });
      expect(result).toMatchObject({ total: 99, page: 2, pages: 5, checkedDays: 100 }); expect(result.rows).toHaveLength(20);
      expect(spy.mock.calls.length).toBeGreaterThan(0); expect(spy.mock.calls.length).toBeLessThanOrEqual(baseline + 2);
    } finally { spy.mockRestore(); }
  });
  it('refuse explicitement 501 personnes au lieu de fournir des compteurs tronqués', async () => {
    const ids = Array.from({ length: 501 }, () => randomUUID());
    await db.user.createMany({ data: ids.map((id, index) => ({ id, organizationId: org, email: `${run}-bound-${index}@example.invalid`, firstName: `Borne ${index}`, lastName: 'Synthétique', primaryTeamId: team })) });
    await db.attendancePunch.createMany({ data: ids.map((id) => ({ organizationId: org, teamId: team, userId: id, kind: 'IN' as const, occurredAt: at('08:00'), recordedAt: at('08:00'), workDate: date, timeZone: 'UTC', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'fixture', policyId })) });
    await expect(queue()).rejects.toMatchObject({ code: 'attendance_review_limit' });
  });
});
