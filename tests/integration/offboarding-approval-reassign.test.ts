import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { offboardUser } from '@/server/services/offboarding';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

const organizations: string[] = [];

/**
 * Le demandeur détient lui-même « request.approve.any » et il est le plus
 * ancien : c’est donc le premier candidat du repli administrateur lorsque
 * son responsable, sans délégation ni supérieur, quitte l’organisation.
 */
async function createScenario(withOtherApprover: boolean) {
  const run = randomUUID();
  const organizationId = (await db.organization.create({ data: { name: 'Réaffectation synthétique', slug: `reassign-${run}` } })).id;
  organizations.push(organizationId);
  const [administration, validation] = await Promise.all([
    db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['user.manage'] } }),
    db.aclRole.create({ data: { organizationId, name: 'Validation', permissions: ['request.approve.any', 'request.view.all', 'request.create.self', 'request.edit.self'] } }),
  ]);
  const person = async (key: string, roleId: string, managerId?: string) => {
    const user = await db.user.create({ data: { organizationId, email: `${key}-${run}@test.local`, firstName: key, lastName: 'Test', managerId } });
    await db.userAclRole.create({ data: { userId: user.id, roleId } });
    return user;
  };
  // L’ordre de création fixe l’ordre du repli : le demandeur passe avant tout autre valideur.
  const requester = await person('demandeur', validation.id);
  const departing = await person('partant', validation.id);
  await db.user.update({ where: { id: requester.id }, data: { managerId: departing.id } });
  const other = withOtherApprover ? await person('autre-valideur', validation.id) : null;
  const actor = await person('administration', administration.id);
  const leaveType = await db.leaveType.create({ data: { organizationId, code: 'REASSIGN', label: 'Congé de test', requiresBalance: false } });
  const start = addDays(todayISO(), 20);
  const request = await db.leaveRequest.create({ data: { organizationId, userId: requester.id, leaveTypeId: leaveType.id, startDate: start, endDate: start,
    startPart: 'FULL', endPart: 'FULL', status: 'PENDING', chargedQuantity: 1 } });
  const step = await db.approvalStep.create({ data: { leaveRequestId: request.id, approverUserId: departing.id, status: 'PENDING', sequence: 1, requestVersion: request.version } });
  return { organizationId, requester, departing, other, actor, request, step };
}

describe.skipIf(!process.env.DATABASE_URL)('offboarding : réaffectation d’une pré-validation orpheline', () => {
  afterEach(async () => {
    for (const organizationId of organizations.splice(0)) {
      const inOrg = { organizationId };
      await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
      await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
      await db.message.deleteMany({ where: inOrg });
      await db.emailOutbox.deleteMany({ where: inOrg });
      await db.notification.deleteMany({ where: { user: inOrg } });
      await db.auditEvent.deleteMany({ where: inOrg });
      await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
      await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
      await db.leaveRequest.deleteMany({ where: inOrg });
      await db.leaveType.deleteMany({ where: inOrg });
      await db.userAclRole.deleteMany({ where: { user: inOrg } });
      await db.user.updateMany({ where: inOrg, data: { managerId: null } });
      await db.user.deleteMany({ where: inOrg });
      await db.aclRole.deleteMany({ where: inOrg });
      await db.organization.delete({ where: { id: organizationId } });
    }
  });

  it('le repli administrateur ne confie jamais la pré-validation au demandeur lui-même', async () => {
    const scenario = await createScenario(true);

    await offboardUser(scenario.departing.id, scenario.actor.id, scenario.organizationId);

    const step = await db.approvalStep.findUniqueOrThrow({ where: { id: scenario.step.id } });
    expect(step.approverUserId).not.toBe(scenario.requester.id);
    expect(step).toMatchObject({ approverUserId: scenario.other!.id, delegatedFromUserId: scenario.departing.id, status: 'PENDING' });
    expect(await db.notification.count({ where: { userId: scenario.requester.id, type: 'approval_reassigned' } })).toBe(0);
    expect(await db.notification.count({ where: { userId: scenario.other!.id, type: 'approval_reassigned' } })).toBe(1);
  });

  it('sans autre valideur, la pré-validation n’est pas réaffectée au demandeur', async () => {
    const scenario = await createScenario(false);

    const result = await offboardUser(scenario.departing.id, scenario.actor.id, scenario.organizationId);

    const step = await db.approvalStep.findUniqueOrThrow({ where: { id: scenario.step.id } });
    expect(step.approverUserId).not.toBe(scenario.requester.id);
    expect(result.orphanApprovalSteps).toBe(0);
    expect(await db.notification.count({ where: { userId: scenario.requester.id, type: 'approval_reassigned' } })).toBe(0);
  });
});
