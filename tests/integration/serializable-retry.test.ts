import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { withSerializable } from '@/server/services/transactions';
import { getCurrentAttendanceClock, recordWebAttendance, saveAttendancePolicy } from '@/server/services/attendance';

// Non-régression : avant le correctif, un conflit détecté au COMMIT remontait en
// DriverAdapterError (jamais rejoué), un 40001 levé par un $queryRaw remontait
// en P2010 (jamais rejoué), et les P2034 n'avaient que trois essais sans attente.
// Les trois cas ont été vus en échec sur le code d'avant.

const run = `retry-${Date.now()}`;

function barrier(count: number) {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => { release = resolve; });
  return async () => {
    arrived += 1;
    if (arrived >= count) release();
    await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 3000))]);
  };
}

describe.skipIf(!process.env.DATABASE_URL)('withSerializable rejoue tous les conflits de concurrence', () => {
  let organizationId = '';
  let teamId = '';
  let admin: SafeUser;
  const staff: SafeUser[] = [];

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { slug: run, name: run } })).id;
    admin = await db.user.create({
      data: { organizationId, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true },
    }) as unknown as SafeUser;
    teamId = (await db.team.create({ data: { organizationId, name: 'Relève synthétique', managerId: admin.id } })).id;
    for (let index = 0; index < 10; index++) {
      staff.push(await db.user.create({
        data: { organizationId, email: `${run}-s${index}@example.invalid`, firstName: `S${index}`, lastName: 'Synthétique', primaryTeamId: teamId },
      }) as unknown as SafeUser);
    }
    await saveAttendancePolicy(admin, teamId, 0, {
      effectiveFrom: '2025-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true,
      webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 5,
    }, new Date('2025-01-01T00:00:00Z'));
  });

  afterAll(async () => {
    if (!organizationId) return;
    const where = { organizationId };
    await db.attendancePunch.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where });
    await db.accountRequest.deleteMany({ where });
    await db.auditEvent.deleteMany({ where });
    await db.notification.deleteMany({ where: { user: where } });
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.updateMany({ where, data: { managerId: null } });
    await db.team.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: organizationId } });
  });

  it('rejoue un conflit détecté seulement au COMMIT', async () => {
    const email = `${run}-skew@example.invalid`;
    const bothHaveRead = barrier(2);
    const bothHaveWritten = barrier(2);
    const attempts = [0, 0];
    const attempt = (index: number) => withSerializable(async (tx) => {
      attempts[index] += 1;
      const existing = await tx.accountRequest.count({ where: { organizationId, email } });
      if (attempts[index] === 1) await bothHaveRead();
      if (existing > 0) return 'déjà présent';
      await tx.accountRequest.create({ data: { organizationId, email, firstName: 'S', lastName: 'K' } });
      // Les deux écritures précèdent tout COMMIT : PostgreSQL ne peut détecter
      // la dépendance croisée qu'à la validation du second.
      if (attempts[index] === 1) await bothHaveWritten();
      return 'créé';
    });
    const results = await Promise.all([attempt(0), attempt(1)]);
    expect(results.sort()).toEqual(['créé', 'déjà présent']);
    expect(Math.max(...attempts)).toBeGreaterThan(1);
    expect(await db.accountRequest.count({ where: { organizationId, email } })).toBe(1);
  });

  it('rejoue un 40001 levé par un verrou de ligne posé en SQL brut', async () => {
    const before = await db.team.findUniqueOrThrow({ where: { id: teamId } });
    let announceLock!: () => void;
    const firstHoldsLock = new Promise<void>((resolve) => { announceLock = resolve; });
    const attempts = [0, 0];
    const attempt = (index: number) => withSerializable(async (tx) => {
      attempts[index] += 1;
      await tx.user.count({ where: { organizationId } });
      if (index === 1 && attempts[index] === 1) await firstHoldsLock;
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Team" WHERE id = ${teamId} FOR NO KEY UPDATE`);
      if (index === 0) {
        announceLock();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await tx.team.update({ where: { id: teamId }, data: { minimumAvailable: { increment: 1 } } });
    });
    await Promise.all([attempt(0), attempt(1)]);
    const after = await db.team.findUniqueOrThrow({ where: { id: teamId } });
    expect(after.minimumAvailable).toBe(before.minimumAvailable + 2);
    expect(attempts[1]).toBeGreaterThan(1);
  });

  it('enregistre dix entrées simultanées de la même équipe', async () => {
    const now = new Date('2026-10-05T06:00:00Z');
    const tokens: string[] = [];
    for (const person of staff) tokens.push((await getCurrentAttendanceClock(person, teamId, now)).snapshotToken);
    const results = await Promise.allSettled(staff.map((person, index) =>
      recordWebAttendance(person, { teamId, kind: 'IN', eventId: `IN-${index}`, snapshotToken: tokens[index] }, now)));
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => String((result.reason as Error)?.message).slice(0, 120));
    expect(failures).toEqual([]);
    expect(await db.attendancePunch.count({ where: { organizationId, kind: 'IN' } })).toBe(10);
  });
});
