import { assertDestructiveDevelopmentDatabase } from '../../src/server/domain/database-target';
import {
  assertDisposableProjectDatabaseUrl,
  E2E_PROJECT_NAMES,
  resolveProjectTargets,
  type E2eProjectTarget,
} from './project-database';
import { E2E_RUN_ID } from './run-id';

if (!process.env.E2E_DATABASE_URL) {
  throw new Error(
    'E2E_DATABASE_URL est obligatoire : indiquez explicitement la base locale '
    + 'que Playwright est autorisé à réinitialiser.',
  );
}

export const E2E_DATABASE_URL = process.env.E2E_DATABASE_URL;

export const E2E_PASSWORD = process.env.DEV_SEED_PASSWORD || 'tempo-dev';
export const E2E_BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:3105';
export const E2E_CROSS_BROWSER = process.env.E2E_CROSS_BROWSER === '1';

// Contrainte David : en E2E, y compris historique, la base est loopback et
// suffixée `_test`. La garde générale reste appliquée par la garde jetable.
assertDestructiveDevelopmentDatabase(E2E_DATABASE_URL, 'dev');
assertDisposableProjectDatabaseUrl(E2E_DATABASE_URL);

const parsedBaseUrl = new URL(E2E_BASE_URL);
if (
  parsedBaseUrl.protocol !== 'http:'
  || !['127.0.0.1', 'localhost', '::1'].includes(
    parsedBaseUrl.hostname.replace(/^\[|\]$/g, ''),
  )
  || parsedBaseUrl.pathname !== '/'
) {
  throw new Error(
    'E2E_BASE_URL doit cibler la racine HTTP d’un serveur local loopback.',
  );
}

export const E2E_PORT = parsedBaseUrl.port || '80';
export { E2E_RUN_ID };

// Une seule résolution pour la configuration Playwright, les clients pg des
// specs et les serveurs : le projet « firefox » pointe toujours sur la base
// du serveur « firefox », jamais sur celle d'un autre navigateur. L'identifiant
// de run rend deux invocations concurrentes disjointes.
const projectTargets = resolveProjectTargets({
  databaseUrl: E2E_DATABASE_URL,
  baseUrl: E2E_BASE_URL,
  crossBrowser: E2E_CROSS_BROWSER,
  runId: E2E_RUN_ID,
});

export function projectTarget(projectName: string): E2eProjectTarget {
  const target = projectTargets.find((candidate) => candidate.projectName === projectName);
  if (!target) {
    throw new Error(
      `Projet E2E inconnu : « ${projectName} ». Projets pris en charge : ${E2E_PROJECT_NAMES.join(', ')}.`,
    );
  }
  return target;
}

export function projectDatabaseUrl(projectName: string): string {
  return projectTarget(projectName).databaseUrl;
}

export function projectBaseUrl(projectName: string): string {
  return projectTarget(projectName).baseUrl;
}
