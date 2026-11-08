// Sandbox d'autorité d'identité pour les tests d'intégration.
//
// Deux environnements réellement séparés, SANS aucun port supplémentaire ni
// service permanent (consigne David : pas de nouveau port) :
//   - la base de test principale joue l'environnement CLIENT (DEV) ;
//   - une seconde base jetable « *_test » du même cluster loopback joue le magasin
//     de l'hôte (PROD), atteinte par un transport en mémoire qui construit de
//     véritables objets Request/Response et appelle le manipulateur d'opérations
//     RÉEL (authority-server). Le jeton, le rôle du jeton, les plafonds de taille
//     et de débit sont donc vérifiés par le code de production, pas par un mock.
//
// Aucune réponse d'autorité n'est fabriquée et aucune garde n'est neutralisée :
// « couper l'autorité » signifie faire échouer le transport, comme une panne
// réseau, et le client doit alors tomber en échec fermé.
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { handleIdentityOperation } from '@/server/identity/authority-server';
import type { StoreClient } from '@/server/identity/store';
import { canCreateDatabase, NO_CREATEDB } from './disposable-database';

export { NO_CREATEDB };

/** Origine synthétique réservée à ce test : aucun nom d'hôte n'est résolu, aucune
 *  socket n'est ouverte — le transport l'intercepte avant toute sortie réseau. */
export const AUTHORITY_TEST_ORIGIN = 'http://autorite.identity.test';

const IDENTITY_ENV_KEYS = [
  'TEMPO_IDENTITY_AUTHORITY',
  'TEMPO_IDENTITY_AUTHORITY_URL',
  'TEMPO_IDENTITY_AUTHORITY_TOKEN',
  'TEMPO_IDENTITY_AUTHORITY_HOST',
  'TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS',
  'TEMPO_IDENTITY_HOST_TOKEN',
  'TEMPO_IDENTITY_REVOCATION_TTL_MS',
  'TEMPO_IDENTITY_REVOCATION_GRACE_MS',
  'TEMPO_IDENTITY_AUTH_RATE_LIMIT',
  'TEMPO_IDENTITY_AUTH_RATE_WINDOW_MS',
  'TEMPO_IDENTITY_MAX_BODY_BYTES',
] as const;

function snapshotIdentityEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of IDENTITY_ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreIdentityEnv(saved: Record<string, string | undefined>): void {
  for (const key of IDENTITY_ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export interface DisposableStore {
  url: string;
  databaseName: string;
  client: PrismaClient;
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SAFE_ROLE_NAME = /^[A-Za-z0-9_$]{1,63}$/;

function loopbackHost(parsed: URL): string {
  return parsed.hostname.replace(/^\[|\]$/g, '');
}

function portOf(parsed: URL): string {
  return parsed.port || '5432';
}

/**
 * Résolution pure de l'URL d'administration de la fixture (aucune connexion).
 *
 * Le rôle applicatif de la base de test n'a volontairement pas le droit de créer
 * une base (tempo_dev sur le VPS) : la création et la suppression de la base fille
 * relèvent d'un rôle opérateur EXPLICITE, jamais deviné ni hérité d'un service.
 * Cette URL est contrôlée avant toute ouverture de socket : PostgreSQL, boucle
 * locale, base « *_test », et exactement le même cluster que la base runtime. Une
 * cible servie, distante ou d'un autre cluster est refusée ici, en clair — jamais
 * masquée par un `null` ni un skip.
 */
export function resolveFixtureAdminUrl(raw: string, runtimeUrl: string): URL {
  let admin: URL;
  try {
    admin = new URL(raw);
  } catch {
    throw new Error('URL opérateur de fixture refusée : URL invalide.');
  }
  if (admin.protocol !== 'postgresql:' && admin.protocol !== 'postgres:') {
    throw new Error('URL opérateur de fixture refusée : PostgreSQL attendu.');
  }
  const runtime = new URL(runtimeUrl);
  const adminHost = loopbackHost(admin);
  if (!LOOPBACK_HOSTS.has(adminHost)) {
    throw new Error(`URL opérateur de fixture refusée : hôte « ${adminHost} » hors boucle locale.`);
  }
  const adminDatabase = decodeURIComponent(admin.pathname.replace(/^\/+/, ''));
  if (!adminDatabase.endsWith('_test')) {
    throw new Error(`URL opérateur de fixture refusée : « ${adminDatabase} » n’est pas une base de test (_test).`);
  }
  if (adminHost !== loopbackHost(runtime) || portOf(admin) !== portOf(runtime)) {
    throw new Error('URL opérateur de fixture refusée : ce n’est pas le même cluster PostgreSQL que la base runtime.');
  }
  if (!decodeURIComponent(admin.username)) {
    throw new Error('URL opérateur de fixture refusée : rôle opérateur absent.');
  }
  return admin;
}

/**
 * Seconde base PostgreSQL jetable, migrée, sur le cluster loopback déjà utilisé
 * par la porte qualité. Aucune base existante n'est touchée : la cible doit être
 * loopback, la base SOURCE doit déjà être une base de test « *_test », et seule la
 * base créée ici est détruite, après fermeture de ses propres connexions.
 *
 * Séparation des rôles : la base fille est créée et détruite par le rôle
 * opérateur (paramètre explicite, sinon `TEMPO_RESET_TEST_OPERATOR_URL` fourni au
 * seul processus de tests), mais elle est **possédée par le rôle runtime** de la
 * base source. Les migrations et le client Prisma de la fixture restent donc sous
 * le rôle runtime, sans jamais accorder `CREATEDB`, `SUPERUSER` ni `CREATEROLE` à
 * ce dernier. Sans opérateur explicite, on reste sur le rôle runtime : c'est le
 * chemin historique de la porte du Mac, où il sait créer une base ; ailleurs il
 * renvoie `null` et le test est déclaré non exécutable ici.
 */
export async function createDisposableStore(
  base: string,
  prefix: string,
  operatorUrl?: string,
): Promise<DisposableStore | null> {
  let target: URL;
  try {
    target = new URL(base);
  } catch {
    throw new Error('DATABASE_URL de test invalide : sandbox d’autorité refusée.');
  }
  const hostname = loopbackHost(target);
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error('Sandbox d’autorité refusée : la base de test doit être en boucle locale.');
  }
  const sourceDatabase = decodeURIComponent(target.pathname.replace(/^\/+/, ''));
  if (!sourceDatabase.endsWith('_test')) {
    throw new Error(`Sandbox d’autorité refusée : « ${sourceDatabase} » n’est pas une base de test (_test).`);
  }
  if (!/^[a-z0-9_]+$/.test(sourceDatabase)) {
    throw new Error('Sandbox d’autorité refusée : nom de base de test inattendu.');
  }
  const name = `${prefix}_${Date.now()}_${process.pid}_test`;
  if (!/^tempo_[a-z0-9_]+_[0-9]+_[0-9]+_test$/.test(name)) {
    throw new Error('Sandbox d’autorité refusée : nom de base fille inattendu.');
  }
  // Le rôle runtime est le propriétaire attendu de la base fille : c'est lui qui
  // migrera et exécutera les requêtes, pas l'opérateur.
  const runtimeRole = decodeURIComponent(target.username);
  if (!SAFE_ROLE_NAME.test(runtimeRole)) {
    throw new Error('Sandbox d’autorité refusée : rôle runtime de la base de test inattendu.');
  }

  const explicit = (operatorUrl ?? process.env.TEMPO_RESET_TEST_OPERATOR_URL ?? '').trim();
  const adminSource = explicit ? resolveFixtureAdminUrl(explicit, base) : target;
  const admin = new pg.Client({
    host: loopbackHost(adminSource),
    port: Number(portOf(adminSource)),
    user: decodeURIComponent(adminSource.username),
    password: decodeURIComponent(adminSource.password),
    database: 'postgres',
  });
  await admin.connect();
  try {
    // Le rôle d'administration de la fixture ne doit être connecté qu'à « postgres » :
    // il ne crée ni ne détruit jamais la base d'un autre test.
    const { rows: [current] } = await admin.query<{ name: string }>('SELECT current_database() AS name');
    if (current?.name !== 'postgres') throw new Error('La connexion d’administration ne cible pas la base postgres.');
    if (!(await canCreateDatabase(admin))) {
      if (explicit) {
        // Un opérateur explicitement annoncé mais sans droit de création est une
        // configuration fausse : on échoue, on ne masque pas par un skip.
        throw new Error(`URL opérateur de fixture refusée : le rôle « ${decodeURIComponent(adminSource.username)} » ne peut pas créer de base.`);
      }
      // Rôle runtime sans droit de création et aucun opérateur fourni (porte VPS
      // sans variable) : aucune base n'est touchée, le test est non exécutable ici.
      await admin.end();
      return null;
    }
    const clash = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (clash.rowCount) throw new Error(`La base de test « ${name} » existe déjà : rien n'est réutilisé.`);
    // Propriétaire = rôle runtime, même quand le créateur est l'opérateur.
    await admin.query(`CREATE DATABASE "${name}" OWNER "${runtimeRole}"`);
  } catch (error) {
    await admin.end().catch(() => {});
    throw error;
  }

  target.pathname = `/${name}`;
  const url = target.toString();
  const client = new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString: url }) });
  try {
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'ignore',
    });
  } catch (error) {
    await client.$disconnect().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`).catch(() => {});
    await admin.end().catch(() => {});
    throw error;
  }

  let closed = false;
  return {
    url,
    databaseName: name,
    client,
    close: async () => {
      if (closed) return;
      closed = true;
      // Les connexions de la fixture sont fermées d'abord : la suppression n'a
      // donc pas besoin de FORCER l'arrêt de sessions qui ne lui appartiennent pas.
      await client.$disconnect().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.end().catch(() => {});
    },
  };
}

export interface AuthorityTransport {
  /** Simule une panne d'autorité (réseau coupé) : le client doit échouer fermé. */
  offline: () => void;
  online: () => void;
  isOffline: () => boolean;
  /** Nombre d'opérations servies (contrôle qu'aucun appel n'est fabriqué). */
  served: () => number;
  restore: () => void;
}

/**
 * Transport en mémoire réservé à l'origine synthétique de test : il construit un
 * vrai `Request` et appelle `handleIdentityOperation` avec le magasin injecté.
 * Toute autre URL est refusée, ce qui garantit qu'aucun test n'emprunte le réseau.
 *
 * `tokens` porte la configuration SERVEUR de l'hôte (jeton de lecture + jeton
 * d'écriture) : le client, lui, ne connaît que le jeton de lecture. Aucune garde
 * n'est court-circuitée — rôle du jeton, temps constant, débit et taille restent
 * appliqués par le code de production.
 */
export function installAuthorityTransport(
  store: StoreClient,
  tokens: { read: string; write: string },
): AuthorityTransport {
  const original = globalThis.fetch;
  let offline = false;
  let served = 0;
  const transport: typeof globalThis.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!raw.startsWith(`${AUTHORITY_TEST_ORIGIN}/`)) {
      throw new TypeError(`Transport d’autorité de test saisi hors de son périmètre : ${raw}`);
    }
    if (offline) throw new TypeError('authority unreachable (test)');
    const path = new URL(raw).pathname;
    const headers = new Headers();
    const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    new Headers(source).forEach((value, key) => headers.set(key, value));
    const body = typeof init?.body === 'string'
      ? init.body
      : input instanceof Request ? await input.clone().text() : '';
    const request = new Request(raw, {
      method: (init?.method ?? (input instanceof Request ? input.method : 'POST')).toUpperCase(),
      headers,
      body,
    });
    served += 1;
    return handleIdentityOperation(operationFromPath(path), request, {
      store,
      tokens,
      transact: (fn) => (store as PrismaClient).$transaction(fn),
    });
  };
  globalThis.fetch = transport;
  return {
    offline: () => { offline = true; },
    online: () => { offline = false; },
    isOffline: () => offline,
    served: () => served,
    restore: () => { globalThis.fetch = original; },
  };
}

/**
 * Routage EXACT des chemins réellement servis par Next.
 *
 * Une correspondance par suffixe (`endsWith('/authenticate')`) acceptait
 * `/authenticate` hors préfixe — un chemin que l'application ne sert pas. Un
 * client construisant de telles URL passait donc ses tests alors qu'il appelait
 * dans le vide en production. Toute autre forme retombe sur `unknown`, que le
 * serveur de test traduit en 404 comme une route inexistante.
 */
const AUTHORITY_ROUTE_OPERATIONS: Record<string, string> = {
  '/api/internal/identity/authenticate': 'authenticate',
  '/api/internal/identity/identities/get-status': 'get-status',
  '/api/internal/identity/identities': 'create',
  '/api/internal/identity/identities/set-password': 'set-password',
  '/api/internal/identity/identities/change-password': 'change-password',
  '/api/internal/identity/identities/status': 'set-status',
  '/api/internal/identity/identities/delete': 'delete',
  '/api/internal/identity/identities/set-email': 'set-email',
};

function operationFromPath(path: string): string {
  return AUTHORITY_ROUTE_OPERATIONS[path] ?? 'unknown';
}

/**
 * Configuration d'un processus CLIENT partagé (DEV) pointant sur l'autorité de
 * test. Les variables TEMPO_IDENTITY_* sont sauvegardées sous leur VRAI nom et
 * restaurées à l'identique : aucune configuration ne déborde d'un scénario sur
 * l'autre, y compris en cas d'échec du test.
 */
export function useSharedClient(token: string, hostToken?: string): () => void {
  const saved = snapshotIdentityEnv();
  process.env.TEMPO_IDENTITY_AUTHORITY = 'shared';
  process.env.TEMPO_IDENTITY_AUTHORITY_URL = AUTHORITY_TEST_ORIGIN;
  process.env.TEMPO_IDENTITY_AUTHORITY_TOKEN = token;
  delete process.env.TEMPO_IDENTITY_AUTHORITY_HOST;
  if (hostToken) process.env.TEMPO_IDENTITY_HOST_TOKEN = hostToken;
  else delete process.env.TEMPO_IDENTITY_HOST_TOKEN;
  // Cache de révocation et limitation de débit désactivés pour la détermination
  // des tests : la garde de production reste exercée par le test dédié du serveur.
  process.env.TEMPO_IDENTITY_REVOCATION_TTL_MS = '0';
  process.env.TEMPO_IDENTITY_REVOCATION_GRACE_MS = '0';
  process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '1000';
  return () => restoreIdentityEnv(saved);
}

/** Configuration d'un processus HÔTE : le magasin est écrit en process. */
export function useSharedHost(readToken: string, hostToken: string): () => void {
  const saved = snapshotIdentityEnv();
  process.env.TEMPO_IDENTITY_AUTHORITY = 'shared';
  process.env.TEMPO_IDENTITY_AUTHORITY_HOST = '1';
  process.env.TEMPO_IDENTITY_AUTHORITY_TOKEN = readToken;
  process.env.TEMPO_IDENTITY_HOST_TOKEN = hostToken;
  delete process.env.TEMPO_IDENTITY_AUTHORITY_URL;
  process.env.TEMPO_IDENTITY_REVOCATION_TTL_MS = '0';
  process.env.TEMPO_IDENTITY_REVOCATION_GRACE_MS = '0';
  process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '1000';
  return () => restoreIdentityEnv(saved);
}

/** Retour explicite au mode local (aucune autorité configurée). */
export function useLocalIdentity(): () => void {
  const saved = snapshotIdentityEnv();
  for (const key of IDENTITY_ENV_KEYS) delete process.env[key];
  return () => restoreIdentityEnv(saved);
}
