// Constat L5 (défaut F5) : pas de délégation vers quelqu'un qui ne peut pas
// pré-valider ; le délégant garde la main ; l'escalade J+5 vise des personnes
// qui peuvent lire et décider.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { decideRequest } from '@/server/services/leave-requests';
import { listActionableApprovalSteps } from '@/server/services/approval-inbox';
import { runRemindersForOrganization } from '@/server/services/reminders';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({ ...(await original<typeof import('@/server/auth')>()), requireUser: auth.requireUser }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `delegation-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('délégation et escalade des pré-validations', () => {
  let organizationId = '';
  let manager: User; let deputy: User; let colleague: User; let admin: User; let grandManager: User; let employee: User;
  let leaveTypeId = '';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const role = (name: string, permissions: string[]) => db.aclRole.create({ data: { organizationId, name, permissions } });
    const [managerRole, adminRole, employeeRole, plainRole] = await Promise.all([
      role('Responsable', ['request.approve.team', 'request.view.team', 'delegation.manage.self']),
      role('Administration', ['request.approve.any', 'request.view.all']),
      role('Personne', ['request.create.self']),
      role('Sans droit', []),
    ]);
    const person = (key: string, extra: Record<string, string> = {}) => db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Synthétique', ...extra } });
    grandManager = await person('n2');
    manager = await person('manager', { managerId: grandManager.id });
    deputy = await person('adjoint');
    colleague = await person('collegue');
    admin = await person('admin');
    employee = await person('employe', { managerId: manager.id });
    await db.userAclRole.createMany({ data: [
      { userId: manager.id, roleId: managerRole.id }, { userId: deputy.id, roleId: managerRole.id }, { userId: admin.id, roleId: adminRole.id },
      { userId: employee.id, roleId: employeeRole.id }, { userId: colleague.id, roleId: plainRole.id }, { userId: grandManager.id, roleId: plainRole.id },
    ] });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'Absence synthétique', requiresBalance: false } })).id;
  });
  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.delegation.deleteMany({ where: { delegator: inOrg } });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.updateMany({ where: inOrg, data: { managerId: null } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  async function pending(approverUserId: string, delegatedFromUserId: string | null, submittedAt = new Date()) {
    const start = addDays(todayISO(), 20);
    const request = await db.leaveRequest.create({ data: { organizationId, userId: employee.id, leaveTypeId, startDate: start, endDate: start, startPart: 'FULL', endPart: 'FULL', chargedQuantity: 1, status: 'PENDING', submittedAt } });
    const step = await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId, delegatedFromUserId, sequence: 1, requestVersion: request.version } });
    return { request, step };
  }
  const form = (delegateId: string) => {
    const data = new FormData();
    data.set('delegateId', delegateId); data.set('startDate', addDays(todayISO(), 1)); data.set('endDate', addDays(todayISO(), 10));
    return data;
  };

  it('refuse une délégation vers une personne qui ne peut pas pré-valider', async () => {
    const { createDelegationAction } = await import('@/app/(app)/profil/delegation-actions');
    auth.requireUser.mockResolvedValue(manager);
    // Constat U3 : refus rendu dans l'état du formulaire, saisie conservée.
    await expect(createDelegationAction({}, form(colleague.id))).resolves.toMatchObject({ error: expect.stringContaining('ne peut pas pré-valider'), values: { delegateId: colleague.id } });
    await expect(createDelegationAction({}, form(deputy.id))).resolves.toEqual({ ok: true });
    await expect(createDelegationAction({}, form(deputy.id))).resolves.toMatchObject({ error: expect.stringContaining('couvre déjà cette période') });
    expect(await db.delegation.count({ where: { delegatorId: manager.id } })).toBe(1);
  });

  it('le délégant voit et décide l’étape qu’il a déléguée', async () => {
    const { request, step } = await pending(deputy.id, manager.id);
    expect((await listActionableApprovalSteps(manager, false)).map((row) => row.id)).toContain(step.id);
    await decideRequest(manager, request.id, request.version, 'approve');
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('APPROVED');
  });

  it('l’escalade J+5 prévient les porteurs de request.approve.any, pas un N+2 sans ce droit', async () => {
    const { step } = await pending(manager.id, null, new Date(Date.now() - 6 * 86_400_000));
    await runRemindersForOrganization(organizationId);
    const escalations = await db.notification.findMany({ where: { user: { organizationId }, type: 'reminder_escalation_j5', sourceKey: { startsWith: `reminder:escalation:${step.id}:J5` } } });
    expect(escalations.map((row) => row.userId)).toEqual([admin.id]);
  });
});
