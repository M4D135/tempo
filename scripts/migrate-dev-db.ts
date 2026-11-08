import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { assertDestructiveDevelopmentDatabase, tempoEnvironment } from '../src/server/domain/database-target';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL manquant : migration de développement refusée.');
}

if (tempoEnvironment(process.env.TEMPO_ENV) !== 'dev') {
  throw new Error('Migration de développement refusée : utilisez un environnement dev local.');
}
assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);

const result = spawnSync(
  'pnpm',
  ['exec', 'prisma', 'migrate', 'deploy'],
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
