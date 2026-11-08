import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getAttendanceReviewQueue } from '@/server/services/attendance-review-queue';
import { getTeamAttendanceNow } from '@/server/services/team-attendance-now';

const run = `team-now-${Date.now()}`;
const date = '2030-01-07';
const now = new Date(`${date}T10:00:00Z`);
const instant = (time: string, day = date) => new Date(`${day}T${time}:00Z`);

describe.skipIf(!process.env.DATABASE_URL)('vue responsable suivi d’équipe, données synthétiques', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let otherTeam = ''; let foreignTeam = ''; let policyId = '';
  let manager: SafeUser; let admin: SafeUser; let staff: SafeUser; let second: SafeUser;
  async function person(name: string, organizationId = org) { return db.user.create({ data: { organizationId, email: `${run}-${name}@example.invalid`, firstName: name, lastName: 'Synthétique' } }); }
  async function clearTraces() {
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.teamFeatureConfig.deleteMany({ where });
    await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamShift.deleteMany({ where }); await db.teamPlanningDraft.deleteMany({ where });
    await db.leaveRequest.deleteMany({ where }); await db.leaveType.deleteMany({ where });
  }
  async function published() {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: '2030-01-06', endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id } });
    return draft.id;
  }
  async function shift(userId: string, input = { date, from: '08:00', to: '16:00', endDay: date }) {
    const draftId = await published();
    return db.teamShift.create({ data: { organizationId: org, teamId: team, userId, draftId, date: input.date, startMinute: 480, endMinute: 960, endDayOffset: input.endDay === input.date ? 0 : 1, slotCode: 'DAY', positionCode: 'TEST', startsAt: instant(input.from, input.date), endsAt: instant(input.to, input.endDay), timeZone: 'Europe/Paris', active: true } });
  }
  async function punch(userId: string, kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, day = date, targetTeam = team) {
    return db.attendancePunch.create({ data: { organizationId: org, teamId: targetTeam, userId, kind, occurredAt: instant(time, day), recordedAt: instant(time, day), workDate: day, timeZone: 'Europe/Paris', source: 'WEB', sourceKey: `${userId}:${day}:${kind}:${time}`, payloadHash: 'synthetic-only', policyId } });
  }
  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    manager = await person('Responsable'); admin = await person('Admin'); staff = await person('Actif'); second = await person('Secondaire'); await person('Etranger', foreignOrg);
    admin = await db.user.update({ where: { id: admin.id }, data: { isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [{ userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }, { userId: manager.id, permission: 'team.manage', effect: 'DENY' }] });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: manager.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'ÉQUIPE_CONFIDENTIELLE' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    staff = await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: team } });
    await db.teamMembership.create({ data: { teamId: team, userId: second.id, startDate: instant('00:00', '2030-01-01'), endDate: instant('00:00', '2030-01-31') } });
    policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: manager.id, effectiveFrom: '2029-01-01', attendanceEnabled: true, webClockEnabled: true, timeZone: 'Europe/Paris' } })).id;
  });
  beforeEach(clearTraces);
  afterAll(async () => {
    await clearTraces();
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.teamAttendancePolicy.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where }); await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });

  it('retourne les états réels et compteurs bornés à l’équipe, sans N détails individuels', async () => {
    await shift(staff.id); await punch(staff.id, 'IN', '08:00'); await punch(staff.id, 'BREAK_START', '09:30');
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'BREAK', source: 'punches', workedMilliseconds: 90 * 60000 });
    expect(state.rows.find((row) => row.userId === second.id)).toMatchObject({ state: 'REST' });
    expect(state.counts.BREAK).toBe(1); expect(state.counts.REST).toBe(1);
    expect(state.asOf).toBe(now.toISOString());
  });
  it('ne convertit jamais une entrée absente en absence certaine', async () => {
    await shift(staff.id);
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'EXPECTED', source: 'published_planning' });
    expect(state.rows.find((row) => row.userId === staff.id)?.note).toContain('Présence à confirmer');
  });
  it.each(['attendance', 'attendance_web'] as const)('module %s arrêté : conserve les services publiés et les traces sans attendre de nouvelles entrées', async (key) => {
    await shift(staff.id);
    await db.teamFeatureConfig.create({ data: { organizationId: org, teamId: team, overrides: { [key]: false } } });
    let state = await getTeamAttendanceNow(manager, team, now);
    expect(state.features[key]).toBe(false);
    expect(state.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'DISABLED', source: 'configuration', planned: { date } });
    expect(state.counts.EXPECTED).toBe(0);
    await punch(staff.id, 'IN', '08:00');
    state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'WORKING', source: 'punches' });
    await db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: staff.id, workDate: date, timeZone: 'Europe/Paris', status: 'APPROVED', requestedById: staff.id, reviewedById: manager.id, reviewedAt: now, reason: 'Correction synthétique', sourceFingerprint: 'fixture', proposedPunches: [{ kind: 'IN', at: instant('08:00').getTime() }, { kind: 'OUT', at: instant('09:00').getTime() }] } });
    state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'OUT', source: 'approved_correction' });
  });
  it.each(['attendance', 'attendance_review'] as const)('module %s arrêté : ferme la file de vérification mais conserve les corrections engagées', async (key) => {
    await db.teamFeatureConfig.create({ data: { organizationId: org, teamId: team, overrides: { [key]: false } } });
    const correction = await db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: staff.id, requestedById: staff.id, workDate: '2020-01-01', timeZone: 'Europe/Paris', proposedPunches: [], reason: 'Correction synthétique', sourceFingerprint: 'fixture' } });
    await expect(getAttendanceReviewQueue(manager, { teamId: team }, now)).rejects.toMatchObject({ code: 'feature_disabled', status: 403 });
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.features.attendance_review).toBe(false);
    expect(state.pendingCorrections.map((item) => item.id)).toEqual([correction.id]);
  });
  it('canal web arrêté : la file ne crée pas de pointage manquant depuis le planning seul', async () => {
    await shift(staff.id, { date, from: '08:00', to: '09:00', endDay: date });
    await db.teamFeatureConfig.create({ data: { organizationId: org, teamId: team, overrides: { attendance_web: false } } });
    const queue = await getAttendanceReviewQueue(manager, { teamId: team, from: date, to: date }, now);
    expect(queue.total).toBe(0);
  });
  it('préserve frontières d’organisation et responsabilité réelle même avec un rôle administrateur', async () => {
    await expect(getTeamAttendanceNow(staff, team, now)).rejects.toMatchObject({ status: 403 });
    await expect(getTeamAttendanceNow(manager, otherTeam, now)).rejects.toMatchObject({ status: 403 });
    await expect(getTeamAttendanceNow(admin, foreignTeam, now)).rejects.toMatchObject({ status: 403 });
    await expect(getTeamAttendanceNow({ ...admin, organizationId: foreignOrg }, foreignTeam, now)).rejects.toMatchObject({ status: 403 });
  });
  it('respecte les rattachements datés, sans futur ni ancien membre ajouté à l’effectif', async () => {
    await db.teamMembership.update({ where: { teamId_userId: { teamId: team, userId: second.id } }, data: { endDate: instant('00:00', '2030-01-06') } });
    expect((await getTeamAttendanceNow(manager, team, now)).rows.map((row) => row.userId)).toEqual([staff.id]);
    await shift(second.id, { date: '2030-01-06', from: '22:00', to: '11:00', endDay: date });
    expect((await getTeamAttendanceNow(manager, team, now)).rows.find((row) => row.userId === second.id)).toMatchObject({ state: 'EXPECTED', workDate: '2030-01-06' });
    await db.teamMembership.update({ where: { teamId_userId: { teamId: team, userId: second.id } }, data: { startDate: instant('00:00', '2030-01-08'), endDate: null } });
    expect((await getTeamAttendanceNow(manager, team, now)).rows.some((row) => row.userId === second.id)).toBe(false);
    await db.teamMembership.update({ where: { teamId_userId: { teamId: team, userId: second.id } }, data: { startDate: instant('00:00', '2030-01-01'), endDate: instant('00:00', '2030-01-31') } });
  });
  it('applique les absences confirmées à la demi-journée locale sans exposer les motifs ni le type privé', async () => {
    const type = await db.leaveType.create({ data: { organizationId: org, code: 'PRIVATE', label: 'TYPE_CONFIDENTIEL', requiresBalance: false } });
    await db.leaveRequest.create({ data: { organizationId: org, userId: staff.id, leaveTypeId: type.id, startDate: date, endDate: date, startPart: 'AFTERNOON', endPart: 'AFTERNOON', status: 'SHORTEN_PENDING', chargedQuantity: 0.5, privateReason: 'MOTIF_SECRET', handoverNote: 'RELAIS_SECRET' } });
    const am = await getTeamAttendanceNow(manager, team, now);
    const pm = await getTeamAttendanceNow(manager, team, instant('11:00'));
    expect(am.rows.find((row) => row.userId === staff.id)?.state).not.toBe('PLANNED_ABSENCE');
    expect(pm.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'PLANNED_ABSENCE', source: 'confirmed_leave' });
    expect(JSON.stringify(pm)).not.toMatch(/MOTIF_SECRET|TYPE_CONFIDENTIEL|RELAIS_SECRET|privateReason|leaveTypeId/);
  });
  it('retrouve une ancienne entrée ouverte, y compris les sources historiques, puis sa correction approuvée', async () => {
    const raw = await punch(staff.id, 'IN', '08:00', '2029-12-01');
    await db.attendancePunch.update({ where: { id: raw.id }, data: { source: 'DEVICE' } });
    expect((await getTeamAttendanceNow(manager, team, now)).rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'REVIEW', workDate: '2029-12-01' });
    await db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: staff.id, workDate: '2029-12-01', timeZone: 'Europe/Paris', status: 'APPROVED', requestedById: staff.id, reviewedById: manager.id, reviewedAt: now, reason: 'RAISON_PRIVEE_CORRECTION', sourceFingerprint: 'fixture', proposedPunches: { points: [], sourcePunchIds: [raw.id] } } });
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows.find((row) => row.userId === staff.id)?.state).toBe('UNPUBLISHED');
    expect(JSON.stringify(state)).not.toContain('RAISON_PRIVEE_CORRECTION');
  });
  it('détecte une session ouverte ailleurs sans exposer le nom d’une équipe non autorisée', async () => {
    await punch(staff.id, 'IN', '08:00'); await punch(staff.id, 'IN', '09:00', date, otherTeam);
    const limited = await getTeamAttendanceNow(manager, team, now);
    expect(limited.rows.find((row) => row.userId === staff.id)).toMatchObject({ state: 'OTHER_TEAM', otherTeamName: null, lastEvent: null });
    expect(JSON.stringify(limited)).not.toContain('ÉQUIPE_CONFIDENTIELLE');
    expect((await getTeamAttendanceNow(admin, team, now)).rows.find((row) => row.userId === staff.id)?.otherTeamName).toBe('ÉQUIPE_CONFIDENTIELLE');
  });
  it('file corrections : toutes dates, équipes gérées et comptes archivés, sans propres décisions ni motifs', async () => {
    const archived = await person('Archivé');
    await db.user.update({ where: { id: archived.id }, data: { status: 'DISABLED', deletedAt: now } });
    const correction = (userId: string, targetTeam: string) => db.attendanceCorrection.create({ data: { organizationId: org, teamId: targetTeam, userId, requestedById: userId, workDate: '2020-01-01', timeZone: 'Europe/Paris', proposedPunches: { points: [], sourcePunchIds: [] }, reason: 'PRIVATE_PENDING_REASON', sourceFingerprint: 'fixture' } });
    await correction(staff.id, team); await correction(archived.id, team); await correction(manager.id, team); await correction(second.id, otherTeam);
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.pendingCorrections.map((c) => c.userId).sort()).toEqual([staff.id, archived.id].sort());
    expect(state.pendingCorrections.every((c) => c.workDate === '2020-01-01')).toBe(true);
    expect(JSON.stringify(state)).not.toContain('PRIVATE_PENDING_REASON');
    expect(state.rows.find((row) => row.userId === staff.id)?.pendingCorrections).toBe(1);
    expect(state.rows.some((row) => row.userId === archived.id)).toBe(false);
  });
  it('calcule un effectif de 500 personnes par lots avec des compteurs complets', async () => {
    const batch = Array.from({ length: 498 }, (_, index) => ({ organizationId: org, email: `${run}-bulk-${index}@example.invalid`, firstName: `Lot ${index}`, lastName: 'Synthétique', primaryTeamId: team }));
    await db.user.createMany({ data: batch });
    const state = await getTeamAttendanceNow(manager, team, now);
    expect(state.rows).toHaveLength(500);
    expect(Object.values(state.counts).reduce((sum, count) => sum + count, 0)).toBe(500);
    expect(state.counts.UNPUBLISHED).toBe(500);
    await db.user.deleteMany({ where: { organizationId: org, email: { startsWith: `${run}-bulk-` } } });
  });
  it('refuse explicitement 501 personnes plutôt que présenter des compteurs tronqués', async () => {
    const batch = Array.from({ length: 500 }, (_, index) => ({ organizationId: org, email: `${run}-scale-${index}@example.invalid`, firstName: `Échelle ${index}`, lastName: 'Synthétique', primaryTeamId: team }));
    await db.user.createMany({ data: batch });
    await expect(getTeamAttendanceNow(manager, team, now)).rejects.toMatchObject({ code: 'team_now_limit' });
    await db.user.deleteMany({ where: { organizationId: org, email: { startsWith: `${run}-scale-` } } });
  });
});
