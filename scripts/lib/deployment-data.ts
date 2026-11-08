import type { Prisma } from '../../src/generated/prisma/client';

type DatabaseReader = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;
export class DeploymentDataGuardError extends Error {}

export async function businessTables(db: DatabaseReader): Promise<string[]> {
  const tables = await db.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT tablename AS name FROM pg_tables
     WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
     ORDER BY tablename`,
  );
  return tables.map((table) => table.name);
}

export function quoteTable(name: string): string {
  return `"public"."${name.replaceAll('"', '""')}"`;
}

async function containsRows(db: DatabaseReader, table: string): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ populated: boolean }>>(
    `SELECT EXISTS (SELECT 1 FROM ${quoteTable(table)} LIMIT 1) AS populated`,
  );
  return rows[0]?.populated === true;
}

export async function assertBusinessDatabaseEmpty(db: DatabaseReader) {
  // Une organisation absente ne suffit pas : refuser aussi un état partiel,
  // un compte en attente ou toute autre ligne préexistante hors migrations.
  for (const table of await businessTables(db)) {
    if (await containsRows(db, table)) {
      throw new DeploymentDataGuardError('Initialisation refusée : la base contient déjà des données. Aucun compte ni réglage existant ne sera remplacé.');
    }
  }
}

export async function assertProductionInitialized(db: DatabaseReader) {
  const tables = await businessTables(db);
  if (!tables.includes('Organization') || !(await containsRows(db, 'Organization'))) {
    throw new DeploymentDataGuardError('PROD non initialisée : utilisez --initialize-prod uniquement pour provisionner explicitement une base vierge.');
  }
}
