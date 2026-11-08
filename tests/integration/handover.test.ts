import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';
import type { LeaveRequest, User } from '@/generated/prisma/client';
import {
  getRequestHandover, listMyHandovers, listPendingHandoverActions, listMyHandoverInbox,
  requestHandover, respondHandover, updateRequestHandover,
} from '@/server/services/handover';
import { canViewRequest, cancelOwnRequest, decideRequest, updateRequest } from '@/server/services/leave-requests';
import { addDays, todayISO } from '@/lib/dates';
import { drainEmailOutbox } from '@/server/services/email-outbox';
import { readOneClickToken } from '@/server/services/notify-emails';
import type { MailInput } from '@/server/services/email';

const RUN = `handover-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('relais confirmés : transactions PostgreSQL et confidentialité', () => {
  let organizationId: string;
  let foreignOrganizationId: string;
  let owner: User;
  let backup: User;
  let alternate: User;
  let manager: User;
  let foreign: User;
  let leaveTypeId: string;
  const startDate = addDays(todayISO(), 30);
  const endDate = addDays(startDate, 4);

  beforeAll(async () => {
    const orgs = await Promise.all([
      db.organization.create({ data: { name: RUN, slug: RUN } }),
      db.organization.create({ data: { name: `${RUN}-foreign`, slug: `${RUN}-foreign` } }),
    ]);
    [organizationId, foreignOrganizationId] = orgs.map((org) => org.id);
    await db.holidayCalendar.create({ data: { organizationId, name: 'Calendrier synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const [ownerRole, managerRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Demandeur', permissions: ['request.create.self', 'request.edit.self', 'request.cancel.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Manager', permissions: ['request.approve.any', 'request.view.all'] } }),
    ]);
    [owner, backup, alternate, manager, foreign] = await Promise.all([
      db.user.create({ data: { organizationId, email: `${RUN}-owner@test.local`, firstName: 'Camille', lastName: 'Absente' } }),
      db.user.create({ data: { organizationId, email: `${RUN}-backup@test.local`, firstName: 'Lou', lastName: 'Relais' } }),
      db.user.create({ data: { organizationId, email: `${RUN}-alternate@test.local`, firstName: 'Alex', lastName: 'Autre' } }),
      db.user.create({ data: { organizationId, email: `${RUN}-manager@test.local`, firstName: 'Dominique', lastName: 'Responsable' } }),
      db.user.create({ data: { organizationId: foreignOrganizationId, email: `${RUN}-foreign@test.local`, firstName: 'Hors', lastName: 'Organisation', isSuperAdmin: true } }),
    ]);
    await db.userAclRole.createMany({ data: [{ userId: owner.id, roleId: ownerRole.id }, { userId: manager.id, roleId: managerRole.id }] });
    const type = await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'Type confidentiel synthétique', privacyLevel: 'SENSITIVE', requiresBalance: false } });
    leaveTypeId = type.id;
  });

  afterAll(async () => {
    const ids = [organizationId, foreignOrganizationId].filter(Boolean);
    if (!ids.length) return;
    await db.emailOutbox.deleteMany({ where: { organizationId: { in: ids } } });
    await db.notification.deleteMany({ where: { user: { organizationId: { in: ids } } } });
    await db.auditEvent.deleteMany({ where: { organizationId: { in: ids } } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: { organizationId: { in: ids } } } });
    await db.leaveRequest.deleteMany({ where: { organizationId: { in: ids } } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId: { in: ids } } } });
    await db.user.deleteMany({ where: { organizationId: { in: ids } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: ids } } });
    await db.aclRole.deleteMany({ where: { organizationId: { in: ids } } });
    await db.holidayCalendar.deleteMany({ where: { organizationId: { in: ids } } });
    await db.organization.deleteMany({ where: { id: { in: ids } } });
  });

  async function fixture(change: Partial<Pick<LeaveRequest, 'startDate' | 'endDate' | 'status' | 'backupUserId'>> = {}) {
    const request = await db.leaveRequest.create({ data: {
      organizationId, userId: owner.id, leaveTypeId, startDate, endDate,
      startPart: 'AFTERNOON', endPart: 'MORNING', chargedQuantity: 2,
      backupUserId: backup.id, handoverNote: 'Suivre le dossier partagé.',
      privateReason: 'MOTIF_CONFIDENTIEL', publicComment: 'COMMENTAIRE_NON_PARTAGE', status: 'PENDING', ...change,
    } });
    await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId: manager.id, sequence: 1, requestVersion: request.version } });
    return request;
  }

  async function confirmed(request: LeaveRequest) {
    const solicitation = await requestHandover(owner, request.id, request.version);
    await respondHandover(backup, solicitation.id, solicitation.version, 'ACCEPTED');
    return db.leaveHandover.findUniqueOrThrow({ where: { id: solicitation.id } });
  }

  it('la lecture d’une demande existante ne crée ni accord, ni sollicitation, ni notification', async () => {
    const request = await fixture();
    const count = await db.notification.count({ where: { userId: backup.id } });
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'NOT_REQUESTED', canSolicit: true });
    expect(await db.leaveHandover.findUnique({ where: { requestId: request.id } })).toBeNull();
    expect(await db.notification.count({ where: { userId: backup.id } })).toBe(count);
    expect(await canViewRequest(backup, request)).toBe(false);
    await expect(getRequestHandover(backup, request.id)).rejects.toMatchObject({ status: 404 });
  });

  it('partage uniquement collègue, dates et note après une sollicitation volontaire', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, request.version);
    const item = (await listMyHandovers(backup)).find((row) => row.id === solicitation.id)!;
    expect(item).toMatchObject({ colleagueName: 'Camille Absente', startDate, endDate,
      startPart: 'AFTERNOON', endPart: 'MORNING', handoverNote: 'Suivre le dossier partagé.', status: 'REQUESTED', canRespond: true });
    const serialized = JSON.stringify(item);
    for (const secret of ['MOTIF_CONFIDENTIEL', 'COMMENTAIRE_NON_PARTAGE', owner.email, 'Type confidentiel', 'chargedQuantity', 'approvalSteps']) expect(serialized).not.toContain(secret);
    expect((await listMyHandovers(alternate)).some((row) => row.id === solicitation.id)).toBe(false);
    const notification = await db.notification.findFirstOrThrow({ where: { userId: backup.id, sourceKey: `handover:${solicitation.id}:1:requested` } });
    expect(notification.actionUrl).toBe(`/relais#${solicitation.id}`);
    await expect(requestHandover(owner, request.id, request.version)).rejects.toMatchObject({ code: 'handover_already_requested' });
    expect(await db.notification.count({ where: { userId: backup.id, sourceKey: notification.sourceKey } })).toBe(1);
  });

  it('retrouve un ancien relais ouvert derrière 101 historiques et compte avant de limiter', async () => {
    const recipient = await db.user.create({ data: {
      organizationId, email: `${RUN}-busy@test.local`, firstName: 'Relais', lastName: 'Sollicité',
    } });
    const requests = Array.from({ length: 102 }, (_, index) => ({
      id: `${RUN}-history-${index}`, organizationId, userId: owner.id, leaveTypeId,
      startDate, endDate, startPart: 'FULL' as const, endPart: 'FULL' as const,
      chargedQuantity: 1, backupUserId: recipient.id, status: 'APPROVED' as const,
      handoverNote: null, privateReason: 'NE_PAS_EXPOSER_ACTIONS',
    }));
    await db.leaveRequest.createMany({ data: requests });
    await db.leaveHandover.createMany({ data: requests.map((request, index) => ({
      id: `${RUN}-solicitation-${index}`, organizationId, requestId: request.id,
      backupUserId: recipient.id, startDate, endDate, startPart: 'FULL', endPart: 'FULL',
      status: index === 0 ? 'REQUESTED' : 'ACCEPTED', handoverNote: null,
      requestedAt: new Date(index === 0 ? '2020-01-01T00:00:00Z' : '2026-01-01T00:00:00Z'),
    })) });
    const auditBefore = await db.auditEvent.count({ where: { organizationId } });
    const actions = await listPendingHandoverActions(recipient);
    expect(actions).toMatchObject({ total: 1, items: [{ id: `${RUN}-solicitation-0`, colleagueName: 'Camille Absente' }] });
    expect(JSON.stringify(actions)).not.toMatch(/NE_PAS_EXPOSER|privateReason|handoverNote|leaveType|email|requestId/);
    expect((await listMyHandovers(recipient)).find((item) => item.id === actions.items[0].id)?.canRespond).toBe(true);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(auditBefore);
    await db.leaveHandover.updateMany({ where: { backupUserId: recipient.id }, data: { status: 'REQUESTED' } });
    const limited = await listPendingHandoverActions(recipient, 3);
    expect(limited.total).toBe(102);
    expect(limited.items).toHaveLength(3);
    const inbox = await listMyHandoverInbox(recipient);
    expect(inbox.pendingTotal).toBe(102);
    for (const item of limited.items) expect(inbox.items.some((row) => row.id === item.id && row.canRespond)).toBe(true);
    expect(await listPendingHandoverActions({ ...recipient, organizationId: foreignOrganizationId, isSuperAdmin: true })).toEqual({ total: 0, items: [] });
  });

  it('exclut du bandeau les portées périmées même sans invalidation stockée', async () => {
    for (const changes of [
      { handoverNote: 'Note changée sans accord' },
      { startDate: addDays(startDate, 1), endDate: addDays(startDate, 1) },
      { endPart: 'AFTERNOON' as const },
      { backupUserId: alternate.id },
      { status: 'CHANGES_REQUESTED' as const },
      { status: 'CANCELLED' as const },
      { status: 'REJECTED' as const },
      { startDate: addDays(todayISO(), -2), endDate: addDays(todayISO(), -1) },
    ]) {
      const request = await fixture();
      const solicitation = await requestHandover(owner, request.id, request.version);
      await db.leaveRequest.update({ where: { id: request.id }, data: changes });
      const actions = await listPendingHandoverActions(backup, 100);
      expect(actions.items.some((item) => item.id === solicitation.id)).toBe(false);
    }
  });

  it('garde une sollicitation qui finit aujourd’hui dans le fuseau du destinataire', async () => {
    const recipient = { ...backup, timezone: 'Pacific/Kiritimati' };
    const recipientToday = todayISO(recipient.timezone);
    const request = await fixture({ startDate: recipientToday, endDate: recipientToday });
    const solicitation = await requestHandover(owner, request.id, request.version);
    expect((await listPendingHandoverActions(recipient, 100)).items.some((item) => item.id === solicitation.id)).toBe(true);
    const yesterday = addDays(recipientToday, -1);
    await db.leaveRequest.update({ where: { id: request.id }, data: { startDate: yesterday, endDate: yesterday } });
    await db.leaveHandover.update({ where: { id: solicitation.id }, data: { startDate: yesterday, endDate: yesterday } });
    expect((await listPendingHandoverActions(recipient, 100)).items.some((item) => item.id === solicitation.id)).toBe(false);
  });

  it('borne sollicitation, édition, lecture et réponse à l’organisation et au destinataire', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, request.version);
    await expect(requestHandover(foreign, request.id, 1)).rejects.toMatchObject({ status: 404 });
    await expect(updateRequestHandover(foreign, request.id, 1, { backupUserId: foreign.id, handoverNote: null })).rejects.toMatchObject({ status: 404 });
    await expect(getRequestHandover(foreign, request.id)).rejects.toMatchObject({ status: 404 });
    await expect(respondHandover(foreign, solicitation.id, 1, 'ACCEPTED')).rejects.toMatchObject({ status: 404 });
    await expect(respondHandover(alternate, solicitation.id, 1, 'ACCEPTED')).rejects.toMatchObject({ status: 404 });
    await expect(updateRequestHandover(owner, request.id, 1, { backupUserId: foreign.id, handoverNote: null })).rejects.toMatchObject({ code: 'unavailable_backup' });
    await expect(updateRequestHandover(owner, request.id, 1, { backupUserId: owner.id, handoverNote: null })).rejects.toMatchObject({ code: 'invalid_backup' });
  });

  it('enregistre la réponse, son audit et sa notification sans modifier demande ni grand livre', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, 1);
    const ledgerBefore = await db.leaveBalanceTransaction.count({ where: { requestId: request.id } });
    await respondHandover(backup, solicitation.id, 1, 'ACCEPTED');
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } })).toEqual(request);
    expect(await db.leaveBalanceTransaction.count({ where: { requestId: request.id } })).toBe(ledgerBefore);
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: solicitation.id } })).toMatchObject({ status: 'ACCEPTED', version: 2, respondedAt: expect.any(Date) });
    expect(await db.leaveRequestEvent.count({ where: { requestId: request.id, type: 'handover_accepted' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { organizationId, subjectId: request.id, action: 'handover.accepted' } })).toBe(1);
    expect(await db.notification.count({ where: { userId: owner.id, sourceKey: `handover:${solicitation.id}:2:accepted` } })).toBe(1);
    await expect(respondHandover(backup, solicitation.id, 1, 'DECLINED')).rejects.toMatchObject({ status: 409 });
  });

  it('deux réponses concurrentes produisent exactement une réponse, un événement et une notification', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, 1);
    const results = await Promise.allSettled([
      respondHandover(backup, solicitation.id, 1, 'ACCEPTED'),
      respondHandover(backup, solicitation.id, 1, 'DECLINED'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.leaveRequestEvent.count({ where: { requestId: request.id, type: { in: ['handover_accepted', 'handover_declined'] } } })).toBe(1);
    expect(await db.notification.count({ where: { userId: owner.id, sourceKey: { startsWith: `handover:${solicitation.id}:2:` } } })).toBe(1);
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } })).toEqual(request);
  });

  it('deux sollicitations simultanées n’envoient qu’une seule notification', async () => {
    const request = await fixture();
    const results = await Promise.allSettled([
      requestHandover(owner, request.id, 1), requestHandover(owner, request.id, 1),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const handover = await db.leaveHandover.findUniqueOrThrow({ where: { requestId: request.id } });
    expect(await db.leaveRequestEvent.count({ where: { requestId: request.id, type: 'handover_requested' } })).toBe(1);
    expect(await db.notification.count({ where: { userId: backup.id, sourceKey: `handover:${handover.id}:1:requested` } })).toBe(1);
  });

  it('une réponse concurrente à une modification ne peut laisser un accord sur une ancienne note', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, 1);
    await Promise.allSettled([
      respondHandover(backup, solicitation.id, 1, 'ACCEPTED'),
      updateRequestHandover(owner, request.id, 1, { backupUserId: backup.id, handoverNote: 'Nouvelle portée concurrente.' }),
    ]);
    const current = await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } });
    // Le verrou de la demande sérialise les deux opérations ; la modification
    // finit toujours par invalider l’ancien accord, quel que soit leur ordre.
    expect(current.handoverNote).toBe('Nouvelle portée concurrente.');
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: solicitation.id } })).toMatchObject({ status: 'INVALIDATED' });
  });

  it('modifier la note retire l’accord sans solliciter à nouveau automatiquement', async () => {
    const request = await fixture();
    const handover = await confirmed(request);
    await updateRequestHandover(owner, request.id, 1, { backupUserId: backup.id, handoverNote: 'Nouvelle consigne partagée.' });
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: handover.id } })).toMatchObject({ status: 'INVALIDATED', version: 3, handoverNote: request.handoverNote });
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'INVALIDATED', canSolicit: true, requestVersion: 2 });
    expect(await db.leaveRequestEvent.count({ where: { requestId: request.id, type: 'handover_requested' } })).toBe(1);
    expect((await listMyHandovers(backup)).find((row) => row.id === handover.id)).toMatchObject({ status: 'INVALIDATED', handoverNote: null, canRespond: false });
    await expect(respondHandover(backup, handover.id, 2, 'ACCEPTED')).rejects.toMatchObject({ status: 409 });
  });

  it('un changement de relais retire l’accès à la future passation et exige une nouvelle sollicitation', async () => {
    const request = await fixture();
    const handover = await confirmed(request);
    await updateRequestHandover(owner, request.id, 1, { backupUserId: alternate.id, handoverNote: 'Note destinée uniquement au nouveau relais.' });
    expect((await listMyHandovers(alternate)).some((row) => row.id === handover.id)).toBe(false);
    expect(JSON.stringify((await listMyHandovers(backup)).find((row) => row.id === handover.id))).not.toContain('Note destinée');
    const renewed = await requestHandover(owner, request.id, 2);
    expect((await listMyHandovers(backup)).some((row) => row.id === handover.id)).toBe(false);
    await expect(respondHandover(backup, handover.id, renewed.version, 'ACCEPTED')).rejects.toMatchObject({ status: 404 });
    await respondHandover(alternate, renewed.id, renewed.version, 'ACCEPTED');
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'ACCEPTED', backupUserId: alternate.id });
  });

  it('une prévalidation normale conserve la confirmation et sa version propre', async () => {
    const request = await fixture();
    const handover = await confirmed(request);
    const approved = await decideRequest(manager, request.id, 1, 'approve');
    expect(approved.status).toBe('APPROVED');
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: handover.id } })).toEqual(handover);
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'ACCEPTED' });
  });

  it('préparer la note conserve un circuit de prévalidation actionnable sur la nouvelle version', async () => {
    const request = await fixture();
    await updateRequestHandover(owner, request.id, 1, { backupUserId: backup.id, handoverNote: 'Consigne préparée.' });
    expect(await db.approvalStep.findFirstOrThrow({ where: { leaveRequestId: request.id } })).toMatchObject({ status: 'PENDING', requestVersion: 2 });
    const solicitation = await requestHandover(owner, request.id, 2);
    await respondHandover(backup, solicitation.id, solicitation.version, 'ACCEPTED');
    const approved = await decideRequest(manager, request.id, 2, 'approve');
    expect(approved.status).toBe('APPROVED');
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'ACCEPTED' });
  });

  it('préparer la note avant le drain conserve le même email en attente avec un lien de prévalidation valide', async () => {
    const request = await fixture();
    const now = new Date();
    const data = { organizationId, userId: manager.id, requestId: request.id, requestVersion: 1,
      eventType: 'approval_requested', actionUrl: `/validations/${request.id}`,
      availableAt: now, expiresAt: new Date(now.getTime() + 3_600_000) };
    const pending = await db.emailOutbox.create({ data: { ...data, sourceKey: `${request.id}:pending`, status: 'PENDING' } });
    const sent = await db.emailOutbox.create({ data: { ...data, sourceKey: `${request.id}:sent`, status: 'SENT', completedAt: now } });
    const processing = await db.emailOutbox.create({ data: { ...data, sourceKey: `${request.id}:leased`, status: 'PROCESSING', leaseToken: 'worker-already-owns-it', lockedUntil: new Date(now.getTime() + 3_600_000) } });
    const anotherEvent = await db.emailOutbox.create({ data: { ...data, userId: owner.id, eventType: 'request_approved', sourceKey: `${request.id}:decision`, status: 'PENDING', availableAt: new Date(now.getTime() + 3_600_000) } });
    await updateRequestHandover(owner, request.id, 1, { backupUserId: backup.id, handoverNote: 'Passation affinée avant livraison du message.' });
    expect(await db.emailOutbox.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      requestVersion: 2, sourceKey: pending.sourceKey, attempts: 0, status: 'PENDING',
    });
    for (const unchanged of [sent, processing, anotherEvent]) {
      expect(await db.emailOutbox.findUniqueOrThrow({ where: { id: unchanged.id } })).toEqual(unchanged);
    }
    const delivered: MailInput[] = [];
    expect(await drainEmailOutbox({ organizationId, configured: () => true, send: async (mail) => { delivered.push(mail); } })).toMatchObject({ sent: 1, skipped: 0 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].messageId).toBe(`<tempo-${pending.id}@tempo.local>`);
    const token = delivered[0].text.match(/token=([^\n]+)/)?.[1];
    expect(token).toBeTruthy();
    expect(readOneClickToken(token!)).toMatchObject({ requestId: request.id, approverId: manager.id, version: 2, action: 'approve' });
    expect(await db.auditEvent.findFirstOrThrow({ where: { organizationId, subjectId: request.id, action: 'handover.approval_email_version_updated' } })).toMatchObject({ data: { count: 1, fromVersion: 1, toVersion: 2 } });
    expect(await db.emailOutbox.count({ where: { requestId: request.id } })).toBe(4);
  });

  it('modifier les dates avec le service de demande retire définitivement l’accord, même après retour aux dates initiales', async () => {
    const request = await fixture();
    const handover = await confirmed(request);
    await db.leaveRequest.update({ where: { id: request.id }, data: { status: 'CHANGES_REQUESTED' } });
    const input = { leaveTypeId, startDate: addDays(startDate, 1), endDate: addDays(endDate, 1), startPart: request.startPart, endPart: request.endPart,
      backupUserId: backup.id, handoverNote: request.handoverNote };
    await updateRequest(owner, request.id, input);
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: handover.id } })).toMatchObject({ status: 'INVALIDATED' });
    await updateRequest(owner, request.id, { ...input, startDate, endDate });
    expect(await getRequestHandover(owner, request.id)).toMatchObject({ status: 'INVALIDATED' });
  });

  it('annuler la demande rend une sollicitation en attente non actionnable', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, 1);
    await cancelOwnRequest(owner, request.id);
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: solicitation.id } })).toMatchObject({ status: 'INVALIDATED' });
    await expect(respondHandover(backup, solicitation.id, 1, 'ACCEPTED')).rejects.toMatchObject({ status: 409 });
  });

  it('refuse les versions obsolètes, notes trop longues et personnes inactives', async () => {
    const request = await fixture();
    await expect(requestHandover(owner, request.id, 2)).rejects.toMatchObject({ status: 409 });
    await expect(updateRequestHandover(owner, request.id, 1, { backupUserId: backup.id, handoverNote: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 'invalid_handover_note' });
    await db.user.update({ where: { id: alternate.id }, data: { status: 'DISABLED' } });
    try {
      await expect(updateRequestHandover(owner, request.id, 1, { backupUserId: alternate.id, handoverNote: null })).rejects.toMatchObject({ code: 'unavailable_backup' });
    } finally {
      await db.user.update({ where: { id: alternate.id }, data: { status: 'ACTIVE' } });
    }
  });

  it('revalide l’activité du répondant au moment de sa réponse', async () => {
    const request = await fixture();
    const solicitation = await requestHandover(owner, request.id, 1);
    await db.user.update({ where: { id: backup.id }, data: { status: 'DISABLED' } });
    try {
      await expect(respondHandover(backup, solicitation.id, 1, 'ACCEPTED')).rejects.toMatchObject({ status: 403 });
      expect(await db.leaveHandover.findUniqueOrThrow({ where: { id: solicitation.id } })).toMatchObject({ status: 'REQUESTED' });
    } finally {
      await db.user.update({ where: { id: backup.id }, data: { status: 'ACTIVE' } });
    }
  });

  it('n’envoie pas de sollicitation pour une période terminée', async () => {
    const request = await fixture({ startDate: addDays(todayISO(), -10), endDate: addDays(todayISO(), -5) });
    await expect(requestHandover(owner, request.id, 1)).rejects.toMatchObject({ code: 'handover_unavailable' });
    expect(await db.leaveHandover.findUnique({ where: { requestId: request.id } })).toBeNull();
  });
});
