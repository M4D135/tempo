/**
 * Vérification de base vierge avant le seed. Le nom historique reste interne ;
 * cette fonction ne purge plus rien. Une base occupée exige une nouvelle base
 * jetable ou le véritable parcours de maintenance avec sauvegarde restaurée.
 * L'appelant vérifie aussi la cible avec assertDestructiveDevelopmentDatabase.
 */

import type { PrismaClient } from '@/generated/prisma/client';

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Refuse toute table applicative occupée et rend les noms vérifiés. */
export async function purgeDevelopmentDatabase(client: Pick<PrismaClient, '$transaction'>): Promise<string[]> {
  return client.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT tablename AS name FROM pg_tables
       WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'
       ORDER BY tablename`,
    );
    const tables = rows.map((row) => row.name);
    for (const table of tables) {
      const [row] = await tx.$queryRawUnsafe<Array<{ occupied: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM ${quoteIdent(table)} LIMIT 1) AS occupied`,
      );
      if (row.occupied) {
        throw new Error('Le seed exige une base vierge. Créez une nouvelle base de test ou utilisez la maintenance avec sauvegarde restaurée.');
      }
    }
    return tables;
  }, { timeout: 30_000 });
}
