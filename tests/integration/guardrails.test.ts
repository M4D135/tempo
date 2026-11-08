import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Constat T2 : chaque bloc échoue si l'on applique le mutant indiqué,
// et passe sur le code actuel.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { withSerializable } from '@/server/services/transactions';
import { ensureAccount, getBalances, postTransaction } from '@/server/services/balances';
import { checkRateLimit, createSession, destroySession, getSessionUser, SESSION_COOKIE } from '@/server/auth';
import { assignRoleAction } from '@/app/(app)/admin/roles/actions';
import { allocateBulkAction, previewBulkAllocateAction } from '@/app/(app)/admin/actions';
import { todayISO } from '@/lib/dates';

// ── Mocks ────────────────────────────────────────────────────────────────────

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  requireUser: auth.requireUser,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

// Faux pot de cookies en mémoire pour next/headers (createSession/getSessionUser/destroySession)
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
  headers: async () => new Headers(),
}));

// ── Constantes et helpers ────────────────────────────────────────────────────

const RUN = `guardrails-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

// ── M1 : assignRoleAction protège le compte super-admin ──────────────────────

describe.skipIf(!hasDb)('M1 — assignRoleAction refuse de modifier un compte protégé', () => {
  let orgId = '';
  let admin: User;
  let superAdmin: User;
  let normalUser: User;
  let roleId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-1`, slug: `${RUN}-1` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const role = await db.aclRole.create({
      data: { organizationId: orgId, name: 'Admin rôles', permissions: ['role.manage'] },
    });
    roleId = role.id;
    admin = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Admin', status: 'ACTIVE' },
    });
    superAdmin = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-super@test.local`, firstName: 'Super', lastName: 'Admin', status: 'ACTIVE', isSuperAdmin: true },
    });
    normalUser = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-normal@test.local`, firstName: 'Normal', lastName: 'User', status: 'ACTIVE' },
    });
    await db.userAclRole.create({ data: { userId: admin.id, roleId } });
    auth.requireUser.mockResolvedValue(admin);
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('un admin non-super refuse d’assigner un rôle à un super-admin actif', async () => {
    const result = await assignRoleAction(superAdmin.id, roleId);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('compte protégé');
    const count = await db.userAclRole.count({ where: { userId: superAdmin.id } });
    expect(count).toBe(0);
  });

  it('sur un utilisateur ordinaire, l’assignation réussit', async () => {
    const result = await assignRoleAction(normalUser.id, roleId);
    expect(result.ok).toBe(true);
    const count = await db.userAclRole.count({ where: { userId: normalUser.id } });
    expect(count).toBe(1);
  });
});

// ── M3 : withSerializable sérialisable empêche le write skew ─────────────────

describe.skipIf(!hasDb)('M3 — withSerializable empêche le write skew (40001)', () => {
  let orgId = '';
  let userId = '';
  let barrierResolve: (() => void) | null = null;
  let barrierPromise: Promise<void> | null = null;

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-2`, slug: `${RUN}-2` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-skew@test.local`, firstName: 'Skew', lastName: 'User', status: 'ACTIVE' },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('deux écritures concurrentes sérialisables ne créent qu’une seule notification', async () => {
    const type = `skew-${Date.now()}`;
    // Barrière : les deux transactions attendent que l'autre ait fini sa lecture.
    barrierPromise = new Promise<void>((resolve) => { barrierResolve = resolve; });
    let readersDone = 0;
    const releaseBarrier = () => {
      readersDone++;
      if (readersDone >= 2 && barrierResolve) barrierResolve();
    };

    const runTx = async () => {
      return withSerializable(async (tx) => {
        const count = await tx.notification.count({ where: { userId, type } });
        releaseBarrier();
        await barrierPromise;
        if (count === 0) {
          await tx.notification.create({
            data: { userId, type, title: 'Skew', body: null, sourceKey: `skew:${Date.now()}:${Math.random()}` },
          });
        }
      });
    };

    await Promise.all([runTx(), runTx()]);

    const finalCount = await db.notification.count({ where: { userId, type } });
    expect(finalCount).toBe(1);
  }, 20_000);
});

// ── M4 : postTransaction valide le signe et la granularité ──────────────────

describe.skipIf(!hasDb)('M4 — postTransaction rejette les quantités invalides', () => {
  let orgId = '';
  let accountId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-3`, slug: `${RUN}-3` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-val@test.local`, firstName: 'Val', lastName: 'User', status: 'ACTIVE' },
    });
    const leaveType = await db.leaveType.create({
      data: { organizationId: orgId, code: 'VAL', label: 'Val', requiresBalance: false },
    });
    const account = await db.leaveBalanceAccount.create({
      data: { userId: user.id, leaveTypeId: leaveType.id, periodStart: `${new Date().getFullYear()}-01-01`, periodEnd: `${new Date().getFullYear()}-12-31` },
    });
    accountId = account.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('ALLOCATION avec quantité négative → invalid_sign', async () => {
    await expect(
      withSerializable(async (tx) => {
        await postTransaction(tx, { accountId, type: 'ALLOCATION', quantity: -2, effectiveDate: todayISO() });
      }),
    ).rejects.toThrow(/invalid_sign|Signe invalide/);
  });

  it('ALLOCATION avec quantité 0.3 → invalid_granularity', async () => {
    await expect(
      withSerializable(async (tx) => {
        await postTransaction(tx, { accountId, type: 'ALLOCATION', quantity: 0.3, effectiveDate: todayISO() });
      }),
    ).rejects.toThrow(/invalid_granularity|granularité/);
  });

  it('ALLOCATION avec quantité 0 → invalid_quantity', async () => {
    await expect(
      withSerializable(async (tx) => {
        await postTransaction(tx, { accountId, type: 'ALLOCATION', quantity: 0, effectiveDate: todayISO() });
      }),
    ).rejects.toThrow(/invalid_quantity|Quantité/);
  });

  it('aucune écriture n’est créée sur le compte après les rejets', async () => {
    const count = await db.leaveBalanceTransaction.count({ where: { accountId } });
    expect(count).toBe(0);
  });
});

// ── M6 : getSessionUser rejette une session expirée ──────────────────────────

describe.skipIf(!hasDb)('M6 — getSessionUser rejette une session expirée', () => {
  let orgId = '';
  let userId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-4`, slug: `${RUN}-4` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-exp@test.local`, firstName: 'Exp', lastName: 'User', status: 'ACTIVE' },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await db.session.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('une session expirée rend null et la ligne Session disparaît', async () => {
    jar.clear();
    await createSession(userId);
    // Rendre la session expirée en base
    const token = jar.get(SESSION_COOKIE)!;
    const hashedId = createHash('sha256').update(token).digest('hex');
    await db.session.update({
      where: { id: hashedId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const user = await getSessionUser();
    expect(user).toBeNull();
    const remaining = await db.session.count({ where: { id: hashedId } });
    expect(remaining).toBe(0);
  });
});

// ── M10 : getSessionUser rejette un utilisateur désactivé ────────────────────

describe.skipIf(!hasDb)('M10 — getSessionUser rejette un utilisateur désactivé', () => {
  let orgId = '';
  let userId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-5`, slug: `${RUN}-5` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-dis@test.local`, firstName: 'Dis', lastName: 'User', status: 'ACTIVE' },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await db.session.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('un utilisateur passé en DISABLED perd toutes ses sessions', async () => {
    jar.clear();
    await createSession(userId);
    await db.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
    const user = await getSessionUser();
    expect(user).toBeNull();
    const remaining = await db.session.count({ where: { userId } });
    expect(remaining).toBe(0);
  });
});

// ── M8 : allocateBulkAction est idempotent par clientRequestId ───────────────

describe.skipIf(!hasDb)('M8 — allocateBulkAction idempotent par clientRequestId', () => {
  let orgId = '';
  let admin: User;
  let employee: User;
  let leaveTypeId = '';
  let teamId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-6`, slug: `${RUN}-6` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const role = await db.aclRole.create({
      data: { organizationId: orgId, name: 'Admin soldes', permissions: ['balance.allocate'] },
    });
    admin = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-bulk-admin@test.local`, firstName: 'Bulk', lastName: 'Admin', status: 'ACTIVE' },
    });
    employee = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-bulk-emp@test.local`, firstName: 'Bulk', lastName: 'Emp', status: 'ACTIVE' },
    });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    const leaveType = await db.leaveType.create({
      data: { organizationId: orgId, code: 'BULK', label: 'Bulk', requiresBalance: true },
    });
    leaveTypeId = leaveType.id;
    const team = await db.team.create({
      data: { organizationId: orgId, name: 'BulkTeam' },
    });
    teamId = team.id;
    await db.teamMembership.create({ data: { teamId, userId: employee.id } });
    auth.requireUser.mockResolvedValue(admin);
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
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
  });

  it('deux appels avec le même clientRequestId ne créent qu’une seule ALLOCATION', async () => {
    const clientRequestId = randomUUID();
    const input = {
      leaveTypeId,
      year: new Date().getFullYear(),
      quantity: 5,
      reason: 'Test idempotence',
      teamId,
      clientRequestId,
    };
    const first = await previewBulkAllocateAction(input);
    if (!first.ok) throw new Error(first.error);
    const submission = { ...input, previewHash: first.preview.previewHash };
    const allocated = await allocateBulkAction(submission);
    expect(allocated.ok).toBe(true);
    const second = await allocateBulkAction(submission);
    expect(second.ok).toBe(true);
    const allocations = await db.leaveBalanceTransaction.count({
      where: { account: { userId: employee.id }, type: 'ALLOCATION' },
    });
    expect(allocations).toBe(1);
  });
});

// ── createSession / destroySession ───────────────────────────────────────────

describe.skipIf(!hasDb)('createSession et destroySession', () => {
  let orgId = '';
  let userId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-7`, slug: `${RUN}-7` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-sess@test.local`, firstName: 'Sess', lastName: 'User', status: 'ACTIVE' },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await db.session.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('la ligne Session stocke le SHA-256 du jeton, jamais le jeton en clair', async () => {
    jar.clear();
    await createSession(userId);
    const token = jar.get(SESSION_COOKIE)!;
    const expectedId = createHash('sha256').update(token).digest('hex');
    const session = await db.session.findUnique({ where: { id: expectedId } });
    expect(session).not.toBeNull();
    expect(session!.id).toBe(expectedId);
    expect(session!.userId).toBe(userId);
    expect(session!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    // Le jeton en clair n'est jamais l'id
    expect(session!.id).not.toBe(token);
  });

  it('destroySession supprime la ligne et le cookie', async () => {
    jar.clear();
    await createSession(userId);
    const token = jar.get(SESSION_COOKIE)!;
    const hashedId = createHash('sha256').update(token).digest('hex');
    await destroySession();
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    const remaining = await db.session.count({ where: { id: hashedId } });
    expect(remaining).toBe(0);
  });
});

// ── checkRateLimit ───────────────────────────────────────────────────────────

describe('checkRateLimit (en mémoire, sans DB)', () => {
  it('autorise exactement MAX_ATTEMPTS appels puis refuse', () => {
    const key = `rate-${Date.now()}`;
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit(key)).toBe(true);
    }
    expect(checkRateLimit(key)).toBe(false);
  });

  it('deux clés sont indépendantes', () => {
    const k1 = `rate-a-${Date.now()}`;
    const k2 = `rate-b-${Date.now()}`;
    for (let i = 0; i < 10; i++) checkRateLimit(k1);
    expect(checkRateLimit(k1)).toBe(false);
    expect(checkRateLimit(k2)).toBe(true);
  });

  it('la remise à zéro après la fenêtre (15 min) réautorise', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const key = `rate-reset-${Date.now()}`;
    for (let i = 0; i < 10; i++) checkRateLimit(key);
    expect(checkRateLimit(key)).toBe(false);
    vi.advanceTimersByTime(15 * 60 * 1000 + 1);
    expect(checkRateLimit(key)).toBe(true);
    vi.useRealTimers();
  });
});

// ── getBalances ──────────────────────────────────────────────────────────────

describe.skipIf(!hasDb)('getBalances rend les chiffres corrects', () => {
  let orgId = '';
  let userId = '';
  let leaveTypeId = '';

  beforeAll(async () => {
    orgId = (await db.organization.create({ data: { name: `${RUN}-8`, slug: `${RUN}-8` } })).id;
    await db.holidayCalendar.create({ data: { organizationId: orgId, name: 'Synthétique' } });
    const user = await db.user.create({
      data: { organizationId: orgId, email: `${RUN}-bal@test.local`, firstName: 'Bal', lastName: 'User', status: 'ACTIVE' },
    });
    userId = user.id;
    const leaveType = await db.leaveType.create({
      data: { organizationId: orgId, code: 'BAL', label: 'Bal', requiresBalance: true, active: true },
    });
    leaveTypeId = leaveType.id;
    const year = new Date().getFullYear();
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, userId, leaveTypeId, year);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 25, effectiveDate: `${year}-01-01` });
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION', quantity: -3, effectiveDate: todayISO() });
    });
  });

  afterAll(async () => {
    if (!orgId) return;
    const inOrg = { organizationId: orgId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: orgId } });
  });

  it('entitled=25, reserved=3, available=22', async () => {
    const refDate = `${new Date().getFullYear()}-06-15`;
    const balances = await getBalances(userId, refDate, leaveTypeId, orgId);
    expect(balances).toHaveLength(1);
    const { summary } = balances[0];
    expect(summary.entitled).toBe(25);
    expect(summary.reserved).toBe(3);
    expect(summary.available).toBe(22);
  });
});
