// Supprime uniquement les bases jetables que CETTE invocation a réellement
// créées. Preuves exigées : manifeste ET revendication exclusive portant
// l'identifiant d'invocation aléatoire, le runId, la cible canonique du projet
// et l'identité non secrète du serveur PostgreSQL. Un ancien fichier laissé
// par un crash, même avec un runId réutilisé, ne donne aucun droit ; aucune
// base d'un autre run ni d'un autre serveur n'est touchée.
import {
  postgresServerIdentity,
  resolveProjectTargets,
} from '../tests/e2e/project-database';
import { dropDisposableDatabase } from '../tests/e2e/disposable-database';
import { readOwnedManifests, removeRunManifest } from '../tests/e2e/run-manifest';

export default async function teardownE2eProjectDatabases(): Promise<void> {
  if (process.env.E2E_CROSS_BROWSER !== '1') return;
  const baseDatabaseUrl = process.env.E2E_DATABASE_URL;
  const baseUrl = process.env.E2E_BASE_URL;
  const runId = process.env.E2E_RUN_ID;
  const invocationId = process.env.E2E_INVOCATION_ID;
  if (!baseDatabaseUrl || !baseUrl || !runId || !invocationId) {
    console.warn('teardown-e2e-project-dbs: identité d’invocation incomplète, rien n’est supprimé.');
    return;
  }

  let targets;
  let owned;
  const server = postgresServerIdentity(baseDatabaseUrl);
  try {
    targets = resolveProjectTargets({
      databaseUrl: baseDatabaseUrl,
      baseUrl,
      crossBrowser: true,
      runId,
    });
    owned = await readOwnedManifests({ invocationId, runId, targets, server });
  } catch (error) {
    console.warn(`teardown-e2e-project-dbs: preuves illisibles, rien n’est supprimé (${error instanceof Error ? error.message : String(error)}).`);
    return;
  }

  if (owned.length === 0) {
    console.log('teardown-e2e-project-dbs: aucune base créée par cette invocation, rien à supprimer.');
    return;
  }

  for (const manifest of owned) {
    try {
      await dropDisposableDatabase(baseDatabaseUrl, manifest.databaseName);
      await removeRunManifest(invocationId, manifest.projectName);
      console.log(`teardown-e2e-project-dbs: base jetable « ${manifest.databaseName} » supprimée`);
    } catch (error) {
      console.warn(`teardown-e2e-project-dbs: « ${manifest.databaseName} » non supprimée (${error instanceof Error ? error.message : String(error)}).`);
    }
  }
}
