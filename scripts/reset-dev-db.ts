import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL manquant : reset refusé.');
}

assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);

const result = spawnSync(
  'pnpm',
  ['exec', 'prisma', 'migrate', 'reset', '--force'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      TEMPO_ENV: 'dev',
    },
  },
);

if (result.error) throw result.error;
process.exit(result.status ?? 1);
