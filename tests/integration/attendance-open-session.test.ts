// Constat P1 : une session ouverte doit toujours pouvoir se terminer, même si
// l'équipe est archivée ou la personne change d'équipe entre-temps, et une
// correction en attente sur une équipe archivée doit rester décidable.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { approveAttendanceDay, attendanceWorkspace, getAttendanceDay, getCurrentAttendanceClock, recordWebAttendance, requestAttendanceCorrection, reviewAttendanceCorrection, saveAttendancePolicy } from '@/server/services/attendance';
import { getAttendanceReviewQueue } from '@/server/services/attendance-review-queue';

const run = `open-session-${Date.now()}`;
const date = '2026-01-07';
const at = (hour: string, day = date) => new Date(`${day}T${hour}:00Z`);
const config = { effectiveFrom: '2025-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 5 };

describe.skipIf(!process.env.DATABASE_URL)('session de pointage ouverte puis équipe archivée ou changée', () => {
  let org = ''; let teamA = ''; let teamB = '';
  let admin: SafeUser; let staff: SafeUser;

  async function clock(teamId: string, kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, day = date) {
    const now = at(time, day);
    const { snapshotToken } = await getCurrentAttendanceClock(staff, teamId, now);
    return recordWebAttendance(staff, { teamId, kind, eventId: `${kind}-${time}-${day}`, snapshotToken }, now);
  }

  beforeAll(async () => {
    org = (await db.organization.create({ data: { slug: run, name: run } })).id;
    const role = await db.aclRole.create({ data: { organizationId: org, name: 'Administration équipes', permissions: ['team.manage'] } });
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Équipes' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    teamA = (await db.team.create({ data: { organizationId: org, name: 'Équipe A' } })).id;
    teamB = (await db.team.create({ data: { organizationId: org, name: 'Équipe B' } })).id;
    staff = await db.user.create({ data: { organizationId: org, email: `${run}-staff@example.invalid`, firstName: 'Lou', lastName: 'Badge', primaryTeamId: teamA } });
    await db.teamMembership.create({ data: { teamId: teamB, userId: staff.id } });
  });
  beforeEach(async () => {
    const where = { organizationId: org };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where });
    await db.team.updateMany({ where, data: { active: true } });
    staff = await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: teamA } });
    await saveAttendancePolicy(admin, teamA, 0, config);
    await saveAttendancePolicy(admin, teamB, 0, config);
  });
  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: org };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where }); await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.teamMembership.deleteMany({ where: { team: where } });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.userAclRole.deleteMany({ where: { user: where } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where }); await db.aclRole.deleteMany({ where });
    await db.organization.delete({ where: { id: org } });
  });

  it('équipe archivée : seule la sortie est proposée et acceptée, puis l’entrée ailleurs', async () => {
    await clock(teamA, 'IN', '08:00');
    await db.team.update({ where: { id: teamA }, data: { active: false } });
    expect((await getCurrentAttendanceClock(staff, teamA, at('17:00'))).allowedKinds).toEqual(['OUT']);
    await expect(clock(teamA, 'OUT', '17:00')).resolves.toMatchObject({ kind: 'OUT' });
    await expect(clock(teamB, 'IN', '17:30')).resolves.toMatchObject({ kind: 'IN' });
  });

  it('changement d’équipe principale : sortie et fin de pause acceptées, aucune nouvelle pause', async () => {
    await clock(teamA, 'IN', '08:00');
    await clock(teamA, 'BREAK_START', '12:00');
    staff = await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: teamB } });
    expect((await getCurrentAttendanceClock(staff, teamA, at('12:30'))).allowedKinds).toEqual(['BREAK_END', 'OUT']);
    await expect(clock(teamA, 'BREAK_END', '12:30')).resolves.toMatchObject({ kind: 'BREAK_END' });
    expect((await getCurrentAttendanceClock(staff, teamA, at('13:00'))).allowedKinds).toEqual(['OUT']);
    await expect(clock(teamA, 'OUT', '17:00')).resolves.toMatchObject({ kind: 'OUT' });
    await expect(clock(teamB, 'IN', '17:30')).resolves.toMatchObject({ kind: 'IN' });
  });

  it('une correction en attente sur une équipe archivée s’atteint par le lien de la notification et se décide par team.manage', async () => {
    await clock(teamA, 'IN', '08:00');
    await clock(teamA, 'OUT', '17:00');
    await db.team.update({ where: { id: teamA }, data: { active: false } });
    const own = await getAttendanceDay(staff, teamA, staff.id, date);
    const { id } = await requestAttendanceCorrection(staff, { teamId: teamA, workDate: date, fingerprint: own.fingerprint, reason: 'Sortie réelle à 16 h',
      points: [{ kind: 'IN', at: at('08:00').getTime() }, { kind: 'OUT', at: at('16:00').getTime() }] }, at('18:00'));
    // Lien de la notification : /pointage?teamId=<équipe A>&date=<jour>&userId=<personne>
    const workspace = await attendanceWorkspace(admin, teamA, date, staff.id);
    expect(workspace).toMatchObject({ teamId: teamA, userId: staff.id });
    expect(workspace.day?.corrections).toEqual([expect.objectContaining({ id, status: 'PENDING' })]);
    await reviewAttendanceCorrection(admin, { correctionId: id, expectedVersion: 1, fingerprint: workspace.day!.fingerprint, approve: true });
    expect((await db.attendanceCorrection.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
    // Sans correction en attente, l'équipe archivée n'est plus administrable.
    await expect(getAttendanceDay(admin, teamA, staff.id, date)).rejects.toMatchObject({ status: 403 });
  });

  // Constat P2 : vendredi 08:00 entrée, sortie oubliée, « Sortie » pointée lundi 08:00.
  it('sortie oubliée : la badgeuse signale la journée antérieure, la validation exige une confirmation', async () => {
    await clock(teamA, 'IN', '08:00', '2026-01-09');
    expect((await getCurrentAttendanceClock(staff, teamA, at('07:00', '2026-01-12'))).staleSession).toEqual({ workDate: '2026-01-09' });
    expect((await getCurrentAttendanceClock(staff, teamA, at('17:00', '2026-01-09'))).staleSession).toBeNull();
    await clock(teamA, 'OUT', '08:00', '2026-01-12');
    const day = await getAttendanceDay(admin, teamA, staff.id, '2026-01-09');
    expect(day.analysis.workedMilliseconds).toBe(72 * 3_600_000);
    const input = { teamId: teamA, userId: staff.id, workDate: '2026-01-09', fingerprint: day.fingerprint, expectedVersion: 0 };
    await expect(approveAttendanceDay(admin, input)).rejects.toMatchObject({ code: 'long_session_confirmation', status: 409 });
    await expect(approveAttendanceDay(admin, { ...input, confirmLongSession: true })).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('une session ouverte il y a 45 jours reste dans la file d’examen par défaut', async () => {
    await clock(teamA, 'IN', '08:00', '2026-01-07');
    const queue = await getAttendanceReviewQueue(admin, { teamId: teamA }, at('10:00', '2026-02-21'));
    expect(queue.filters.from > '2026-01-07').toBe(true);
    expect(queue.rows).toContainEqual(expect.objectContaining({ userId: staff.id, workDate: '2026-01-07', type: 'OPEN_SESSION' }));
  });
});
