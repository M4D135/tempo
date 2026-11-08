import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getAttendancePeriod } from '@/server/services/attendance-period';
import { runAttendanceRemindersForOrganization } from '@/server/services/attendance-reminders';
import { approveAttendanceDay, getAttendanceDay } from '@/server/services/attendance';
import { getFeatureState, updateFeatureConfiguration } from '@/server/services/feature-configuration';
const run = `attendance-next-${randomUUID()}`;
const date = '2020-01-07'; const now = new Date(`${date}T19:00:00Z`); const at = (time: string) => new Date(`${date}T${time}:00Z`);
describe.skipIf(!process.env.DATABASE_URL)('pointage : bilan groupé et rappels facultatifs, PostgreSQL synthétique', () => {
  let org: string; let foreignOrg: string; let team: string; let foreignTeam: string; let policyId: string; let admin: SafeUser; let staff: SafeUser; let colleague: SafeUser;
  async function clear() {
    const where = { organizationId: org };
    await db.emailOutbox.deleteMany({ where }); await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where }); await db.organizationFeatureConfig.deleteMany({ where }); await db.teamFeatureConfig.deleteMany({ where });
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: false, reminderDelayMinutes: 30, reminderQuietStartMinutes: null, reminderQuietEndMinutes: null, reminderManagerEscalationMinutes: 120, createdAt: new Date('2019-01-01T00:00:00Z') } });
    await db.user.updateMany({ where: { id: { in: [admin.id, staff.id, colleague.id] } }, data: { notifyReminders: true } });
  }
  async function punch(kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, userId = staff.id) {
    return db.attendancePunch.create({ data: { organizationId: org, teamId: team, userId, kind, occurredAt: at(time), recordedAt: at(time), workDate: date, timeZone: 'UTC', source: 'WEB', sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId } });
  }
  async function planned(userIds = [staff.id, colleague.id]) {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', publishedAt: at('06:00'), createdById: admin.id } });
    await db.teamShift.createMany({ data: userIds.map((userId) => ({ organizationId: org, teamId: team, userId, draftId: draft.id, date, slotCode: 'J', positionCode: 'TEST', startMinute: 8 * 60, endMinute: 16 * 60, startsAt: at('08:00'), endsAt: at('16:00'), timeZone: 'UTC', active: true })) });
  }
  async function correction(status: 'APPROVED' | 'PENDING', points: Array<{ kind: 'IN' | 'OUT'; at: number }>, ids: string[]) {
    return db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: staff.id, requestedById: staff.id, workDate: date, timeZone: 'UTC', sourceFingerprint: 'fixture', reason: 'CORRECTION_PRIVÉE', proposedPunches: { points, sourcePunchIds: ids }, status, ...(status === 'APPROVED' ? { reviewedById: admin.id, reviewedAt: at('17:00') } : {}) } });
  }
  const report = (input: Partial<Parameters<typeof getAttendancePeriod>[1]> = {}) => getAttendancePeriod(admin, { teamId: team, anchor: date, mode: 'week', scope: 'team', ...input }, now);
  async function missingDecision(format: 'historique' | 'actuel') {
    const raw = await punch('IN', '08:00');
    const approved = await correction('APPROVED', [], [raw.id]);
    await db.attendanceCorrection.update({ where: { id: approved.id }, data: {
      reviewedAt: null, ...(format === 'historique' ? { proposedPunches: [] } : {}),
    } });
    return approved.id;
  }
  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id; foreignOrg = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Chef', lastName: 'Synthétique', isSuperAdmin: true, timezone: 'UTC' } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: admin.id } })).id; foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Étrangère' } })).id;
    staff = await db.user.create({ data: { organizationId: org, email: `${run}-staff@example.invalid`, firstName: 'Léa', lastName: 'Synthétique', primaryTeamId: team, timezone: 'UTC' } });
    colleague = await db.user.create({ data: { organizationId: org, email: `${run}-colleague@example.invalid`, firstName: 'Hugo', lastName: 'Synthétique', primaryTeamId: team, timezone: 'UTC' } });
    policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: admin.id, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true } })).id;
  });
  beforeEach(clear);
  afterAll(async () => { await clear(); await db.teamAttendancePolicy.deleteMany({ where: { organizationId: org } }); await db.user.updateMany({ where: { organizationId: org }, data: { primaryTeamId: null } }); await db.team.deleteMany({ where: { organizationId: { in: [org, foreignOrg] } } }); await db.user.deleteMany({ where: { organizationId: org } }); await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } }); });
  it.each(['historique', 'actuel'] as const)('refuse explicitement le détail sans date de décision (format %s)', async (format) => {
    const id = await missingDecision(format);
    await expect(getAttendanceDay(staff, team, staff.id, date)).rejects.toMatchObject({ name: 'AttendanceError', code: 'invalid_correction_source' });
    expect(await db.attendanceCorrection.findUnique({ where: { id } })).toMatchObject({ status: 'APPROVED', reviewedAt: null });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(1);
  });
  it.each(['historique', 'actuel'] as const)('refuse un bilan trompeur sans date de décision (format %s)', async (format) => {
    await missingDecision(format);
    await expect(report()).rejects.toMatchObject({ name: 'AttendanceError', code: 'invalid_correction_source' });
    expect(await db.attendanceDayApproval.count({ where: { organizationId: org } })).toBe(0);
  });
  it.each(['historique', 'actuel'] as const)('signale la source incohérente et conserve les rappels du collègue (format %s)', async (format) => {
    await planned(); await missingDecision(format); await punch('IN', '08:00', colleague.id);
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runAttendanceRemindersForOrganization(org, now)).toEqual({ sent: 2, skipped: 0, errors: 1 });
      expect(await db.notification.count({ where: { userId: staff.id } })).toBe(0);
      expect(await db.notification.count({ where: { userId: colleague.id, type: 'attendance_open_reminder' } })).toBe(1);
      expect(await db.notification.count({ where: { userId: admin.id, type: 'attendance_open_escalation' } })).toBe(1);
      expect(await runAttendanceRemindersForOrganization(org, now)).toEqual({ sent: 0, skipped: 2, errors: 1 });
      expect(log).toHaveBeenCalled();
      const logs = JSON.stringify(log.mock.calls);
      expect(logs).toContain('invalid_correction_source');
      expect(logs).not.toMatch(/CORRECTION_PRIVÉE|TypeError/);
      expect(logs).not.toContain(staff.email);
    } finally { log.mockRestore(); }
  });
  it('reproduit les journées validées, les corrections effectives et leurs pauses sans divulguer les motifs', async () => {
    await planned(); await punch('IN', '08:00'); await punch('BREAK_START', '12:00'); await punch('BREAK_END', '12:30'); await punch('OUT', '16:00');
    const day = await getAttendanceDay(admin, team, staff.id, date); await approveAttendanceDay(admin, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 0 });
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true, reminderDelayMinutes: 45 } });
    expect((await getAttendanceDay(admin, team, staff.id, date)).approval?.current).toBe(true);
    const result = await report(); const row = result.rows.find((item) => item.userId === staff.id)!;
    expect(row.totals).toMatchObject({ workedMilliseconds: 450 * 60000, breakMilliseconds: 30 * 60000, approvedDays: 1, approvedMilliseconds: 450 * 60000, deltaMinutes: -30 });
    expect(result.totals.expectedMinutes).toBe(960); expect(result.rows.find((item) => item.userId === colleague.id)?.totals.comparableDays).toBe(0);
    expect(JSON.stringify(result)).not.toMatch(/CORRECTION_PRIVÉE|payloadHash|sourceFingerprint/);
  });
  it('garde un zéro corrigé connu et une session ouverte distincte du réalisé enregistré', async () => {
    await planned(); const raw = await punch('IN', '08:00'); await correction('APPROVED', [], [raw.id]); await punch('IN', '17:00');
    const row = (await report()).rows.find((item) => item.userId === staff.id)!;
    expect(row.totals).toMatchObject({ workedMilliseconds: 0, provisionalMilliseconds: 120 * 60000, openDays: 1, knownDays: 1, comparableDays: 0 });
  });
  it('agrège le mois avec une nuit du changement d’heure sans la couper à minuit', async () => {
    await planned([staff.id]); await punch('IN', '08:00'); await punch('OUT', '16:00');
    const workDate = '2020-03-28';
    await db.teamPlanningDraft.updateMany({ where: { organizationId: org }, data: { startDate: workDate, endDate: workDate } });
    await db.teamShift.updateMany({ where: { organizationId: org }, data: { date: workDate, startMinute: 1320, endMinute: 360, endDayOffset: 1, timeZone: 'Europe/Paris', startsAt: new Date('2020-03-28T21:00:00Z'), endsAt: new Date('2020-03-29T04:00:00Z') } });
    for (const [kind, instant] of [['IN', '2020-03-28T21:00:00Z'], ['OUT', '2020-03-29T04:00:00Z']] as const) await db.attendancePunch.updateMany({ where: { organizationId: org, kind }, data: { workDate, timeZone: 'Europe/Paris', occurredAt: new Date(instant), recordedAt: new Date(instant) } });
    const data = await getAttendancePeriod(admin, { teamId: team, anchor: workDate, mode: 'month', scope: 'team' }, new Date('2020-03-30T12:00:00Z'));
    expect(data.period).toMatchObject({ from: '2020-03-01', to: '2020-03-31' });
    expect(data.totals).toMatchObject({ expectedMinutes: 420, workedMilliseconds: 420 * 60000, comparableDays: 1, deltaMinutes: 0 });
  });
  it('refuse équipe étrangère ou vue équipe pour un membre et conserve son bilan personnel', async () => {
    await expect(report({ teamId: foreignTeam })).rejects.toMatchObject({ status: 403 });
    await expect(getAttendancePeriod(staff, { teamId: team, anchor: date, scope: 'team' }, now)).rejects.toMatchObject({ status: 403 });
    const result = await getAttendancePeriod(staff, { teamId: team, anchor: date }, now); expect(result.peopleCount).toBe(1); expect(result.rows[0].userId).toBe(staff.id);
  });
  it('les totaux restent complets au-delà de la pagination et les requêtes restent constantes', async () => {
    await planned(); const spy = vi.spyOn(pg.Client.prototype, 'query'); let baseline: number;
    try { await report(); baseline = spy.mock.calls.length; } finally { spy.mockRestore(); }
    const ids = Array.from({ length: 25 }, () => randomUUID()); await db.user.createMany({ data: ids.map((id, index) => ({ id, organizationId: org, primaryTeamId: team, email: `${run}-batch-${index}@example.invalid`, firstName: `Test ${index}`, lastName: 'Lot' })) });
    try {
      await db.teamPlanningDraft.deleteMany({ where: { organizationId: org } }); await planned(ids);
      await db.attendancePunch.createMany({ data: ids.flatMap((userId) => ['IN', 'OUT'].map((kind) => ({ organizationId: org, teamId: team, userId, kind: kind as 'IN' | 'OUT', occurredAt: at(kind === 'IN' ? '08:00' : '16:00'), recordedAt: at(kind === 'IN' ? '08:00' : '16:00'), workDate: date, timeZone: 'UTC', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'fixture', policyId }))) });
      const count = vi.spyOn(pg.Client.prototype, 'query');
      try { const result = await report({ page: 2 }); expect(result).toMatchObject({ peopleCount: 27, page: 2, pages: 2 }); expect(result.rows).toHaveLength(7); expect(result.totals.workedMilliseconds).toBe(25 * 480 * 60000); expect(count.mock.calls.length).toBeLessThanOrEqual(baseline! + 2); } finally { count.mockRestore(); }
    } finally { await db.attendancePunch.deleteMany({ where: { userId: { in: ids } } }); await db.teamPlanningDraft.deleteMany({ where: { organizationId: org } }); await db.user.deleteMany({ where: { id: { in: ids } } }); }
  });
  it('rappels inertes par défaut, puis idempotents par session et destinataire, sans email ni fausse sortie', async () => {
    await planned([staff.id]); await punch('IN', '08:00'); expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true } });
    const simultaneous = await Promise.all([runAttendanceRemindersForOrganization(org, now), runAttendanceRemindersForOrganization(org, now)]); expect(simultaneous.reduce((sum, result) => sum + result.sent, 0)).toBe(2); expect(simultaneous.every((result) => result.errors === 0)).toBe(true);
    expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
    expect(await db.notification.count({ where: { user: { organizationId: org }, type: { in: ['attendance_open_reminder', 'attendance_open_escalation'] } } })).toBe(2);
    expect(await db.emailOutbox.count({ where: { organizationId: org } })).toBe(0); expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(1);
  });
  it('rappel de repli sans service publié ; aucun rappel rétroactif après opt-in ni pendant une correction en attente', async () => {
    const raw = await punch('IN', '08:00'); await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true } });
    // Constat P2 : sans service publié, rappel 10 heures après l'entrée, pas avant.
    expect((await runAttendanceRemindersForOrganization(org, at('17:59'))).sent).toBe(0);
    expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(1);
    // Les vérifications suivantes ne doivent pas passer à vide par idempotence.
    await db.notification.deleteMany({ where: { user: { organizationId: org } } }); await planned([staff.id]);
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { createdAt: at('09:00') } }); expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { createdAt: new Date('2019-01-01') } }); await correction('PENDING', [], [raw.id]); expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
  });
  it('honore silence, préférence et désactivation du module puis reprend avec la même session', async () => {
    await planned([staff.id]); await punch('IN', '08:00'); await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true, reminderQuietStartMinutes: 18 * 60, reminderQuietEndMinutes: 20 * 60 } });
    expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
    await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderQuietStartMinutes: null, reminderQuietEndMinutes: null } }); await db.user.updateMany({ where: { id: { in: [admin.id, staff.id] } }, data: { notifyReminders: false } });
    expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0); await db.user.updateMany({ where: { id: { in: [admin.id, staff.id] } }, data: { notifyReminders: true } });
    const features = await getFeatureState(org); await updateFeatureConfiguration(admin, { expectedVersion: features.version, changes: { attendance: false } }); expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0);
  });
  it('une correction approuvée qui ferme la session supprime le rappel sans supprimer les bruts', async () => {
    await planned([staff.id]); const raw = await punch('IN', '08:00'); await correction('APPROVED', [{ kind: 'IN', at: at('08:00').getTime() }, { kind: 'OUT', at: at('16:00').getTime() }], [raw.id]); await db.teamAttendancePolicy.update({ where: { id: policyId }, data: { reminderEnabled: true } });
    expect((await runAttendanceRemindersForOrganization(org, now)).sent).toBe(0); expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(1);
  });
});
