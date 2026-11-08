import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureBusinessFingerprint, fingerprintTable } from '../../scripts/lib/business-fingerprint';

describe.skipIf(!process.env.DATABASE_URL)('empreintes métier PostgreSQL sans extraction des lignes', () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const table = 'TempoFingerprintTest';
  const key = randomBytes(32);
  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE TABLE "${table}" (id integer PRIMARY KEY, content text)`);
  });
  afterAll(async () => {
    await client.query(`DROP TABLE IF EXISTS "${table}"`);
    await client.end();
  });

  it('détecte les modifications de contenu, indépendamment de l’ordre et sans exporter les valeurs', async () => {
    await client.query(`INSERT INTO "${table}" VALUES (1, 'synthetic-sensitive-a'), (2, 'synthetic-sensitive-b')`);
    const first = await fingerprintTable(client, table, key);
    await client.query(`DELETE FROM "${table}"`);
    await client.query(`INSERT INTO "${table}" VALUES (2, 'synthetic-sensitive-b'), (1, 'synthetic-sensitive-a')`);
    expect(await fingerprintTable(client, table, key)).toEqual(first);
    await client.query(`UPDATE "${table}" SET content = 'synthetic-sensitive-c' WHERE id = 1`);
    const changed = await fingerprintTable(client, table, key);
    expect(changed.rows).toBe(first.rows);
    expect(changed.hmac).not.toBe(first.hmac);
    expect(JSON.stringify(changed)).not.toContain('synthetic-sensitive');
    expect((await fingerprintTable(client, table, randomBytes(32))).hmac).not.toBe(changed.hmac);
  });

  it('classe le suivi des tâches planifiées parmi les tables d’exploitation (lot 17)', async () => {
    // JobRun change à chaque passage d'une tâche, déploiement ou non.
    expect((await fingerprintTable(client, 'JobRun', key)).category).toBe('operational');
    expect((await fingerprintTable(client, table, key)).category).toBe('business');
  });

  it('produit uniquement comptes, empreintes et actions agrégées dans une transaction de lecture seule', async () => {
    const before = await fingerprintTable(client, table, key);
    const proof = await captureBusinessFingerprint(client, key, new Date().toISOString());
    expect(proof.tables.find((row) => row.table === table)).toEqual(before);
    expect(JSON.stringify(proof)).not.toContain('synthetic-sensitive');
    expect(await fingerprintTable(client, table, key)).toEqual(before);
    expect(proof.snapshot).toMatch(/^\d+:\d+:/);
  });
});
