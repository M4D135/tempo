import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { parseLeaveRules } from '@/server/domain/leave-rules';
import { updateLeavePeriod } from '@/server/services/leave-period';
import { updateLeaveRules } from '@/server/services/leave-rules';

const RUN = randomUUID();

type Fixture = {
  organizationId: string;
  otherOrganizationId: string;
  adminId: string;
  employeeId: string;
  disabledId: string;
  otherAdminId: string;
};

const fixtures: Fixture[] = [];

async function createFixture(label: string): Promise<Fixture> {
  const slug = `${label}-${RUN}`;
  const organization = await db.organization.create({ data: { name: `Règles ${label}`, slug, timezone: 'Europe/Paris', settings: { productName: 'Témoin conservé', leavePeriod: { startMonth: 1, startDay: 1 }, inactivityProjectionMonths: 3 } } });
  const otherOrganization = await db.organization.create({ data: { name: `Autre ${slug}`, slug: `autre-${slug}` } });
  const adminRole = await db.aclRole.create({ data: { organizationId: organization.id, name: 'Administration', permissions: ['leaverules.manage', 'leaveperiod.manage'] } });
  const employeeRole = await db.aclRole.create({ data: { organizationId: organization.id, name: 'Personnel', permissions: [] } });
  const otherAdminRole = await db.aclRole.create({ data: { organizationId: otherOrganization.id, name: 'Administration', permissions: ['leaverules.manage', 'leaveperiod.manage'] } });
  const admin = await db.user.create({ data: { organizationId: organization.id, email: `admin-${slug}@test.local`, firstName: 'Ada', lastName: 'Admin' } });
  const employee = await db.user.create({ data: { organizationId: organization.id, email: `employee-${slug}@test.local`, firstName: 'Eve', lastName: 'Employee' } });
  const disabled = await db.user.create({ data: { organizationId: organization.id, email: `disabled-${slug}@test.local`, firstName: 'Ancien', lastName: 'Admin', status: 'DISABLED' } });
  const otherAdmin = await db.user.create({ data: { organizationId: otherOrganization.id, email: `other-admin-${slug}@test.local`, firstName: 'Autre', lastName: 'Admin' } });
  await db.userAclRole.createMany({ data: [
    { userId: admin.id, roleId: adminRole.id },
    { userId: employee.id, roleId: employeeRole.id },
    { userId: disabled.id, roleId: adminRole.id },
    { userId: otherAdmin.id, roleId: otherAdminRole.id },
  ] });
  const fixture = { organizationId: organization.id, otherOrganizationId: otherOrganization.id, adminId: admin.id, employeeId: employee.id, disabledId: disabled.id, otherAdminId: otherAdmin.id };
  fixtures.push(fixture);
  return fixture;
}

async function removeFixture(fixture: Fixture) {
  for (const organizationId of [fixture.organizationId, fixture.otherOrganizationId]) {
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  }
}

async function settingsOf(organizationId: string) {
  return (await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } })).settings;
}

const defaultInput = {
  sickCarryover: { regime: 'NOT_DEFINED', reference: null },
  splitting: { regime: 'NOT_DEFINED', reference: null },
  departureOrder: { regime: 'NOT_DEFINED', reference: null },
  dayUnit: 'UNKNOWN',
  confirm: true,
};

const rulesInput = (overrides: Record<string, unknown> = {}) => ({ ...defaultInput, ...overrides });

describe.skipIf(!process.env.DATABASE_URL)('règles de congés applicables', () => {
  afterAll(async () => {
    for (const fixture of fixtures) await removeFixture(fixture);
  });

  it('refuse sans permission, autre tenant, acteur désactivé, confirmation absente et saisie invalide', async () => {
    const fixture = await createFixture('refus');
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const initial = await settingsOf(fixture.organizationId);
    const auditCount = async () => db.auditEvent.count({ where: { organizationId: fixture.organizationId, action: 'leaverules.update' } });

    await expect(updateLeaveRules({ id: fixture.employeeId, organizationId: fixture.organizationId }, rulesInput({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' } }))).rejects.toMatchObject({ status: 403 });
    await expect(updateLeaveRules({ id: fixture.otherAdminId, organizationId: fixture.organizationId }, rulesInput({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' } }))).rejects.toMatchObject({ status: 403 });
    await expect(updateLeaveRules({ id: fixture.disabledId, organizationId: fixture.organizationId }, rulesInput({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' } }))).rejects.toMatchObject({ status: 403 });
    await expect(updateLeaveRules(actor, rulesInput({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' }, confirm: false }))).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(updateLeaveRules(actor, rulesInput({ sickCarryover: { regime: 'BAD', reference: null } }))).rejects.toMatchObject({ code: 'invalid_regime' });
    await expect(updateLeaveRules(actor, rulesInput({ sickCarryover: { regime: 'AGREEMENT', reference: null } }))).rejects.toMatchObject({ code: 'reference_required' });
    expect(await settingsOf(fixture.organizationId)).toEqual(initial);
    expect(await auditCount()).toBe(0);
  });

  it('pose le validateur et la date côté serveur, conserve l’inchangé et n’écrit rien si rien ne change', async () => {
    const fixture = await createFixture('succes');
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    const clientInput = {
      sickCarryover: { regime: 'AGREEMENT', reference: ' Accord test ', validatedById: 'client', validatedAt: '1999-01-01T00:00:00.000Z' },
      splitting: { regime: 'NOT_DEFINED', reference: null },
      departureOrder: { regime: 'NOT_DEFINED', reference: null },
      dayUnit: 'OUVRABLES',
      confirm: true,
    };
    await updateLeaveRules(actor, clientInput);
    const first = parseLeaveRules(await settingsOf(fixture.organizationId));
    expect(first.sickCarryover).toMatchObject({ regime: 'AGREEMENT', reference: 'Accord test', validatedById: fixture.adminId });
    expect(first.sickCarryover.validatedAt).not.toBe('1999-01-01T00:00:00.000Z');
    expect(first.dayUnit).toBe('OUVRABLES');
    expect(first.dayUnitValidatedById).toBe(fixture.adminId);

    const before = first.sickCarryover.validatedAt;
    const secondInput = {
      sickCarryover: { regime: 'AGREEMENT', reference: 'Accord test' },
      splitting: { regime: 'LEGAL_DEFAULT', reference: null },
      departureOrder: { regime: 'NOT_DEFINED', reference: null },
      dayUnit: 'OUVRABLES',
      confirm: true,
    };
    await updateLeaveRules(actor, secondInput);
    const second = parseLeaveRules(await settingsOf(fixture.organizationId));
    expect(second.sickCarryover.validatedAt).toBe(before);
    expect(second.sickCarryover.validatedById).toBe(fixture.adminId);
    expect(second.splitting.validatedById).toBe(fixture.adminId);
    expect(second.splitting.validatedAt).not.toBeNull();

    const auditsBefore = await db.auditEvent.count({ where: { organizationId: fixture.organizationId, action: 'leaverules.update' } });
    const settingsBefore = await settingsOf(fixture.organizationId);
    const unchanged = { ...secondInput, confirm: false };
    await expect(updateLeaveRules(actor, unchanged)).resolves.toEqual({ changed: false });
    expect(await settingsOf(fixture.organizationId)).toEqual(settingsBefore);
    expect(await db.auditEvent.count({ where: { organizationId: fixture.organizationId, action: 'leaverules.update' } })).toBe(auditsBefore);
  });

  it('journalise seulement la clé leaveRules et préserve les autres réglages', async () => {
    const fixture = await createFixture('audit');
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    await updateLeaveRules(actor, rulesInput({ dayUnit: 'OUVRES' }));
    const settings = await settingsOf(fixture.organizationId);
    expect(settings).toMatchObject({ productName: 'Témoin conservé', leavePeriod: { startMonth: 1, startDay: 1 }, leaveRules: { dayUnit: 'OUVRES' } });
    const event = await db.auditEvent.findFirst({ where: { organizationId: fixture.organizationId, action: 'leaverules.update' }, orderBy: { createdAt: 'desc' } });
    expect(event).not.toBeNull();
    expect(event?.data).toMatchObject({ before: { dayUnit: 'UNKNOWN' }, after: { dayUnit: 'OUVRES' } });
    expect(event?.data).not.toHaveProperty('productName');
    expect(event?.data).not.toHaveProperty('leavePeriod');
  });

  it('deux écritures simultanées conservent les deux clés de settings', async () => {
    const fixture = await createFixture('course');
    const actor = { id: fixture.adminId, organizationId: fixture.organizationId };
    await Promise.all([
      updateLeaveRules(actor, rulesInput({ dayUnit: 'OUVRES' })),
      updateLeavePeriod(actor, { startMonth: 4, startDay: 1, inactivityProjectionMonths: 3, confirmPeriodChange: true }),
    ]);
    const settings = await settingsOf(fixture.organizationId);
    expect(settings).toMatchObject({ leavePeriod: { startMonth: 4, startDay: 1 }, leaveRules: { dayUnit: 'OUVRES' } });
  });
});
