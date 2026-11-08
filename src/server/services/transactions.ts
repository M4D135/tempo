import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { DomainError } from './errors';

type Tx = Prisma.TransactionClient;

// Crochets exécutés dans la transaction, juste avant le COMMIT, à chaque
// tentative : balances.ts y enregistre le règlement des exercices clos.
const beforeCommitHooks: Array<(tx: Tx) => Promise<void>> = [];
const openSerializableTransactions = new WeakSet<object>();

export function registerBeforeCommit(hook: (tx: Tx) => Promise<void>): void {
  if (!beforeCommitHooks.includes(hook)) beforeCommitHooks.push(hook);
}

export function isSerializableTransaction(tx: Tx): boolean {
  return openSerializableTransactions.has(tx);
}

// SQLSTATE que PostgreSQL demande explicitement de rejouer :
//   40001 serialization_failure, 40P01 deadlock_detected.
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);
// Une relève de dix personnes peut entrer en concurrence sur les verrous de
// l’équipe. Huit tentatives ont été épuisées sous charge sur PostgreSQL 16.
// Garder une borne, avec assez de reprises pour cette rafale usuelle.
const DEFAULT_MAX_ATTEMPTS = 12;
const BACKOFF_BASE_MS = 15;
const BACKOFF_CAP_MS = 400;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Vrai pour tout conflit de concurrence à rejouer, quelle que soit la forme
 * sous laquelle l'adaptateur pg le remonte :
 *   - P2034 : conflit levé pendant une instruction Prisma ;
 *   - P2010 : même SQLSTATE levé par un `$queryRaw` (verrous FOR UPDATE…) ;
 *   - DriverAdapterError : conflit détecté seulement au COMMIT, qui n'est
 *     PAS une PrismaClientKnownRequestError.
 */
export function isRetryableTransactionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034') return true;
    if (error.code === 'P2010') {
      const cause = record(record(record(error.meta).driverAdapterError).cause);
      return typeof cause.originalCode === 'string' && RETRYABLE_SQLSTATES.has(cause.originalCode);
    }
    return false;
  }
  const candidate = record(error);
  if (candidate.name !== 'DriverAdapterError') return false;
  const cause = record(candidate.cause);
  return cause.kind === 'TransactionWriteConflict'
    || (typeof cause.originalCode === 'string' && RETRYABLE_SQLSTATES.has(cause.originalCode));
}

/** Attente aléatoire croissante : évite que les perdants repartent ensemble. */
export function serializableBackoffMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.floor(random() * ceiling);
}

/**
 * Exécute une transaction sérialisable et la rejoue en cas de conflit de
 * concurrence. Après épuisement des tentatives, l'appelant reçoit une erreur
 * métier lisible (409) plutôt qu'une erreur brute du pilote.
 *
 * La fonction passée DOIT rester rejouable : aucune écriture hors transaction.
 */
export async function withSerializable<T>(
  fn: (tx: Tx) => Promise<T>,
  options: { maxAttempts?: number; timeout?: number } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        openSerializableTransactions.add(tx);
        try {
          const result = await fn(tx);
          for (const hook of beforeCommitHooks) await hook(tx);
          return result;
        } finally {
          openSerializableTransactions.delete(tx);
        }
      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: options.timeout ?? 15_000,
      });
    } catch (error) {
      if (!isRetryableTransactionError(error)) throw error;
      if (attempt === maxAttempts - 1) break;
      await new Promise((resolve) => setTimeout(resolve, serializableBackoffMs(attempt)));
    }
  }
  throw new DomainError(
    'concurrent_update',
    'Trop d’opérations simultanées sur ces données. Réessayez dans un instant.',
    409,
  );
}
