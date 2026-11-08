import 'dotenv/config';
import { db } from '../src/server/db';
import { assertBusinessDatabaseEmpty, assertProductionInitialized, DeploymentDataGuardError } from './lib/deployment-data';

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--empty', '--initialized'].includes(args[0])) {
    throw new Error('Usage : check-production-state.ts --empty|--initialized');
  }
  if (process.env.TEMPO_ENV !== 'prod') throw new Error('Cette vérification requiert TEMPO_ENV=prod.');
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '1s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'");
    await (args[0] === '--empty' ? assertBusinessDatabaseEmpty(tx) : assertProductionInitialized(tx));
  }, { isolationLevel: 'RepeatableRead', timeout: 10_000 });
  console.log('État de provisionnement PROD vérifié en lecture seule.');
}

main().catch((error: unknown) => {
  console.error(error instanceof DeploymentDataGuardError ? error.message
    : 'Vérification de provisionnement impossible : contrôler les options, la cible PROD et la connexion locale.');
  process.exitCode = 1;
}).finally(() => db.$disconnect());
