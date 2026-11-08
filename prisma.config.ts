import 'dotenv/config';
import { defineConfig } from 'prisma/config';
import { assertPrismaCommandTarget } from './src/server/domain/prisma-command-target';

const target = assertPrismaCommandTarget(process.argv.slice(2), process.env);
if (target) console.info(`Cible Prisma : dev, base ${target.databaseName} sur ${target.hostname} (${target.command}).`);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL!,
  },
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
});
