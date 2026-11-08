// Programmes de recharge sur une vraie base : activation bornée, droits,
// snapshot gelé, clôture différée, isolation multi-tenant et idempotence.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, type AclRole, type LeaveType, type Organization, type Team, type User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { registerBeforeCommit } from '@/server/services/transactions';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import {
  catchUpRechargeOccurrence,
  createRechargeProgram,
  previewRechargeActivation,
  previewRechargeCatchUp,
  previewRechargeProgram,
  previewRechargeProgramEdit,
  runCurrentRecharges,
  runDueRecharges,
  setRechargeProgramStatus,
  updateRechargeProgram,
  type RechargeActor,
  type RechargeDraft,
} from '@/server/services/recharge-programs';

const hasDb = !!process.env.DATABASE_URL;
const RUN = `recharge-it-${Date.now()}`;

interface Tenant {
  organization: Organization;
  role: AclRole;
  actor: User;
  type: LeaveType;
  secondType: LeaveType;
  users: User[];
  team: Team;
}

const tenants: Tenant[] = [];

function at(date: string) {
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
}

async function makeTenant(label: string, options: { settings?: Record<string, unknown>; userCount?: number; withSecondType?: boolean; timezone?: string } = {}): Promise<Tenant> {
  const organization = await db.organization.create({
    data: {
      name: `${RUN}-${label}`,
      slug: `${RUN}-${label}`,
      settings: (options.settings ?? {}) as never,
      ...(options.timezone ? { timezone: options.timezone } : {}),
    },
  });
  const role = await db.aclRole.create({
    data: { organizationId: organization.id, name: `${RUN}-${label}-admin`, permissions: ['accrual.manage', 'balance.allocate'] },
  });
  const actor = await db.user.create({
    data: { organizationId: organization.id, email: `${RUN}-${label}-actor@test.local`, firstName: 'Admin', lastName: label },
  });
  await db.userAclRole.create({ data: { userId: actor.id, roleId: role.id } });
  const type = await db.leaveType.create({
    data: { organizationId: organization.id, code: `T-${label}`.slice(0, 20), label: `Type ${label}`, requiresBalance: true },
  });
  const secondType = options.withSecondType
    ? await db.leaveType.create({
      data: { organizationId: organization.id, code: `U-${label}`.slice(0, 20), label: `Type bis ${label}`, requiresBalance: true },
    })
    : type;
  const team = await db.team.create({ data: { organizationId: organization.id, name: `${RUN}-${label}-équipe` } });
  const users: User[] = [];
  for (let index = 0; index < (options.userCount ?? 2); index += 1) {
    users.push(await db.user.create({
      data: {
        organizationId: organization.id,
        email: `${RUN}-${label}-u${index + 1}@test.local`,
        firstName: `Personne${index + 1}`,
        lastName: label,
        ...(index === 0 ? { primaryTeamId: team.id } : {}),
      },
    }));
  }
  const tenant = { organization, role, actor, type, secondType, users, team };
  tenants.push(tenant);
  return tenant;
}

const actorOf = (tenant: Tenant): RechargeActor => ({ id: tenant.actor.id, organizationId: tenant.organization.id });

function draft(tenant: Tenant, overrides: Partial<RechargeDraft> = {}): RechargeDraft {
  return {
    name: `${RUN}-programme`,
    reason: 'Motif de test',
    leaveTypeId: tenant.type.id,
    cadence: 'MONTHLY',
    firstDate: '2026-01-15',
    dayOfMonth: 15,
    quantity: 2,
    scope: 'USERS',
    userIds: [tenant.users[0].id],
    ...overrides,
  };
}

async function createProgram(tenant: Tenant, overrides: Partial<RechargeDraft> = {}) {
  const input = draft(tenant, overrides);
  const preview = await previewRechargeProgram(actorOf(tenant), input);
  return createRechargeProgram(actorOf(tenant), input, preview.hash);
}

async function activateProgram(tenant: Tenant, id: string) {
  const preview = await previewRechargeActivation(actorOf(tenant), id);
  expect(preview.activationBlocked).toBeNull();
  expect(preview.hash).toBeTruthy();
  return setRechargeProgramStatus(actorOf(tenant), id, true, { previewHash: preview.hash });
}

async function ledgerCount(tenant: Tenant, programId: string, userId?: string): Promise<number> {
  return db.leaveBalanceTransaction.count({
    where: {
      sourceKey: { startsWith: `recharge:${programId}:` },
      account: { user: { organizationId: tenant.organization.id, ...(userId ? { id: userId } : {}) } },
    },
  });
}

async function ledgerQuantity(tenant: Tenant, programId: string, userId: string): Promise<number> {
  const rows = await db.leaveBalanceTransaction.findMany({
    where: {
      sourceKey: { startsWith: `recharge:${programId}:` },
      account: { userId },
    },
    select: { quantity: true },
  });
  return rows.reduce((sum, row) => sum + Number(row.quantity), 0);
}

async function run(tenant: Tenant, date: string) {
  at(date);
  return runDueRecharges(date, tenant.organization.id);
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
}

afterAll(async () => {
  vi.useRealTimers();
  for (const tenant of tenants) {
    const organizationId = tenant.organization.id;
    const userIds = tenant.users.map((user) => user.id);
    await db.rechargeRun.deleteMany({ where: { organizationId } });
    await db.rechargeProgram.deleteMany({ where: { organizationId } });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: { organizationId } } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: { organizationId } } });
    await db.closeoutRun.deleteMany({ where: { organizationId } });
    await db.leavePolicy.deleteMany({ where: { leaveType: { organizationId } } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.user.updateMany({ where: { organizationId }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { userId: { in: [tenant.actor.id, ...userIds] } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  }
});

// Injection déterministe d'une course « pause / révocation survenue entre la
// préparation et l'écriture » : le crochet s'exécute dans la transaction de
// préparation, juste avant son COMMIT, une seule fois et pour un seul programme.
// La pause ou la révocation est donc visible par la transaction d'écriture
// suivante (postOneBeneficiary), sans délai aléatoire ni thread parallèle.
type RaceInjection = { programId: string; mode: 'pause' | 'revoke' } | null;
let raceInjection: RaceInjection = null;
const raceHook = async (tx: Prisma.TransactionClient): Promise<void> => {
  if (!raceInjection) return;
  const { programId, mode } = raceInjection;
  const running = await tx.rechargeRun.findFirst({ where: { programId, status: 'RUNNING' }, select: { id: true } });
  if (!running) return;
  if (mode === 'pause') {
    await tx.rechargeProgram.update({ where: { id: programId }, data: { status: 'PAUSED' } });
  } else {
    const prog = await tx.rechargeProgram.findFirst({
      where: { id: programId },
      select: { activatedById: true, createdById: true },
    });
    const actorId = prog?.activatedById ?? prog?.createdById;
    if (actorId) {
      const roles = await tx.userAclRole.findMany({ where: { userId: actorId }, select: { roleId: true } });
      await tx.aclRole.updateMany({ where: { id: { in: roles.map((r) => r.roleId) } }, data: { permissions: [] } });
    }
  }
  raceInjection = null;
};
registerBeforeCommit(raceHook);

describe.skipIf(!hasDb)('programmes de recharge', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-01-10');
  });

  it('exige un aperçu serveur hashé, stable et borné au tenant', async () => {
    const tenant = await makeTenant('create');
    const input = draft(tenant);
    const first = await previewRechargeProgram(actorOf(tenant), input);
    expect(first.occurrences[0]).toBe('2026-01-15');
    expect(first.creditableCount).toBe(1);
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);

    await expectCode(createRechargeProgram(actorOf(tenant), input, '0'.repeat(64)), 'preview_stale');
    const created = await createRechargeProgram(actorOf(tenant), input, first.hash);
    expect(created.status).toBe('PAUSED');

    const tampered = await previewRechargeProgram(actorOf(tenant), input);
    await expectCode(
      createRechargeProgram(actorOf(tenant), { ...input, quantity: 3 }, tampered.hash),
      'preview_stale',
    );

    const teamPreview = await previewRechargeProgram(actorOf(tenant), draft(tenant, {
      name: `${RUN}-équipe`,
      scope: 'TEAM',
      teamId: tenant.team.id,
      userIds: null,
    }));
    expect(teamPreview.beneficiaryCount).toBe(1);

    const other = await makeTenant('create-other', { userCount: 1 });
    await expectCode(
      previewRechargeProgram(actorOf(tenant), draft(tenant, {
        name: `${RUN}-étranger`,
        userIds: [other.users[0].id],
      })),
      'invalid_scope',
    );
    await expectCode(
      previewRechargeProgramEdit(actorOf(tenant), created.id, draft(tenant, {
        name: `${RUN}-étranger-édition`,
        userIds: [other.users[0].id],
      })),
      'invalid_scope',
    );
  });

  it('fige l’historique et le calendrier après une exécution', async () => {
    const tenant = await makeTenant('edit');
    const program = await createProgram(tenant, {
      scope: 'USERS',
      userIds: [tenant.users[0].id, tenant.users[1].id],
      quantity: 2,
    });
    at('2026-01-15');
    await activateProgram(tenant, program.id);
    const january = await run(tenant, '2026-01-15');
    expect(january.posted).toBe(2);
    expect(await ledgerCount(tenant, program.id)).toBe(2);

    const lockedDraft = draft(tenant, { dayOfMonth: 16, firstDate: '2026-01-15' });
    const lockedPreview = await previewRechargeProgramEdit(actorOf(tenant), program.id, lockedDraft);
    expect(lockedPreview.hasRuns).toBe(true);
    expect(lockedPreview.calendarLocked).toBe(true);
    await expectCode(
      updateRechargeProgram(actorOf(tenant), program.id, lockedDraft, lockedPreview.hash),
      'calendar_locked',
    );

    const editable = draft(tenant, {
      name: `${RUN}-programme-édité`,
      quantity: 3,
      scope: 'USERS',
      userIds: [tenant.users[0].id],
    });
    const editPreview = await previewRechargeProgramEdit(actorOf(tenant), program.id, editable);
    expect(editPreview.calendarLocked).toBe(false);
    const updated = await updateRechargeProgram(actorOf(tenant), program.id, editable, editPreview.hash);
    expect(updated.version).toBe(2);

    const late = await db.user.create({
      data: { organizationId: tenant.organization.id, email: `${RUN}-edit-late@test.local`, firstName: 'Tardif', lastName: 'Entrant' },
    });
    tenant.users.push(late);
    await run(tenant, '2026-01-15');
    expect(await ledgerCount(tenant, program.id)).toBe(2);

    const february = await run(tenant, '2026-02-15');
    expect(february.posted).toBe(1);
    expect(await ledgerQuantity(tenant, program.id, tenant.users[0].id)).toBe(5);
    expect(await ledgerQuantity(tenant, program.id, tenant.users[1].id)).toBe(2);
    const febRun = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate: '2026-02-15' } },
    });
    expect(febRun.programVersion).toBe(2);
    expect(Number(febRun.quantity)).toBe(3);
    expect(febRun.beneficiaryIds).toEqual([tenant.users[0].id]);
  });

  it('signale puis permet de retirer une personne désactivée d’une sélection', async () => {
    const tenant = await makeTenant('inactive');
    at('2026-01-10');
    const program = await createProgram(tenant, {
      scope: 'USERS',
      userIds: [tenant.users[0].id, tenant.users[1].id],
    });
    await db.user.update({ where: { id: tenant.users[1].id }, data: { status: 'DISABLED' } });

    const withInactive = draft(tenant, {
      userIds: [tenant.users[0].id, tenant.users[1].id],
    });
    const preview = await previewRechargeProgramEdit(actorOf(tenant), program.id, withInactive);
    expect(preview.ignored.some((item) => item.name.includes('Personne2'))).toBe(true);
    expect(preview.hash).toBeTruthy();
    if (!preview.hash) throw new Error('aperçu d’édition sans empreinte');
    const kept = await updateRechargeProgram(actorOf(tenant), program.id, withInactive, preview.hash);
    expect(kept.version).toBe(2);

    const withoutInactive = draft(tenant, { userIds: [tenant.users[0].id] });
    const removalPreview = await previewRechargeProgramEdit(actorOf(tenant), program.id, withoutInactive);
    expect(removalPreview.beneficiaryCount).toBe(1);
    expect(removalPreview.ignored).toHaveLength(0);
    const updated = await updateRechargeProgram(actorOf(tenant), program.id, withoutInactive, removalPreview.hash);
    expect(updated.version).toBe(3);
  });

  it('borne l’activation à sa date d’effet et refuse une ponctuelle passée', async () => {
    const tenant = await makeTenant('activation');
    at('2026-01-10');
    const program = await createProgram(tenant, { quantity: 2 });
    at('2026-10-21');

    const preview = await previewRechargeActivation(actorOf(tenant), program.id);
    expect(preview.activationEffectiveDate).toBe('2026-10-21');
    expect(preview.occurrences[0]).toBe('2026-11-15');
    expect(preview.skippedPast).toBe(10);
    await expectCode(setRechargeProgramStatus(actorOf(tenant), program.id, true, { previewHash: '' }), 'preview_stale');
    await setRechargeProgramStatus(actorOf(tenant), program.id, true, { previewHash: preview.hash });

    expect((await run(tenant, '2026-10-21')).posted).toBe(0);
    expect(await ledgerCount(tenant, program.id)).toBe(0);
    expect((await run(tenant, '2026-11-15')).posted).toBe(1);
    expect(await ledgerCount(tenant, program.id)).toBe(1);

    await setRechargeProgramStatus(actorOf(tenant), program.id, false);
    expect((await run(tenant, '2026-12-15')).posted).toBe(0);
    expect(await ledgerCount(tenant, program.id)).toBe(1);

    at('2026-12-20');
    const resumed = await previewRechargeActivation(actorOf(tenant), program.id);
    expect(resumed.activationEffectiveDate).toBe('2026-12-20');
    expect(resumed.pastOccurrences).toContain('2026-12-15');
    await setRechargeProgramStatus(actorOf(tenant), program.id, true, { previewHash: resumed.hash });
    expect((await run(tenant, '2026-12-20')).posted).toBe(0);
    expect(await ledgerCount(tenant, program.id)).toBe(1);
    expect((await run(tenant, '2027-01-15')).posted).toBe(1);
    expect(await ledgerCount(tenant, program.id)).toBe(2);
    expect(await db.rechargeRun.count({ where: { programId: program.id, occurrenceDate: '2026-12-15' } })).toBe(0);

    const once = await createProgram(tenant, {
      name: `${RUN}-ponctuelle-passée`,
      cadence: 'ONCE',
      firstDate: '2026-01-05',
      dayOfMonth: null,
      userIds: [tenant.users[0].id],
    });
    const blocked = await previewRechargeActivation(actorOf(tenant), once.id);
    expect(blocked.activationBlocked?.code).toBe('once_past');
    expect(blocked.hash).toBeNull();
    await expectCode(setRechargeProgramStatus(actorOf(tenant), once.id, true, { previewHash: null }), 'once_past');
  });

  it('suspend un programme dont le type ou les droits ont changé, sans bloquer les autres', async () => {
    const tenant = await makeTenant('isolation', { withSecondType: true });
    at('2026-01-15');
    const first = await createProgram(tenant, { name: `${RUN}-isol-1`, userIds: [tenant.users[0].id] });
    const second = await createProgram(tenant, {
      name: `${RUN}-isol-2`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[0].id],
    });
    await activateProgram(tenant, first.id);
    await activateProgram(tenant, second.id);
    await db.leaveType.update({ where: { id: tenant.type.id }, data: { active: false } });

    const firstRun = await run(tenant, '2026-01-15');
    expect(firstRun.posted).toBeGreaterThanOrEqual(1);
    expect((await db.rechargeProgram.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('PAUSED');
    expect((await db.rechargeProgram.findUniqueOrThrow({ where: { id: second.id } })).status).toBe('ACTIVE');
    expect(await ledgerCount(tenant, first.id)).toBe(0);
    expect(await ledgerCount(tenant, second.id)).toBe(1);
    expect(await db.auditEvent.count({ where: { organizationId: tenant.organization.id, action: 'recharge.suspend', subjectId: first.id } })).toBe(1);

    const third = await createProgram(tenant, {
      name: `${RUN}-isol-3`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[1].id],
    });
    const fourth = await createProgram(tenant, {
      name: `${RUN}-isol-4`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[1].id],
    });
    await activateProgram(tenant, third.id);

    await db.aclRole.update({ where: { id: tenant.role.id }, data: { permissions: ['accrual.manage'] } });
    await expectCode(previewRechargeActivation(actorOf(tenant), fourth.id), 'forbidden');
    await run(tenant, '2026-01-15');
    expect((await db.rechargeProgram.findUniqueOrThrow({ where: { id: third.id } })).status).toBe('PAUSED');
    expect(await ledgerCount(tenant, third.id)).toBe(0);
    expect(await db.auditEvent.count({
      where: { organizationId: tenant.organization.id, action: 'recharge.suspend', subjectId: third.id, data: { path: ['reason'], equals: 'rights_revoked' } },
    })).toBe(1);
  });

  it('ignore les comptes gelés/verrouillés et diffère une clôture en cours', async () => {
    const tenant = await makeTenant('closeout', { userCount: 3, withSecondType: true });
    at('2026-01-15');
    await db.leaveBalanceAccount.create({
      data: {
        userId: tenant.users[0].id, leaveTypeId: tenant.type.id,
        periodStart: '2026-01-01', periodEnd: '2026-12-31', frozen: true, frozenAt: new Date(),
      },
    });
    await db.leaveBalanceAccount.create({
      data: {
        userId: tenant.users[1].id, leaveTypeId: tenant.type.id,
        periodStart: '2026-01-01', periodEnd: '2026-12-31', locked: true, lockedAt: new Date(),
      },
    });
    const frozenProgram = await createProgram(tenant, {
      name: `${RUN}-gelés`, scope: 'USERS', userIds: [tenant.users[0].id, tenant.users[1].id],
    });
    await activateProgram(tenant, frozenProgram.id);
    await run(tenant, '2026-01-15');
    const frozenRun = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: frozenProgram.id, occurrenceDate: '2026-01-15' } },
    });
    expect(frozenRun.status).toBe('COMPLETED');
    expect(frozenRun.skipped).toBe(2);
    expect(await ledgerCount(tenant, frozenProgram.id)).toBe(0);

    await db.closeoutRun.create({ data: { organizationId: tenant.organization.id, year: 2026, status: 'PENDING' } });
    const deferredProgram = await createProgram(tenant, {
      name: `${RUN}-différé`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[2].id],
    });
    await activateProgram(tenant, deferredProgram.id);
    await run(tenant, '2026-01-15');
    const deferred = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: deferredProgram.id, occurrenceDate: '2026-01-15' } },
    });
    expect(deferred.status).toBe('DEFERRED');
    expect(await ledgerCount(tenant, deferredProgram.id)).toBe(0);

    await db.closeoutRun.update({ where: { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } }, data: { status: 'FAILED' } });
    await run(tenant, '2026-01-15');
    const replayed = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: deferredProgram.id, occurrenceDate: '2026-01-15' } },
    });
    expect(replayed.id).toBe(deferred.id);
    expect(['POSTED', 'PARTIAL']).toContain(replayed.status);
    expect(replayed.posted).toBe(1);
    expect(await ledgerCount(tenant, deferredProgram.id)).toBe(1);

    await db.closeoutRun.update({ where: { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } }, data: { status: 'COMPLETED' } });
    const closedProgram = await createProgram(tenant, {
      name: `${RUN}-clos`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[2].id],
    });
    await activateProgram(tenant, closedProgram.id);
    await run(tenant, '2026-02-15');
    const closed = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: closedProgram.id, occurrenceDate: '2026-02-15' } },
    });
    expect(closed.status).toBe('COMPLETED');
    expect(await ledgerCount(tenant, closedProgram.id)).toBe(0);

    const stale = await createProgram(tenant, {
      name: `${RUN}-différé-clos`,
      leaveTypeId: tenant.secondType.id,
      userIds: [tenant.users[2].id],
    });
    await activateProgram(tenant, stale.id);
    await db.rechargeRun.create({
      data: {
        programId: stale.id,
        organizationId: tenant.organization.id,
        occurrenceDate: '2026-04-15',
        programVersion: 1,
        status: 'DEFERRED',
        posted: 0,
        quantity: 2,
        beneficiaryIds: [tenant.users[2].id],
        skippedIds: [],
      },
    });
    await run(tenant, '2026-04-15');
    const staleRun = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: stale.id, occurrenceDate: '2026-04-15' } },
    });
    expect(staleRun.status).toBe('COMPLETED');
    expect(await ledgerCount(tenant, stale.id)).toBe(0);
  });

  it('refuse le rattrapage pendant ou après la clôture', async () => {
    const tenant = await makeTenant('catchup-closeout');
    at('2026-01-15');
    const program = await createProgram(tenant, { userIds: [tenant.users[0].id] });
    await activateProgram(tenant, program.id);
    await db.rechargeRun.create({
      data: {
        programId: program.id,
        organizationId: tenant.organization.id,
        occurrenceDate: '2026-01-15',
        programVersion: 1,
        status: 'PARTIAL',
        posted: 0,
        quantity: 2,
        beneficiaryIds: [tenant.users[0].id],
        skippedIds: [],
      },
    });
    const closeoutKey = { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } };
    await db.closeoutRun.create({ data: { organizationId: tenant.organization.id, year: 2026, status: 'PENDING' } });
    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15'), 'period_closing');
    await db.closeoutRun.update({ where: closeoutKey, data: { status: 'COMPLETED' } });
    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15'), 'period_closed');
  });

  it('rattrape uniquement les écritures manquantes du périmètre gelé', async () => {
    const tenant = await makeTenant('catchup');
    at('2026-01-15');
    const program = await createProgram(tenant, { quantity: 2, userIds: [tenant.users[0].id] });
    await activateProgram(tenant, program.id);
    await db.rechargeRun.create({
      data: {
        programId: program.id,
        organizationId: tenant.organization.id,
        occurrenceDate: '2026-01-15',
        programVersion: 1,
        status: 'PARTIAL',
        posted: 0,
        quantity: 2,
        beneficiaryIds: [tenant.users[0].id],
        skippedIds: [],
      },
    });
    const late = await db.user.create({
      data: { organizationId: tenant.organization.id, email: `${RUN}-catchup-late@test.local`, firstName: 'Entrant', lastName: 'Tardif' },
    });
    tenant.users.push(late);
    await db.rechargeProgram.update({
      where: { id: program.id },
      data: { quantity: 3, version: { increment: 1 }, userIds: [late.id] },
    });

    const preview = await previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15');
    expect(preview.missing.map((user) => user.id)).toEqual([tenant.users[0].id]);
    expect(preview.quantity).toBe(2);
    expect(preview.hash).toBeTruthy();
    if (!preview.hash) throw new Error('aperçu de rattrapage sans empreinte');
    await expectCode(
      catchUpRechargeOccurrence(actorOf(tenant), program.id, '2026-01-15', '0'.repeat(64)),
      'preview_stale',
    );

    await setRechargeProgramStatus(actorOf(tenant), program.id, false);
    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15'), 'program_paused');
    await db.rechargeProgram.update({ where: { id: program.id }, data: { status: 'ACTIVE' } });

    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-16'), 'invalid_occurrence');
    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-02-15'), 'invalid_occurrence');

    const outcome = await catchUpRechargeOccurrence(actorOf(tenant), program.id, '2026-01-15', preview.hash);
    expect(outcome.posted).toBe(1);
    expect(await ledgerQuantity(tenant, program.id, tenant.users[0].id)).toBe(2);
    expect(await ledgerQuantity(tenant, program.id, late.id)).toBe(0);
    const runRow = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate: '2026-01-15' } },
    });
    expect(runRow.status).toBe('POSTED');
    expect(runRow.programVersion).toBe(1);
    expect(Number(runRow.quantity)).toBe(2);

    await expectCode(previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15'), 'run_terminal');
    await expectCode(
      catchUpRechargeOccurrence(actorOf(tenant), program.id, '2026-01-15', '0'.repeat(64)),
      'run_terminal',
    );
  });

  it('invalide un rattrapage si un compte se verrouille après l’aperçu', async () => {
    const tenant = await makeTenant('catchup-lock');
    at('2026-01-15');
    const program = await createProgram(tenant, { quantity: 2, userIds: [tenant.users[0].id, tenant.users[1].id] });
    await activateProgram(tenant, program.id);
    await db.rechargeRun.create({
      data: {
        programId: program.id,
        organizationId: tenant.organization.id,
        occurrenceDate: '2026-01-15',
        programVersion: 1,
        status: 'PARTIAL',
        posted: 0,
        quantity: 2,
        beneficiaryIds: [tenant.users[0].id, tenant.users[1].id],
        skippedIds: [],
        leaveTypeId: tenant.type.id,
        accountYear: 2026,
      },
    });
    const preview = await previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15');
    expect([...preview.creditable.map((u) => u.id)].sort()).toEqual([tenant.users[0].id, tenant.users[1].id].sort());
    if (!preview.hash) throw new Error('aperçu de rattrapage attendu');

    // Le compte de la deuxième personne se verrouille APRÈS l'aperçu : l'empreinte
    // liée à l'éligibilité change, la confirmation doit être refusée sans écriture.
    await db.leaveBalanceAccount.create({
      data: {
        userId: tenant.users[1].id, leaveTypeId: tenant.type.id,
        periodStart: '2026-01-01', periodEnd: '2026-12-31', locked: true, lockedAt: new Date(),
      },
    });
    await expectCode(
      catchUpRechargeOccurrence(actorOf(tenant), program.id, '2026-01-15', preview.hash),
      'preview_stale',
    );
    expect(await ledgerCount(tenant, program.id)).toBe(0);
  });

  it('conserve le type de congé figé après modification du programme différé', async () => {
    const tenant = await makeTenant('review-type-snapshot', { withSecondType: true });
    at('2026-01-15');
    const program = await createProgram(tenant, { reason: null });
    await activateProgram(tenant, program.id);
    await db.closeoutRun.create({ data: { organizationId: tenant.organization.id, year: 2026, status: 'PENDING' } });
    await run(tenant, '2026-01-15');
    const changed = draft(tenant, { leaveTypeId: tenant.secondType.id, quantity: 3, reason: 'Motif réservé aux occurrences futures' });
    const preview = await previewRechargeProgramEdit(actorOf(tenant), program.id, changed);
    await updateRechargeProgram(actorOf(tenant), program.id, changed, preview.hash);
    await db.closeoutRun.update({ where: { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } }, data: { status: 'FAILED' } });
    await run(tenant, '2026-01-15');
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: `recharge:${program.id}:2026-01-15:` } },
      select: { quantity: true, account: { select: { leaveTypeId: true } } },
    });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].quantity)).toBe(2);
    expect(rows[0].account.leaveTypeId).toBe(tenant.type.id);
    const runRow = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate: '2026-01-15' } },
    });
    expect(runRow.reason).toBeNull();
  });

  it('reprend les comptes temporairement verrouillés pendant une clôture échouée', async () => {
    const tenant = await makeTenant('review-pending-lock');
    at('2026-01-15');
    const program = await createProgram(tenant);
    await activateProgram(tenant, program.id);
    const account = await db.leaveBalanceAccount.create({ data: {
      userId: tenant.users[0].id, leaveTypeId: tenant.type.id,
      periodStart: '2026-01-01', periodEnd: '2026-12-31', locked: true, lockedAt: new Date(),
    } });
    await db.closeoutRun.create({ data: { organizationId: tenant.organization.id, year: 2026, status: 'PENDING' } });
    await run(tenant, '2026-01-15');
    expect(await ledgerCount(tenant, program.id)).toBe(0);
    await db.closeoutRun.update({ where: { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } }, data: { status: 'FAILED' } });
    await db.leaveBalanceAccount.update({ where: { id: account.id }, data: { locked: false, lockedAt: null } });
    await run(tenant, '2026-01-15');
    expect(await ledgerCount(tenant, program.id)).toBe(1);
    expect(await ledgerQuantity(tenant, program.id, tenant.users[0].id)).toBe(2);
  });

  it('permet un rattrapage explicite antérieur à une reprise sans rattrapage automatique', async () => {
    const tenant = await makeTenant('review-explicit-resume');
    at('2026-01-15');
    const program = await createProgram(tenant);
    await activateProgram(tenant, program.id);
    await db.closeoutRun.create({ data: { organizationId: tenant.organization.id, year: 2026, status: 'PENDING' } });
    await run(tenant, '2026-01-15');
    await setRechargeProgramStatus(actorOf(tenant), program.id, false);
    await db.closeoutRun.update({ where: { organizationId_year: { organizationId: tenant.organization.id, year: 2026 } }, data: { status: 'FAILED' } });
    at('2026-01-20');
    await activateProgram(tenant, program.id);
    await run(tenant, '2026-01-20');
    expect(await ledgerCount(tenant, program.id)).toBe(0);
    const preview = await previewRechargeCatchUp(actorOf(tenant), program.id, '2026-01-15');
    expect(preview.creditable.map((user) => user.id)).toEqual([tenant.users[0].id]);
    if (!preview.hash) throw new Error('aperçu explicite attendu');
    await catchUpRechargeOccurrence(actorOf(tenant), program.id, '2026-01-15', preview.hash);
    expect(await ledgerCount(tenant, program.id)).toBe(1);
  });

  it('utilise la période de congés de l’organisation (juin → mai)', async () => {
    const tenant = await makeTenant('periode', { settings: { leavePeriod: { startMonth: 6, startDay: 1 } } });
    at('2026-07-10');
    const program = await createProgram(tenant, { firstDate: '2026-07-15', dayOfMonth: 15 });
    await activateProgram(tenant, program.id);
    await run(tenant, '2026-07-15');
    const account = await db.leaveBalanceAccount.findFirstOrThrow({
      where: { userId: tenant.users[0].id, leaveTypeId: tenant.type.id },
      select: { periodStart: true, periodEnd: true },
    });
    expect(account).toEqual({ periodStart: '2026-06-01', periodEnd: '2027-05-31' });
  });

  it('reste idempotent sous deux workers concurrents', async () => {
    const tenant = await makeTenant('concurrent');
    at('2026-01-15');
    const program = await createProgram(tenant, { userIds: [tenant.users[0].id] });
    await activateProgram(tenant, program.id);
    const [left, right] = await Promise.all([
      runDueRecharges('2026-01-15', tenant.organization.id),
      runDueRecharges('2026-01-15', tenant.organization.id),
    ]);
    expect(left.posted + right.posted).toBe(1);
    expect(await ledgerCount(tenant, program.id)).toBe(1);
    expect(await ledgerCount(tenant, program.id, tenant.users[0].id)).toBe(1);
    expect(await db.rechargeRun.count({ where: { programId: program.id, occurrenceDate: '2026-01-15' } })).toBe(1);
    expect(left.programsFailed + right.programsFailed).toBe(0);
  });

  it('relit le programme à la préparation : édition entre la liste du worker et prepareOccurrence', async () => {
    const tenant = await makeTenant('race-prepare', { withSecondType: true });
    at('2026-01-15');
    const program = await createProgram(tenant, { userIds: [tenant.users[0].id], quantity: 2 });
    await activateProgram(tenant, program.id);

    // La liste du worker est lue par runDueRecharges via findMany ; on insère
    // l'édition (type + quantité + version) juste APRÈS cette lecture, donc le
    // run neuf doit refléter les valeurs réellement relues par la préparation.
    const originalFindMany = db.rechargeProgram.findMany.bind(db.rechargeProgram);
    let didEdit = false;
    const spy = vi.spyOn(db.rechargeProgram, 'findMany').mockImplementation((async (args: never) => {
      const rows = await originalFindMany(args as never);
      if (!didEdit && Array.isArray(rows) && rows.some((row) => (row as { id?: string }).id === program.id)) {
        didEdit = true;
        await db.rechargeProgram.update({
          where: { id: program.id },
          data: { leaveTypeId: tenant.secondType.id, quantity: 3, version: { increment: 1 } },
        });
      }
      return rows;
    }) as typeof db.rechargeProgram.findMany);
    try {
      await run(tenant, '2026-01-15');
    } finally {
      spy.mockRestore();
    }
    expect(didEdit).toBe(true);

    const runRow = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate: '2026-01-15' } },
    });
    expect(runRow.leaveTypeId).toBe(tenant.secondType.id);
    expect(Number(runRow.quantity)).toBe(3);
    expect(runRow.programVersion).toBe(2);
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: `recharge:${program.id}:2026-01-15:` } },
      select: { quantity: true, account: { select: { leaveTypeId: true } } },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].account.leaveTypeId).toBe(tenant.secondType.id);
    expect(Number(rows[0].quantity)).toBe(3);
  });

  it('arrête les crédits si le programme est mis en pause entre préparation et écriture', async () => {
    const tenant = await makeTenant('race-pause');
    at('2026-01-15');
    const program = await createProgram(tenant, { userIds: [tenant.users[0].id] });
    await activateProgram(tenant, program.id);

    raceInjection = { programId: program.id, mode: 'pause' };
    try {
      await run(tenant, '2026-01-15');
    } finally {
      raceInjection = null;
    }
    expect(await ledgerCount(tenant, program.id)).toBe(0);
    const runRow = await db.rechargeRun.findUniqueOrThrow({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate: '2026-01-15' } },
    });
    expect(runRow.status).toBe('FAILED');
    expect((await db.rechargeProgram.findUniqueOrThrow({ where: { id: program.id } })).status).toBe('PAUSED');
  });

  it('suspend le programme si les droits sont révoqués entre préparation et écriture', async () => {
    const tenant = await makeTenant('race-revoke');
    at('2026-01-15');
    const program = await createProgram(tenant, { userIds: [tenant.users[0].id] });
    await activateProgram(tenant, program.id);

    raceInjection = { programId: program.id, mode: 'revoke' };
    try {
      await run(tenant, '2026-01-15');
    } finally {
      raceInjection = null;
    }
    expect(await ledgerCount(tenant, program.id)).toBe(0);
    expect((await db.rechargeProgram.findUniqueOrThrow({ where: { id: program.id } })).status).toBe('PAUSED');
    expect(await db.auditEvent.count({
      where: {
        organizationId: tenant.organization.id,
        action: 'recharge.suspend',
        subjectId: program.id,
        data: { path: ['reason'], equals: 'rights_revoked' },
      },
    })).toBe(1);
  });

  it('isole la défaillance d’une organisation sans bloquer les suivantes', async () => {
    const bad = await makeTenant('iso-bad');
    at('2026-01-15');
    const badProgram = await createProgram(bad, { userIds: [bad.users[0].id] });
    await activateProgram(bad, badProgram.id);
    // Le fuseau n'est corrompu qu'après activation : la création passe, mais
    // runCurrentRecharges lève sur ce tenant et doit passer au suivant.
    await db.organization.update({ where: { id: bad.organization.id }, data: { timezone: 'Not/AZone' } });

    const good = await makeTenant('iso-good');
    const goodProgram = await createProgram(good, { userIds: [good.users[0].id] });
    await activateProgram(good, goodProgram.id);

    const totals = await runCurrentRecharges();
    expect(totals.programsFailed).toBeGreaterThanOrEqual(1);
    expect(await ledgerCount(bad, badProgram.id)).toBe(0);
    expect(await ledgerCount(good, goodProgram.id)).toBe(1);
  });
});
