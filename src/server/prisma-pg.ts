import { PrismaPg } from '@prisma/adapter-pg';

type Adapter = Awaited<ReturnType<PrismaPg['connect']>>;
type Transaction = Awaited<ReturnType<Adapter['startTransaction']>>;

// Prisma 7.9 can run independent include branches on one pg transaction.
// pg requires one in-flight query per client; the pool itself stays concurrent.
// Remove after an upstream fix, retaining the concurrency regression tests.
// https://github.com/prisma/orm/issues/29407
export function serializeTransaction<T extends Transaction>(transaction: T): T {
  let tail: Promise<unknown> = Promise.resolve();
  let closing = false;
  const queued = new Set<PropertyKey>([
    'queryRaw', 'executeRaw', 'createSavepoint', 'rollbackToSavepoint', 'releaseSavepoint',
    'commit', 'rollback',
  ]);
  return new Proxy(transaction, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!queued.has(property)) return value.bind(target);
      return (...args: unknown[]) => {
        if (closing) return Promise.reject(new Error('Transaction PostgreSQL déjà terminée.'));
        // Close admission synchronously, but release only after accepted work.
        if (property === 'commit' || property === 'rollback') closing = true;
        const result = tail.then(() => Reflect.apply(value, target, args));
        tail = result.catch(() => undefined);
        return result;
      };
    },
  });
}

export function serializeAdapter<T extends Adapter>(adapter: T): T {
  return new Proxy(adapter, {
    get(target, property) {
      if (property === 'startTransaction') {
        return async (...args: Parameters<Adapter['startTransaction']>) =>
          serializeTransaction(await target.startTransaction(...args));
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export class SerializedPrismaPg extends PrismaPg {
  override async connect() { return serializeAdapter(await super.connect()); }
  override async connectToShadowDb() { return serializeAdapter(await super.connectToShadowDb()); }
}
