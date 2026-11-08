// Constat P5 : responsable seul valideur prévenu par repli, retrait d'une
// proposition par son auteur, anciennes valeurs dans l'audit d'une revalidation.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { approveAttendanceDay, getAttendanceDay, getCurrentAttendanceClock, recordWebAttendance, requestAttendanceCorrection, saveAttendancePolicy, withdrawAttendanceCorrection } from '@/server/services/attendance';

const run = `attendance-corrections-${Date.now()}`;
const date = '2026-01-07';
const at = (hour: string) => new Date(`${date}T${hour}:00Z`);
const config = { effectiveFrom: '2025-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 5 };

describe.skipIf(!process.env.DATABASE_URL)('corrections et validations de pointage', () => {
  let org = ''; let team = '';
  let admin: SafeUser; let lead: SafeUser; let staff: SafeUser;

  async function clock(actor: SafeUser, kind: 'IN' | 'OUT', time: string) {
    const now = at(time);
    const { snapshotToken } = await getCurrentAttendanceClock(actor, team, now);
    return recordWebAttendance(actor, { teamId: team, kind, eventId: `${actor.id}-${kind}-${time}`, snapshotToken }, now);
  }
  const propose = async (actor: SafeUser) => {
    const day = await getAttendanceDay(actor, team, actor.id, date);
    return requestAttendanceCorrection(actor, { teamId: team, workDate: date, fingerprint: day.fingerprint, reason: 'Sortie réelle à 11 h',
      points: [{ kind: 'IN', at: at('08:00').getTime() }, { kind: 'OUT', at: at('11:00').getTime() }] }, at('18:00'));
  };

  beforeAll(async () => {
    org = (await db.organization.create({ data: { slug: run, name: run } })).id;
    const role = await db.aclRole.create({ data: { organizationId: org, name: 'Administration équipes', permissions: ['team.manage'] } });
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Équipes' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    lead = await db.user.create({ data: { organizationId: org, email: `${run}-lead@example.invalid`, firstName: 'Responsable', lastName: 'Seul' } });
    await db.userPermissionOverride.create({ data: { userId: lead.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: lead.id } })).id;
    lead = await db.user.update({ where: { id: lead.id }, data: { primaryTeamId: team } });
    staff = await db.user.create({ data: { organizationId: org, email: `${run}-staff@example.invalid`, firstName: 'Lou', lastName: 'Badge', primaryTeamId: team } });
    await saveAttendancePolicy(admin, team, 0, config);
  });
  beforeEach(async () => {
    const where = { organizationId: org };
    await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where: { ...where, action: { startsWith: 'attendance.' } } });
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
  });
  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: org };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where }); await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.userPermissionOverride.deleteMany({ where: { user: where } }); await db.userAclRole.deleteMany({ where: { user: where } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where }); await db.aclRole.deleteMany({ where });
    await db.organization.delete({ where: { id: org } });
  });

  it('prévient les porteurs de team.manage quand le seul valideur est l’auteur', async () => {
    await clock(lead, 'IN', '08:00'); await clock(lead, 'OUT', '17:00');
    await propose(lead);
    const notes = await db.notification.findMany({ where: { user: { organizationId: org }, type: 'attendance_correction_requested' } });
    expect(notes.map((note) => note.userId)).toEqual([admin.id]);
  });

  it('laisse l’auteur retirer sa proposition, une seule fois, puis en proposer une autre', async () => {
    await clock(staff, 'IN', '08:00'); await clock(staff, 'OUT', '17:00');
    const { id } = await propose(staff);
    await expect(withdrawAttendanceCorrection(admin, { correctionId: id, expectedVersion: 1 })).rejects.toMatchObject({ status: 404 });
    await withdrawAttendanceCorrection(staff, { correctionId: id, expectedVersion: 1 });
    expect(await db.attendanceCorrection.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'WITHDRAWN', version: 2 });
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'attendance.correction.withdrawn', subjectId: id } })).toBe(1);
    await expect(withdrawAttendanceCorrection(staff, { correctionId: id, expectedVersion: 2 })).rejects.toMatchObject({ code: 'stale_correction', status: 409 });
    await expect(propose(staff)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('garde dans l’audit les valeurs remplacées par une revalidation', async () => {
    await clock(staff, 'IN', '08:00'); await clock(staff, 'OUT', '12:00');
    const first = await getAttendanceDay(admin, team, staff.id, date);
    await approveAttendanceDay(admin, { teamId: team, userId: staff.id, workDate: date, fingerprint: first.fingerprint, expectedVersion: 0 });
    await clock(staff, 'IN', '13:00'); await clock(staff, 'OUT', '17:00');
    const second = await getAttendanceDay(admin, team, staff.id, date);
    await approveAttendanceDay(admin, { teamId: team, userId: staff.id, workDate: date, fingerprint: second.fingerprint, expectedVersion: 1 });
    const events = await db.auditEvent.findMany({ where: { organizationId: org, action: 'attendance.day.approved' }, orderBy: { createdAt: 'asc' } });
    expect(events.map((event) => event.data)).toEqual([
      expect.objectContaining({ approvedMilliseconds: 4 * 3_600_000, sourceFingerprint: first.fingerprint, version: 1, previous: null }),
      expect.objectContaining({ approvedMilliseconds: 8 * 3_600_000, sourceFingerprint: second.fingerprint, version: 2,
        previous: { approvedMilliseconds: 4 * 3_600_000, sourceFingerprint: first.fingerprint, version: 1 } }),
    ]);
  });
});
