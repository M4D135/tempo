// Organisation jetable bâtie sur le gabarit officiel des nouvelles organisations :
// types de congés et politiques, fériés français de `year` et `year + 1`, site,
// rythme et rôles système. Un essai qui s'en sert ne dépend ni du seed ni de « la
// première organisation » de la base partagée, et ses fériés suivent l'horloge figée.
import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import { initializeTenantAdminRoles, initializeTenantConfiguration } from '@/server/services/initialize-tenant';
import { withTestLedgerCleanup } from './test-db-cleanup';

export async function createTemplateTenant(year: number): Promise<string> {
  const run = randomUUID();
  const organization = await db.organization.create({ data: { name: `Gabarit ${run}`, slug: `gabarit-${run}` } });
  await db.$transaction(async (tx) => {
    const defaults = await initializeTenantConfiguration(tx, organization.id, year);
    // Le gabarit rattache ses rôles système à un administrateur : compte témoin, sans autre usage.
    const admin = await tx.user.create({ data: { organizationId: organization.id, email: `admin-${run}@test.local`,
      firstName: 'Admin', lastName: 'Gabarit', role: 'ADMIN', status: 'ACTIVE', ...defaults } });
    await initializeTenantAdminRoles(tx, organization.id, admin.id);
  }, { timeout: 30_000 });
  return organization.id;
}

/** Supprime l'organisation jetable et tout ce que ses essais y ont créé. */
export async function deleteTemplateTenant(organizationId: string): Promise<void> {
  const inOrg = { organizationId };
  await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
  await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
  await db.notification.deleteMany({ where: { user: inOrg } });
  await db.emailOutbox.deleteMany({ where: inOrg });
  await db.auditEvent.deleteMany({ where: inOrg });
  await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
  await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
  await db.leaveRequest.deleteMany({ where: inOrg });
  await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
  await db.leaveType.deleteMany({ where: inOrg });
  await db.userAclRole.deleteMany({ where: { user: inOrg } });
  await db.user.updateMany({ where: inOrg, data: { managerId: null, siteId: null, workScheduleId: null } });
  await db.user.deleteMany({ where: inOrg });
  await db.aclRole.deleteMany({ where: inOrg });
  await db.site.deleteMany({ where: inOrg });
  await db.workSchedule.deleteMany({ where: inOrg }); // jours du rythme en cascade
  await db.holiday.deleteMany({ where: { holidayCalendar: inOrg } });
  await db.holidayCalendar.deleteMany({ where: inOrg });
  await db.organization.delete({ where: { id: organizationId } }); // messages du jour en cascade
}
