// tests/integration/t4-integrity-ledger.test.ts
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { anonymizeDevCopy } from '@/server/services/dev-anonymization';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { runRetentionPurge } from '@/server/services/retention';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

const RUN = `t4-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('T4 intégrité SQL cœur + grand livre', () => {
  let organizationId = '';
  let otherOrganizationId = '';
  let userId = '';
  let otherUserId = '';
  let leaveTypeId = '';
  let otherTypeId = '';
  let accountId = '';

  async function insertRequestRaw(input: {
    organizationId?: string;
    userId?: string;
    leaveTypeId?: string;
    startDate?: string;
    endDate?: string;
    chargedQuantity?: number | string;
    status?: string;
  }) {
    const id = randomUUID();
    await db.$executeRawUnsafe(
      `INSERT INTO "LeaveRequest"
        ("id", "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "chargedQuantity", "status", "version", "createdAt", "updatedAt")
       VALUES
        ($1, $2, $3, $4, $5, $6, CAST($7 AS numeric), CAST($8 AS "LeaveRequestStatus"), 1, now(), now())`,
      id,
      input.organizationId ?? organizationId,
      input.userId ?? userId,
      input.leaveTypeId ?? leaveTypeId,
      input.startDate ?? '2026-06-01',
      input.endDate ?? '2026-06-01',
      input.chargedQuantity ?? 1,
      input.status ?? 'DRAFT',
    );
    return id;
  }

  async function insertLedgerRaw(input: {
    accountId?: string;
    type: string;
    quantity: number | string;
    effectiveDate?: string;
    requestId?: string | null;
    adjustmentRequestId?: string | null;
    createdById?: string | null;
    sourceKey?: string | null;
  }) {
    const id = randomUUID();
    await db.$executeRawUnsafe(
      `INSERT INTO "LeaveBalanceTransaction"
        ("id", "accountId", "requestId", "adjustmentRequestId", "sourceKey", "type", "quantity", "effectiveDate", "reason", "createdById", "createdAt")
       VALUES
        ($1, $2, $3, $4, $5, CAST($6 AS "BalanceTransactionType"), CAST($7 AS numeric), $8, $9, $10, now())`,
      id,
      input.accountId ?? accountId,
      input.requestId ?? null,
      input.adjustmentRequestId ?? null,
      input.sourceKey ?? null,
      input.type,
      input.quantity,
      input.effectiveDate ?? '2026-06-01',
      null,
      input.createdById ?? null,
    );
    return id;
  }

  beforeAll(async () => {
    const organization = await db.organization.create({
      data: { name: RUN, slug: RUN },
    });
    organizationId = organization.id;

    const otherOrganization = await db.organization.create({
      data: { name: `${RUN}-other`, slug: `${RUN}-other` },
    });
    otherOrganizationId = otherOrganization.id;

    const user = await db.user.create({
      data: {
        organizationId,
        email: `${RUN}@test.local`,
        firstName: 'T4',
        lastName: 'Test',
      },
    });
    userId = user.id;

    const otherUser = await db.user.create({
      data: {
        organizationId: otherOrganizationId,
        email: `${RUN}-other@test.local`,
        firstName: 'T4',
        lastName: 'Other',
      },
    });
    otherUserId = otherUser.id;

    const type = await db.leaveType.create({
      data: {
        organizationId,
        code: 'T4',
        label: 'T4',
        requiresBalance: true,
      },
    });
    leaveTypeId = type.id;

    const otherType = await db.leaveType.create({
      data: {
        organizationId: otherOrganizationId,
        code: 'T4-O',
        label: 'T4 Other',
        requiresBalance: true,
      },
    });
    otherTypeId = otherType.id;

    const account = await db.leaveBalanceAccount.create({
      data: {
        userId,
        leaveTypeId,
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
      },
    });
    accountId = account.id;
  });

  afterAll(async () => {
    if (!organizationId || !otherOrganizationId) return;

    const ids = [organizationId, otherOrganizationId];

    await withTestLedgerCleanup(async (tx) => {
      await tx.auditEvent.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.retentionPolicy.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.leaveBalanceTransaction.deleteMany({
        where: { account: { user: { organizationId: { in: ids } } } },
      });

      await tx.leaveBalanceAccount.deleteMany({
        where: { user: { organizationId: { in: ids } } },
      });

      await tx.leaveRequest.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.balanceAdjustmentRequest.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.leaveType.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.user.deleteMany({
        where: { organizationId: { in: ids } },
      });

      await tx.organization.deleteMany({
        where: { id: { in: ids } },
      });
    });
  });

  it('refuse les dates ISO invalides ou mal ordonnées', async () => {
    await expect(insertRequestRaw({ startDate: '2026-02-30' })).rejects.toThrow(/constraint|dates|valid/i);
    await expect(insertRequestRaw({ startDate: '2026-02-29' })).rejects.toThrow(/constraint|dates|valid/i);
    await expect(insertRequestRaw({ startDate: '2026-9-5' })).rejects.toThrow(/constraint|dates|valid/i);
    await expect(insertRequestRaw({ startDate: '2026-06-02', endDate: '2026-06-01' })).rejects.toThrow(/constraint|dates|valid/i);

    // Dates valides acceptées.
    await insertRequestRaw({ startDate: '2024-02-29', endDate: '2024-02-29' });
    await insertRequestRaw({ startDate: '2026-06-01', endDate: '2026-06-01' });
  });

  it('refuse les quantités de demande négatives ou hors granularité 0,5', async () => {
    await expect(insertRequestRaw({ chargedQuantity: -1 })).rejects.toThrow(/constraint|quantity|valid/i);
    await expect(insertRequestRaw({ chargedQuantity: 0.33 })).rejects.toThrow(/constraint|quantity|valid/i);
    await expect(insertRequestRaw({ chargedQuantity: 'NaN' })).rejects.toThrow(/constraint|quantity|valid/i);

    await insertRequestRaw({ chargedQuantity: 0 });
    await insertRequestRaw({ chargedQuantity: 0.5 });
    await insertRequestRaw({ chargedQuantity: 2 });
  });

  it('refuse les traversées de tenant sur LeaveRequest', async () => {
    await expect(insertRequestRaw({ userId: otherUserId })).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
    await expect(insertRequestRaw({ leaveTypeId: otherTypeId })).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });

  it('refuse les comptes de solde traversant les tenants', async () => {
    await expect(
      db.leaveBalanceAccount.create({
        data: {
          userId,
          leaveTypeId: otherTypeId,
          periodStart: '2026-01-01',
          periodEnd: '2026-12-31',
        },
      }),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });

  it('refuse les périodes de compte invalides', async () => {
    await expect(
      db.leaveBalanceAccount.create({
        data: {
          userId,
          leaveTypeId,
          periodStart: '2026-02-30',
          periodEnd: '2026-12-31',
        },
      }),
    ).rejects.toThrow(/constraint|period|dates|valid/i);
  });

  it('refuse les écritures de grand livre mal signées, nulles ou hors granularité', async () => {
    await expect(insertLedgerRaw({ type: 'CONSUMPTION', quantity: 1 })).rejects.toThrow(/constraint|quantity|sign|valid/i);
    await expect(insertLedgerRaw({ type: 'ALLOCATION', quantity: -1 })).rejects.toThrow(/constraint|quantity|sign|valid/i);
    await expect(insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 0 })).rejects.toThrow(/constraint|quantity|sign|valid/i);
    await expect(insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 0.33 })).rejects.toThrow(/constraint|quantity|sign|valid/i);
    await expect(insertLedgerRaw({ type: 'ALLOCATION', quantity: 'NaN' })).rejects.toThrow(/constraint|quantity|valid/i);

    // Écritures valides.
    await insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 0.5 });
    await insertLedgerRaw({ type: 'ADJUSTMENT', quantity: -0.5 });
    await insertLedgerRaw({ type: 'RESERVATION', quantity: -1 });
    await insertLedgerRaw({ type: 'RESERVATION_RELEASE', quantity: 1 });
  });

  it('refuse les références de grand livre traversant les tenants', async () => {
    const otherRequestId = await insertRequestRaw({
      organizationId: otherOrganizationId,
      userId: otherUserId,
      leaveTypeId: otherTypeId,
    });

    await expect(insertLedgerRaw({ requestId: otherRequestId, type: 'ADJUSTMENT', quantity: 1 })).rejects.toThrow(/organisation/i);
    await expect(insertLedgerRaw({ createdById: otherUserId, type: 'ADJUSTMENT', quantity: 1 })).rejects.toThrow(/organisation/i);
  });

  it('refuse les ajustements de solde traversant les tenants', async () => {
    await expect(
      db.balanceAdjustmentRequest.create({
        data: {
          organizationId,
          requesterId: otherUserId,
          leaveTypeId,
          effectiveDate: '2026-06-01',
          quantity: 1,
          reason: 'test',
          approverUserId: userId,
          clientRequestId: randomUUID(),
        },
      }),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);

    await expect(
      db.balanceAdjustmentRequest.create({
        data: {
          organizationId,
          requesterId: userId,
          leaveTypeId: otherTypeId,
          effectiveDate: '2026-06-01',
          quantity: 1,
          reason: 'test',
          approverUserId: userId,
          clientRequestId: randomUUID(),
        },
      }),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);

    await expect(
      db.balanceAdjustmentRequest.create({
        data: {
          organizationId,
          requesterId: userId,
          leaveTypeId,
          effectiveDate: '2026-06-01',
          quantity: 1,
          reason: 'test',
          approverUserId: otherUserId,
          clientRequestId: randomUUID(),
        },
      }),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });

  it('interdit UPDATE et DELETE sur le grand livre', async () => {
    const ledgerId = await insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 1 });

    await expect(
      db.$executeRawUnsafe(
        `UPDATE "LeaveBalanceTransaction" SET "quantity" = 2 WHERE id = $1`,
        ledgerId,
      ),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);

    await expect(
      db.$executeRawUnsafe(
        `DELETE FROM "LeaveBalanceTransaction" WHERE id = $1`,
        ledgerId,
      ),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });

  it('refuse une déliaison requestId arbitraire quand la demande existe encore', async () => {
    const requestId = await insertRequestRaw({});
    const ledgerId = await insertLedgerRaw({ requestId, type: 'ADJUSTMENT', quantity: 1 });

    await expect(
      db.$executeRawUnsafe(
        `UPDATE "LeaveBalanceTransaction" SET "requestId" = NULL WHERE id = $1`,
        ledgerId,
      ),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });

  it('permet la purge de rétention qui conserve le grand livre et nullifie la référence', async () => {
    const requestId = await insertRequestRaw({ status: 'CANCELLED' });
    const ledgerId = await insertLedgerRaw({ requestId, type: 'ADJUSTMENT', quantity: 1 });

    await db.retentionPolicy.create({ data: { organizationId, archivedRequestsDays: 1 } });
    await db.$executeRawUnsafe(
      `UPDATE "LeaveRequest" SET "startDate" = '2020-01-02', "endDate" = '2020-01-02', "updatedAt" = '2020-01-02'::timestamp WHERE id = $1`,
      requestId,
    );

    await runRetentionPurge(organizationId);

    expect(await db.leaveRequest.findUnique({ where: { id: requestId } })).toBeNull();

    const ledger = await db.leaveBalanceTransaction.findUnique({ where: { id: ledgerId } });
    expect(ledger).not.toBeNull();
    expect(ledger?.requestId).toBeNull();
    expect(Number(ledger?.quantity)).toBe(1);
  });

  it('délie chaque FK indépendamment sans changer les faits comptables', async () => {
    const requestId = await insertRequestRaw({});
    const adjustment = await db.balanceAdjustmentRequest.create({ data: {
      organizationId, requesterId: userId, leaveTypeId, approverUserId: userId,
      effectiveDate: '2026-06-01', quantity: 1, reason: 'Synthétique', clientRequestId: randomUUID(),
    } });
    const id = await insertLedgerRaw({ requestId, adjustmentRequestId: adjustment.id, type: 'ADJUSTMENT', quantity: 1 });
    const original = await db.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } });
    await db.leaveRequest.delete({ where: { id: requestId } });
    expect(await db.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } })).toEqual({ ...original, requestId: null });
    await db.balanceAdjustmentRequest.delete({ where: { id: adjustment.id } });
    expect(await db.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } })).toEqual({ ...original, requestId: null, adjustmentRequestId: null });
  });

  it('refuse de changer le tenant parent et l’identité du compte', async () => {
    await expect(db.user.update({ where: { id: userId }, data: { organizationId: otherOrganizationId } })).rejects.toThrow(/immuable/i);
    await expect(db.leaveType.update({ where: { id: leaveTypeId }, data: { organizationId: otherOrganizationId } })).rejects.toThrow(/immuable/i);
    await expect(db.leaveBalanceAccount.update({ where: { id: accountId }, data: { userId: otherUserId } })).rejects.toThrow(/immuable|organisation/i);
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).organizationId).toBe(organizationId);
  });

  it('reste cohérent entre deux connexions concurrentes parent/enfant', async () => {
    const first = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const second = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await first.connect(); await second.connect();
    try {
      await first.query('BEGIN');
      await first.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', [userId]);
      const mutation = second.query('UPDATE "User" SET "organizationId"=$1 WHERE id=$2', [otherOrganizationId, userId]).then(
        () => null, (error: { code: string }) => error.code,
      );
      await first.query(`INSERT INTO "LeaveRequest" (id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","updatedAt") VALUES ($1,$2,$3,$4,'2026-06-01','2026-06-01',1,now())`, [randomUUID(), organizationId, userId, leaveTypeId]);
      await first.query('COMMIT');
      expect(await mutation).toBe('23514');
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).organizationId).toBe(organizationId);
    } finally { await first.query('ROLLBACK'); await first.end(); await second.end(); }
  });

  it('protège TRUNCATE et borne le nettoyage à sa transaction', async () => {
    await expect(db.$transaction(async (tx) => { await tx.$executeRawUnsafe('TRUNCATE "LeaveBalanceTransaction"'); throw new Error('TRUNCATE accepté à tort'); })).rejects.toThrow(/TRUNCATE interdit/);
    const id = await insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 1 });
    await withTestLedgerCleanup(async (tx) => { await tx.leaveBalanceTransaction.delete({ where: { id } }); });
    const next = await insertLedgerRaw({ type: 'ADJUSTMENT', quantity: 1 });
    await expect(db.leaveBalanceTransaction.delete({ where: { id: next } })).rejects.toThrow(/immuable/);
    await expect(withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.update({ where: { id: next }, data: { quantity: 2 } }))).rejects.toThrow(/immuable/);
  });

  it('anonymise un motif sans modifier la comptabilité, puis referme l’exception', async () => {
    const id = await db.leaveBalanceTransaction.create({ data: {
      accountId, type: 'ADJUSTMENT', quantity: 1, effectiveDate: '2026-06-01', reason: 'Motif synthétique privé',
    } }).then((row) => row.id);
    const original = await db.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } });
    await expect(db.$transaction(async (tx) => {
      await anonymizeDevCopy(tx, { devPasswordHash: 'hash-synthetique' });
      expect(await tx.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } })).toEqual({ ...original, reason: 'Texte anonymisé' });
      const [mode] = await tx.$queryRaw<Array<{ allowed: boolean }>>`SELECT public.tempo_local_maintenance('dev_anonymize') AS allowed`;
      expect(mode.allowed).toBe(false);
      throw new Error('Annuler copie synthétique');
    }, { timeout: 30_000 })).rejects.toThrow('Annuler copie synthétique');
    expect(await db.leaveBalanceTransaction.findUniqueOrThrow({ where: { id } })).toEqual(original);
  });

  it('déroule un cycle réservation/consommation/restitution sans mutation interdite', async () => {
    const cyclePrefix = `cycle:${RUN}:`;
    const q = 2;

    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, userId, leaveTypeId, 2026);

      await postTransaction(tx, {
        accountId: account.id,
        sourceKey: `${cyclePrefix}${randomUUID()}`,
        type: 'RESERVATION',
        quantity: -q,
        effectiveDate: '2026-06-01',
      });

      await postTransaction(tx, {
        accountId: account.id,
        sourceKey: `${cyclePrefix}${randomUUID()}`,
        type: 'RESERVATION_RELEASE',
        quantity: q,
        effectiveDate: '2026-06-01',
      });

      await postTransaction(tx, {
        accountId: account.id,
        sourceKey: `${cyclePrefix}${randomUUID()}`,
        type: 'CONSUMPTION',
        quantity: -q,
        effectiveDate: '2026-06-01',
      });

      await postTransaction(tx, {
        accountId: account.id,
        sourceKey: `${cyclePrefix}${randomUUID()}`,
        type: 'RESTITUTION',
        quantity: q,
        effectiveDate: '2026-06-01',
      });
    });

    const rows = await db.leaveBalanceTransaction.findMany({
      where: {
        accountId,
        sourceKey: { startsWith: cyclePrefix },
      },
      orderBy: { createdAt: 'asc' },
    });

    expect(rows.map((row) => row.type).sort()).toEqual([
      'RESERVATION',
      'RESERVATION_RELEASE',
      'CONSUMPTION',
      'RESTITUTION',
    ].sort());

    const sum = rows.reduce((acc, row) => acc + Number(row.quantity), 0);
    expect(sum).toBe(0);

    const first = rows[0];
    expect(first).toBeDefined();

    await expect(
      db.$executeRawUnsafe(
        `UPDATE "LeaveBalanceTransaction" SET "quantity" = -99 WHERE id = $1`,
        first.id,
      ),
    ).rejects.toThrow(/organisation|immuable|déliaison|Identité/i);
  });
});
