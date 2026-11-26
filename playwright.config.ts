import { defineConfig, devices, type Config } from '@playwright/test';

type WebServerEntry = Extract<NonNullable<Config['webServer']>, readonly unknown[]>[number];
import {
  E2E_BASE_URL,
  E2E_CROSS_BROWSER,
  E2E_DATABASE_URL,
  E2E_PASSWORD,
  E2E_RUN_ID,
  projectTarget,
} from './tests/e2e/environment';
import {
  activeProjectNames,
  requestedProjects,
  type E2eProjectName,
} from './tests/e2e/project-database';
import { newInvocationId } from './tests/e2e/run-identity';

// Preuve de propriété des bases : aléatoire à CHAQUE invocation Playwright,
// jamais reprise de l'environnement. Les processus enfants (serveurs, teardown)
// héritent de cette valeur, sans API privée.
const E2E_INVOCATION_ID = newInvocationId();
process.env.E2E_INVOCATION_ID = E2E_INVOCATION_ID;

// --project : un serveur (et une base jetable) n'est démarré que pour les
// projets réellement sélectionnés, pour que la porte Chrome et les filtres
// habituels restent économes.
const activeProjects = activeProjectNames(requestedProjects(process.argv));

function serverCommand(port: number): string {
  const boot = process.env.E2E_STANDALONE_DIR
    ? 'pnpm exec tsx scripts/start-e2e-standalone.ts'
    // Le serveur de développement reste strictement loopback, comme la cible
    // validée par E2E_BASE_URL.
    : `pnpm dev --hostname 127.0.0.1 --port ${port}`;
  if (!E2E_CROSS_BROWSER) return `pnpm db:seed && ${boot}`;
  // Mode multi-navigateurs : chaque projet crée SA base jetable *_test, la
  // migre et la seed avant de démarrer son propre serveur.
  return `pnpm exec tsx scripts/prepare-e2e-project-db.ts && pnpm exec prisma migrate deploy && pnpm db:seed && ${boot}`;
}

function serverEntry(projectName: E2eProjectName): WebServerEntry {
  const target = projectTarget(projectName);
  return {
    command: serverCommand(target.port),
    url: target.baseUrl,
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    env: {
      ...process.env,
      DATABASE_URL: target.databaseUrl,
      E2E_DATABASE_URL: target.databaseUrl,
      // Base de référence et identité du run : la préparation vérifie que le
      // serveur ne reçoit que la base dérivée canonique de son projet.
      E2E_BASE_DATABASE_URL: E2E_DATABASE_URL,
      E2E_PROJECT_NAME: projectName,
      E2E_RUN_ID,
      E2E_INVOCATION_ID,
      E2E_BASE_URL: target.baseUrl,
      TEMPO_ENV: 'dev',
      // La vitrine fait partie des parcours essayés ; hors essais, la racine
      // conduit à la connexion (src/lib/public-landing.ts).
      TEMPO_PUBLIC_LANDING: '1',
      TEMPO_DEV_SEED_FORCE: '1',
      DEV_SEED_PASSWORD: E2E_PASSWORD,
      SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', MAIL_FROM: '',
    },
  };
}

// Mode historique (porte VPS, commande directe) : un seul serveur sur la base
// *_test fournie ; mode multi-navigateurs : un serveur et une base par projet.
const webServer: WebServerEntry[] = E2E_CROSS_BROWSER
  ? activeProjects.map(serverEntry)
  : [serverEntry('desktop')];

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  retries: 0,
  // Un serveur et une base par projet en mode multi-navigateurs ; la
  // séquentialité reste la règle pour les scénarios mutateurs.
  workers: 1,
  use: {
    baseURL: E2E_BASE_URL,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    // Les animations restent couvertes visuellement, mais ne doivent pas rendre
    // les clics métier intermittents dans la CI.
    contextOptions: { reducedMotion: 'reduce' },
  },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        channel: 'chrome',
        viewport: { width: 1440, height: 900 },
        baseURL: projectTarget('desktop').baseUrl,
      },
    },
    {
      name: 'mobile',
      use: { ...devices['Pixel 5'], channel: 'chrome', baseURL: projectTarget('mobile').baseUrl },
      grep: /@mobile/,
    },
    // La porte VPS conserve Chrome système ; la qualification complète ajoute
    // les moteurs installés par `pnpm exec playwright install firefox webkit`.
    ...(E2E_CROSS_BROWSER ? [
      {
        name: 'firefox',
        use: {
          ...devices['Desktop Firefox'],
          viewport: { width: 1440, height: 900 },
          baseURL: projectTarget('firefox').baseUrl,
        },
      },
      {
        name: 'webkit',
        use: {
          ...devices['Desktop Safari'],
          viewport: { width: 1440, height: 900 },
          baseURL: projectTarget('webkit').baseUrl,
        },
      },
      {
        name: 'webkit-mobile',
        use: { ...devices['iPhone 13'], baseURL: projectTarget('webkit-mobile').baseUrl },
        grep: /@mobile/,
      },
    ] : []),
  ],
  webServer,
  globalTeardown: E2E_CROSS_BROWSER ? './scripts/teardown-e2e-project-dbs.ts' : undefined,
});
