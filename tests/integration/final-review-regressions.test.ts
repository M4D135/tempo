import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { adjustBalance, ensureAccount, postTransaction } from '@/server/services/balances';
import { closeYear } from '@/server/services/closeout';
import { createDepartureOrder } from '@/server/services/departure-orders';
import { createLeaveEntitlementCase, previewLeaveEntitlementDecision } from '@/server/services/leave-entitlements';
import { updateLeavePeriod } from '@/server/services/leave-period';
import { updateLeaveRules } from '@/server/services/leave-rules';
import { exportPersonalData } from '@/server/services/personal-export';
import { withSerializable } from '@/server/services/transactions';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

// Constats de la revue finale du 5 octobre 2026, reproduits avant correction.
const RUN = randomUUID();
const PERMISSIONS = ['balance.adjust', 'balance.allocate', 'leaveperiod.manage', 'leaverules.manage', 'departureorder.manage',
  'leaveentitlement.manage', 'leaveentitlement.decide'];
type Fixture = { organizationId: string; admin: User; employee: User; typeId: string; teamId: string };
const fixtures: Fixture[] = [];

async function createFixture(label: string): Promise<Fixture> {
  const slug = `${label}-${RUN}`;
  const organizationId = (await db.organization.create({ data: { name: `Revue ${label}`, slug, timezone: 'Europe/Paris' } })).id;
  const role = await db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: PERMISSIONS } });
  const admin = await db.user.create({ data: { organizationId, email: `admin-${slug}@test.local`, firstName: 'Ada', lastName: 'Revue' } });
  const employee = await db.user.create({ data: { organizationId, email: `employee-${slug}@test.local`, firstName: 'Eve', lastName: 'Revue' } });
  await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
  const teamId = (await db.team.create({ data: { organizationId, name: `Équipe ${slug}` } })).id;
  const typeId = (await db.leaveType.create({ data: { organizationId, code: 'REVUE', label: 'Congé de revue', requiresBalance: true,
    policies: { create: { name: 'Politique', carryoverLimit: 5 } } } })).id;
  const fixture = { organizationId, admin, employee, typeId, teamId };
  fixtures.push(fixture);
  return fixture;
}

async function removeFixture({ organizationId }: Fixture) {
  const inOrg = { organizationId };
  await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
  await db.leaveEntitlementCase.deleteMany({ where: inOrg });
  await db.departureOrderEntry.deleteMany({ where: { order: inOrg } });
  await db.departureOrder.deleteMany({ where: inOrg });
  await db.closeoutRun.deleteMany({ where: inOrg });
  await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
  await db.notification.deleteMany({ where: { user: inOrg } });
  await db.auditEvent.deleteMany({ where: inOrg });
  await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
  await db.leaveType.deleteMany({ where: inOrg });
  await db.userAclRole.deleteMany({ where: { user: inOrg } });
  await db.user.deleteMany({ where: inOrg });
  await db.aclRole.deleteMany({ where: inOrg });
  await db.team.deleteMany({ where: inOrg });
  await db.organization.delete({ where: { id: organizationId } });
}

const actorOf = (fixture: Fixture) => ({ id: fixture.admin.id, organizationId: fixture.organizationId });
const rules = (overrides: Record<string, unknown>) => ({
  sickCarryover: { regime: 'NOT_DEFINED', reference: null },
  splitting: { regime: 'NOT_DEFINED', reference: null },
  departureOrder: { regime: 'NOT_DEFINED', reference: null },
  dayUnit: 'UNKNOWN',
  confirm: true,
  ...overrides,
});
const splittingCase = (fixture: Fixture, clientRequestId: string) => ({
  kind: 'SPLITTING', userId: fixture.employee.id, leaveTypeId: fixture.typeId, sourcePeriodStart: '2029-01-01',
  quantity: 2, basis: 'Décompte établi par la paie', returnDate: null, informationDate: null, deadlineDate: null, clientRequestId,
});

describe.skipIf(!process.env.DATABASE_URL)('revue finale : régressions corrigées', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2029-06-04T12:00:00Z'));
  });
  afterAll(async () => {
    vi.useRealTimers();
    for (const fixture of fixtures) await removeFixture(fixture);
  });

  it('aucun compte n’est créé pour un exercice dont la clôture est en cours', async () => {
    const fixture = await createFixture('clôture-en-cours');
    await db.closeoutRun.create({ data: { organizationId: fixture.organizationId, year: 2029, status: 'PENDING', actorId: fixture.admin.id,
      heartbeatAt: new Date(), leaseToken: randomUUID() } });
    await expect(withSerializable((tx) => ensureAccount(tx, fixture.employee.id, fixture.typeId, 2029)))
      .rejects.toMatchObject({ code: 'period_closing', status: 409 });
    expect(await db.leaveBalanceAccount.count({ where: { userId: fixture.employee.id } })).toBe(0);
  });

  it('un identifiant de soumission en majuscules est normalisé au lieu d’échouer en base', async () => {
    const fixture = await createFixture('uuid');
    await updateLeaveRules(actorOf(fixture), rules({ departureOrder: { regime: 'LEGAL_DEFAULT', reference: null },
      splitting: { regime: 'LEGAL_DEFAULT', reference: null }, dayUnit: 'OUVRABLES' }));
    const orderId = randomUUID().toUpperCase();
    const order = await createDepartureOrder(actorOf(fixture), { teamId: fixture.teamId, periodStart: '2029-07-01', periodEnd: '2029-08-31',
      criteria: 'Roulement', consultationReference: null, clientRequestId: orderId });
    expect(order.clientRequestId).toBe(orderId.toLowerCase());
    // Le rejeu avec l’écriture d’origine retrouve la même décision.
    const replay = await createDepartureOrder(actorOf(fixture), { teamId: fixture.teamId, periodStart: '2029-07-01', periodEnd: '2029-08-31',
      criteria: 'Roulement', consultationReference: null, clientRequestId: orderId });
    expect(replay.id).toBe(order.id);
    const caseId = randomUUID().toUpperCase();
    const caseRow = await createLeaveEntitlementCase(actorOf(fixture), splittingCase(fixture, caseId));
    expect(caseRow.clientRequestId).toBe(caseId.toLowerCase());
  });

  it('la période ne change plus dès qu’un dossier de droits existe', async () => {
    const fixture = await createFixture('période-dossier');
    await updateLeaveRules(actorOf(fixture), rules({ splitting: { regime: 'LEGAL_DEFAULT', reference: null }, dayUnit: 'OUVRABLES' }));
    await createLeaveEntitlementCase(actorOf(fixture), splittingCase(fixture, randomUUID()));
    expect(await db.leaveBalanceAccount.count({ where: { user: { organizationId: fixture.organizationId } } })).toBe(0);
    await expect(updateLeavePeriod(actorOf(fixture), { startMonth: 4, startDay: 1, inactivityProjectionMonths: 3, confirmPeriodChange: true }))
      .rejects.toMatchObject({ code: 'period_has_history', status: 409 });
  });

  it('l’aperçu refuse le crédit si le régime est repassé à « non défini »', async () => {
    const fixture = await createFixture('aperçu-règles');
    await updateLeaveRules(actorOf(fixture), rules({ splitting: { regime: 'LEGAL_DEFAULT', reference: null }, dayUnit: 'OUVRABLES' }));
    const caseRow = await createLeaveEntitlementCase(actorOf(fixture), splittingCase(fixture, randomUUID()));
    expect((await previewLeaveEntitlementDecision(actorOf(fixture), caseRow.id)).reason).toBeNull();
    await updateLeaveRules(actorOf(fixture), rules({ dayUnit: 'OUVRABLES' }));
    const preview = await previewLeaveEntitlementDecision(actorOf(fixture), caseRow.id);
    expect(preview.reason).toMatch(/Règles de congés applicables/);
    expect(preview.projectedAvailable).toBe(preview.currentAvailable);
  });

  it('l’export personnel rend la justification du dossier', async () => {
    const fixture = await createFixture('export-justification');
    await updateLeaveRules(actorOf(fixture), rules({ splitting: { regime: 'LEGAL_DEFAULT', reference: null }, dayUnit: 'OUVRABLES' }));
    await createLeaveEntitlementCase(actorOf(fixture), splittingCase(fixture, randomUUID()));
    const document = await exportPersonalData({ id: fixture.employee.id, organizationId: fixture.organizationId });
    expect(document.leaveEntitlementCases).toEqual([expect.objectContaining({ basis: 'Décompte établi par la paie' })]);
  });

  it('un compte supprimé, même resté actif, n’ajuste ni ne clôture', async () => {
    const fixture = await createFixture('acteur-supprimé');
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, fixture.employee.id, fixture.typeId, 2028);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 10, effectiveDate: '2028-01-01' });
    });
    await db.user.update({ where: { id: fixture.admin.id }, data: { deletedAt: new Date() } });
    await expect(adjustBalance({ organizationId: fixture.organizationId, actorId: fixture.admin.id, userId: fixture.employee.id,
      leaveTypeId: fixture.typeId, year: 2029, quantity: 1, effectiveDate: '2029-06-04', reason: 'Essai', clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'tenant_mismatch', status: 404 });
    await expect(closeYear(fixture.organizationId, 2028, fixture.admin.id)).rejects.toMatchObject({ status: 404 });
    expect(await db.leaveBalanceTransaction.count({ where: { account: { userId: fixture.employee.id } } })).toBe(1);
    expect(await db.closeoutRun.count({ where: { organizationId: fixture.organizationId } })).toBe(0);
  });
});
