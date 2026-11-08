import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { setTeamAssignment } from '@/server/services/team-memberships';
import { canViewRequest } from '@/server/services/leave-requests';

const RUN = `multi-team-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('rattachements multi-équipe (DB réelle)', () => {
  let organizationA = '';
  let organizationB = '';
  let actorId = '';
  let userA = '';
  let userB = '';
  let teamA = '';
  let teamB = '';
  let leaveTypeA = '';

  beforeAll(async () => {
    const [orgA, orgB] = await Promise.all([
      db.organization.create({ data: { name: `${RUN} A`, slug: `${RUN}-a` } }),
      db.organization.create({ data: { name: `${RUN} B`, slug: `${RUN}-b` } }),
    ]);
    organizationA = orgA.id;
    organizationB = orgB.id;
    const [actor, targetA, targetB] = await Promise.all([
      db.user.create({
        data: {
          organizationId: organizationA,
          email: `${RUN}-actor@test.local`,
          firstName: 'Admin',
          lastName: 'A',
          role: 'MANAGER',
        },
      }),
      db.user.create({
        data: {
          organizationId: organizationA,
          email: `${RUN}-a@test.local`,
          firstName: 'Personne',
          lastName: 'A',
        },
      }),
      db.user.create({
        data: {
          organizationId: organizationB,
          email: `${RUN}-b@test.local`,
          firstName: 'Personne',
          lastName: 'B',
        },
      }),
    ]);
    actorId = actor.id;
    userA = targetA.id;
    userB = targetB.id;
    const [createdTeamA, createdTeamB] = await Promise.all([
      db.team.create({
        data: { organizationId: organizationA, name: `${RUN} équipe A` },
      }),
      db.team.create({
        data: { organizationId: organizationB, name: `${RUN} équipe B` },
      }),
    ]);
    teamA = createdTeamA.id;
    teamB = createdTeamB.id;
    await db.team.update({
      where: { id: teamA },
      data: { managerId: actorId },
    });
    const leaveType = await db.leaveType.create({
      data: {
        organizationId: organizationA,
        code: 'MT',
        label: `${RUN} absence`,
      },
    });
    leaveTypeA = leaveType.id;
  });

  afterAll(async () => {
    const organizations = [organizationA, organizationB].filter(Boolean);
    if (organizations.length === 0) return;
    await db.auditEvent.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveRequest.deleteMany({
      where: { organizationId: { in: organizations } },
    });
    await db.teamMembership.deleteMany({
      where: {
        OR: [
          { team: { organizationId: { in: organizations } } },
          { user: { organizationId: { in: organizations } } },
        ],
      },
    });
    await db.user.updateMany({
      where: { organizationId: { in: organizations } },
      data: { primaryTeamId: null },
    });
    await db.team.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.user.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.organization.deleteMany({ where: { id: { in: organizations } } });
  });

  it('borne la visibilité du manager à la période du rattachement secondaire', async () => {
    await setTeamAssignment({
      organizationId: organizationA,
      actorId,
      userId: userA,
      teamId: teamA,
      kind: 'SECONDARY',
      startDate: '2026-03-01',
      endDate: '2026-09-30',
    });
    const [inside, outside, viewer] = await Promise.all([
      db.leaveRequest.create({
        data: {
          organizationId: organizationA,
          userId: userA,
          leaveTypeId: leaveTypeA,
          startDate: '2026-05-04',
          endDate: '2026-05-08',
          chargedQuantity: 5,
        },
      }),
      db.leaveRequest.create({
        data: {
          organizationId: organizationA,
          userId: userA,
          leaveTypeId: leaveTypeA,
          startDate: '2026-12-07',
          endDate: '2026-12-11',
          chargedQuantity: 5,
        },
      }),
      db.user.findUniqueOrThrow({ where: { id: actorId } }),
    ]);

    expect(await canViewRequest(viewer, inside)).toBe(true);
    expect(await canViewRequest(viewer, outside)).toBe(false);
  });

  it('refuse un utilisateur ou une équipe d’un autre tenant sans fuite IDOR', async () => {
    await expect(setTeamAssignment({
      organizationId: organizationA,
      actorId,
      userId: userB,
      teamId: teamA,
      kind: 'SECONDARY',
    })).rejects.toMatchObject({ code: 'not_found', status: 404 });

    await expect(setTeamAssignment({
      organizationId: organizationA,
      actorId,
      userId: userA,
      teamId: teamB,
      kind: 'PRIMARY',
    })).rejects.toMatchObject({ code: 'not_found', status: 404 });

    expect(await db.teamMembership.count({
      where: { OR: [{ userId: userB }, { teamId: teamB }] },
    })).toBe(0);
  });

  it('enregistre une période secondaire, puis garantit principal XOR secondaire', async () => {
    const auditBefore = await db.auditEvent.count({
      where: {
        organizationId: organizationA,
        action: 'team.membership.update',
        subjectId: userA,
      },
    });
    await setTeamAssignment({
      organizationId: organizationA,
      actorId,
      userId: userA,
      teamId: teamA,
      kind: 'SECONDARY',
      startDate: '2026-03-01',
      endDate: '2026-09-30',
    });
    const secondary = await db.teamMembership.findUniqueOrThrow({
      where: { teamId_userId: { teamId: teamA, userId: userA } },
    });
    expect(secondary.startDate?.toISOString().slice(0, 10)).toBe('2026-03-01');
    expect(secondary.endDate?.toISOString().slice(0, 10)).toBe('2026-09-30');

    await setTeamAssignment({
      organizationId: organizationA,
      actorId,
      userId: userA,
      teamId: teamA,
      kind: 'PRIMARY',
    });
    expect(await db.user.findUniqueOrThrow({ where: { id: userA } })).toMatchObject({
      primaryTeamId: teamA,
    });
    expect(await db.teamMembership.count({
      where: { teamId: teamA, userId: userA },
    })).toBe(0);
    expect(await db.auditEvent.count({
      where: {
        organizationId: organizationA,
        action: 'team.membership.update',
        subjectId: userA,
      },
    })).toBe(auditBefore + 2);
  });
});
