import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/generated/prisma/client';

// File d'issues jouée par un faux $transaction : aucune base n'est nécessaire.
const script = vi.hoisted(() => ({ outcomes: [] as Array<() => unknown>, calls: 0 }));
vi.mock('@/server/db', () => ({
  db: {
    $transaction: async () => {
      script.calls += 1;
      const next = script.outcomes.length > 1 ? script.outcomes.shift()! : script.outcomes[0];
      return next();
    },
  },
}));

const { isRetryableTransactionError, serializableBackoffMs, withSerializable } = await import('@/server/services/transactions');

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('conflit synthétique', { code, clientVersion: 'test', meta });
const rawQuery = (originalCode: string) => known('P2010', { driverAdapterError: { cause: { originalCode } } });
const commitConflict = () => Object.assign(new Error('TransactionWriteConflict'), {
  name: 'DriverAdapterError',
  cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
});

describe('classification des conflits à rejouer', () => {
  it('reconnaît les trois formes remontées par l’adaptateur PostgreSQL', () => {
    expect(isRetryableTransactionError(known('P2034'))).toBe(true);
    expect(isRetryableTransactionError(rawQuery('40001'))).toBe(true);
    expect(isRetryableTransactionError(rawQuery('40P01'))).toBe(true);
    expect(isRetryableTransactionError(commitConflict())).toBe(true);
  });

  it('ne rejoue ni une contrainte violée ni une erreur applicative', () => {
    expect(isRetryableTransactionError(known('P2002'))).toBe(false);
    expect(isRetryableTransactionError(rawQuery('23505'))).toBe(false);
    expect(isRetryableTransactionError(known('P2010'))).toBe(false);
    expect(isRetryableTransactionError(new Error('autre'))).toBe(false);
    expect(isRetryableTransactionError(null)).toBe(false);
  });

  it('borne l’attente et la fait croître avec les tentatives', () => {
    expect(serializableBackoffMs(0, () => 0.999)).toBeLessThan(15);
    expect(serializableBackoffMs(3, () => 0.999)).toBeGreaterThan(serializableBackoffMs(0, () => 0.999));
    expect(serializableBackoffMs(30, () => 0.999)).toBeLessThan(400);
    expect(serializableBackoffMs(5, () => 0)).toBe(0);
  });
});

describe('withSerializable', () => {
  const fail = (error: unknown) => () => { throw error; };
  beforeEach(() => { script.outcomes = []; script.calls = 0; });

  it('rejoue jusqu’au succès puis rend le résultat', async () => {
    script.outcomes = [fail(commitConflict()), fail(rawQuery('40001')), fail(known('P2034')), () => 'ok'];
    await expect(withSerializable(async () => 'jamais appelé directement')).resolves.toBe('ok');
    expect(script.calls).toBe(4);
  });

  it('ne rejoue pas une erreur non concurrente', async () => {
    const failure = known('P2002');
    script.outcomes = [fail(failure)];
    await expect(withSerializable(async () => null)).rejects.toBe(failure);
    expect(script.calls).toBe(1);
  });

  it('rend une erreur métier lisible quand les tentatives sont épuisées', async () => {
    script.outcomes = [fail(known('P2034'))];
    await expect(withSerializable(async () => null, { maxAttempts: 3 }))
      .rejects.toMatchObject({ name: 'DomainError', code: 'concurrent_update', status: 409 });
    expect(script.calls).toBe(3);
  });
});
