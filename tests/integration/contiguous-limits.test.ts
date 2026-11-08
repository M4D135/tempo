// Constat L13 : deux demandes accolées ne contournent plus la durée maximale
// consécutive ni le seuil de pré-validation supplémentaire.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { createRequest, simulateRequest, submitRequest } from '@/server/services/leave-requests';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';

const RUN = `contiguous-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('bloc continu et règles de durée', () => {
  let organizationId = '';
  let employee: User; let manager: User; let grandManager: User;
  let cappedTypeId = ''; let thresholdTypeId = '';
  let monday = addDays(todayISO(), 40);
  while (isoWeekday(monday) !== 1) monday = addDays(monday, 1);
  const week = (leaveTypeId: string, offset: number) => ({ leaveTypeId, startDate: addDays(monday, offset), endDate: addDays(monday, offset + 4), startPart: 'FULL' as const, endPart: 'FULL' as const });

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const [personRole, managerRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Responsable', permissions: ['request.approve.team', 'request.view.team'] } }),
    ]);
    const person = (key: string, managerId?: string) => db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Synthétique', managerId } });
    grandManager = await person('n2');
    manager = await person('n1', grandManager.id);
    employee = await person('employe', manager.id);
    await db.userAclRole.createMany({ data: [
      { userId: employee.id, roleId: personRole.id }, { userId: manager.id, roleId: managerRole.id }, { userId: grandManager.id, roleId: managerRole.id },
    ] });
    cappedTypeId = (await db.leaveType.create({ data: { organizationId, code: 'MAX', label: 'Absence plafonnée', requiresBalance: false } })).id;
    thresholdTypeId = (await db.leaveType.create({ data: { organizationId, code: 'N2', label: 'Absence à seuil', requiresBalance: false } })).id;
    await db.leavePolicy.createMany({ data: [
      { leaveTypeId: cappedTypeId, name: 'Huit jours au plus', balanceRequired: false, maximumConsecutiveDays: 8 },
      { leaveTypeId: thresholdTypeId, name: 'N+2 au-delà de huit jours', balanceRequired: false, extraApprovalThresholdDays: 8 },
    ] });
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

  it('refuse la seconde semaine accolée au-delà du maximum consécutif', async () => {
    await submitRequest(employee, (await createRequest(employee, week(cappedTypeId, 0))).id);
    const second = await createRequest(employee, week(cappedTypeId, 7));
    expect((await simulateRequest(employee, week(cappedTypeId, 7), second.id)).policyNotices.join(' ')).toContain('le bloc atteint 10');
    await expect(submitRequest(employee, second.id)).rejects.toMatchObject({ code: 'too_long', message: expect.stringContaining('le bloc atteint 10') });
  });

  it('laisse passer une semaine séparée par un jour travaillé', async () => {
    const apart = await createRequest(employee, { ...week(cappedTypeId, 14), startDate: addDays(monday, 15) });
    await expect(submitRequest(employee, apart.id)).resolves.toMatchObject({ status: 'PENDING' });
  });

  it('ajoute la pré-validation N+2 quand le bloc dépasse le seuil', async () => {
    await submitRequest(employee, (await createRequest(employee, week(thresholdTypeId, 28))).id);
    const second = await submitRequest(employee, (await createRequest(employee, week(thresholdTypeId, 35))).id);
    const steps = await db.approvalStep.findMany({ where: { leaveRequestId: second.id }, orderBy: { sequence: 'asc' } });
    expect(steps.map((step) => [step.sequence, step.approverUserId])).toEqual([[1, manager.id], [2, grandManager.id]]);
  });
});
