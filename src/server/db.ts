import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { assertEnvironmentDatabase } from '@/server/domain/database-target';

// Singleton PrismaClient PARESSEUX : rien n'est créé avant le premier accès.
// Le build de production (collecte des pages) peut ainsi importer ce module
// sans DATABASE_URL ; l'erreur ne survient qu'à l'exécution réelle.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL manquant — voir .env.example');
  }
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  const adapter = new SerializedPrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

function getClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createClient();
  }
  return globalForPrisma.prisma;
}

export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});
