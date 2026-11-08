// Spec 03, règle 1 : une absence commencée (startDate <= aujourd'hui) ne
// s'annule plus. La demande d'annulation est refusée ; une annulation déjà en
// attente ne peut plus être acceptée, seulement refusée.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { decideCancellation, requestCancellation } from '@/server/services/leave-requests';

const RUN = `cancellation-guard-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('garde temporelle de l’annulation (spec 03)', () => {
  let organizationId = '';
  let owner: User;
  let manager: User;
  let leaveTypeId = '';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    const [ownerRole, managerRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self', 'request.cancel.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Responsable', permissions: ['request.approve.any', 'request.view.all'] } }),
    ]);
    manager = await db.user.create({ data: { organizationId, email: `${RUN}-manager@test.local`, firstName: 'Dominique', lastName: 'Responsable' } });
    owner = await db.user.create({ data: { organizationId, email: `${RUN}-owner@test.local`, firstName: 'Camille', lastName: 'Absente', managerId: manager.id } });
    await db.userAclRole.createMany({ data: [{ userId: owner.id, roleId: ownerRole.id }, { userId: manager.id, roleId: managerRole.id }] });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'Type synthétique', requiresBalance: false } })).id;
  });

  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  async function approved(startDate: string, status: 'APPROVED' | 'CANCELLATION_PENDING' = 'APPROVED') {
    const request = await db.leaveRequest.create({ data: {
      organizationId, userId: owner.id, leaveTypeId, startDate, endDate: addDays(startDate, 2),
      startPart: 'FULL', endPart: 'FULL', chargedQuantity: 3, status,
    } });
    if (status === 'CANCELLATION_PENDING') {
      await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId: manager.id, sequence: 1, requestVersion: request.version } });
    }
    return request;
  }

  it.each([['commencée aujourd’hui', 0], ['commencée avant-hier', -2]])('refuse la demande d’annulation d’une absence %s', async (_label, offset) => {
    const request = await approved(addDays(todayISO(owner.timezone), offset));
    await expect(requestCancellation(owner, request.id)).rejects.toMatchObject({ code: 'leave_started', status: 409 });
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('APPROVED');
  });

  it('accepte la demande d’annulation d’une absence qui commence demain', async () => {
    const request = await approved(addDays(todayISO(owner.timezone), 1));
    expect((await requestCancellation(owner, request.id)).status).toBe('CANCELLATION_PENDING');
  });

  it('une annulation en attente sur une absence commencée ne peut plus être acceptée, seulement refusée', async () => {
    const request = await approved(todayISO(owner.timezone), 'CANCELLATION_PENDING');
    await expect(decideCancellation(manager, request.id, request.version, true)).rejects.toMatchObject({ code: 'leave_started', status: 409 });
    expect((await decideCancellation(manager, request.id, request.version, false, 'Absence déjà commencée')).status).toBe('APPROVED');
  });
});
