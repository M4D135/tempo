import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { assertDestructiveDevelopmentDatabase, databaseTarget } from '@/server/domain/database-target';

/** Nettoyage explicite des fixtures, jamais autour du comportement testé. */
export async function withTestLedgerCleanup<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const url = process.env.DATABASE_URL;
  if (!url || process.env.TEMPO_ENV !== 'dev') throw new Error('Nettoyage réservé à TEMPO_ENV=dev.');
  assertDestructiveDevelopmentDatabase(url, process.env.TEMPO_ENV);
  if (!databaseTarget(url).databaseName.endsWith('_test')) throw new Error('Nettoyage réservé aux bases locales *_test.');
  return db.$transaction(async (tx) => {
    const [target] = await tx.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
    if (target.name !== databaseTarget(url).databaseName) throw new Error('La connexion ne correspond pas à la base de test annoncée.');
    await tx.$executeRaw`SET LOCAL tempo.test_cleanup = '1'`;
    return fn(tx);
  }, { timeout: 30_000 });
}
