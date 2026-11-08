import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import { drainEmailOutbox, enqueueEmail, getEmailOutboxStatus } from '@/server/services/email-outbox';
import { notify } from '@/server/services/notify';
import { runRemindersForOrganization } from '@/server/services/reminders';
import { emailApprovalRequested, emailDecision, readOneClickToken } from '@/server/services/notify-emails';
import { EMAIL_LEASE_MS, EMAIL_RETENTION_MS, EMAIL_TTL_MS } from '@/server/domain/email-outbox';
import type { MailInput } from '@/server/services/email';

const smtp = vi.hoisted(() => ({ configured: vi.fn(), send: vi.fn() }));
vi.mock('@/server/services/email', () => ({ smtpConfigured: smtp.configured, sendMail: smtp.send }));

const run = `outbox-${Date.now()}`;
const now = new Date('2030-01-10T08:00:00Z');

describe.skipIf(!process.env.DATABASE_URL)('outbox transactionnelle (PostgreSQL et faux transport)', () => {
  let organizationId = '';
  let otherOrganizationId = '';
  let userId = '';
  let approverId = '';
  let requestId = '';
  let leaveTypeId = '';
  let approvalStepId = '';
  const sender = vi.fn<(input: MailInput) => Promise<void>>();
  const clock = () => now;
  const drain = (extra: Parameters<typeof drainEmailOutbox>[0] = {}) => drainEmailOutbox({
    organizationId, clock, send: sender, configured: () => true, ...extra,
  });
  const input = (sourceKey: string) => ({ organizationId, userId, sourceKey,
    eventType: 'reminder_test', actionUrl: '/notifications' });
  const queue = (sourceKey: string) => db.$transaction((tx) => enqueueEmail(input(sourceKey), tx, now));

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: run, slug: run }, select: { id: true } })).id;
    otherOrganizationId = (await db.organization.create({ data: { name: `${run}-other`, slug: `${run}-other` }, select: { id: true } })).id;
    userId = (await db.user.create({ data: { organizationId, email: `${run}@test.local`, firstName: 'Synthétique', lastName: 'Outbox' }, select: { id: true } })).id;
    approverId = (await db.user.create({ data: { organizationId, email: `${run}-approver@test.local`, firstName: 'Synthétique', lastName: 'Manager' }, select: { id: true } })).id;
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'OUTBOX', label: 'Type privé test', requiresBalance: false }, select: { id: true } })).id;
    requestId = (await db.leaveRequest.create({ data: { organizationId, userId, leaveTypeId,
      status: 'PENDING', startDate: '2030-01-11', endDate: '2030-01-11', chargedQuantity: 1, version: 2 }, select: { id: true } })).id;
    approvalStepId = (await db.approvalStep.create({ data: { leaveRequestId: requestId, approverUserId: approverId, sequence: 1, requestVersion: 2 } })).id;
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    smtp.configured.mockReturnValue(true);
    smtp.send.mockRejectedValue(new Error('Le vrai transport ne doit jamais être appelé par ces tests'));
    sender.mockResolvedValue(undefined);
    await db.emailOutbox.deleteMany({ where: { organizationId: { in: [organizationId, otherOrganizationId] } } });
    await db.notification.deleteMany({ where: { userId: { in: [userId, approverId] } } });
    await db.leaveRequestEvent.deleteMany({ where: { requestId } });
    await db.user.update({ where: { id: userId }, data: { firstName: 'Synthétique', status: 'ACTIVE', deletedAt: null,
      managerId: null, notifyReminders: true, notifyApprovals: true, notifyDecisions: true } });
    await db.user.update({ where: { id: approverId }, data: { notifyReminders: true, managerId: null } });
    await db.approvalStep.update({ where: { id: approvalStepId }, data: { approverUserId: approverId, status: 'PENDING', requestVersion: 2 } });
    await db.leaveRequest.update({ where: { id: requestId }, data: { status: 'PENDING', version: 2, submittedAt: null } });
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.emailOutbox.deleteMany({ where: { organizationId: { in: [organizationId, otherOrganizationId] } } });
    await db.leaveRequest.deleteMany({ where: { organizationId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.organization.deleteMany({ where: { id: { in: [organizationId, otherOrganizationId] } } });
  });

  it('annule métier, notification et email ensemble ; aucun SMTP avant le commit', async () => {
    await expect(db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { firstName: 'Ne doit pas être committé' } });
      await notify({ ...input('rollback'), type: 'reminder_leave_j1', title: 'Rappel' }, tx);
      await emailDecision({ organizationId, userId, requestId, version: 2, sourceKey: 'decision-rollback', eventType: 'request_rejected' }, tx);
      expect(smtp.send).not.toHaveBeenCalled();
      throw new Error('métier refusé');
    })).rejects.toThrow('métier refusé');
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
    expect(await db.notification.count({ where: { userId } })).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: userId }, select: { firstName: true } })).firstName).toBe('Synthétique');
  });

  it('déduplique atomiquement un événement et le livre une fois entre workers concurrents', async () => {
    await Promise.all([queue('once'), queue('once')]);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(1);
    await Promise.all([drain(), drain()]);
    expect(sender).toHaveBeenCalledOnce();
    expect((await db.emailOutbox.findFirstOrThrow({ where: { organizationId } })).status).toBe('SENT');
  });

  it('réessaie après un échec sans conserver la réponse SMTP ni perdre la clé de message', async () => {
    await queue('retry');
    sender.mockRejectedValueOnce(new Error('smtp 550 secret.person@example.org private detail'));
    expect(await drain()).toMatchObject({ retried: 1, sent: 0 });
    let row = await db.emailOutbox.findFirstOrThrow({ where: { organizationId } });
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, lastErrorCode: 'delivery_failed' });
    expect(row.availableAt.getTime()).toBe(now.getTime() + 60_000);
    expect(JSON.stringify(row)).not.toContain('secret.person');
    await drain();
    expect(sender).toHaveBeenCalledTimes(1);
    await drain({ clock: () => new Date(now.getTime() + 60_001) });
    expect(sender).toHaveBeenCalledTimes(2);
    expect(sender.mock.calls[0][0].messageId).toBe(sender.mock.calls[1][0].messageId);
    row = await db.emailOutbox.findFirstOrThrow({ where: { organizationId } });
    expect(row.status).toBe('SENT');
  });

  it('reprend une lease abandonnée, sans voler une lease encore valide', async () => {
    await queue('lease');
    const row = await db.emailOutbox.findFirstOrThrow({ where: { organizationId } });
    await db.emailOutbox.update({ where: { id: row.id }, data: { status: 'PROCESSING', attempts: 1,
      leaseToken: 'old-worker', lockedUntil: new Date(now.getTime() + EMAIL_LEASE_MS) } });
    await drain();
    expect(sender).not.toHaveBeenCalled();
    await drain({ clock: () => new Date(now.getTime() + EMAIL_LEASE_MS + 1) });
    expect(sender).toHaveBeenCalledOnce();
  });

  it('ne réécrit pas le résultat d’un propriétaire de lease plus récent', async () => {
    await queue('fence');
    sender.mockImplementationOnce(async () => {
      await db.emailOutbox.updateMany({ where: { organizationId }, data: { leaseToken: 'replacement-worker' } });
    });
    await drain();
    expect((await db.emailOutbox.findFirstOrThrow({ where: { organizationId } })).leaseToken).toBe('replacement-worker');
  });

  it('sans SMTP, ne rejoue jamais les événements historiques à son activation', async () => {
    smtp.configured.mockReturnValue(false);
    await queue('disabled');
    let row = await db.emailOutbox.findFirstOrThrow({ where: { organizationId } });
    expect(row).toMatchObject({ status: 'SKIPPED', lastErrorCode: 'smtp_not_configured' });
    expect(row).not.toHaveProperty('text');
    expect(row).not.toHaveProperty('to');
    smtp.configured.mockReturnValue(true);
    await queue('disabled');
    await drain();
    expect(sender).not.toHaveBeenCalled();
    row = await db.emailOutbox.findFirstOrThrow({ where: { organizationId } });
    expect(row.status).toBe('SKIPPED');
  });

  it('expire un événement trop ancien et borne les tentatives', async () => {
    await queue('expired');
    expect(await drain({ clock: () => new Date(now.getTime() + EMAIL_TTL_MS + 1) })).toMatchObject({ expired: 1 });
    expect(sender).not.toHaveBeenCalled();
    await queue('exhausted');
    await db.emailOutbox.updateMany({ where: { organizationId, sourceKey: 'exhausted' }, data: { attempts: 6 } });
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('respecte le désabonnement J1 aussi dans notify, et revalide à la livraison', async () => {
    await db.user.update({ where: { id: userId }, data: { notifyReminders: false } });
    expect(await notify({ organizationId, userId, sourceKey: 'j1-off', type: 'reminder_leave_j1', title: 'Absence demain' })).toBe('skipped');
    expect(await db.notification.count({ where: { userId } })).toBe(0);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
    await db.user.update({ where: { id: userId }, data: { notifyReminders: true } });
    await queue('changed-pref');
    await db.user.update({ where: { id: userId }, data: { notifyReminders: false } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('refuse les destinataires désactivés et les tenants discordants', async () => {
    await db.$transaction((tx) => enqueueEmail({ ...input('wrong-tenant'), organizationId: otherOrganizationId }, tx, now));
    expect(await db.emailOutbox.count({ where: { userId } })).toBe(0);
    await queue('disabled-user');
    await db.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('génère les liens signés après commit et supprime une demande devenue obsolète', async () => {
    await db.$transaction((tx) => emailApprovalRequested({ organizationId, userId: approverId, requestId,
      version: 2, sourceKey: 'approval-template' }, tx));
    // Enqueue utilise l'heure réelle ; aligner la fenêtre du test uniquement.
    await db.emailOutbox.updateMany({ where: { organizationId }, data: { availableAt: now, expiresAt: new Date(now.getTime() + EMAIL_TTL_MS) } });
    await drain();
    const email = sender.mock.calls[0][0];
    expect(email.text).not.toContain('Type privé test');
    const token = email.text.match(/token=([^\n]+)/)?.[1];
    expect(token).toBeTruthy();
    expect(readOneClickToken(token!, now.getTime())).toMatchObject({ requestId, approverId, version: 2 });
    await db.$transaction((tx) => emailApprovalRequested({ organizationId, userId: approverId, requestId,
      version: 2, sourceKey: 'approval-stale' }, tx));
    await db.emailOutbox.updateMany({ where: { organizationId, sourceKey: 'approval-stale' }, data: { availableAt: now, expiresAt: new Date(now.getTime() + EMAIL_TTL_MS) } });
    await db.leaveRequest.update({ where: { id: requestId }, data: { version: 3, status: 'CANCELLED' } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).toHaveBeenCalledOnce();
  });

  it('ne relance plus l’ancien pré-validateur après réaffectation de l’étape', async () => {
    await db.$transaction((tx) => enqueueEmail({ ...input(`reminder:approval:${approvalStepId}:J2`),
      userId: approverId, eventType: 'reminder_approval_j2', requestId }, tx, now));
    await db.approvalStep.update({ where: { id: approvalStepId }, data: { approverUserId: userId } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('ne livre jamais l’escalade au demandeur, même ancien manager du pré-validateur', async () => {
    await db.user.update({ where: { id: approverId }, data: { managerId: userId } });
    await db.$transaction((tx) => enqueueEmail({ ...input(`reminder:escalation:${approvalStepId}:J5`),
      eventType: 'reminder_escalation_j5', requestId }, tx, now));
    await db.user.update({ where: { id: approverId }, data: { managerId: null } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('ignore une étape restée en attente pour une ancienne version, en notification et en livraison', async () => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { submittedAt: new Date('2030-01-01T08:00:00Z'), version: 3 } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 0, errors: 0 });
    expect(await db.notification.count({ where: { userId: approverId } })).toBe(0);
    await db.$transaction((tx) => enqueueEmail({ ...input(`reminder:approval:${approvalStepId}:J5`),
      userId: approverId, eventType: 'reminder_approval_j5', requestId }, tx, now));
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('livre J1 au manager courant puis ignore un lien hiérarchique supprimé', async () => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { status: 'APPROVED' } });
    await db.user.update({ where: { id: userId }, data: { managerId: approverId } });
    await db.$transaction((tx) => enqueueEmail({ ...input('j1-current'), userId: approverId,
      eventType: 'reminder_leave_j1', requestId }, tx, now));
    expect(await drain()).toMatchObject({ sent: 1 });
    await db.$transaction((tx) => enqueueEmail({ ...input('j1-old-manager'), userId: approverId,
      eventType: 'reminder_leave_j1', requestId }, tx, now));
    await db.user.update({ where: { id: userId }, data: { managerId: null } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).toHaveBeenCalledOnce();
  });

  it('ne livre pas un rappel J1 le jour où l’absence a déjà commencé', async () => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { status: 'APPROVED' } });
    await db.$transaction((tx) => enqueueEmail({ ...input('stale-j1'), eventType: 'reminder_leave_j1', requestId }, tx, now));
    const result = await drain({ clock: () => new Date('2030-01-11T00:00:00Z') });
    expect(result.skipped).toBe(1);
    expect(sender).not.toHaveBeenCalled();
  });

  it('rattrape J2 à J3 puis J5 à J6, sans rafale ni doublon au passage suivant', async () => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { submittedAt: new Date('2030-01-07T08:00:00Z') } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
    expect((await db.notification.findFirstOrThrow({ where: { userId: approverId } })).type).toBe('reminder_approval_j2');
    const day6 = new Date('2030-01-13T08:00:00Z');
    expect(await runRemindersForOrganization(organizationId, day6)).toMatchObject({ sent: 1, errors: 0 });
    expect(await runRemindersForOrganization(organizationId, day6)).toMatchObject({ sent: 0, skipped: 1, errors: 0 });
    expect(await db.notification.count({ where: { userId: approverId } })).toBe(2);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(2);
  });

  it.each([
    ['CANCELLATION_PENDING', 'cancellation_requested', 'cancellation'],
    ['SHORTEN_PENDING', 'shorten_requested', 'shortening'],
  ] as const)('rappelle %s depuis sa propre soumission, une seule fois, puis invalide son email après décision', async (status, type, key) => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { status, submittedAt: new Date('2029-12-01T08:00:00Z') } });
    const event = await db.leaveRequestEvent.create({ data: { requestId, type, createdAt: new Date('2030-01-09T08:00:00Z') } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 0, errors: 0 });
    await db.leaveRequestEvent.update({ where: { id: event.id }, data: { createdAt: new Date('2030-01-07T08:00:00Z') } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 0, skipped: 1, errors: 0 });
    expect(await db.notification.findFirstOrThrow({ where: { userId: approverId } })).toMatchObject({ type: `reminder_${key}_j2` });
    await db.emailOutbox.updateMany({ where: { organizationId }, data: { availableAt: now, expiresAt: new Date(now.getTime() + EMAIL_TTL_MS) } });
    expect(await drain()).toMatchObject({ sent: 1 });
    sender.mockClear();
    await db.$transaction((tx) => enqueueEmail({ ...input(`reminder:approval:${approvalStepId}:J5`), userId: approverId,
      eventType: `reminder_${key}_j5`, requestId }, tx, now));
    await db.leaveRequest.update({ where: { id: requestId }, data: { status: 'APPROVED', version: 3 } });
    expect(await drain()).toMatchObject({ skipped: 1 });
    expect(sender).not.toHaveBeenCalled();
  });

  it('livre l’escalade à un administrateur habilité sans lien hiérarchique, puis revalide son droit', async () => {
    const admin = await db.user.create({ data: { organizationId, email: `${run}-escalation@test.local`,
      firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true } });
    try {
      const queueEscalation = (level: string) => db.$transaction((tx) => enqueueEmail({
        ...input(`reminder:escalation:${approvalStepId}:J5:${level}`), userId: admin.id,
        eventType: 'reminder_escalation_j5', requestId }, tx, now));
      await queueEscalation('allowed');
      expect(await drain()).toMatchObject({ sent: 1 });
      await queueEscalation('revoked');
      await db.user.update({ where: { id: admin.id }, data: { isSuperAdmin: false } });
      expect(await drain()).toMatchObject({ skipped: 1 });
      expect(sender).toHaveBeenCalledOnce();
    } finally {
      await db.emailOutbox.deleteMany({ where: { userId: admin.id } });
      await db.user.delete({ where: { id: admin.id } });
    }
  });

  it('respecte DENY puis ALLOW pour les escalades internes', async () => {
    const actor = await db.user.create({ data: { organizationId, email: `${run}-overrides@test.local`, firstName: 'Droits', lastName: 'Synthétiques' } });
    const role = await db.aclRole.create({ data: { organizationId, name: 'Escalade synthétique', permissions: ['request.approve.any'] } });
    await db.userAclRole.create({ data: { userId: actor.id, roleId: role.id } });
    const override = await db.userPermissionOverride.create({ data: { userId: actor.id, permission: 'request.approve.any', effect: 'DENY' } });
    try {
      await db.leaveRequest.update({ where: { id: requestId }, data: { submittedAt: new Date('2030-01-01T08:00:00Z') } });
      expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
      expect(await db.notification.count({ where: { userId: actor.id } })).toBe(0);
      await db.userAclRole.deleteMany({ where: { userId: actor.id } });
      await db.userPermissionOverride.update({ where: { id: override.id }, data: { effect: 'ALLOW' } });
      expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
      expect(await db.notification.findFirstOrThrow({ where: { userId: actor.id } })).toMatchObject({ type: 'reminder_escalation_j5' });
    } finally {
      await db.emailOutbox.deleteMany({ where: { userId: actor.id } });
      await db.notification.deleteMany({ where: { userId: actor.id } });
      await db.user.delete({ where: { id: actor.id } });
      await db.aclRole.delete({ where: { id: role.id } });
    }
  });

  it('ne relance pas le deuxième pré-validateur avant le premier', async () => {
    const second = await db.approvalStep.create({ data: { leaveRequestId: requestId, approverUserId: userId, sequence: 2, requestVersion: 2 } });
    try {
      await db.leaveRequest.update({ where: { id: requestId }, data: { submittedAt: new Date('2030-01-04T08:00:00Z') } });
      expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
      expect(await db.notification.count({ where: { userId } })).toBe(0);
      expect(await db.notification.count({ where: { userId: approverId } })).toBe(1);
    } finally {
      await db.approvalStep.delete({ where: { id: second.id } });
    }
  });

  it('à la reprise J6, envoie seulement J5 et respecte le refus des rappels J1', async () => {
    await db.leaveRequest.update({ where: { id: requestId }, data: { submittedAt: new Date('2030-01-04T08:00:00Z') } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 1, errors: 0 });
    expect((await db.notification.findFirstOrThrow({ where: { userId: approverId } })).type).toBe('reminder_approval_j5');
    await db.notification.deleteMany({ where: { userId: approverId } });
    await db.emailOutbox.deleteMany({ where: { organizationId } });
    await db.leaveRequest.update({ where: { id: requestId }, data: { status: 'APPROVED' } });
    await db.user.update({ where: { id: userId }, data: { managerId: approverId } });
    await db.user.update({ where: { id: approverId }, data: { notifyReminders: false } });
    expect(await runRemindersForOrganization(organizationId, now)).toMatchObject({ sent: 0, skipped: 1, errors: 0 });
    expect(await db.notification.count({ where: { userId: approverId } })).toBe(0);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
  });

  it('revalide l’événement collectif et le rattachement à l’équipe avant livraison', async () => {
    const team = await db.team.create({ data: { organizationId, name: `${run}-event-team` }, select: { id: true } });
    const type = await db.teamEventType.create({ data: { organizationId, label: `${run}-event-type` }, select: { id: true } });
    const reminder = await db.teamEventReminderOption.create({ data: { organizationId, daysBefore: 1, label: 'Veille' }, select: { id: true } });
    const event = await db.teamEvent.create({ data: { organizationId, teamId: team.id, createdById: userId,
      eventTypeId: type.id, reminderOptionId: reminder.id, title: 'Événement synthétique',
      startDate: '2030-01-11', endDate: '2030-01-11' }, select: { id: true } });
    const queueEvent = () => db.$transaction((tx) => enqueueEmail({
      ...input(`reminder:team-event:${event.id}:2030-01-11`), eventType: 'reminder_team_event',
    }, tx, now));
    try {
      await db.user.update({ where: { id: userId }, data: { primaryTeamId: team.id } });
      await queueEvent();
      expect(await drain()).toMatchObject({ sent: 1 });
      await db.emailOutbox.deleteMany({ where: { organizationId } });
      await queueEvent();
      await db.user.update({ where: { id: userId }, data: { primaryTeamId: null } });
      expect(await drain()).toMatchObject({ skipped: 1 });
      await db.emailOutbox.deleteMany({ where: { organizationId } });
      await db.user.update({ where: { id: userId }, data: { primaryTeamId: team.id } });
      await queueEvent();
      await db.teamEvent.delete({ where: { id: event.id } });
      expect(await drain()).toMatchObject({ skipped: 1 });
      expect(sender).toHaveBeenCalledOnce();
    } finally {
      await db.user.update({ where: { id: userId }, data: { primaryTeamId: null } });
      await db.teamEvent.deleteMany({ where: { id: event.id } });
      await db.teamEventReminderOption.delete({ where: { id: reminder.id } });
      await db.teamEventType.delete({ where: { id: type.id } });
      await db.team.delete({ where: { id: team.id } });
    }
  });

  it('borne la conservation technique et expose un diagnostic sans données RH', async () => {
    smtp.configured.mockReturnValue(false);
    await queue('history');
    const status = await getEmailOutboxStatus(organizationId);
    expect(status).toMatchObject({ smtpConfigured: false, counts: [{ status: 'SKIPPED', count: 1 }] });
    expect(JSON.stringify(status)).not.toMatch(/@test\.local|userId|requestId|sourceKey/);
    await drain({ clock: () => new Date(now.getTime() + EMAIL_RETENTION_MS + 1) });
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
  });
});
