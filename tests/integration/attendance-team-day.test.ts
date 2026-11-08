// Constat P6 : vue équipe du jour par lectures groupées ; mêmes valeurs que le
// détail de chaque journée, nombre de requêtes constant de 10 à 40 personnes.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { approveAttendanceDay, attendanceWorkspace, getAttendanceDay, requestAttendanceCorrection, saveAttendancePolicy } from '@/server/services/attendance';

const run = `team-day-${randomUUID()}`;
const date = '2026-01-07';
const at = (time: string) => new Date(`${date}T${time}:00Z`);
const config = { effectiveFrom: '2025-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 5 };

describe.skipIf(!process.env.DATABASE_URL)('vue équipe du jour', () => {
  let org = ''; let team = ''; let draftId = ''; let policyId = '';
  let admin: SafeUser;
  const members: SafeUser[] = [];

  async function addMembers(count: number) {
    for (let index = 0; index < count; index++) {
      const n = members.length;
      const member = await db.user.create({ data: { organizationId: org, email: `${run}-${n}@example.invalid`, firstName: `Membre${n}`, lastName: 'Synthétique', primaryTeamId: team } });
      members.push(member);
      await db.teamShift.create({ data: { organizationId: org, teamId: team, userId: member.id, draftId, date, slotCode: 'J', positionCode: 'TEST', startMinute: 540, endMinute: 1020, startsAt: at('08:00'), endsAt: at('16:00'), timeZone: 'Europe/Paris', active: true } });
      // Une personne sur trois sans pointage, les autres avec une journée complète.
      if (n % 3) await db.attendancePunch.createMany({ data: (['IN', 'OUT'] as const).map((kind) => ({ organizationId: org, teamId: team, userId: member.id, kind, occurredAt: at(kind === 'IN' ? '08:00' : n % 2 ? '16:00' : '13:00'), recordedAt: at('16:30'), workDate: date, timeZone: 'Europe/Paris', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId })) });
    }
  }
  async function countQueries(fn: () => Promise<unknown>) {
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    try { await fn(); return spy.mock.calls.length; } finally { spy.mockRestore(); }
  }
  const overview = () => attendanceWorkspace(admin, team, date, undefined, { includeOverview: true });

  beforeAll(async () => {
    org = (await db.organization.create({ data: { slug: run, name: run } })).id;
    const role = await db.aclRole.create({ data: { organizationId: org, name: 'Administration équipes', permissions: ['team.manage'] } });
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Équipes' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique' } })).id;
    policyId = (await saveAttendancePolicy(admin, team, 0, config)).id;
    draftId = (await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', publishedAt: new Date('2026-01-01T00:00:00Z'), createdById: admin.id } })).id;
    await addMembers(10);
  });
  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: org };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamShift.deleteMany({ where }); await db.teamPlanningDraft.deleteMany({ where }); await db.teamAttendancePolicy.deleteMany({ where });
    await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } }); await db.userAclRole.deleteMany({ where: { user: where } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where }); await db.aclRole.deleteMany({ where });
    await db.organization.delete({ where: { id: org } });
  });

  it('rend pour chaque personne les valeurs du détail de sa journée', async () => {
    const approvedDay = await getAttendanceDay(admin, team, members[1].id, date);
    await approveAttendanceDay(admin, { teamId: team, userId: members[1].id, workDate: date, fingerprint: approvedDay.fingerprint, expectedVersion: 0 });
    const own = await getAttendanceDay(members[2], team, members[2].id, date);
    await requestAttendanceCorrection(members[2], { teamId: team, workDate: date, fingerprint: own.fingerprint, reason: 'Sortie réelle',
      points: [{ kind: 'IN', at: at('08:00').getTime() }, { kind: 'OUT', at: at('15:00').getTime() }] }, at('18:00'));
    const rows = (await overview()).overview;
    expect(rows).toHaveLength(10);
    for (const member of members) {
      const day = await getAttendanceDay(admin, team, member.id, date);
      expect(rows.find((row) => row.userId === member.id)).toEqual({ userId: member.id, name: `${member.firstName} ${member.lastName}`, status: day.variance.status,
        expectedMinutes: day.expected.expectedMinutes, actualMinutes: day.variance.actualMinutes, pendingCorrections: day.corrections.filter((c) => c.status === 'PENDING').length, approved: day.approval?.current ?? false });
    }
    expect(rows.find((row) => row.userId === members[1].id)?.approved).toBe(true);
    expect(rows.find((row) => row.userId === members[2].id)?.pendingCorrections).toBe(1);
  });

  it('garde un nombre de requêtes constant de 10 à 40 personnes', async () => {
    const ten = await countQueries(overview);
    await addMembers(30);
    const forty = await countQueries(overview);
    expect((await overview()).overview).toHaveLength(40);
    expect(forty).toBe(ten);
  });
});
