// Le seed initialise une base vierge ; il ne contourne jamais la capacité de reset.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import { purgeDevelopmentDatabase } from '@/server/services/dev-purge';
import { assertDestructiveDevelopmentDatabase } from '@/server/domain/database-target';

const base = process.env.DATABASE_URL;
const name = `tempo_seedguard_${randomUUID().replaceAll('-', '')}_test`;

describe.skipIf(!base)('initialisation sûre du seed', () => {
  let admin: pg.Client; let client: PrismaClient; let url = ''; let created = false;
  const seed = () => execFileSync('pnpm', ['exec', 'tsx', 'prisma/seed.ts'], {
    env: { ...process.env, DATABASE_URL: url, TEMPO_ENV: 'dev', TEMPO_DEV_SEED_FORCE: '1' }, stdio: 'pipe',
  });
  beforeAll(async () => {
    assertDestructiveDevelopmentDatabase(base!, 'dev');
    const target = new URL(base!);
    const operator = new URL(process.env.TEMPO_RESET_TEST_OPERATOR_URL || base!);
    assertDestructiveDevelopmentDatabase(operator.toString(), 'dev');
    if (operator.hostname !== target.hostname || operator.port !== target.port) throw new Error('Opérateur de test sur un autre cluster.');
    operator.pathname = '/postgres';
    admin = new pg.Client({ connectionString: operator.toString() });
    await admin.connect();
    const role = decodeURIComponent(target.username).replaceAll('"', '""');
    await admin.query(`CREATE DATABASE "${name}" OWNER "${role}"`); created = true;
    target.pathname = `/${name}`; url = target.toString();
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
    client = new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString: url }) });
  }, 300_000);
  afterAll(async () => {
    await client?.$disconnect();
    if (admin) { if (created) await admin.query(`DROP DATABASE "${name}"`); await admin.end(); }
  });

  it('accepte toutes les tables vierges sans TRUNCATE, puis initialise le vrai seed', async () => {
    const tables = await purgeDevelopmentDatabase(client);
    expect(new Set(tables)).toEqual(new Set(Object.values(Prisma.ModelName)));
    seed();
    expect(await client.organization.count()).toBe(1);
    expect(await client.user.count()).toBeGreaterThan(1);
    expect(await client.leaveBalanceTransaction.count()).toBeGreaterThan(0);
    expect(await client.environmentResetRequest.count()).toBe(0);
  }, 300_000);

  it('refuse même FORCE et conserve chaque ligne, le ledger et les migrations', async () => {
    const snapshot = async () => {
      const result: Record<string, { count: string; digest: string }> = {};
      for (const table of [...Object.values(Prisma.ModelName), '_prisma_migrations']) {
        const [row] = await client.$queryRawUnsafe<Array<{ count: string; digest: string }>>(
          `SELECT count(*)::text AS count, md5(coalesce(string_agg(v, '' ORDER BY v), '')) AS digest FROM (SELECT row_to_json(t)::text AS v FROM "${table}" t) s`);
        result[table] = row;
      }
      return result;
    };
    const before = await snapshot();
    await expect(purgeDevelopmentDatabase(client)).rejects.toThrow('base vierge');
    expect(() => seed()).toThrow();
    expect(await snapshot()).toEqual(before);
  }, 300_000);
});
