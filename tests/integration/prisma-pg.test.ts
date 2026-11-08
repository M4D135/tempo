import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';

describe.skipIf(!process.env.DATABASE_URL)('Prisma/pg : vraies relations concurrentes', () => {
  it('sérialise les includes et annule la mutation sans requête pg simultanée', async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    let maximum = 0;
    pool.on('connect', (client) => {
      const original = client.query;
      let active = 0;
      Object.defineProperty(client, 'query', { value: (...args: unknown[]) => {
        active++; maximum = Math.max(maximum, active);
        let finished = false;
        const finish = () => { if (!finished) { finished = true; active--; } };
        const callback = args.at(-1);
        if (typeof callback === 'function') {
          args[args.length - 1] = (...values: unknown[]) => { finish(); Reflect.apply(callback, undefined, values); };
        }
        try {
          const result = Reflect.apply(original, client, args);
          // The pool uses callbacks; a checked-out transaction uses promises.
          return result instanceof Promise ? result.finally(finish) : result;
        } catch (error) { finish(); throw error; }
      } });
    });
    const client = new PrismaClient({ adapter: new SerializedPrismaPg(pool) });
    const slug = `pg-queue-${crypto.randomUUID()}`;
    const abort = new Error('intentional rollback');
    try {
      await expect(client.$transaction(async (tx) => {
        const organization = await tx.organization.create({
          data: { name: 'Queue regression', slug, sites: { create: { name: 'Site' } }, users: {
            create: { email: `${slug}@example.invalid`, firstName: 'Queue', lastName: 'Test' },
          } },
          include: { users: { include: { sessions: true, leaveRequests: true } }, sites: true, teams: true, leaveTypes: true },
        });
        expect(organization.users).toHaveLength(1);
        const reads = await Promise.all([tx.organization.count(), tx.user.count(), tx.site.count()]);
        expect(reads.every((count) => count > 0)).toBe(true);
        throw abort;
      })).rejects.toBe(abort);
      expect(await client.organization.count({ where: { slug } })).toBe(0);
      expect(maximum).toBe(1);
      const values = await Promise.all([client.$queryRaw`SELECT 1 AS value`, client.$queryRaw`SELECT 2 AS value`]);
      expect(values).toEqual([[{ value: 1 }], [{ value: 2 }]]);
    } finally { await client.$disconnect(); await pool.end(); }
  });
});
