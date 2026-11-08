// Garde réservée aux outils de test du pack Linux.
//
// assertEnvironmentDatabase (src/server/domain/database-target) est la garde du
// PRODUIT : elle accepte aussi des bases légitimes servies, ce qui suffit à
// l'application mais pas à une sonde de harnais. Ce module ajoute, AVANT toute
// lecture ou écriture, trois exigences que le produit n'impose pas :
//
//   1. l'hôte est strictement loopback ;
//   2. le nom de la base finit par « _test » ;
//   3. l'environnement d'exécution est « dev ».
//
// Aucune de ces conditions ne se substitue à la garde du produit : les deux
// s'additionnent. Le module est délibérément PUR — aucune connexion, aucune
// importation Prisma, aucun accès réseau — pour que ses rejets soient testables
// sans serveur PostgreSQL.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class TestOnlyTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestOnlyTargetError';
  }
}

/**
 * Vérifie qu'une chaîne de connexion ne peut désigner qu'une base de test
 * jetable locale. Lève TestOnlyTargetError sinon ; ne retourne rien sinon.
 */
export function assertTestOnlyTarget(connectionString: string | undefined, environment: string | undefined): void {
  const url = parse(connectionString);
  const database = url.pathname.replace(/^\//, '');

  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new TestOnlyTargetError(
      `hôte « ${url.hostname} » refusé : la sonde de test n'admet que la loopback (127.0.0.1, localhost, ::1).`,
    );
  }
  if (!database.endsWith('_test')) {
    throw new TestOnlyTargetError(
      `base « ${database} » refusée : seuls les noms suffixés « _test » sont admissibles.`,
    );
  }
  // Le nom de base ne suffit pas : tempo_prod_test existerait légitimement sous
  // TEMPO_ENV=prod. La sonde n'a rien à faire sur une instance réelle.
  if (environment !== 'dev') {
    throw new TestOnlyTargetError(
      `TEMPO_ENV=${environment ?? '(absent)'} refusé : la sonde de test s'exécute uniquement sous « dev ».`,
    );
  }
}

function parse(connectionString: string | undefined): URL {
  if (!connectionString || !connectionString.trim()) {
    throw new TestOnlyTargetError('chaîne de connexion absente : rien à valider.');
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new TestOnlyTargetError('chaîne de connexion illisible : aucune lecture tentée.');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new TestOnlyTargetError(`protocole « ${url.protocol} » refusé : postgresql attendu.`);
  }
  if (!url.hostname) {
    throw new TestOnlyTargetError('aucun hôte dans la chaîne de connexion.');
  }
  return url;
}
