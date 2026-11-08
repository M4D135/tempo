// Démarre l'artefact de production contre une base de tests explicitement
// autorisée. Aucun runtime public ni fichier d'environnement PROD n'est lu.
import { spawn } from 'node:child_process';
import { existsSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertDisposableProjectDatabaseUrl } from '../tests/e2e/project-database';

// Ce processus reçoit la base et l'URL du serveur de SON projet via
// l'environnement : il ne rejoue pas la résolution des cibles Playwright.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} est obligatoire pour démarrer l'artefact E2E.`);
  return value;
}

const databaseUrl = required('DATABASE_URL');
// Même en mode historique, jamais tempo/tempo_dev : uniquement *_test loopback.
assertDisposableProjectDatabaseUrl(databaseUrl);
const baseUrl = required('E2E_BASE_URL');
const parsedBaseUrl = new URL(baseUrl);
if (
  parsedBaseUrl.protocol !== 'http:'
  || !['127.0.0.1', 'localhost', '::1'].includes(parsedBaseUrl.hostname.replace(/^\[|\]$/g, ''))
  || parsedBaseUrl.pathname !== '/'
) {
  throw new Error('E2E_BASE_URL doit cibler la racine HTTP d’un serveur local loopback.');
}
const port = parsedBaseUrl.port || '80';

const artifact = resolve(process.env.E2E_STANDALONE_DIR || '.next/standalone');
if (!existsSync(join(artifact, 'server.js'))) throw new Error('Build standalone absent : lancez pnpm build avant les E2E de release.');
if (artifact === resolve('.next/standalone')) {
  // Le format standalone de Next exclut volontairement ces ressources.
  mkdirSync(join(artifact, '.next'), { recursive: true });
  cpSync(resolve('.next/static'), join(artifact, '.next/static'), { recursive: true });
  cpSync(resolve('public'), join(artifact, 'public'), { recursive: true });
}
mkdirSync(resolve('.next'), { recursive: true });
const uploads = mkdtempSync(resolve('.next/e2e-uploads-'));
const child = spawn(process.execPath, [join(artifact, 'server.js')], {
  stdio: 'inherit', cwd: artifact,
  env: {
    ...process.env,
    NODE_ENV: 'production', TEMPO_ENV: 'dev', DATABASE_URL: databaseUrl,
    HOSTNAME: '127.0.0.1', PORT: port, APP_BASE_URL: baseUrl,
    UPLOADS_DIR: uploads, SESSION_COOKIE_NAME: 'tempo_e2e_session',
    SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', MAIL_FROM: '',
    MAIL_ACTION_SECRET: randomBytes(32).toString('base64url'),
    NEXT_TELEMETRY_DISABLED: '1',
  },
});
child.once('error', (error) => { console.error(error.message); rmSync(uploads, { recursive: true, force: true }); process.exitCode = 1; });
child.once('exit', (code) => { rmSync(uploads, { recursive: true, force: true }); process.exitCode = code ?? 0; });
process.on('SIGINT', () => child.kill('SIGINT'));
process.on('SIGTERM', () => child.kill('SIGTERM'));
