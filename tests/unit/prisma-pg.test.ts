import { describe, expect, it } from 'vitest';
import { serializeAdapter, serializeTransaction } from '@/server/prisma-pg';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function fake() {
  let active = 0;
  let maximum = 0;
  const calls: string[] = [];
  const tx = {
    provider: 'postgres' as const, adapterName: 'fake', options: { usePhantomQuery: false },
    async executeRaw(q: { sql: string }) {
      expect(this).toBe(tx);
      active++; maximum = Math.max(maximum, active); calls.push(q.sql);
      await tick(); active--;
      if (q.sql === 'fail') throw new Error('SQL failure');
      return 1;
    },
    async queryRaw(q: { sql: string }) {
      await this.executeRaw(q);
      return { columnNames: [], columnTypes: [], rows: [] };
    },
    async createSavepoint(name: string) { await this.executeRaw({ sql: name }); },
    async commit() { expect(active).toBe(0); calls.push('commit'); },
    async rollback() { expect(active).toBe(0); calls.push('rollback'); },
  };
  return { tx, calls, maximum: () => maximum };
}
const query = (sql: string) => ({ sql, args: [], argTypes: [] });

describe('sérialisation des transactions Prisma/pg', () => {
  it('sérialise requêtes, savepoints et libération en préservant this', async () => {
    const f = fake(); const tx = serializeTransaction(f.tx);
    const work = [tx.queryRaw(query('read')), tx.executeRaw(query('write')), tx.createSavepoint('point'), tx.commit()];
    await expect(tx.executeRaw(query('late'))).rejects.toThrow('terminée');
    await Promise.all(work);
    expect(f.calls).toEqual(['read', 'write', 'point', 'commit']);
    expect(f.maximum()).toBe(1);
    expect(tx.options).toBe(f.tx.options);
    await expect(tx.rollback()).rejects.toThrow('terminée');
  });
  it('conserve une erreur SQL, puis laisse le rollback vider la file', async () => {
    const f = fake(); const tx = serializeTransaction(f.tx);
    const failed = tx.executeRaw(query('fail'));
    const rejected = expect(failed).rejects.toThrow('SQL failure');
    const following = tx.queryRaw(query('following'));
    const rollback = tx.rollback();
    await Promise.all([rejected, following, rollback]);
    expect(f.calls).toEqual(['fail', 'following', 'rollback']);
    expect(f.maximum()).toBe(1);
  });
  it('ne sérialise ni les connexions du pool, ni deux transactions indépendantes', async () => {
    const pool = fake(); const transactions: ReturnType<typeof fake>[] = [];
    const raw = Object.assign(pool.tx, {
      async startTransaction() { const f = fake(); transactions.push(f); return f.tx; },
      async executeScript() {}, getConnectionInfo() { return {}; }, async dispose() {}, underlyingDriver() {},
    });
    const adapter = serializeAdapter(raw as unknown as Parameters<typeof serializeAdapter>[0]);
    await Promise.all([adapter.queryRaw(query('pool1')), adapter.queryRaw(query('pool2'))]);
    expect(pool.maximum()).toBe(2);
    const [a, b] = await Promise.all([adapter.startTransaction(), adapter.startTransaction()]);
    const both = Promise.all([a.queryRaw(query('a')), b.queryRaw(query('b'))]);
    await Promise.resolve(); await Promise.resolve();
    expect(transactions.map((f) => f.calls)).toEqual([['a'], ['b']]);
    await both; await Promise.all([a.commit(), b.rollback()]);
  });
});
