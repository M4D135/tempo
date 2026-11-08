// Éprouve, DEPUIS le processus HÔTE, la séparation des deux jetons de
// l'autorité commune, sur les VRAIES routes internes du produit.
//
// FICHIER RÉSERVÉ AU HARNAIS D'INTÉGRATION. Aucune règle métier n'est
// dupliquée : chaque vérification est une requête HTTP vers le routeur
// `src/app/api/internal/identity/**` servi par ce processus.
//
// Ce que la sonde refuse d'affirmer
// ---------------------------------
// Un statut 404 seul ne prouve PAS qu'une autorisation a réussi : le proxy, une
// route absente ou Next.js lui-même rendent des 404 génériques. Chaque verdict
// exige donc le STATUT **et** le corps JSON exact de l'endpoint
// (« unknown_subject » quand la cible n'existe pas). Un contrôle négatif (route
// inexistante) confirme par ailleurs qu'un 404 sans ce corps reste un échec.
//
// Aucun jeton n'est imprimé ni transmis en argument : ils sont lus depuis
// l'environnement du seul processus hôte.
import { assertEnvironmentDatabase } from '@/server/domain/database-target';
import { assertTestOnlyTarget } from './guard-test-only';
import { clientToken, hostToken, identityMode, isIdentityHost } from '@/server/identity/config';

/** Échec de la sonde : message écrit ICI, donc sûr à afficher. */
class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeError';
  }
}

function fail(message: string): never {
  throw new ProbeError(message);
}

/** Code d'erreur Node réduit à un jeton sûr. Un message libre (exception
 *  Prisma, transport, TLS) ne sort JAMAIS : il pourrait porter une URL, un
 *  mot de passe ou un jeton. */
function safeCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,39}$/.test(code)) return code;
  }
  return 'erreur_de_transport';
}

/**
 * Les chemins sont ceux du routeur Next.js, non déduits de l'opération : c'est
 * le CHEMIN qui porte l'opération, jamais le corps.
 */
const ROUTES = {
  create: '/api/internal/identity/identities',
  setStatus: '/api/internal/identity/identities/status',
  getStatus: '/api/internal/identity/identities/get-status',
  // Route volontairement inexistante : contrôle négatif du « 404 générique ».
  nowhere: '/api/internal/identity/identities/absent-du-routeur',
} as const;

interface Outcome {
  status: number;
  /** Champ `error` du corps JSON, ou sentinelle fixe s'il est absent/illisible. */
  errorField: string;
}

async function post(baseUrl: string, route: string, token: string, body: unknown): Promise<Outcome> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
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

/** Le corps d'un endpoint réel de l'autorité, distingué d'un 404 générique. */
const UNKNOWN_SUBJECT = 'unknown_subject';
const FORBIDDEN = 'forbidden';

async function main() {
  if (identityMode() !== 'shared') fail('le processus hôte n’est pas en mode partagé.');
  if (!isIdentityHost()) fail('ce processus n’est pas déclaré hôte du magasin.');

  const read = clientToken();
  const write = hostToken();
  if (!read || !write) fail('les deux jetons de l’autorité doivent être configurés sur l’hôte.');
  if (read === write) fail('jeton de lecture identique au jeton d’écriture : configuration refusée.');

  // Les deux gardes, AVANT la première requête. Elles sont pures : aucune
  // connexion n'est ouverte ici, et le magasin est manipulé par le seul
  // singleton src/server/db du produit, jamais par cette sonde.
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail('DATABASE_URL manquant : aucune vérification tentée.');
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  assertTestOnlyTarget(connectionString, process.env.TEMPO_ENV);

  // Cible interne : loopback, vérifiée avant toute émission de jeton.
  const port = process.env.PORT ?? '3010';
  if (!/^\d{2,5}$/.test(port)) fail('PORT invalide.');
  const baseUrl = `http://127.0.0.1:${port}`;

  const unknownSubject = { subjectId: 'sujet-inexistant-du-harnais', status: 'DISABLED' as const };
  const unknownSubjectOnly = { subjectId: 'sujet-inexistant-du-harnais' };

  // Opérations réservées à l'hôte, sur une cible qui n'existe pas : le refus
  // d'autorisation (403/forbidden) et l'absence de cible (404/unknown_subject)
  // sont deux issues distinctes, et c'est cette distinction qui est mesurée.
  const writeOnHostOp = await post(baseUrl, ROUTES.setStatus, write, unknownSubject);
  const readOnHostOp = await post(baseUrl, ROUTES.setStatus, read, unknownSubject);
  const anonymousOnHostOp = await post(baseUrl, ROUTES.setStatus, '', unknownSubject);
  // Contrôles positifs : le serveur n'est pas un mur qui refuserait tout.
  const writeOnReadOp = await post(baseUrl, ROUTES.getStatus, write, unknownSubjectOnly);
  const readOnReadOp = await post(baseUrl, ROUTES.getStatus, read, unknownSubjectOnly);
  // Contrôle négatif : une route absente rend un 404 sans le corps de l'endpoint.
  const unknownRoute = await post(baseUrl, ROUTES.nowhere, write, unknownSubject);

  console.log(JSON.stringify({
    // Autorisation réussie sur une opération réservée : le handler a répondu.
    writeReachesAuthority: writeOnHostOp.status === 404 && writeOnHostOp.errorField === UNKNOWN_SUBJECT,
    // Le jeton de lecture est fermé sur cette même opération.
    readBlockedOnHostOp: readOnHostOp.status === 403 && readOnHostOp.errorField === FORBIDDEN,
    // Aucune authentification : même fermeture.
    anonymousBlockedOnHostOp: anonymousOnHostOp.status === 403 && anonymousOnHostOp.errorField === FORBIDDEN,
    // Le jeton d'écriture est admis sur une opération de lecture (le refus n'est
    // pas un simple « tout est fermé »).
    writeAcceptedOnReadOp: writeOnReadOp.status === 404 && writeOnReadOp.errorField === UNKNOWN_SUBJECT,
    readAcceptedOnReadOp: readOnReadOp.status === 404 && readOnReadOp.errorField === UNKNOWN_SUBJECT,
    // Un 404 de route absente ne ressemble PAS à une autorisation réussie.
    unknownRouteIsNotAuthorization: unknownRoute.status === 404 && unknownRoute.errorField !== UNKNOWN_SUBJECT,
    // Statuts bruts, sans corps : utiles au diagnostic, jamais à la preuve.
    statuses: {
      writeOnHostOp: writeOnHostOp.status,
      readOnHostOp: readOnHostOp.status,
      anonymousOnHostOp: anonymousOnHostOp.status,
      writeOnReadOp: writeOnReadOp.status,
      readOnReadOp: readOnReadOp.status,
      unknownRoute: unknownRoute.status,
    },
  }));
}

main().catch((error) => {
  if (error instanceof ProbeError) {
    console.error(`probe-shared-host: ${error.message}`);
  } else {
    // Message FIXE : une exception Prisma ou réseau ne sort jamais telle quelle.
    console.error(`probe-shared-host: échec technique (${safeCode(error)})`);
  }
  // Pas de process.exit : il court-circuiterait tout finally ajouté plus bas.
  process.exitCode = 1;
});
