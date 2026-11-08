import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe.skipIf(!process.env.DATABASE_URL)('contrôle SQL de restauration initiale sur un schéma synthétique vierge', () => {
  const database = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const name = `tempo_initial_restore_${process.pid}`;
  const sql = readFileSync(resolve('deploy/vps/verify-restored-empty.sql'), 'utf8');
  let created = false;

  beforeAll(async () => {
    await database.connect();
    await database.query(`CREATE SCHEMA "${name}"`);
    created = true;
    await database.query(`SET search_path = "${name}"`);
  });
  afterAll(async () => {
    await database.query('ROLLBACK');
    if (created) await database.query(`DROP SCHEMA "${name}" CASCADE`);
    await database.end();
  });

  it('accepte une restauration vide avant même la première migration', async () => {
    await expect(database!.query(sql)).resolves.toBeDefined();
  });

  it('tolère uniquement l’historique des migrations et les tables métier vides', async () => {
    await database!.query('CREATE TABLE "_prisma_migrations" (id text); INSERT INTO "_prisma_migrations" VALUES (\'synthetic\'); CREATE TABLE "Organization" (id text)');
    await expect(database!.query(sql)).resolves.toBeDefined();
  });

  it('refuse toute ligne métier restaurée et ne la modifie jamais', async () => {
    await database!.query('INSERT INTO "Organization" VALUES (\'synthetic-organization\')');
    await expect(database!.query(sql)).rejects.toThrow('des données métier existent déjà');
    await database!.query('ROLLBACK');
    expect((await database!.query('SELECT COUNT(*)::int AS count FROM "Organization"')).rows[0].count).toBe(1);
  });
});
