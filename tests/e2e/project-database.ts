// Résolution pure des cibles E2E (base PostgreSQL + URL serveur) par projet
// Playwright. Utilisée par la configuration Playwright, les specs (clients pg),
// les scripts de préparation/nettoyage et leurs tests unitaires : une seule
// source de vérité, sans effet de bord ni accès réseau.
import {
  assertDestructiveDevelopmentDatabase,
  databaseTarget,
  DatabaseTargetError,
} from '../../src/server/domain/database-target';
import { normalizeInvocationId, normalizeRunId } from './run-identity';

export const E2E_PROJECT_NAMES = [
  'desktop',
  'mobile',
  'firefox',
  'webkit',
  'webkit-mobile',
] as const;

export type E2eProjectName = (typeof E2E_PROJECT_NAMES)[number];

export function isE2eProjectName(value: string): value is E2eProjectName {
  return (E2E_PROJECT_NAMES as readonly string[]).includes(value);
}

export interface E2eProjectTarget {
  projectName: E2eProjectName;
  databaseUrl: string;
  baseUrl: string;
  port: number;
}

// Identité non secrète du serveur PostgreSQL : jamais le mot de passe ni l'URL
// brute. Elle empêche qu'une preuve d'un serveur soit réutilisée sur un autre.
export interface PostgresServerIdentity {
  host: string;
  port: string;
  user: string;
}

export interface RunDatabaseManifest {
  version: 2;
  invocationId: string;
  runId: string;
  projectName: E2eProjectName;
  databaseName: string;
  server: PostgresServerIdentity;
}

export function postgresServerIdentity(databaseUrl: string): PostgresServerIdentity {
  const parsed = new URL(databaseUrl);
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username),
  };
}

export function samePostgresServer(
  left: PostgresServerIdentity,
  right: PostgresServerIdentity,
): boolean {
  return left.host === right.host && left.port === right.port && left.user === right.user;
}

const MAX_POSTGRES_IDENTIFIER_BYTES = 63;
const LOCAL_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

// Les identifiants PostgreSQL sont limités à 63 octets ; les noms dérivés
// doivent aussi rester lisibles pour le diagnostic d'un échec.
export function projectDatabaseName(
  baseDatabaseName: string,
  projectName: string,
  runId?: string,
): string {
  if (!baseDatabaseName.endsWith('_test')) {
    throw new DatabaseTargetError(
      'La base des tests E2E doit se terminer par « _test » : chaque projet reçoit sa propre base jetable.',
    );
  }
  const stem = baseDatabaseName.slice(0, -'_test'.length);
  if (!stem) {
    throw new DatabaseTargetError(
      'Le nom de la base E2E est trop court pour dériver une base par projet.',
    );
  }
  const run = runId === undefined ? null : normalizeRunId(runId);
  if (!isE2eProjectName(projectName)) {
    throw new DatabaseTargetError(`Projet E2E inconnu : « ${projectName} ».`);
  }
  // L'identifiant de run garantit que deux invocations concurrentes ne
  // partagent jamais une base, même avec le même nom de base de référence.
  const derived = `${stem}${run ? `_${run}` : ''}_${projectName}_test`;
  const bytes = Buffer.byteLength(derived, 'utf8');
  if (bytes > MAX_POSTGRES_IDENTIFIER_BYTES) {
    throw new DatabaseTargetError(
      `Le nom de base dérivé « ${derived} » dépasse ${MAX_POSTGRES_IDENTIFIER_BYTES} octets (${bytes}) : `
      + 'choisissez un nom de base E2E_DATABASE_URL plus court.',
    );
  }
  return derived;
}

function parseBaseUrl(baseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new DatabaseTargetError('E2E_BASE_URL est invalide.');
  }
  if (parsed.protocol !== 'http:') {
    throw new DatabaseTargetError('E2E_BASE_URL doit cibler un serveur HTTP local.');
  }
  if (!LOCAL_DATABASE_HOSTS.has(parsed.hostname.replace(/^\[|\]$/g, ''))) {
    throw new DatabaseTargetError('E2E_BASE_URL doit cibler un serveur local loopback.');
  }
  if (parsed.pathname !== '/') {
    throw new DatabaseTargetError('E2E_BASE_URL doit cibler la racine HTTP du serveur local.');
  }
  return parsed;
}

function withDatabaseName(databaseUrl: string, databaseName: string): string {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function withoutTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function withPort(baseUrl: string, port: number): string {
  const parsed = new URL(baseUrl);
  parsed.port = String(port);
  return withoutTrailingSlash(parsed.toString());
}

export interface ResolveProjectTargetsInput {
  databaseUrl: string;
  baseUrl: string;
  crossBrowser: boolean;
  /** Obligatoire en mode multi-navigateurs ; ignoré en mode historique. */
  runId?: string;
}

export function resolveProjectTargets(input: ResolveProjectTargetsInput): E2eProjectTarget[] {
  // Garde conservée sur la base de référence : jamais de cible servie.
  assertDestructiveDevelopmentDatabase(input.databaseUrl, 'dev');
  const baseBaseUrl = parseBaseUrl(input.baseUrl);
  const basePort = baseBaseUrl.port ? Number(baseBaseUrl.port) : 80;
  if (input.crossBrowser && !baseBaseUrl.port) {
    throw new DatabaseTargetError(
      'E2E_CROSS_BROWSER=1 exige un port explicite dans E2E_BASE_URL : chaque projet démarre son propre serveur.',
    );
  }
  const runId = input.crossBrowser ? normalizeRunId(input.runId ?? '') : undefined;
  const { databaseName: baseDatabaseName } = databaseTarget(input.databaseUrl);
  return E2E_PROJECT_NAMES.map((projectName, index) => {
    if (!input.crossBrowser) {
      // Mode historique (porte VPS, commande directe) : un seul serveur, une
      // seule base *_test fournie par l'appelant.
      return { projectName, databaseUrl: input.databaseUrl, baseUrl: input.baseUrl, port: basePort };
    }
    const databaseUrl = withDatabaseName(
      input.databaseUrl,
      projectDatabaseName(baseDatabaseName, projectName, runId),
    );
    // Garde réappliquée sur chaque base jetable dérivée.
    assertDestructiveDevelopmentDatabase(databaseUrl, 'dev');
    const port = basePort + index;
    if (port > 65535) {
      throw new DatabaseTargetError(
        `Le port du projet « ${projectName} » serait ${port} (> 65535) : choisissez un E2E_BASE_URL plus bas.`,
      );
    }
    return { projectName, databaseUrl, baseUrl: withPort(input.baseUrl, port), port };
  });
}

// Vérification utilisée par la préparation des bases jetables : loopback,
// suffixe _test obligatoire et identifiant ≤ 63 octets.
export function assertDisposableProjectDatabaseUrl(databaseUrl: string): void {
  const { hostname, databaseName } = databaseTarget(databaseUrl);
  if (!LOCAL_DATABASE_HOSTS.has(hostname)) {
    throw new DatabaseTargetError('Base E2E jetable refusée : l’hôte doit être loopback.');
  }
  if (!databaseName.endsWith('_test')) {
    throw new DatabaseTargetError('Base E2E jetable refusée : le nom doit se terminer par « _test ».');
  }
  if (Buffer.byteLength(databaseName, 'utf8') > MAX_POSTGRES_IDENTIFIER_BYTES) {
    throw new DatabaseTargetError(
      `Base E2E jetable refusée : le nom dépasse ${MAX_POSTGRES_IDENTIFIER_BYTES} octets.`,
    );
  }
  // Dernière barrière : exactement les mêmes règles que le seed destructif.
  assertDestructiveDevelopmentDatabase(databaseUrl, 'dev');
}

// Vérifie qu'un serveur de projet ne reçoit que SA base dérivée, sur le même
// serveur PostgreSQL que la base de référence : une variable d'environnement
// erronée ne doit jamais créer ni migrer la base d'un autre projet.
export function assertProjectDatabaseRequest(input: {
  baseDatabaseUrl: string;
  databaseUrl: string;
  runId: string;
  projectName: string;
}): { databaseName: string; projectName: E2eProjectName } {
  assertDisposableProjectDatabaseUrl(input.baseDatabaseUrl);
  assertDisposableProjectDatabaseUrl(input.databaseUrl);
  if (!isE2eProjectName(input.projectName)) {
    throw new DatabaseTargetError(`Projet E2E inconnu : « ${input.projectName} ».`);
  }
  const runId = normalizeRunId(input.runId);
  const base = databaseTarget(input.baseDatabaseUrl);
  const { databaseName } = databaseTarget(input.databaseUrl);
  const expected = projectDatabaseName(base.databaseName, input.projectName, runId);
  if (databaseName !== expected) {
    throw new DatabaseTargetError(
      `Base du projet « ${input.projectName} » inattendue : « ${databaseName} » au lieu de « ${expected} ».`,
    );
  }
  const baseParsed = new URL(input.baseDatabaseUrl);
  const targetParsed = new URL(input.databaseUrl);
  if (
    targetParsed.hostname !== baseParsed.hostname
    || targetParsed.port !== baseParsed.port
    || targetParsed.username !== baseParsed.username
  ) {
    throw new DatabaseTargetError(
      'La base du projet doit être servie par le même PostgreSQL loopback que la base de référence.',
    );
  }
  return { databaseName: expected, projectName: input.projectName };
}

// Une base déjà présente n'est jamais réutilisée : le seed la purgerait et
// deux invocations partageraient un état. L'identifiant de run neuf est la
// seule issue.
export function assertFreshProjectDatabase(databaseName: string, alreadyExists: boolean): void {
  if (!alreadyExists) return;
  throw new DatabaseTargetError(
    `La base « ${databaseName} » existe déjà : refus de la réutiliser. `
    + 'Relancez avec un identifiant de run neuf (E2E_RUN_ID).',
  );
}

// Seule une preuve portant l'identité d'invocation de CE processus, sur le
// même serveur PostgreSQL et la cible canonique du projet, peut autoriser une
// suppression. Un manifeste d'une autre invocation (même runId), d'un autre
// serveur, absent ou incohérent n'accorde aucun droit.
export function manifestOwnsTarget(input: {
  invocationId: string;
  runId: string;
  server: PostgresServerIdentity;
  manifest: RunDatabaseManifest;
  targets: readonly E2eProjectTarget[];
}): boolean {
  const invocationId = normalizeInvocationId(input.invocationId);
  const runId = normalizeRunId(input.runId);
  if (input.manifest.version !== 2) return false;
  if (input.manifest.invocationId !== invocationId) return false;
  if (input.manifest.runId !== runId) return false;
  if (!isE2eProjectName(input.manifest.projectName)) return false;
  if (!samePostgresServer(input.manifest.server, input.server)) return false;
  const target = input.targets.find(
    (candidate) => candidate.projectName === input.manifest.projectName,
  );
  if (!target) return false;
  return databaseTarget(target.databaseUrl).databaseName === input.manifest.databaseName;
}

// Contrat de la CLI Playwright installée (`--project <project-name...>`) :
// plusieurs valeurs après --project, option répétable, jokers `*`, noms
// insensibles à la casse. Un projet réellement sélectionné ne doit jamais
// perdre son serveur.
function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.split('\\*').join('.*')}$`, 'i');
}

export function requestedProjects(
  argv: readonly string[],
): Set<E2eProjectName> | null {
  const patterns: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--project') {
      let next = index + 1;
      while (next < argv.length && !argv[next].startsWith('-')) {
        patterns.push(argv[next]);
        next += 1;
      }
      if (next === index + 1) {
        throw new DatabaseTargetError('--project attend au moins un nom de projet.');
      }
      index = next - 1;
    } else if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length);
      if (!value) throw new DatabaseTargetError('--project attend au moins un nom de projet.');
      patterns.push(value);
      let next = index + 1;
      while (next < argv.length && !argv[next].startsWith('-')) {
        patterns.push(argv[next]);
        next += 1;
      }
      index = next - 1;
    }
  }
  if (patterns.length === 0) return null;

  const selected = new Set<E2eProjectName>();
  const unmatched: string[] = [];
  for (const pattern of patterns) {
    if (pattern.includes('*')) {
      const regex = wildcardToRegExp(pattern);
      const matches = E2E_PROJECT_NAMES.filter((name) => regex.test(name));
      if (matches.length === 0) unmatched.push(pattern);
      for (const name of matches) selected.add(name);
    } else {
      const lower = pattern.toLocaleLowerCase();
      if (isE2eProjectName(lower)) selected.add(lower);
      else unmatched.push(pattern);
    }
  }
  if (unmatched.length > 0) {
    throw new DatabaseTargetError(
      `Projet(s) E2E inconnu(s) : ${unmatched.map((name) => `« ${name} »`).join(', ')}. `
      + `Projets pris en charge : ${E2E_PROJECT_NAMES.join(', ')}.`,
    );
  }
  if (selected.size === 0) {
    throw new DatabaseTargetError('Aucun projet E2E ne correspond à la sélection.');
  }
  return selected;
}

export function activeProjectNames(
  requested: Set<E2eProjectName> | null,
): E2eProjectName[] {
  return E2E_PROJECT_NAMES.filter((name) => requested === null || requested.has(name));
}
