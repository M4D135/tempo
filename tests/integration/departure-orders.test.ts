import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { updateLeaveRules } from '@/server/services/leave-rules';
import {
  archiveDepartureOrder,
  createDepartureOrder,
  getDepartureOrder,
  listEligibleRequests,
  publishDepartureOrder,
  recordIndividualInformation,
  updateDepartureOrderEntries,
} from '@/server/services/departure-orders';
import { exportPersonalData } from '@/server/services/personal-export';

const RUN = randomUUID();

type Fixture = {
  organizationId: string;
  otherOrganizationId: string;
  adminId: string;
  employeeId: string;
  otherTeamEmployeeId: string;
  disabledId: string;
  otherAdminId: string;
  teamId: string;
  otherTeamId: string;
  typeId: string;
  approvedRequestId: string;
  pendingRequestId: string;
  otherTeamRequestId: string;
  otherOrgRequestId: string;
};

const fixtures: Fixture[] = [];

async function createFixture(label: string): Promise<Fixture> {
  const slug = `${label}-${RUN}`;
  const organization = await db.organization.create({ data: { name: `Ordre ${label}`, slug, timezone: 'Europe/Paris', settings: {} } });
  const otherOrganization = await db.organization.create({ data: { name: `Autre ${slug}`, slug: `autre-${slug}` } });
  const team = await db.team.create({ data: { organizationId: organization.id, name: `Équipe ${slug}`, active: true } });
  const otherTeam = await db.team.create({ data: { organizationId: organization.id, name: `Autre équipe ${slug}`, active: true } });
  const adminRole = await db.aclRole.create({ data: { organizationId: organization.id, name: 'Administration', permissions: ['departureorder.manage', 'leaverules.manage'] } });
  const employeeRole = await db.aclRole.create({ data: { organizationId: organization.id, name: 'Personnel', permissions: [] } });
  const otherAdminRole = await db.aclRole.create({ data: { organizationId: otherOrganization.id, name: 'Administration', permissions: ['departureorder.manage', 'leaverules.manage'] } });
  const admin = await db.user.create({ data: { organizationId: organization.id, email: `admin-${slug}@test.local`, firstName: 'Ada', lastName: 'Admin' } });
  const employee = await db.user.create({ data: { organizationId: organization.id, email: `employee-${slug}@test.local`, firstName: 'Eve', lastName: 'Employee', primaryTeamId: team.id } });
  const otherTeamEmployee = await db.user.create({ data: { organizationId: organization.id, email: `other-team-${slug}@test.local`, firstName: 'Other', lastName: 'Team', primaryTeamId: otherTeam.id } });
  const disabled = await db.user.create({ data: { organizationId: organization.id, email: `disabled-${slug}@test.local`, firstName: 'Ancien', lastName: 'Admin', status: 'DISABLED', primaryTeamId: team.id } });
  const otherAdmin = await db.user.create({ data: { organizationId: otherOrganization.id, email: `other-admin-${slug}@test.local`, firstName: 'Autre', lastName: 'Admin' } });
  await db.userAclRole.createMany({ data: [
    { userId: admin.id, roleId: adminRole.id },
    { userId: employee.id, roleId: employeeRole.id },
    { userId: otherTeamEmployee.id, roleId: employeeRole.id },
    { userId: disabled.id, roleId: adminRole.id },
    { userId: otherAdmin.id, roleId: otherAdminRole.id },
  ] });
  const type = await db.leaveType.create({ data: { organizationId: organization.id, code: `DEPART-${RUN}`, label: 'Congé test', requiresBalance: false } });
  const otherType = await db.leaveType.create({ data: { organizationId: otherOrganization.id, code: `DEPART-${RUN}`, label: 'Congé test', requiresBalance: false } });
  const approved = await db.leaveRequest.create({ data: { organizationId: organization.id, userId: employee.id, leaveTypeId: type.id, startDate: '2027-07-01', endDate: '2027-07-05', status: 'APPROVED', chargedQuantity: 1, submittedAt: new Date(), decidedAt: new Date() } });
  const pending = await db.leaveRequest.create({ data: { organizationId: organization.id, userId: employee.id, leaveTypeId: type.id, startDate: '2027-07-06', endDate: '2027-07-07', status: 'PENDING', chargedQuantity: 1 } });
  const otherTeamRequest = await db.leaveRequest.create({ data: { organizationId: organization.id, userId: otherTeamEmployee.id, leaveTypeId: type.id, startDate: '2027-07-01', endDate: '2027-07-05', status: 'APPROVED', chargedQuantity: 1, submittedAt: new Date(), decidedAt: new Date() } });
  const otherOrgRequest = await db.leaveRequest.create({ data: { organizationId: otherOrganization.id, userId: otherAdmin.id, leaveTypeId: otherType.id, startDate: '2027-07-01', endDate: '2027-07-05', status: 'APPROVED', chargedQuantity: 1, submittedAt: new Date(), decidedAt: new Date() } });
  const fixture: Fixture = {
    organizationId: organization.id,
    otherOrganizationId: otherOrganization.id,
    adminId: admin.id,
    employeeId: employee.id,
    otherTeamEmployeeId: otherTeamEmployee.id,
    disabledId: disabled.id,
    otherAdminId: otherAdmin.id,
    teamId: team.id,
    otherTeamId: otherTeam.id,
    typeId: type.id,
    approvedRequestId: approved.id,
    pendingRequestId: pending.id,
    otherTeamRequestId: otherTeamRequest.id,
    otherOrgRequestId: otherOrgRequest.id,
  };
  fixtures.push(fixture);
  return fixture;
}

async function removeFixture(fixture: Fixture) {
  for (const organizationId of [fixture.organizationId, fixture.otherOrganizationId]) {
    await db.departureOrderEntry.deleteMany({ where: { order: { organizationId } } });
    await db.departureOrder.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.leaveRequest.deleteMany({ where: { organizationId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.team.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  }
}

async function enableRules(fixture: Fixture) {
  await updateLeaveRules({ id: fixture.adminId, organizationId: fixture.organizationId }, {
    sickCarryover: { regime: 'NOT_DEFINED', reference: null },
    splitting: { regime: 'NOT_DEFINED', reference: null },
    departureOrder: { regime: 'LEGAL_DEFAULT', reference: null },
    dayUnit: 'OUVRES',
    confirm: true,
  });
}

function orderInput(clientRequestId: string, overrides: Record<string, unknown> = {}) {
  return {
    teamId: '',
    periodStart: '2027-07-01',
    periodEnd: '2027-07-10',
    criteria: 'Ancienneté et service continu',
    consultationReference: null,
    clientRequestId,
    ...overrides,
  };
}

describe.skipIf(!process.env.DATABASE_URL)('ordre des départs', () => {
  afterAll(async () => {
    for (const fixture of fixtures) await removeFixture(fixture);
  });

  it('refuse si le régime n’est pas défini', async () => {
    const fixture = await createFixture('rules');
    await expect(createDepartureOrder({ id: fixture.adminId, organizationId: fixture.organizationId }, orderInput(randomUUID(), { teamId: fixture.teamId })))
      .rejects.toMatchObject({ code: 'rules_not_defined', status: 409 });
  });

  it('refuse sans permission, acteur désactivé ou autre tenant', async () => {
    const fixture = await createFixture('refus');
    await enableRules(fixture);
    await expect(createDepartureOrder({ id: fixture.employeeId, organizationId: fixture.organizationId }, orderInput(randomUUID(), { teamId: fixture.teamId }))).rejects.toMatchObject({ status: 403 });
    await expect(createDepartureOrder({ id: fixture.disabledId, organizationId: fixture.organizationId }, orderInput(randomUUID(), { teamId: fixture.teamId }))).rejects.toMatchObject({ status: 403 });
    await expect(createDepartureOrder({ id: fixture.otherAdminId, organizationId: fixture.organizationId }, orderInput(randomUUID(), { teamId: fixture.teamId }))).rejects.toMatchObject({ status: 403 });
  });

  it('crée, rejoue l’idempotence et refuse un rejeu différent', async () => {
    const fixture = await createFixture('idempotence');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const clientRequestId = randomUUID();
    const input = orderInput(clientRequestId, { teamId: fixture.teamId });
    const created = await createDepartureOrder(actor, input);
    const replay = await createDepartureOrder(actor, input);
    expect(replay.id).toBe(created.id);
    await expect(createDepartureOrder(actor, { ...input, criteria: 'Autre critère' })).rejects.toMatchObject({ code: 'idempotency_mismatch', status: 409 });
  });

  it('refuse une demande non éligible et une version obsolète', async () => {
    const fixture = await createFixture('eligibilite');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    await expect(updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.pendingRequestId, position: 1 }])).rejects.toMatchObject({ code: 'ineligible_request' });
    await expect(updateDepartureOrderEntries(actor, order.id, 99, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }])).rejects.toMatchObject({ code: 'stale_version', status: 409 });
    await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    const updated = await getDepartureOrder(actor, order.id);
    expect(updated.entries).toHaveLength(1);
    expect(updated.entries[0]?.leaveRequestId).toBe(fixture.approvedRequestId);
  });

  it('publie avec confirmation, pose le snapshot et interdit la modification', async () => {
    const fixture = await createFixture('publication');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    await expect(publishDepartureOrder(actor, order.id, drafted.version, false)).rejects.toMatchObject({ code: 'confirmation_required' });
    const published = await publishDepartureOrder(actor, order.id, drafted.version, true);
    expect(published.rulesSnapshot).not.toBeNull();
    await expect(updateDepartureOrderEntries(actor, published.id, published.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }])).rejects.toMatchObject({ code: 'not_draft', status: 409 });
  });

  it('refuse la publication si une demande n’est plus validée', async () => {
    const fixture = await createFixture('publication-perdue');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    await db.leaveRequest.update({ where: { id: fixture.approvedRequestId }, data: { status: 'PENDING' } });
    await expect(publishDepartureOrder(actor, order.id, drafted.version, true)).rejects.toMatchObject({ code: 'ineligible_request' });
  });

  it('consigne l’information individuelle une seule fois et refuse le futur', async () => {
    const fixture = await createFixture('information');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    const published = await publishDepartureOrder(actor, order.id, drafted.version, true);
    const entry = published.entries[0];
    expect(entry).toBeDefined();
    const today = todayISO('Europe/Paris');
    await expect(recordIndividualInformation(actor, published.id, published.version, entry!.id, addDays(today, 1))).rejects.toMatchObject({ code: 'invalid_informed_on' });
    const recorded = await recordIndividualInformation(actor, published.id, published.version, entry!.id, today);
    expect(recorded.entries[0]?.informedOn).toBe(today);
    await expect(recordIndividualInformation(actor, recorded.id, recorded.version, entry!.id, today)).rejects.toMatchObject({ code: 'already_recorded', status: 409 });
  });

  it('archive une décision et ne permet pas de la réarchiver', async () => {
    const fixture = await createFixture('archivage');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const archived = await archiveDepartureOrder(actor, order.id, order.version);
    expect(archived.status).toBe('ARCHIVED');
    await expect(archiveDepartureOrder(actor, archived.id, archived.version)).rejects.toMatchObject({ code: 'already_archived', status: 409 });
  });

  it('supprime la ligne quand la demande est purgée sans casser la décision', async () => {
    const fixture = await createFixture('cascade');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    const published = await publishDepartureOrder(actor, order.id, drafted.version, true);
    expect(published.entries).toHaveLength(1);
    await db.leaveRequest.delete({ where: { id: fixture.approvedRequestId } });
    const after = await getDepartureOrder(actor, published.id);
    expect(after.id).toBe(published.id);
    expect(after.entries).toHaveLength(0);
  });

  it('ne modifie aucun solde pendant le parcours', async () => {
    const fixture = await createFixture('solde');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const accountsBefore = await db.leaveBalanceAccount.count({ where: { user: { organizationId: fixture.organizationId } } });
    const transactionsBefore = await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: fixture.organizationId } } } });
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    const published = await publishDepartureOrder(actor, order.id, drafted.version, true);
    await recordIndividualInformation(actor, published.id, published.version, published.entries[0]!.id, todayISO('Europe/Paris'));
    await archiveDepartureOrder(actor, published.id, (await getDepartureOrder(actor, published.id)).version);
    expect(await db.leaveBalanceAccount.count({ where: { user: { organizationId: fixture.organizationId } } })).toBe(accountsBefore);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: fixture.organizationId } } } })).toBe(transactionsBefore);
  });

  it('liste seulement les demandes éligibles de l’équipe et de l’organisation', async () => {
    const fixture = await createFixture('liste');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const eligible = await listEligibleRequests(actor, order.id);
    expect(eligible.map((request) => request.id)).toEqual([fixture.approvedRequestId]);
  });

  it('l’export personnel de la personne contient sa place, sans celle des autres', async () => {
    const fixture = await createFixture('export');
    await enableRules(fixture);
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const order = await createDepartureOrder(actor, orderInput(randomUUID(), { teamId: fixture.teamId }));
    const drafted = await updateDepartureOrderEntries(actor, order.id, order.version, [{ leaveRequestId: fixture.approvedRequestId, position: 1 }]);
    await publishDepartureOrder(actor, order.id, drafted.version, true);

    const own = await exportPersonalData({ id: fixture.employeeId, organizationId: fixture.organizationId });
    expect(own.counts.departureOrders).toBe(1);
    expect(own.departureOrders).toEqual([{ team: expect.any(String), periodStart: '2027-07-01', periodEnd: '2027-07-10', status: 'PUBLISHED', position: 1, informedOnDeclared: null }]);
    const other = await exportPersonalData({ id: fixture.otherTeamEmployeeId, organizationId: fixture.organizationId });
    expect(other.departureOrders).toEqual([]);
  });
});
