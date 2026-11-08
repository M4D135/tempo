import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';

const RUN = `user-delete-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;
const actorRef = vi.hoisted(() => ({
  current: {
    id: '',
    organizationId: '',
    isSuperAdmin: true,
    timezone: 'Europe/Paris',
  },
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/server/acl/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/acl/engine')>();
  return {
    ...actual,
    requireAllPermissions: vi.fn(async () => actorRef.current),
  };
});

import { deleteUserAction } from '@/app/(app)/admin/actions';

describe.skipIf(!hasDb)('suppression applicative utilisateur (DB réelle)', () => {
  let organizationId = '';
  let targetId = '';
  let teamId = '';
  let leaveTypeId = '';
  let requestId = '';
  let balanceAccountId = '';
  let aclRoleId = '';
  let actorId = '';
  let correctionId = '';
  let adjustmentId = '';
  let otherRequestId = '';
  const swapIds: string[] = [];
  const audits: Record<string, string> = {};
  const originalEmail = `${RUN}@tempo.test`;

  beforeAll(async () => {
    const organization = await db.organization.create({
      data: { name: RUN, slug: RUN },
    });
    organizationId = organization.id;
    const [actor, target] = await Promise.all([
      db.user.create({
        data: {
          organizationId,
          email: `${RUN}-admin@tempo.test`,
          firstName: 'Admin',
          lastName: 'Test',
          role: 'ADMIN',
          isSuperAdmin: true,
        },
      }),
      db.user.create({
        data: {
          organizationId,
          email: originalEmail,
          firstName: 'Alex',
          lastName: 'Martin',
          displayName: 'Alex Martin',
          status: 'DISABLED',
          deactivatedAt: new Date(),
          offboardingProcessedAt: new Date(),
          passwordHash: 'ancien-hash',
          birthDate: '1990-05-12',
          birthdayVisible: true,
          avatarEmoji: '🚀',
        },
      }),
    ]);
    targetId = target.id;
    actorId = actor.id;
    actorRef.current = {
      id: actor.id,
      organizationId,
      isSuperAdmin: true,
      timezone: 'Europe/Paris',
    };

    const [team, leaveType, aclRole] = await Promise.all([
      db.team.create({ data: { organizationId, name: `${RUN}-team` } }),
      db.leaveType.create({
        data: { organizationId, code: 'DEL', label: 'Historique suppression' },
      }),
      db.aclRole.create({
        data: {
          organizationId,
          name: `${RUN}-role`,
          permissions: ['calendar.view.self'],
        },
      }),
    ]);
    teamId = team.id;
    leaveTypeId = leaveType.id;
    aclRoleId = aclRole.id;

    const [request, account] = await Promise.all([
      db.leaveRequest.create({
        data: {
          organizationId,
          userId: targetId,
          leaveTypeId,
          startDate: '2026-01-12',
          endDate: '2026-01-12',
          chargedQuantity: 1,
          status: 'APPROVED',
          privateReason: 'Opération du genou',
          publicComment: 'Retour prévu jeudi',
        },
      }),
      db.leaveBalanceAccount.create({
        data: {
          userId: targetId,
          leaveTypeId,
          periodStart: '2026-01-01',
          periodEnd: '2026-12-31',
          frozen: true,
          frozenAt: new Date(),
        },
      }),
      db.teamMembership.create({ data: { teamId, userId: targetId } }),
      db.userAclRole.create({ data: { userId: targetId, roleId: aclRoleId } }),
      db.session.create({
        data: {
          id: `${RUN}-session`,
          userId: targetId,
          expiresAt: new Date('2027-01-01T00:00:00Z'),
        },
      }),
      db.notification.create({
        data: { userId: targetId, type: 'test', title: 'À effacer' },
      }),
      db.calendarSubscription.create({
        data: {
          organizationId,
          userId: targetId,
          tokenHash: `${RUN}-token`,
        },
      }),
    ]);
    requestId = request.id;
    balanceAccountId = account.id;

    // Constat R5 : traces qui permettraient encore de retrouver la personne.
    await db.approvalStep.create({ data: { leaveRequestId: requestId, sequence: 1, approverUserId: actorId, status: 'APPROVED', comment: 'Bon rétablissement Alex', requestVersion: 1 } });
    await db.leaveRequestEvent.create({ data: { requestId, type: 'approved', actorId, data: { comment: 'Pour le genou d’Alex', fromStatus: 'PENDING' } } });
    await db.accountRequest.createMany({ data: [
      { organizationId, email: originalEmail.toUpperCase(), firstName: 'Alex', lastName: 'Martin', message: 'Bonjour, je suis Alex', status: 'APPROVED' },
      { organizationId, email: `${RUN}-autre@tempo.test`, firstName: 'Autre', lastName: 'Personne', status: 'PENDING' },
    ] });
    const event = (org: string | null, action: string, data: object) =>
      db.auditEvent.create({ data: { organizationId: org, action: `${action}`, subjectType: 'user', data } }).then((row) => row.id);
    audits.approve = await event(organizationId, 'account_request.approve', { email: originalEmail, systemRoles: ['EMPLOYEE'] });
    audits.password = await event(organizationId, 'user.set_password', { targetEmail: originalEmail.toUpperCase(), sessionsRevoked: true });
    audits.login = await event(null, `auth.login_failed`, { reason: `unknown_account-${RUN}`, email: originalEmail });
    audits.other = await event(organizationId, 'user.create', { email: `${RUN}-autre@tempo.test` });
    correctionId = (await db.attendanceCorrection.create({ data: { organizationId, teamId, userId: targetId, workDate: '2026-01-12', timeZone: 'Europe/Paris', proposedPunches: [], reason: 'Rendez-vous médical d’Alex Martin', reviewComment: 'Vu avec Alex', requestedById: targetId, sourceFingerprint: 'synthetique' } })).id;
    adjustmentId = (await db.balanceAdjustmentRequest.create({ data: { organizationId, requesterId: targetId, leaveTypeId, effectiveDate: '2026-01-12', quantity: 1, reason: 'Jour de deuil d’Alex', approverUserId: actorId, clientRequestId: RUN } })).id;
    otherRequestId = (await db.leaveRequest.create({ data: { organizationId, userId: actorId, leaveTypeId, startDate: '2026-01-13', endDate: '2026-01-13', chargedQuantity: 1, status: 'APPROVED', privateReason: 'Motif de l’administrateur' } })).id;
    const colleague = await db.user.create({ data: { organizationId, email: `${RUN}-colleague@tempo.test`, firstName: 'Autre', lastName: 'Personne' } });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId, createdById: actorId,
      startDate: '2026-01-12', endDate: '2026-01-16', configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED' } });
    const shifts = [];
    for (const [index, userId] of [targetId, actorId, colleague.id].entries()) {
      const date = `2026-01-${12 + index}`;
      shifts.push(await db.teamShift.create({ data: { organizationId, teamId, draftId: draft.id, userId, date,
        slotCode: 'DAY', positionCode: 'GENERAL', startMinute: 480, endMinute: 960,
        startsAt: new Date(`${date}T08:00:00Z`), endsAt: new Date(`${date}T16:00:00Z`) } }));
    }
    for (const [from, to] of [[0, 1], [1, 0], [1, 2]]) {
      const swap = await db.shiftSwapRequest.create({ data: { organizationId, teamId,
        requesterId: shifts[from].userId, recipientId: shifts[to].userId,
        offeredShiftId: shifts[from].id, requestedShiftId: shifts[to].id,
        offeredShiftVersion: 1, requestedShiftVersion: 1, status: 'DECLINED', message: `Message échange ${from}-${to}` } });
      swapIds.push(swap.id);
    }
  });

  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { OR: [{ organizationId }, { id: { in: Object.values(audits) } }] } });
    await db.accountRequest.deleteMany({ where: { organizationId } });
    await db.attendanceCorrection.deleteMany({ where: { organizationId } });
    await db.balanceAdjustmentRequest.deleteMany({ where: { organizationId } });
    await db.shiftSwapRequest.deleteMany({ where: { organizationId } });
    await db.teamShift.deleteMany({ where: { organizationId } });
    await db.teamPlanningDraft.deleteMany({ where: { organizationId } });
    await db.leaveRequest.deleteMany({ where: { organizationId } });
    await db.leaveBalanceAccount.deleteMany({
      where: { leaveType: { organizationId } },
    });
    await db.teamMembership.deleteMany({ where: { team: { organizationId } } });
    await db.team.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { role: { organizationId } } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.session.deleteMany({ where: { user: { organizationId } } });
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.calendarSubscription.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('anonymise le compte, purge les accès, préserve le grand livre et libère l’email', async () => {
    const result = await deleteUserAction({
      userId: targetId,
      confirmation: 'Alex Martin',
    });

    expect(result).toMatchObject({ ok: true });
    const [target, request, account, accessCount, auditEvent] = await Promise.all([
      db.user.findUnique({ where: { id: targetId } }),
      db.leaveRequest.findUnique({ where: { id: requestId } }),
      db.leaveBalanceAccount.findUnique({ where: { id: balanceAccountId } }),
      Promise.all([
        db.session.count({ where: { userId: targetId } }),
        db.notification.count({ where: { userId: targetId } }),
        db.calendarSubscription.count({ where: { userId: targetId } }),
        db.teamMembership.count({ where: { userId: targetId } }),
        db.userAclRole.count({ where: { userId: targetId } }),
      ]),
      db.auditEvent.findFirst({
        where: { organizationId, action: 'user.delete', subjectId: targetId },
      }),
    ]);

    expect(target).toMatchObject({
      email: `deleted-${targetId}@tempo.invalid`,
      firstName: 'Utilisateur',
      lastName: 'supprimé',
      displayName: 'Utilisateur supprimé',
      passwordHash: null,
      birthDate: null,
      avatarEmoji: null,
      status: 'DISABLED',
    });
    expect(target?.deletedAt).toBeInstanceOf(Date);
    expect(request?.userId).toBe(targetId);
    expect(account?.userId).toBe(targetId);
    expect(accessCount).toEqual([0, 0, 0, 0, 0]);
    expect(auditEvent?.data).toEqual({
      identityErased: true,
      accessRevoked: true,
      businessHistoryPreserved: true,
      freeTextErased: true,
    });

    // Constat R5 : demande de compte supprimée, courriel retiré de l'audit,
    // textes libres vidés ; ce qui concerne une autre personne reste.
    expect((await db.accountRequest.findMany({ where: { organizationId } })).map((row) => row.email)).toEqual([`${RUN}-autre@tempo.test`]);
    const auditRows = await db.auditEvent.findMany({ where: { id: { in: Object.values(audits) } } });
    const auditData = Object.fromEntries(auditRows.map((row) => [row.id, row.data]));
    expect(JSON.stringify(auditRows).toLowerCase()).not.toContain(originalEmail.toLowerCase());
    expect(auditData[audits.approve]).toEqual({ email: '[adresse effacée]', systemRoles: ['EMPLOYEE'] });
    expect(auditData[audits.password]).toEqual({ targetEmail: '[adresse effacée]', sessionsRevoked: true });
    expect(auditData[audits.login]).toMatchObject({ email: '[adresse effacée]' });
    expect(auditData[audits.other]).toEqual({ email: `${RUN}-autre@tempo.test` });
    expect(request).toMatchObject({ privateReason: null, publicComment: null, startDate: '2026-01-12', status: 'APPROVED' });
    expect(await db.approvalStep.findFirstOrThrow({ where: { leaveRequestId: requestId } })).toMatchObject({ comment: null, status: 'APPROVED' });
    expect((await db.leaveRequestEvent.findFirstOrThrow({ where: { requestId } })).data).toEqual({ fromStatus: 'PENDING' });
    expect(await db.attendanceCorrection.findUniqueOrThrow({ where: { id: correctionId } })).toMatchObject({ reason: '', reviewComment: null, workDate: '2026-01-12' });
    expect(await db.balanceAdjustmentRequest.findUniqueOrThrow({ where: { id: adjustmentId } })).toMatchObject({ reason: '', decisionComment: null });
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: otherRequestId } })).toMatchObject({ privateReason: 'Motif de l’administrateur' });
    // R5 : les deux positions de la personne supprimée sont couvertes ; les
    // textes d’un échange entre deux autres personnes restent inchangés.
    for (const id of swapIds.slice(0, 2)) {
      expect(await db.shiftSwapRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ message: null, status: 'DECLINED' });
    }
    expect(await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: swapIds[2] } })).toMatchObject({ message: 'Message échange 1-2', status: 'DECLINED' });

    const replacement = await db.user.create({
      data: {
        organizationId,
        email: originalEmail,
        firstName: 'Nouvelle',
        lastName: 'Personne',
      },
    });
    expect(replacement.email).toBe(originalEmail);

    await expect(deleteUserAction({
      userId: targetId,
      confirmation: 'Alex Martin',
    })).resolves.toEqual({
      ok: false,
      error: 'Utilisateur introuvable dans votre organisation.',
    });
  });
});
