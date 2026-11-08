// Crée la base jetable *_test d'un projet Playwright (mode E2E_CROSS_BROWSER).
// Isolation stricte : revendication exclusive AVANT création, nom dérivé avec
// l'identifiant de run, refus de toute base existante, manifeste écrit
// seulement après un CREATE DATABASE réussi.
import {
  assertFreshProjectDatabase,
  assertProjectDatabaseRequest,
  postgresServerIdentity,
} from '../tests/e2e/project-database';
import { createDisposableDatabase, dropDisposableDatabase } from '../tests/e2e/disposable-database';
import {
  claimProjectDatabase,
  releaseProjectClaim,
  writeRunManifest,
} from '../tests/e2e/run-manifest';

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} manquant : la base jetable du projet doit être explicite.`);
  }
  return value;
}

async function main(): Promise<void> {
  const databaseUrl = requireEnvironment('DATABASE_URL');
  const baseDatabaseUrl = requireEnvironment('E2E_BASE_DATABASE_URL');
  const projectName = requireEnvironment('E2E_PROJECT_NAME');
  const runId = requireEnvironment('E2E_RUN_ID');
  const invocationId = requireEnvironment('E2E_INVOCATION_ID');

  const { databaseName, projectName: validProjectName } = assertProjectDatabaseRequest({
    baseDatabaseUrl,
    databaseUrl,
    runId,
    projectName,
  });
  const server = postgresServerIdentity(baseDatabaseUrl);

  await claimProjectDatabase({ invocationId, projectName: validProjectName, server });

  let created = false;
  try {
    const outcome = await createDisposableDatabase(databaseUrl, databaseName);
    created = outcome === 'created';
    assertFreshProjectDatabase(databaseName, outcome === 'existing');
    await writeRunManifest({
      version: 2,
      invocationId,
      runId,
      projectName: validProjectName,
      databaseName,
      server,
    });
  } catch (error) {
    // Cette invocation possède la revendication : elle peut la retirer. Une
    // base créée juste avant un échec de manifeste est retirée avec elle.
    if (created) {
      await dropDisposableDatabase(databaseUrl, databaseName).catch(() => undefined);
    }
    await releaseProjectClaim(invocationId, validProjectName).catch(() => undefined);
    throw error;
  }

  console.log(
    `prepare-e2e-project-db: base jetable « ${databaseName} » créée `
    + `(run ${runId}, projet ${validProjectName})`,
  );
}

main().catch((error: unknown) => {
  console.error(`prepare-e2e-project-db: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
