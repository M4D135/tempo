// Opérations SQL sur les bases jetables E2E. Toute connexion est validée
// (loopback, suffixe _test, ≤ 63 octets) avant d'atteindre PostgreSQL.
import pg from 'pg';
import { assertDisposableProjectDatabaseUrl } from './project-database';

const SAFE_DATABASE_NAME = /^[A-Za-z0-9_-]{1,63}$/;

function maintenanceUrl(databaseUrl: string): string {
  const parsed = new URL(databaseUrl);
  parsed.pathname = '/postgres';
  return parsed.toString();
}

function assertSafeName(databaseName: string): void {
  if (!SAFE_DATABASE_NAME.test(databaseName) || !databaseName.endsWith('_test')) {
    throw new Error('Nom de base E2E refusé : identifiant sûr suffixé _test requis.');
  }
}

export async function createDisposableDatabase(
  databaseUrl: string,
  databaseName: string,
): Promise<'created' | 'existing'> {
  assertDisposableProjectDatabaseUrl(databaseUrl);
  assertSafeName(databaseName);
  const client = new pg.Client({ connectionString: maintenanceUrl(databaseUrl) });
  await client.connect();
  try {
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
    if ((existing.rowCount ?? 0) > 0) return 'existing';
    // Le nom est validé ci-dessus ; les guillemets protègent les « - ».
    await client.query(`CREATE DATABASE "${databaseName}"`);
    return 'created';
  } finally {
    await client.end();
  }
}

export async function dropDisposableDatabase(
  databaseUrl: string,
  databaseName: string,
): Promise<void> {
  assertDisposableProjectDatabaseUrl(databaseUrl);
  assertSafeName(databaseName);
  const client = new pg.Client({ connectionString: maintenanceUrl(databaseUrl) });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  } finally {
    await client.end();
  }
}
