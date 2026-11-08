// Points mineurs du rapport B §14 : refus lisibles au lieu d'erreurs 500,
// mode confiance tracé comme une soumission, ancienneté des rappels par étape.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { createRequest, submitRequest } from '@/server/services/leave-requests';
import { runRemindersForOrganization } from '@/server/services/reminders';
import { saturdayMarkers, weekdayOnOrAfter, yearsAroundToday } from '../helpers/holiday-years';

const RUN = `leave-minor-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('points mineurs des demandes', () => {
  let organizationId = '';
  let employee: User; let trusted: User; let manager: User; let second: User;
  let leaveTypeId = ''; let policyId = '';
  const day = (offset: number) => weekdayOnOrAfter(addDays(todayISO(), offset));
  const input = (offset: number) => ({ leaveTypeId, startDate: day(offset), endDate: day(offset), startPart: 'FULL' as const, endPart: 'FULL' as const });

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const [personRole, managerRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Responsable', permissions: ['request.approve.team', 'request.view.team'] } }),
    ]);
    const person = (key: string, extra: { managerId?: string; autoApprove?: boolean } = {}) => db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Synthétique', ...extra } });
    second = await person('n2');
    manager = await person('n1', { managerId: second.id });
    employee = await person('employe', { managerId: manager.id });
    trusted = await person('confiance', { managerId: manager.id, autoApprove: true });
    await db.userAclRole.createMany({ data: [
      { userId: employee.id, roleId: personRole.id }, { userId: trusted.id, roleId: personRole.id },
      { userId: manager.id, roleId: managerRole.id }, { userId: second.id, roleId: managerRole.id },
    ] });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'Absence synthétique', requiresBalance: false } })).id;
    policyId = (await db.leavePolicy.create({ data: { leaveTypeId, name: 'Synthétique', balanceRequired: false } })).id;
  });
  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.updateMany({ where: inOrg, data: { managerId: null } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('refuse une double soumission par un 409 lisible', async () => {
    const draft = await createRequest(employee, input(20));
    await submitRequest(employee, draft.id);
    await expect(submitRequest(employee, draft.id)).rejects.toMatchObject({ name: 'DomainError', code: 'invalid_transition', status: 409, message: expect.stringContaining('Rechargez la page') });
  });

  it('refuse des demi-journées impossibles par un 400 lisible', async () => {
    await expect(createRequest(employee, { ...input(30), endDate: day(32), startPart: 'MORNING' })).rejects.toMatchObject({ name: 'DomainError', code: 'invalid_parts', status: 400 });
  });

  it('trace la soumission et la politique en mode confiance', async () => {
    const before = Date.now();
    const approved = await submitRequest(trusted, (await createRequest(trusted, input(40))).id);
    expect(approved).toMatchObject({ status: 'APPROVED', policyId });
    expect(approved.submittedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('mesure l’attente d’une seconde étape depuis la décision de la première', async () => {
    const start = day(50);
    const request = await db.leaveRequest.create({ data: { organizationId, userId: employee.id, leaveTypeId, startDate: start, endDate: start, startPart: 'FULL', endPart: 'FULL', chargedQuantity: 1, status: 'PENDING', submittedAt: new Date(Date.now() - 6 * 86_400_000) } });
    await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId: manager.id, sequence: 1, requestVersion: request.version, status: 'APPROVED', actedAt: new Date(), actedById: manager.id } });
    const pending = await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId: second.id, sequence: 2, requestVersion: request.version } });
    await runRemindersForOrganization(organizationId);
    expect(await db.notification.count({ where: { sourceKey: { startsWith: `reminder:approval:${pending.id}` } } })).toBe(0);
    expect(await db.notification.count({ where: { sourceKey: { startsWith: `reminder:escalation:${pending.id}` } } })).toBe(0);
  });
});
