import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';
import type { SafeUser } from '@/server/auth';
import { addDays, todayISO } from '@/lib/dates';
import { getFeatureState, updateFeatureConfiguration, type FeatureKey } from '@/server/services/feature-configuration';
import { createRequest, updateRequest, submitRequest, reopenRequest, recordTeamAbsence, decideRequest, cancelOwnRequest, getRequestOr404, simulateRequest, listRecordableAbsenceMembers } from '@/server/services/leave-requests';
import { getBackupSuggestions, suggestLeaveAlternatives } from '@/server/services/leave-assistance';
import { createBalanceAdjustmentRequest, decideBalanceAdjustmentRequest } from '@/server/services/balance-adjustments';
import { getCurrentAttendanceClock, recordWebAttendance, getAttendanceDay, requestAttendanceCorrection, reviewAttendanceCorrection, approveAttendanceDay } from '@/server/services/attendance';
import { getRequestHandover, requestHandover, respondHandover, updateRequestHandover } from '@/server/services/handover';

const run = `feature-workflows-${randomUUID()}`;
const date = '2020-01-07';
const at = (hour: string, day = date) => new Date(`${day}T${hour}:00Z`);
const period = { startDate: addDays(todayISO(), 30), endDate: addDays(todayISO(), 34), startPart: 'FULL' as const, endPart: 'FULL' as const };

describe.skipIf(!process.env.DATABASE_URL)('modules : refus serveur et poursuite des dossiers existants', () => {
  let org: string; let foreignOrg: string; let team: string; let otherTeam: string; let freeType: string; let paidType: string;
  let admin: SafeUser; let staff: SafeUser; let backup: SafeUser;
  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Gestion', lastName: 'Synthétique', isSuperAdmin: true } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Périmètre principal', managerId: admin.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'Périmètre secondaire', managerId: admin.id } })).id;
    staff = await db.user.create({ data: { organizationId: org, email: `${run}-staff@example.invalid`, firstName: 'Salarié', lastName: 'Synthétique', managerId: admin.id, primaryTeamId: team, timezone: 'UTC' } });
    backup = await db.user.create({ data: { organizationId: org, email: `${run}-backup@example.invalid`, firstName: 'Relais', lastName: 'Synthétique', primaryTeamId: team } });
    await db.teamMembership.create({ data: { teamId: otherTeam, userId: staff.id } });
    await db.userPermissionOverride.createMany({ data: ['request.create.self', 'request.edit.self', 'balance.adjustment.request.self', 'calendar.view.team'].map((permission) => ({ userId: staff.id, permission, effect: 'ALLOW' as const })) });
    await db.holidayCalendar.create({ data: { organizationId: org, name: 'Calendrier synthétique', holidays: { create: saturdayMarkers(yearsAroundToday([2020])) } } });
    freeType = (await db.leaveType.create({ data: { organizationId: org, code: 'MAL', label: 'Absence synthétique', requiresBalance: false } })).id;
    paidType = (await db.leaveType.create({ data: { organizationId: org, code: 'CP', label: 'Solde synthétique', requiresBalance: true } })).id;
    await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, createdById: admin.id } });
  });
  async function clear() {
    const where = { organizationId: org };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamShift.deleteMany({ where }); await db.teamPlanningDraft.deleteMany({ where });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: where } } }));
    await db.balanceAdjustmentRequest.deleteMany({ where });
    await db.leaveBalanceAccount.deleteMany({ where: { user: where } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: where } }); await db.leaveRequest.deleteMany({ where });
    await db.emailOutbox.deleteMany({ where }); await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.teamFeatureConfig.deleteMany({ where }); await db.organizationFeatureConfig.deleteMany({ where });
    await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: team } });
  }
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await db.teamAttendancePolicy.deleteMany({ where: { organizationId: org } });
    await db.user.updateMany({ where: { organizationId: org }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId: org } });
    await db.user.deleteMany({ where: { organizationId: org } });
    await db.leaveType.deleteMany({ where: { organizationId: org } }); await db.holidayCalendar.deleteMany({ where: { organizationId: org } });
    await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });
  async function feature(key: FeatureKey, enabled: boolean, teamId?: string, cutoff?: Date) {
    const state = await getFeatureState(org, { teamId });
    await updateFeatureConfiguration(admin, { teamId, expectedVersion: state.version, expectedOrganizationVersion: state.organizationVersion, changes: { [key]: enabled } });
    if (cutoff) {
      // Horloge historique synthétique, sans attendre ni changer l’horloge globale.
      if (teamId) await db.teamFeatureConfig.update({ where: { teamId }, data: { disabledAt: { [key]: cutoff.toISOString() } } });
      else await db.organizationFeatureConfig.update({ where: { organizationId: org }, data: { disabledAt: { [key]: cutoff.toISOString() } } });
    }
  }
  const input = () => ({ ...period, leaveTypeId: freeType });
  async function pending() {
    const row = await db.leaveRequest.create({ data: { organizationId: org, userId: staff.id, leaveTypeId: freeType, ...period, status: 'PENDING', chargedQuantity: 3, submittedAt: new Date('2020-01-01T00:00:00Z'), backupUserId: backup.id } });
    await db.approvalStep.create({ data: { leaveRequestId: row.id, approverUserId: admin.id, sequence: 1, requestVersion: row.version } });
    return row;
  }
  async function punch(kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', hour: string) {
    const displayed = await getCurrentAttendanceClock(staff, team, at(hour));
    const command = { teamId: team, kind, eventId: randomUUID(), snapshotToken: displayed.snapshotToken };
    return { command, result: await recordWebAttendance(staff, command, at(hour)) };
  }
  async function proposal() {
    const day = await getAttendanceDay(staff, team, staff.id, date);
    return { teamId: team, workDate: date, fingerprint: day.fingerprint, reason: 'Régularisation synthétique justifiée', points: [{ kind: 'IN' as const, at: at('08:00').getTime() }, { kind: 'OUT' as const, at: at('17:00').getTime() }] };
  }

  it('bloque création, saisie manager, modification, soumission, reprise et aperçu, sans bloquer lecture/annulation', async () => {
    const draft = await createRequest(staff, input());
    const changes = await db.leaveRequest.create({ data: { organizationId: org, userId: staff.id, ...input(), status: 'CHANGES_REQUESTED', chargedQuantity: 3 } });
    await feature('leave_requests', false);
    for (const action of [() => createRequest(staff, input()), () => updateRequest(staff, draft.id, input()), () => submitRequest(staff, draft.id),
      () => reopenRequest(staff, changes.id), () => recordTeamAbsence(admin, { ...input(), targetUserId: staff.id }), () => simulateRequest(staff, input())]) {
      await expect(action()).rejects.toMatchObject({ code: 'feature_disabled' });
    }
    expect(await db.leaveRequest.count({ where: { organizationId: org } })).toBe(2);
    expect((await getRequestOr404(staff, draft.id)).id).toBe(draft.id);
    expect((await cancelOwnRequest(staff, changes.id)).status).toBe('CANCELLED');
    expect(await listRecordableAbsenceMembers(admin)).toEqual([]);
  });

  it('conserve une décision sur une demande engagée puis son historique', async () => {
    const request = await pending();
    await feature('leave_requests', false);
    expect((await decideRequest(admin, request.id, request.version, 'approve')).status).toBe('APPROVED');
    expect((await getRequestOr404(staff, request.id)).status).toBe('APPROVED');
  });

  it('résout l’équipe principale en base : ni équipe secondaire ON, ni session périmée, ni tenant usurpé', async () => {
    await feature('leave_requests', false, team);
    await expect(createRequest(staff, input())).rejects.toMatchObject({ code: 'feature_disabled' });
    await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: otherTeam } });
    expect((await createRequest(staff, input())).status).toBe('DRAFT');
    await expect(createRequest({ ...staff, organizationId: foreignOrg }, input())).rejects.toMatchObject({ status: 403 });
  });

  it('coupe seulement les suggestions facultatives lorsque l’aide est arrêtée', async () => {
    await feature('leave_assistance', false, team);
    await expect(getBackupSuggestions(staff, input())).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(suggestLeaveAlternatives(staff, input())).rejects.toMatchObject({ code: 'feature_disabled' });
    expect((await simulateRequest(staff, input())).duration.chargedDays).toBeGreaterThan(0);
    expect((await createRequest(staff, input())).status).toBe('DRAFT');
  });

  it('bloque les nouvelles corrections de solde, mais conserve replay et décision du dossier reçu', async () => {
    const draft = { leaveTypeId: paidType, quantity: 1, effectiveDate: todayISO(), reason: 'Droit omis à régulariser', clientRequestId: randomUUID() };
    const request = await createBalanceAdjustmentRequest(staff, draft);
    await feature('balance_adjustments', false, team);
    expect((await createBalanceAdjustmentRequest(staff, draft)).id).toBe(request.id);
    await expect(createBalanceAdjustmentRequest(staff, { ...draft, clientRequestId: randomUUID() })).rejects.toMatchObject({ code: 'feature_disabled' });
    expect((await decideBalanceAdjustmentRequest(admin, request.id, request.version, 'approve', 'Vérifié')).status).toBe('APPROVED');
    expect(await db.leaveBalanceTransaction.count({ where: { account: { userId: staff.id } } })).toBe(1);
  });

  it.each(['attendance', 'attendance_web'] as const)('%s off : la confirmation perdue reste rejouable, la session se termine, une nouvelle entrée est refusée', async (key) => {
    const entry = await punch('IN', '08:00');
    await feature(key, false, team, at('09:00'));
    expect((await recordWebAttendance(staff, entry.command, at('09:01'))).replayed).toBe(true);
    expect((await getCurrentAttendanceClock(staff, team, at('09:01'))).allowedKinds).toEqual(['OUT']);
    await expect(punch('BREAK_START', '09:02')).rejects.toMatchObject({ code: 'feature_disabled' });
    await punch('OUT', '10:00');
    const stopped = await getCurrentAttendanceClock(staff, team, at('11:00'));
    expect(stopped.allowedKinds).toEqual([]);
    expect(stopped.disabledReason).toContain('désactivées');
    await expect(punch('IN', '11:00')).rejects.toMatchObject({ code: 'feature_disabled' });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(2);
  });

  it('une pause ouverte avant l’arrêt peut être terminée puis la personne peut sortir', async () => {
    await punch('IN', '08:00'); await punch('BREAK_START', '09:00');
    await feature('attendance', false, team, at('09:10'));
    expect((await getCurrentAttendanceClock(staff, team, at('09:20'))).allowedKinds).toEqual(['BREAK_END', 'OUT']);
    await punch('BREAK_END', '09:30'); await punch('OUT', '10:00');
    expect((await getAttendanceDay(staff, team, staff.id, date)).analysis.workedMilliseconds).toBe(90 * 60_000);
  });

  it('corrige les traces historiques après arrêt mais refuse la création d’une journée inconnue', async () => {
    await punch('IN', '08:00'); await punch('OUT', '16:00');
    await feature('attendance', false, team, at('18:00'));
    const correction = await requestAttendanceCorrection(staff, await proposal(), at('19:00'));
    const day = await getAttendanceDay(staff, team, staff.id, date);
    await reviewAttendanceCorrection(admin, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    const blank = await getAttendanceDay(staff, team, staff.id, '2020-01-06');
    expect(blank.featureActions.canRequestCorrection).toBe(false);
    await expect(requestAttendanceCorrection(staff, { ...(await proposal()), workDate: '2020-01-06', points: [], fingerprint: blank.fingerprint }, at('19:00'))).rejects.toMatchObject({ code: 'feature_disabled' });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(2);
  });

  it('une sous-option arrêtée bloque nouvelle correction/validation mais laisse traiter la correction déjà reçue', async () => {
    await punch('IN', '08:00'); await punch('OUT', '16:00');
    const correction = await requestAttendanceCorrection(staff, await proposal(), at('18:00'));
    await feature('attendance_corrections', false, team);
    await feature('attendance_review', false, team);
    const day = await getAttendanceDay(staff, team, staff.id, date);
    expect(day.featureActions).toEqual({ canRequestCorrection: false, canApproveDay: false });
    await expect(requestAttendanceCorrection(staff, await proposal(), at('19:00'))).rejects.toMatchObject({ code: 'feature_disabled' });
    await reviewAttendanceCorrection(admin, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    const corrected = await getAttendanceDay(staff, team, staff.id, date);
    await expect(approveAttendanceDay(admin, { teamId: team, userId: staff.id, workDate: date, fingerprint: corrected.fingerprint, expectedVersion: 0 })).rejects.toMatchObject({ code: 'feature_disabled' });
  });

  it('un ancien service publié et terminé reste régularisable ; un service commencé après l’arrêt ne l’est pas', async () => {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: '2020-01-08', configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: admin.id, publishedAt: at('07:00') } });
    for (const workDate of [date, '2020-01-08']) await db.teamShift.create({ data: { organizationId: org, teamId: team, userId: staff.id, draftId: draft.id, date: workDate, slotCode: 'J', positionCode: 'TEST', startMinute: 480, endMinute: 960, startsAt: at('08:00', workDate), endsAt: at('16:00', workDate), timeZone: 'UTC', active: true } });
    await feature('attendance', false, team, at('12:00'));
    expect((await getAttendanceDay(staff, team, staff.id, date)).featureActions.canRequestCorrection).toBe(true);
    await requestAttendanceCorrection(staff, await proposal(), at('18:00'));
    expect((await getAttendanceDay(staff, team, staff.id, '2020-01-08')).featureActions.canRequestCorrection).toBe(false);
  });

  it('passations : ancienne demande autorisée, nouvelle demande bloquée et relais existant toujours traitable', async () => {
    const old = await pending();
    const existing = await requestHandover(staff, old.id, old.version);
    const beforeStop = await pending();
    const afterStop = await pending();
    await db.leaveRequest.update({ where: { id: afterStop.id }, data: { submittedAt: new Date('2020-01-03T00:00:00Z') } });
    await feature('handovers', false, team, new Date('2020-01-02T00:00:00Z'));
    expect((await getRequestHandover(staff, beforeStop.id)).canSolicit).toBe(true);
    await requestHandover(staff, beforeStop.id, beforeStop.version);
    expect((await getRequestHandover(staff, afterStop.id)).canManage).toBe(false);
    await expect(requestHandover(staff, afterStop.id, afterStop.version)).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(updateRequestHandover(staff, afterStop.id, afterStop.version, { backupUserId: backup.id, handoverNote: 'Nouvelle passation' })).rejects.toMatchObject({ code: 'feature_disabled' });
    await respondHandover(backup, existing.id, existing.version, 'ACCEPTED');
    expect((await getRequestHandover(staff, old.id)).status).toBe('ACCEPTED');
  });

  it('sans date prouvée d’arrêt, seul un relais déjà créé reste ouvert à la préparation', async () => {
    const old = await pending(); const unknown = await pending();
    await requestHandover(staff, old.id, old.version);
    await feature('handovers', false, team);
    await db.teamFeatureConfig.update({ where: { teamId: team }, data: { disabledAt: {} } });
    expect((await getRequestHandover(staff, old.id)).canManage).toBe(true);
    expect((await getRequestHandover(staff, unknown.id)).canManage).toBe(false);
    await expect(requestHandover(staff, unknown.id, unknown.version)).rejects.toMatchObject({ code: 'feature_disabled' });
  });
});
