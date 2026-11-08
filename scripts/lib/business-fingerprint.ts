import { createHmac } from 'node:crypto';
import type { Client } from 'pg';
import { quoteTable } from './deployment-data';

type Reader = Pick<Client, 'query'>;
export type TableFingerprint = { table: string; rows: string; hmac: string; category: 'business' | 'operational' };
// JobRun (lot 17) : suivi des tâches planifiées, qui change à chaque passage.
const OPERATIONAL_TABLES = new Set(['Session', 'Notification', 'EmailOutbox', 'AuditEvent', 'JobRun']);

export async function fingerprintTable(client: Reader, table: string, key: Buffer): Promise<TableFingerprint> {
  // Aucun contenu de ligne ne sort de PostgreSQL : seule son agrégation
  // SHA-256 arrive dans ce processus local, puis elle est protégée par HMAC.
  // Le tri des empreintes rend le résultat indépendant de l'ordre physique.
  const result = await client.query<{ rows: string; digest: string }>(
    `SELECT COUNT(*)::text AS rows,
       encode(sha256(convert_to(COALESCE(string_agg(row_digest, '' ORDER BY row_digest), ''), 'UTF8')), 'hex') AS digest
     FROM (
       SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS row_digest
       FROM ${quoteTable(table)} AS t
     ) AS hashed`,
  );
  const row = result.rows[0];
  return {
    table, rows: row.rows,
    hmac: createHmac('sha256', key).update(`${table}\0${row.rows}\0${row.digest}`).digest('hex'),
    category: OPERATIONAL_TABLES.has(table) ? 'operational' : 'business',
  };
}

export async function captureBusinessFingerprint(client: Reader, key: Buffer, since?: string) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await client.query("SET LOCAL timezone = 'UTC'");
    const startedAt = new Date().toISOString();
    const snapshot = (await client.query<{ snapshot: string }>('SELECT txid_current_snapshot()::text AS snapshot')).rows[0].snapshot;
    const tables = (await client.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables
       WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename`,
    )).rows.map((row) => row.name);
    const fingerprints: TableFingerprint[] = [];
    for (const table of tables) {
      if (Date.now() - Date.parse(startedAt) > 10_000) throw new Error('fingerprint_timeout');
      fingerprints.push(await fingerprintTable(client, table, key));
    }
    // Un changement d'empreinte ne prouve pas une régression de déploiement.
    // Ces comptes d'actions aident à repérer l'activité légitime simultanée,
    // sans exporter acteurs, identifiants, payloads ou texte libre.
    const auditActions = since && tables.includes('AuditEvent')
      ? (await client.query<{ action: string; count: string }>(
        `SELECT action, COUNT(*)::text AS count FROM "AuditEvent"
         WHERE "createdAt" >= $1 AND action ~ '^[a-z][a-z0-9_.:-]{0,119}$'
         GROUP BY action ORDER BY action`, [since],
      )).rows : [];
    await client.query('COMMIT');
    return { version: 1, startedAt, finishedAt: new Date().toISOString(), snapshot, tables: fingerprints, auditSince: since ?? null, auditActions };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
