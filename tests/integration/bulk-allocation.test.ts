import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import {
  allocateBulkAction,
  previewBulkAllocateAction,
} from '@/app/(app)/admin/actions';
import { bulkAllocationSourceKeyPrefix } from '@/server/domain/bulk-allocation';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  requireUser: auth.requireUser,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `bulk-alloc-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;
// Exercice juin-mai : le défaut et les bornes doivent suivre la configuration,
// sans supposer janvier-décembre.
const PERIOD_YEAR = 2026;
const PERIOD_START = '2026-06-01';
const PERIOD_END = '2027-05-31';

describe.skipIf(!hasDb)('Allocation groupée — aperçu, date N+1, éligibilité, idempotence, tenant', () => {
  let orgId = '';
  let otherOrgId = '';
  let otherLeaveTypeId = '';
  let admin: User;
  let leaveTypeId = '';
  let teamId = '';
  let emp1Id = '';
  let emp2Id = '';
  let aclRoleId = '';

  const base = () => ({
    leaveTypeId,
    year: PERIOD_YEAR,
    quantity: 5,
    reason: 'Allocation test',
    teamId,
    clientRequestId: '',
  });

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T12:00:00Z'));
    orgId = (await db.organization.create({
      data: {
        name: `${RUN}-a`, slug: `${RUN}-a`,
        settings: { leavePeriod: { startMonth: 6, startDay: 1 } },
      },
    })).id;
    otherOrgId = (await db.organization.create({ data: { name: `${RUN}-b`, slug: `${RUN}-b` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const role = await db.aclRole.create({
      data: { organizationId: orgId, name: 'Admin soldes', permissions: ['balance.allocate'] },
    });
    aclRoleId = role.id;
    admin = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Admin', status: 'ACTIVE' },
    });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    const emp1 = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-e1@test.local`, firstName: 'Eve', lastName: 'Un', status: 'ACTIVE' },
    });
    const emp2 = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-e2@test.local`, firstName: 'Eve', lastName: 'Deux', status: 'ACTIVE' },
    });
    emp1Id = emp1.id;
    emp2Id = emp2.id;
    const leaveType = await db.leaveType.create({
      data: { organizationId: orgId, code: 'BULK', label: 'Bulk', requiresBalance: true },
    });
    leaveTypeId = leaveType.id;
    const team = await db.team.create({ data: { organizationId: orgId, name: 'BulkTeam' } });
    teamId = team.id;
    await db.teamMembership.createMany({ data: [{ teamId, userId: emp1Id }, { teamId, userId: emp2Id }] });
    const otherLeaveType = await db.leaveType.create({
      data: { organizationId: otherOrgId, code: 'OTHER', label: 'Autre', requiresBalance: true },
    });
    otherLeaveTypeId = otherLeaveType.id;
    auth.requireUser.mockResolvedValue(admin);
  });

  beforeEach(async () => {
    if (!orgId) return;
    await withTestLedgerCleanup(async (tx) => {
      await tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: { organizationId: orgId } } } });
      await tx.leaveBalanceAccount.deleteMany({ where: { user: { organizationId: orgId } } });
      await tx.closeoutRun.deleteMany({ where: { organizationId: orgId } });
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.closeoutRun.deleteMany({ where: inOrg });
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.teamMembership.deleteMany({ where: { team: { organizationId: orgId } } });
    await db.team.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
    if (otherOrgId) {
      await db.leaveType.deleteMany({ where: { organizationId: otherOrgId } });
      await db.organization.delete({ where: { id: otherOrgId } });
    }
  });

  const countWrites = (clientRequestId: string) => db.leaveBalanceTransaction.count({
    where: { sourceKey: { startsWith: bulkAllocationSourceKeyPrefix({ organizationId: orgId, actorId: admin.id, clientRequestId }) } },
  });

  async function createAccount(userId: string, options: { frozen?: boolean; locked?: boolean; periodEnd?: string } = {}) {
    return db.leaveBalanceAccount.create({
      data: {
        userId,
        leaveTypeId,
        periodStart: PERIOD_START,
        periodEnd: options.periodEnd ?? PERIOD_END,
        frozen: options.frozen ?? false,
        locked: options.locked ?? false,
        lockedAt: options.locked ? new Date() : null,
      },
    });
  }

  it('l’aperçu liste les bénéficiaires, le total et un hash, sans écrire', async () => {
    const res = await previewBulkAllocateAction({ ...base(), clientRequestId: randomUUID() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preview.beneficiaries).toHaveLength(2);
    expect(res.preview.total).toBe(10);
    expect(res.preview.effectiveDate).toBe('2026-10-23');
    expect(res.preview.previewHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: orgId } } } })).toBe(0);
  });

  it('confirme avec le hash d’aperçu puis rejoue sans double écriture', async () => {
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const first = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(first.ok).toBe(true);
    expect(await countWrites(clientRequestId)).toBe(2);
    const replay = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.message).toContain('déjà enregistrée');
    expect(await countWrites(clientRequestId)).toBe(2);
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: bulkAllocationSourceKeyPrefix({ organizationId: orgId, actorId: admin.id, clientRequestId }) } },
      select: { type: true, quantity: true, effectiveDate: true, createdById: true },
    });
    expect(rows.every((row) => row.type === 'ALLOCATION' && Number(row.quantity) === 5 && row.createdById === admin.id)).toBe(true);
    expect(rows.map((row) => row.effectiveDate)).toEqual(['2026-10-23', '2026-10-23']);
  });

  it('refuse un hash d’aperçu falsifié', async () => {
    const clientRequestId = randomUUID();
    const res = await allocateBulkAction({ ...base(), clientRequestId, previewHash: '0'.repeat(64) });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('aperçu') });
  });

  it('refuse de réutiliser le clientRequestId avec une autre saisie', async () => {
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    const ok = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(ok.ok).toBe(true);
    // Même clientRequestId, quantité différente : le hash de l'aperçu de la
    // nouvelle saisie ne correspond pas aux écritures déjà posées → refus.
    const previewTampered = await previewBulkAllocateAction({ ...base(), quantity: 6, clientRequestId });
    if (!previewTampered.ok) throw new Error('aperçu attendu');
    const tampered = await allocateBulkAction({ ...base(), quantity: 6, clientRequestId, previewHash: previewTampered.preview.previewHash });
    expect(tampered).toMatchObject({ ok: false, error: expect.stringContaining('autre saisie') });
    expect(await countWrites(clientRequestId)).toBe(2);
  });

  it('rejoue sans doublon deux confirmations concurrentes de la même soumission', async () => {
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    const input = { ...base(), clientRequestId, previewHash: preview.preview.previewHash };
    const [first, second] = await Promise.all([allocateBulkAction(input), allocateBulkAction(input)]);
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(await countWrites(clientRequestId)).toBe(2);
  });

  it('accepte une seule saisie lors de confirmations concurrentes différentes avec le même identifiant', async () => {
    const clientRequestId = randomUUID();
    const inputs = await Promise.all([5, 7].map(async (quantity) => {
      const input = { ...base(), quantity, clientRequestId };
      const preview = await previewBulkAllocateAction(input);
      if (!preview.ok) throw new Error('aperçu attendu');
      return { ...input, previewHash: preview.preview.previewHash };
    }));
    const results = await Promise.all(inputs.map((input) => allocateBulkAction(input)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    expect(await countWrites(clientRequestId)).toBe(2);
    const winner = inputs[results.findIndex((result) => result.ok)];
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: bulkAllocationSourceKeyPrefix({ organizationId: orgId, actorId: admin.id, clientRequestId }) } },
      select: { quantity: true },
    });
    expect(rows.every((row) => Number(row.quantity) === winner.quantity)).toBe(true);
  });

  it('refuse une confirmation sans aperçu préalable', async () => {
    const res = await allocateBulkAction({ ...base(), clientRequestId: randomUUID() } as never);
    expect(res).toMatchObject({ ok: false });
  });

  it('refuse une date d’attribution hors exercice', async () => {
    const res = await previewBulkAllocateAction({ ...base(), clientRequestId: randomUUID(), effectiveDate: '1999-01-01' });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('exercice choisi') });
  });

  it('refuse une allocation ponctuelle datée dans le futur arbitraire (relève des programmes)', async () => {
    const res = await previewBulkAllocateAction({ ...base(), clientRequestId: randomUUID(), effectiveDate: '2027-01-15' });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('programme de recharge') });
  });

  it('préfinance N+1 à sa date de début (période juin-mai), implicitement et explicitement', async () => {
    const nextYear = PERIOD_YEAR + 1;
    const explicit = await previewBulkAllocateAction({
      ...base(), year: nextYear, effectiveDate: '2027-06-01', clientRequestId: randomUUID(),
    });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.preview.effectiveDate).toBe('2027-06-01');
    expect(explicit.preview.beneficiaries).toHaveLength(2);

    const implicit = await previewBulkAllocateAction({
      ...base(), year: nextYear, clientRequestId: randomUUID(),
    });
    expect(implicit.ok).toBe(true);
    if (!implicit.ok) return;
    expect(implicit.preview.effectiveDate).toBe('2027-06-01');

    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), year: nextYear, effectiveDate: '2027-06-01', clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    const confirmed = await allocateBulkAction({
      ...base(), year: nextYear, effectiveDate: '2027-06-01', clientRequestId, previewHash: preview.preview.previewHash,
    });
    expect(confirmed.ok).toBe(true);
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: bulkAllocationSourceKeyPrefix({ organizationId: orgId, actorId: admin.id, clientRequestId }) } },
      select: { effectiveDate: true },
    });
    expect(rows.map((row) => row.effectiveDate)).toEqual(['2027-06-01', '2027-06-01']);
  });

  it.each([
    ['gelé', { frozen: true }],
    ['verrouillé après clôture FAILED', { locked: true }],
  ])('ignore un compte %s sans faire échouer les crédits légitimes', async (_label, options) => {
    const locked = 'locked' in options && options.locked === true;
    if (locked) {
      await db.closeoutRun.create({
        data: { organizationId: orgId, year: PERIOD_YEAR, status: 'FAILED', actorId: admin.id, completedAt: new Date() },
      });
    }
    await createAccount(emp1Id, options);
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.creditableCount).toBe(1);
    expect(preview.preview.ignoredCount).toBe(1);
    expect(preview.preview.total).toBe(5);
    expect(preview.preview.beneficiaries.find((b) => b.id === emp1Id)?.skipReason).toContain('gelé ou verrouillé');

    const confirmed = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) expect(confirmed.message).toContain('gelé(s) ou verrouillé(s)');
    expect(await countWrites(clientRequestId)).toBe(1);
    const rows = await db.leaveBalanceTransaction.findMany({
      where: { sourceKey: { startsWith: bulkAllocationSourceKeyPrefix({ organizationId: orgId, actorId: admin.id, clientRequestId }) } },
      select: { account: { select: { userId: true } } },
    });
    expect(rows.map((row) => row.account.userId)).toEqual([emp2Id]);
  });

  it.each(['PENDING', 'COMPLETED'] as const)('refuse une clôture %s dès l’aperçu, sans écrire', async (status) => {
    await db.closeoutRun.create({
      data: { organizationId: orgId, year: PERIOD_YEAR, status, actorId: admin.id, completedAt: status === 'COMPLETED' ? new Date() : null },
    });
    const res = await previewBulkAllocateAction({ ...base(), clientRequestId: randomUUID() });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain(status === 'PENDING' ? 'en cours de clôture' : 'clos');
    }
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: orgId } } } })).toBe(0);
  });

  it('exige un nouvel aperçu si l’éligibilité change entre aperçu et confirmation', async () => {
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    // Le compte de la seconde bénéficiaire devient verrouillé après l'aperçu.
    await db.closeoutRun.create({
      data: { organizationId: orgId, year: PERIOD_YEAR, status: 'FAILED', actorId: admin.id, completedAt: new Date() },
    });
    await createAccount(emp2Id, { locked: true });
    const stale = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(stale).toMatchObject({ ok: false, error: expect.stringContaining('aperçu') });
    expect(await countWrites(clientRequestId)).toBe(0);

    const refreshed = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!refreshed.ok) throw new Error('aperçu attendu');
    expect(refreshed.preview.ignoredCount).toBe(1);
    const confirmed = await allocateBulkAction({ ...base(), clientRequestId, previewHash: refreshed.preview.previewHash });
    expect(confirmed.ok).toBe(true);
    expect(await countWrites(clientRequestId)).toBe(1);
  });

  it('refuse la confirmation si la permission est retirée après l’aperçu', async () => {
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    await db.userAclRole.deleteMany({ where: { userId: admin.id } });
    try {
      const res = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash })
        .catch(() => ({ ok: false as const, error: 'permission refusée' }));
      expect(res.ok).toBe(false);
      expect(await countWrites(clientRequestId)).toBe(0);
    } finally {
      await db.userAclRole.create({ data: { userId: admin.id, roleId: aclRoleId } });
    }
  });

  it('refuse une personne sélectionnée inactive', async () => {
    const inactive = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-inactive@test.local`, firstName: 'Ina', lastName: 'Active', status: 'DISABLED' },
    });
    const res = await previewBulkAllocateAction({
      ...base(), teamId: undefined, userIds: [emp1Id, inactive.id], clientRequestId: randomUUID(),
    });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('inactive') });
  });

  it('borne la lecture au tenant : un type d’une autre organisation est introuvable', async () => {
    const res = await previewBulkAllocateAction({ ...base(), leaveTypeId: otherLeaveTypeId, clientRequestId: randomUUID() });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('Type introuvable') });
  });

  it('annule tout le lot si l’écriture d’un bénéficiaire échoue (compte incohérent)', async () => {
    // Compte existant mais incohérent : ensureAccount refuse avant toute écriture
    // pour ce bénéficiaire ; la transaction doit annuler aussi le crédit de l'autre.
    await createAccount(emp2Id, { periodEnd: '2099-12-31' });
    const clientRequestId = randomUUID();
    const preview = await previewBulkAllocateAction({ ...base(), clientRequestId });
    if (!preview.ok) throw new Error('aperçu attendu');
    const res = await allocateBulkAction({ ...base(), clientRequestId, previewHash: preview.preview.previewHash });
    expect(res.ok).toBe(false);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId: orgId } } } })).toBe(0);
  });
});
