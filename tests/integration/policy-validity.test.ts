// Constat L8 (défaut F4) : hors de la validité de sa politique, un type
// d'absence n'applique plus en silence des valeurs par défaut.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { createRequest, simulateRequest, submitRequest } from '@/server/services/leave-requests';
import { saturdayMarkers, weekdayOnOrAfter, yearsAroundToday } from '../helpers/holiday-years';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({ ...(await original<typeof import('@/server/auth')>()), requireUser: auth.requireUser }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `policy-validity-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('validité des politiques de congé', () => {
  let organizationId = '';
  let user: User; let admin: User;
  let expiredTypeId = ''; let freeTypeId = ''; let policyId = '';
  const start = weekdayOnOrAfter(addDays(todayISO(), 30));
  const input = (leaveTypeId: string) => ({ leaveTypeId, startDate: start, endDate: start, startPart: 'FULL' as const, endPart: 'FULL' as const });

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const [personRole, accrualRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Acquisitions', permissions: ['accrual.manage'] } }),
    ]);
    user = await db.user.create({ data: { organizationId, email: `${RUN}-user@test.local`, firstName: 'Léa', lastName: 'Exemple' } });
    admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Acquisitions' } });
    await db.userAclRole.createMany({ data: [{ userId: user.id, roleId: personRole.id }, { userId: admin.id, roleId: accrualRole.id }] });
    expiredTypeId = (await db.leaveType.create({ data: { organizationId, code: 'EXP', label: 'Type à politique échue', requiresBalance: false } })).id;
    freeTypeId = (await db.leaveType.create({ data: { organizationId, code: 'LIB', label: 'Type sans politique', requiresBalance: false } })).id;
    policyId = (await db.leavePolicy.create({ data: { leaveTypeId: expiredTypeId, name: 'Échue', balanceRequired: false, maximumConsecutiveDays: 5, validTo: addDays(todayISO(), 1) } })).id;
  });
  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('refuse une absence hors de la validité de la politique, en simulation comme à la soumission', async () => {
    await expect(simulateRequest(user, input(expiredTypeId))).rejects.toMatchObject({ code: 'policy_out_of_validity', status: 409 });
    const draft = await createRequest(user, input(expiredTypeId));
    await expect(submitRequest(user, draft.id)).rejects.toMatchObject({ code: 'policy_out_of_validity', status: 409 });
  });

  it('laisse passer un type qui n’a aucune politique', async () => {
    await expect(simulateRequest(user, input(freeTypeId))).resolves.toMatchObject({ duration: expect.objectContaining({ chargedDays: 1 }) });
  });

  it('exige une confirmation pour une validité qui exclut aujourd’hui', async () => {
    const { updateAccrualPolicyAction } = await import('@/app/(app)/admin/periode-conges/actions');
    auth.requireUser.mockResolvedValue(admin);
    const form = (confirm: boolean) => {
      const data = new FormData();
      data.set('policyId', policyId); data.set('accrualRate', '0'); data.set('validFrom', '2020-01-01'); data.set('validTo', addDays(todayISO(), -1));
      if (confirm) data.set('confirmValidity', 'on');
      return data;
    };
    await expect(updateAccrualPolicyAction({}, form(false))).resolves.toMatchObject({ error: expect.stringContaining('Cochez la confirmation') });
    // Constat L12 : le taux mensuel se saisit par pas de 0,5 jour.
    const odd = form(true); odd.set('accrualRate', '2.3');
    await expect(updateAccrualPolicyAction({}, odd)).resolves.toMatchObject({ error: expect.stringContaining('pas de 0,5'), values: { accrualRate: '2.3' } });
    await expect(updateAccrualPolicyAction({}, form(true))).resolves.toEqual({ ok: true });
    expect((await db.leavePolicy.findUniqueOrThrow({ where: { id: policyId } })).validTo).toBe(addDays(todayISO(), -1));
  });
});
