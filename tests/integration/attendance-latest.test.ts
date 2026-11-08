// Constats P3 et P4 : dernier pointage par personne en lecture indexée
// (LATERAL), résultats identiques à DISTINCT ON ; le job de rappels ne relit
// plus l'historique, même avec un membre inactif depuis deux ans.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, eachDay } from '@/lib/dates';
import { latestApprovedCorrectionDays, latestPunchDays } from '@/server/services/attendance-latest';
import { runAttendanceRemindersForOrganization } from '@/server/services/attendance-reminders';

const run = `attendance-latest-${randomUUID()}`;
const today = '2021-01-07';
const at = (day: string, time: string) => new Date(`${day}T${time}:00Z`);
type Day = { userId: string; teamId: string; workDate: string };
const sorted = (rows: Day[]) => [...rows].sort((a, b) => a.userId.localeCompare(b.userId));

describe.skipIf(!process.env.DATABASE_URL)('dernier pointage par personne', () => {
  let org = ''; let team = ''; let otherTeam = ''; let policyId = '';
  let admin = ''; let staff = ''; let dormant = ''; let mover = '';

  async function punch(userId: string, kind: 'IN' | 'OUT', day: string, time: string, teamId = team, id?: string) {
    return db.attendancePunch.create({ data: { ...(id ? { id } : {}), organizationId: org, teamId, userId, kind, occurredAt: at(day, time), recordedAt: at(day, time), workDate: day, timeZone: 'UTC', source: 'WEB', sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId } });
  }

  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const person = (key: string, extra: Record<string, unknown> = {}) => db.user.create({ data: { organizationId: org, email: `${run}-${key}@example.invalid`, firstName: key, lastName: 'Synthétique', timezone: 'UTC', ...extra } });
    admin = (await person('chef', { isSuperAdmin: true })).id;
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe synthétique', managerId: admin } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'Autre équipe' } })).id;
    staff = (await person('actif', { primaryTeamId: team })).id;
    dormant = (await person('inactif', { primaryTeamId: team })).id;
    mover = (await person('mobile', { primaryTeamId: team })).id;
    policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: admin, effectiveFrom: '2015-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, reminderEnabled: true, createdAt: new Date('2015-01-01T00:00:00Z') } })).id;
    // Deux mois d'historique ordinaire, puis une session ouverte aujourd'hui.
    const history = eachDay('2020-11-01', '2021-01-06');
    await db.attendancePunch.createMany({ data: history.flatMap((day) => (['IN', 'OUT'] as const).map((kind) => ({ organizationId: org, teamId: team, userId: staff, kind, occurredAt: at(day, kind === 'IN' ? '08:00' : '16:00'), recordedAt: at(day, kind === 'IN' ? '08:00' : '16:00'), workDate: day, timeZone: 'UTC', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId }))) });
    await punch(staff, 'IN', today, '08:00');
    // Membre inactif depuis deux ans : session ouverte en janvier 2019 et
    // deux ans de services publiés, que l'ancien job relisait à chaque passage.
    await punch(dormant, 'IN', '2019-01-07', '08:00');
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: '2019-01-07', endDate: today, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', publishedAt: at('2019-01-01', '06:00'), createdById: admin } });
    await db.teamShift.createMany({ data: [...eachDay('2019-01-07', addDays(today, -1)).map((day) => ({ userId: dormant, day })), { userId: staff, day: today }].map(({ userId, day }) => ({ organizationId: org, teamId: team, userId, draftId: draft.id, date: day, slotCode: 'J', positionCode: 'TEST', startMinute: 480, endMinute: 960, startsAt: at(day, '08:00'), endsAt: at(day, '16:00'), timeZone: 'UTC', active: true })) });
    // Égalités d'horodatage et changement d'équipe pour la comparaison.
    await punch(mover, 'IN', '2020-12-01', '08:00', team, `${run}-a`);
    await punch(mover, 'OUT', '2020-12-01', '08:00', team, `${run}-b`);
    await punch(mover, 'IN', '2020-12-02', '08:00', otherTeam);
    await db.attendanceCorrection.createMany({ data: [
      { workDate: '2020-12-01', reviewedAt: at('2020-12-03', '09:00') }, { workDate: '2020-12-01', reviewedAt: at('2020-12-04', '09:00') }, { workDate: '2020-11-30', reviewedAt: at('2020-12-05', '09:00') },
    ].map((row) => ({ organizationId: org, teamId: team, userId: mover, requestedById: mover, workDate: row.workDate, timeZone: 'UTC', sourceFingerprint: 'fixture', reason: 'synthétique', proposedPunches: { points: [], sourcePunchIds: [] }, status: 'APPROVED' as const, reviewedById: admin, reviewedAt: row.reviewedAt })) });
  });
  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: org };
    await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where }); await db.emailOutbox.deleteMany({ where });
    await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.teamShift.deleteMany({ where }); await db.teamPlanningDraft.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } }); await db.team.deleteMany({ where });
    await db.user.deleteMany({ where }); await db.organization.delete({ where: { id: org } });
  });

  it('rend les mêmes journées que DISTINCT ON, égalités et équipes comprises', async () => {
    const ids = [staff, dormant, mover, admin];
    const reference = (teamId?: string) => db.$queryRaw<Day[]>(Prisma.sql`
      SELECT DISTINCT ON ("userId") "userId", "teamId", "workDate" FROM "AttendancePunch"
      WHERE "organizationId" = ${org} AND "userId" IN (${Prisma.join(ids)}) AND "occurredAt" <= ${at(today, '12:00')}
        ${teamId ? Prisma.sql`AND "teamId" = ${teamId}` : Prisma.empty}
      ORDER BY "userId", "occurredAt" DESC, "id" DESC`);
    expect(sorted(await latestPunchDays(db, { organizationId: org, userIds: ids, before: at(today, '12:00') }))).toEqual(sorted(await reference()));
    expect(sorted(await latestPunchDays(db, { organizationId: org, userIds: ids, before: at(today, '12:00'), teamId: team }))).toEqual(sorted(await reference(team)));
    const approved = await db.$queryRaw<Day[]>(Prisma.sql`
      SELECT DISTINCT ON ("userId") "userId", "teamId", "workDate" FROM "AttendanceCorrection"
      WHERE "organizationId" = ${org} AND "userId" IN (${Prisma.join(ids)}) AND "status" = 'APPROVED'
      ORDER BY "userId", "workDate" DESC, "reviewedAt" DESC, "createdAt" DESC, "id" DESC`);
    expect(await latestApprovedCorrectionDays(db, { organizationId: org, userIds: ids })).toEqual(approved);
  });

  it('relance la session ouverte sans relire l’historique ni deux ans de services', async () => {
    const original = pg.Client.prototype.query;
    let rows = 0;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const out = (original as (...input: unknown[]) => unknown).apply(this, args);
      if (out && typeof (out as Promise<unknown>).then === 'function') {
        return (out as Promise<{ rows?: unknown[] }>).then((result) => { rows += result?.rows?.length ?? 0; return result; });
      }
      return out;
    } as typeof pg.Client.prototype.query);
    let result;
    try { result = await runAttendanceRemindersForOrganization(org, at(today, '19:00')); } finally { spy.mockRestore(); }
    expect(result).toMatchObject({ sent: 2, errors: 0 });
    // Ancien job : 135 pointages lus deux fois et 731 services. Désormais
    // quelques dizaines de lignes, indépendamment de l'historique.
    expect(rows).toBeLessThan(100);
  });
});
