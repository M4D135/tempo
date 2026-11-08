// Constats T5 et R4 : chaque catégorie purgée prouve ce qui part ET ce qui reste.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { runGlobalRetentionPurge, runRetentionPurge } from '@/server/services/retention';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

describe.skipIf(!process.env.DATABASE_URL)('rétention par catégorie (PostgreSQL réel)', () => {
  const run = randomUUID();
  let organizationId = '';
  let userId = '';
  let peerId = '';
  let teamId = '';
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: 'Rétention par catégorie', slug: `retention-cat-${run}` } })).id;
    userId = (await db.user.create({ data: { organizationId, email: `retention-cat-${run}@example.test`, firstName: 'Test', lastName: 'Rétention' } })).id;

    // Constat T5 : sessions.
    ids.expiredSession = (await db.session.create({ data: { id: `exp-${run}`, userId, expiresAt: ago(1) } })).id;
    ids.liveSession = (await db.session.create({ data: { id: `live-${run}`, userId, expiresAt: new Date(Date.now() + DAY) } })).id;
    // Constat T5 : demandes de compte (durée par défaut : 365 jours).
    const account = (status: 'PENDING' | 'APPROVED' | 'REJECTED', decidedAt: Date | null, createdAt: Date, label: string) =>
      db.accountRequest.create({ data: { organizationId, email: `${label}-${run}@example.test`, firstName: 'Demande', lastName: label, status, decidedAt, createdAt } }).then((row) => row.id);
    ids.oldRejected = await account('REJECTED', ago(400), ago(410), 'refusee-ancienne');
    ids.oldApprovedNoDate = await account('APPROVED', null, ago(800), 'acceptee-sans-date');
    ids.recentApproved = await account('APPROVED', ago(10), ago(800), 'acceptee-recente');
    ids.oldPending = await account('PENDING', null, ago(800), 'en-attente');
    // Constat T5 : audit sans organisation (365 jours) et audit d'organisation (1 825 jours).
    const event = (org: string | null, createdAt: Date, action: string) =>
      db.auditEvent.create({ data: { organizationId: org, action: `${action}-${run}`, subjectType: 'auth', createdAt } }).then((row) => row.id);
    ids.oldGlobalAudit = await event(null, ago(400), 'global-ancien');
    ids.recentGlobalAudit = await event(null, ago(30), 'global-recent');
    ids.orgAudit = await event(organizationId, ago(400), 'organisation');

    // Constat R4 : demandes (730 jours par défaut, comptés depuis la dernière modification).
    peerId = (await db.user.create({ data: { organizationId, email: `retention-cat-pair-${run}@example.test`, firstName: 'Pair', lastName: 'Rétention' } })).id;
    const leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'CP', label: 'Congés', requiresBalance: false } })).id;
    const request = async (status: 'DRAFT' | 'CANCELLED' | 'REJECTED' | 'APPROVED', decidedAt: Date | null, updatedAt: Date) => {
      const row = await db.leaveRequest.create({ data: { organizationId, userId, leaveTypeId, startDate: '2023-03-06', endDate: '2023-03-06', startPart: 'FULL', endPart: 'FULL', chargedQuantity: 1, status, decidedAt, privateReason: 'Motif synthétique' } });
      await db.$executeRaw`UPDATE "LeaveRequest" SET "updatedAt" = ${updatedAt} WHERE id = ${row.id}`;
      return row.id;
    };
    ids.leave_oldDraft = await request('DRAFT', null, ago(1000));
    ids.leave_oldWithdrawn = await request('CANCELLED', null, ago(1000));
    ids.leave_oldRejected = await request('REJECTED', ago(1000), ago(1000));
    ids.leave_cancelledToday = await request('CANCELLED', ago(1000), new Date());
    ids.leave_oldApproved = await request('APPROVED', ago(2000), ago(2000));
    ids.leave_recentDraft = await request('DRAFT', null, ago(10));

    // Constat R4 : exploitation (1 825 jours par défaut), anciens jours de travail et récents.
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe synthétique' } })).id;
    const policyId = (await db.teamAttendancePolicy.create({ data: { organizationId, teamId, effectiveFrom: '2019-01-01', attendanceEnabled: true, webClockEnabled: true, createdById: userId } })).id;
    const oldDay = '2020-03-02';
    const recentDay = addDays(todayISO(), -30);
    for (const [label, workDate] of [['old', oldDay], ['recent', recentDay]] as const) {
      ids[`${label}Punch`] = (await db.attendancePunch.create({ data: { organizationId, teamId, userId, kind: 'IN', occurredAt: new Date(`${workDate}T08:00:00Z`), workDate, timeZone: 'Europe/Paris', source: 'WEB', sourceKey: `${label}-${run}`, payloadHash: 'synthetique', policyId } })).id;
      ids[`${label}Approval`] = (await db.attendanceDayApproval.create({ data: { organizationId, teamId, userId, workDate, sourceFingerprint: 'synthetique', approvedMilliseconds: BigInt(0), approvedById: peerId } })).id;
      ids[`${label}Correction`] = (await db.attendanceCorrection.create({ data: { organizationId, teamId, userId, workDate, timeZone: 'Europe/Paris', proposedPunches: [], reason: 'Oubli synthétique', requestedById: userId, sourceFingerprint: 'synthetique' } })).id;
      ids[`${label}Handover`] = (await db.shiftHandover.create({ data: { organizationId, teamId, workDate, title: 'Relève', instructions: 'Consignes', incidents: '', followUp: '', createdById: userId } })).id;
      const draftId = (await db.teamPlanningDraft.create({ data: { organizationId, teamId, startDate: workDate, endDate: addDays(workDate, 6), configVersion: 1, settingsSnapshot: {}, createdById: userId, status: 'PUBLISHED' } })).id;
      ids[`${label}Draft`] = draftId;
      const shift = (owner: string) => db.teamShift.create({ data: { organizationId, teamId, draftId, userId: owner, date: workDate, slotCode: 'M', positionCode: 'P', startMinute: 480, endMinute: 960, startsAt: new Date(`${workDate}T06:00:00Z`), endsAt: new Date(`${workDate}T14:00:00Z`), active: true } }).then((row) => row.id);
      const [mine, theirs] = [await shift(userId), await shift(peerId)];
      ids[`${label}Shift`] = mine;
      ids[`${label}Swap`] = (await db.shiftSwapRequest.create({ data: { organizationId, teamId, requesterId: userId, recipientId: peerId, offeredShiftId: mine, requestedShiftId: theirs, offeredShiftVersion: 1, requestedShiftVersion: 1 } })).id;
    }
  });

  afterAll(async () => {
    if (!organizationId) return;
    await db.session.deleteMany({ where: { userId } });
    await db.accountRequest.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { OR: [{ organizationId }, { action: { endsWith: run } }] } });
    await db.retentionPolicy.deleteMany({ where: { organizationId } });
    const inOrg = { organizationId };
    await db.shiftSwapRequest.deleteMany({ where: inOrg });
    await db.teamShift.deleteMany({ where: inOrg });
    await db.teamPlanningDraft.deleteMany({ where: inOrg });
    await db.shiftHandover.deleteMany({ where: inOrg });
    await db.attendanceCorrection.deleteMany({ where: inOrg });
    await db.attendanceDayApproval.deleteMany({ where: inOrg });
    await db.attendancePunch.deleteMany({ where: inOrg });
    await db.teamAttendancePolicy.deleteMany({ where: inOrg });
    await db.team.deleteMany({ where: inOrg });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('la simulation annonce exactement les lignes de chaque catégorie, sans rien supprimer', async () => {
    const preview = await runRetentionPurge(organizationId, { dryRun: true });
    expect(preview.purged).toEqual({
      notifications: 0, auditEvents: 0, messages: 0, sessions: 1, accountRequests: 2, requests: 3,
      attendancePunches: 1, attendanceApprovals: 1, attendanceCorrections: 1, shiftSwaps: 1, teamShifts: 2, planningDrafts: 1, shiftHandovers: 1,
    });
    expect(await db.session.count({ where: { userId } })).toBe(2);
    expect(await db.accountRequest.count({ where: { organizationId } })).toBe(4);
  });

  it('purge les sessions expirées et les demandes de compte décidées hors durée, garde le reste', async () => {
    const result = await runRetentionPurge(organizationId);
    expect(result.purged).toMatchObject({ sessions: 1, accountRequests: 2 });
    expect((await db.session.findMany({ where: { userId } })).map((row) => row.id)).toEqual([ids.liveSession]);
    const left = (await db.accountRequest.findMany({ where: { organizationId } })).map((row) => row.id).sort();
    expect(left).toEqual([ids.recentApproved, ids.oldPending].sort());
    expect(await db.auditEvent.count({ where: { id: ids.orgAudit } })).toBe(1);
  });

  it('constat R4 : brouillons, retraits et refus anciens partent ; approuvée, annulée du jour et brouillon récent restent', async () => {
    const left = (await db.leaveRequest.findMany({ where: { organizationId } })).map((row) => row.id).sort();
    expect(left).toEqual([ids.leave_cancelledToday, ids.leave_oldApproved, ids.leave_recentDraft].sort());
  });

  it('constat R4 : les données d’exploitation anciennes partent, les récentes restent', async () => {
    const inOrg = { where: { organizationId }, select: { id: true } } as const;
    const ids_ = async (rows: Promise<Array<{ id: string }>>) => (await rows).map((row) => row.id);
    expect(await ids_(db.attendancePunch.findMany(inOrg))).toEqual([ids.recentPunch]);
    expect(await ids_(db.attendanceDayApproval.findMany(inOrg))).toEqual([ids.recentApproval]);
    expect(await ids_(db.attendanceCorrection.findMany(inOrg))).toEqual([ids.recentCorrection]);
    expect(await ids_(db.shiftHandover.findMany(inOrg))).toEqual([ids.recentHandover]);
    expect(await ids_(db.teamPlanningDraft.findMany(inOrg))).toEqual([ids.recentDraft]);
    expect(await ids_(db.shiftSwapRequest.findMany(inOrg))).toEqual([ids.recentSwap]);
    expect(await db.teamShift.count({ where: { organizationId, draftId: ids.recentDraft } })).toBe(2);
    expect(await db.teamShift.count({ where: { organizationId } })).toBe(2);
  });

  it('constat R4 : moins d’un an de conservation est refusé à la saisie', async () => {
    const { updatePolicy } = await import('@/server/services/retention');
    const { DEFAULT_RETENTION } = await import('@/server/domain/retention');
    await expect(updatePolicy(organizationId, { ...DEFAULT_RETENTION, operationsDays: 364 }, userId)).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('D3171-16') });
    expect((await db.retentionPolicy.findUniqueOrThrow({ where: { organizationId } })).operationsDays).toBe(1825);
  });

  it('purge l’audit sans organisation au-delà d’un an, garde le récent et celui des organisations', async () => {
    const preview = await runGlobalRetentionPurge({ dryRun: true });
    expect(preview.purged.auditEvents).toBeGreaterThanOrEqual(1);
    expect(await db.auditEvent.count({ where: { id: ids.oldGlobalAudit } })).toBe(1);
    await runGlobalRetentionPurge();
    expect(await db.auditEvent.count({ where: { id: ids.oldGlobalAudit } })).toBe(0);
    expect(await db.auditEvent.count({ where: { id: { in: [ids.recentGlobalAudit, ids.orgAudit] } } })).toBe(2);
  });
});
