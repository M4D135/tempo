// Éprouve, DEPUIS le processus CLIENT, ce que l'autorité commune permet ou
// refuse en mode partagé.
//
// FICHIER RÉSERVÉ AU HARNAIS D'INTÉGRATION. Aucune logique métier n'est
// dupliquée : l'authentification passe par le client d'autorité du produit
// (getIdentityAuthority), donc par le vrai transport HTTP vers le processus
// hôte, avec le seul jeton de LECTURE configuré côté client.
//
// Ce que la sonde refuse d'affirmer
// ---------------------------------
// « authenticated: false » ne doit jamais pouvoir signifier « l'autorité était
// joignable mais a refusé » alors qu'en réalité elle était éteinte : une panne
// de transport est une ERREUR de sonde, jamais un verdict. De même, un refus de
// droits est reconnu par l'erreur TYPÉE du produit, pas par un catch fourre-tout.
//
// Identifiants lus depuis l'ENVIRONNEMENT, jamais depuis argv :
// TEMPO_PROBE_SHARED_EMAIL, TEMPO_PROBE_SHARED_PASSWORD.
import { assertEnvironmentDatabase } from '@/server/domain/database-target';
import { assertTestOnlyTarget } from './guard-test-only';
import { getIdentityAuthority, IdentityForbiddenError, IdentityUnavailableError } from '@/server/identity/authority';
import { clientToken, hostToken, identityMode, isIdentityHost } from '@/server/identity/config';

class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeError';
  }
}

function fail(message: string): never {
  throw new ProbeError(message);
}

/** Code d'erreur réduit à un jeton sûr : aucun message libre (Prisma, transport,
 *  TLS) ne sort, car il pourrait porter une URL ou un secret. */
function safeCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,39}$/.test(code)) return code;
  }
  return 'erreur_de_transport';
}

/**
 * Une URL d'autorité de test est une cible INTERNE : loopback, HTTP, port
 * numérique. Vérifiée avant la première émission d'identifiants — une
 * configuration qui pointerait ailleurs est refusée plutôt que testée.
 *
 * Le CONTRAT DU CLIENT est aussi vérifié ici : `rawPost` (src/server/identity/
 * authority.ts) concatène la valeur configurée avec « /authenticate » ou
 * « /identities/get-status ». La valeur doit donc déjà porter le préfixe des
 * routes internes. Une configuration qui rendrait seulement l'origine est
 * refusée FERMÉMENT, avec un message qui nomme la cause : c'est exactement le
 * défaut qui faisait échouer le mode partagé en `IdentityUnavailableError`
 * pendant que des sondes manuelles, elles, passaient.
 *
 * Retourne l'ORIGINE (schéma + hôte + port), pour que les sondes qui assemblent
 * des chemins absolus n'aient jamais à doubler le préfixe.
 */
const AUTHORITY_PREFIX = '/api/internal/identity';

function assertLoopbackAuthorityUrl(raw: string): string {
  if (!raw) fail('TEMPO_IDENTITY_AUTHORITY_URL absent : mode partagé impossible.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('TEMPO_IDENTITY_AUTHORITY_URL illisible : aucune requête tentée.');
  }
  if (url.protocol !== 'http:') fail('protocole de l’autorité refusé : http interne attendu.');
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase())) {
    fail(`hôte de l’autorité « ${url.hostname} » refusé : loopback attendue.`);
  }
  if (!/^\d{2,5}$/.test(url.port)) fail('port de l’autorité absent ou invalide.');
  // Le préfixe fait PARTIE de la valeur configurée : ni absent, ni doublé.
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== AUTHORITY_PREFIX) {
    fail(
      `URL d’autorité incohérente avec le contrat du client : chemin « ${pathname || '(racine)'} », `
      + `« ${AUTHORITY_PREFIX} » attendu (le produit ajoute lui-même /authenticate et /identities/get-status).`,
    );
  }
  return url.origin;
}

const ROUTES = {
  create: `${AUTHORITY_PREFIX}/identities`,
  getStatus: `${AUTHORITY_PREFIX}/identities/get-status`,
} as const;

interface Outcome {
  status: number;
  errorField: string;
}

/** Requête vers une route ABSOLUE, construite depuis l'origine — jamais depuis
 *  la base configurée, sous peine de doubler le préfixe. */
async function post(origin: string, route: string, token: string, body: unknown): Promise<Outcome> {
  if (!route.startsWith(AUTHORITY_PREFIX)) fail('route de sonde hors du préfixe de l’autorité.');
  let response: Response;
  try {
    response = await fetch(`${origin}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    // Panne de transport : ce n'est jamais un refus de droits.
    fail(`jointure de l’autorité impossible (${safeCode(error)})`);
  }
  let errorField = 'corps_absent';
  try {
    const parsed = await response.json() as { error?: unknown };
    errorField = typeof parsed?.error === 'string' ? parsed.error : 'corps_sans_error';
  } catch {
    errorField = 'corps_illisible';
  }
  return { status: response.status, errorField };
}

/** Authentifie via le client du produit, en distinguant refus et panne. */
async function authenticateOrFail(authority: ReturnType<typeof getIdentityAuthority>, login: string, password: string) {
  try {
    return await authority.authenticate(login, password);
  } catch (error) {
    if (error instanceof IdentityUnavailableError) {
      fail('autorité injoignable ou mal configurée : aucun verdict d’authentification ne peut être rendu.');
    }
    fail(`authentification impossible (${safeCode(error)})`);
  }
}

async function main() {
  if (identityMode() !== 'shared') fail('le client n’est pas en mode partagé.');
  if (isIdentityHost()) fail('ce processus se déclare hôte : ce n’est pas le rôle testé ici.');
  // Un client qui détiendrait le jeton d'écriture invaliderait toute la preuve.
  if (!clientToken()) fail('aucun jeton de lecture configuré côté client.');
  if (hostToken()) fail('le client détient un jeton d’écriture : configuration refusée.');

  // Gardes pures, avant toute ouverture de connexion ou requête.
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail('DATABASE_URL manquant : aucune vérification tentée.');
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  assertTestOnlyTarget(connectionString, process.env.TEMPO_ENV);

  // Origine validée : les routes sont assemblées en chemins absolus depuis elle,
  // jamais depuis la base configurée (qui porterait déjà le préfixe).
  const authorityOrigin = assertLoopbackAuthorityUrl((process.env.TEMPO_IDENTITY_AUTHORITY_URL ?? '').trim());

  const email = (process.env.TEMPO_PROBE_SHARED_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.TEMPO_PROBE_SHARED_PASSWORD ?? '';
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) fail('TEMPO_PROBE_SHARED_EMAIL absent ou invalide.');
  if (password.length < 12) fail('TEMPO_PROBE_SHARED_PASSWORD absent ou trop court.');

  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared' || authority.host) fail('le client d’autorité n’est pas en rôle client.');

  // 1. Authentification RÉELLE via l'autorité (HTTP vers le processus hôte).
  const accepted = await authenticateOrFail(authority, email, password);
  const rejected = await authenticateOrFail(authority, email, 'mot-de-passe-volontairement-faux');

  // 2. Écriture du magasin avec le jeton de LECTURE, en HTTP direct sur l'hôte.
  //    Le client du produit refuse sans émettre de requête : seule une requête
  //    directe prouve que c'est bien le SERVEUR qui ferme la porte.
  const writeWithReadToken = await post(authorityOrigin, ROUTES.create, clientToken(), {
    email: `ecrit-illicite-${Date.now()}@harnais.lan`,
    password: 'tentative-d-ecriture-1234',
  });

  // 3. Le client du produit doit refuser d'écrire, par l'erreur TYPÉE du produit.
  let clientWriteRefused = false;
  try {
    await authority.createIdentity({ email: `client-${Date.now()}@harnais.lan`, password: 'tentative-12345678' });
  } catch (error) {
    if (error instanceof IdentityForbiddenError) clientWriteRefused = true;
    else fail(`écriture client refusée pour une raison inattendue (${safeCode(error)})`);
  }

  // 4. Un client ne sert JAMAIS les routes internes : 404 « not_found » du
  //    routeur, et surtout PAS le corps « unknown_subject » de l'hôte.
  const ownPort = process.env.PORT ?? '3011';
  if (!/^\d{2,5}$/.test(ownPort)) fail('PORT invalide.');
  const ownInternal = await post(`http://127.0.0.1:${ownPort}`, ROUTES.create, clientToken(), {
    email: `sonde-client-${Date.now()}@harnais.lan`,
    password: 'tentative-12345678',
  });

  console.log(JSON.stringify({
    authenticated: accepted !== null && accepted.subjectId !== null,
    // L'origine d'organisation vient de l'hôte : sans elle, aucune ouverture
    // DEV contrôlée n'est possible (provisionDevAccountFromAuthority refuse).
    originReportedByHost: typeof accepted?.organizationSlug === 'string' && accepted.organizationSlug.length > 0,
    wrongPasswordRejected: rejected === null,
    writeRefusedByReadToken: writeWithReadToken.status === 403 && writeWithReadToken.errorField === 'forbidden',
    clientWriteRefusedByTypedError: clientWriteRefused,
    clientDoesNotServeInternal: ownInternal.status === 404 && ownInternal.errorField !== 'unknown_subject',
    statuses: {
      writeWithReadToken: writeWithReadToken.status,
      ownInternal: ownInternal.status,
    },
  }));
}

main().catch((error) => {
  if (error instanceof ProbeError) {
    console.error(`probe-shared-client: ${error.message}`);
  } else {
    console.error(`probe-shared-client: échec technique (${safeCode(error)})`);
  }
  process.exitCode = 1;
});
