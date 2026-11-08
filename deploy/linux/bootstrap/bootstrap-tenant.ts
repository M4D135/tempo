// Bootstrap d'une instance Tempo locale, exécuté DANS le conteneur applicatif.
//
// Ce script n'invente aucune règle métier : il passe par les services existants
// (initializeTenantConfiguration, initializeTenantAdminRoles,
// provisionDevLocalAdmin) et par les mêmes gardes que l'application. Aucune
// donnée métier n'est insérée : l'organisation créée est vide, sans équipe,
// sans demande, sans solde.
//
// Reprise sur erreur : l'organisation ET son administrateur sont créés dans une
// SEULE transaction sérialisable. Un arrêt entre les deux ne peut donc pas
// laisser une organisation sans administrateur. Relancé, le script vérifie
// l'administrateur existant et le recrée s'il manque ou n'est pas éligible —
// il ne se contente pas de dire « organisation déjà présente ».
//
// Usage :
//   node --import tsx deploy/linux/bootstrap/bootstrap-tenant.ts \
//     --environment prod --organization nova \
//     --admin-email admin@nova.lan --admin-first-name Administrateur \
//     --admin-last-name Tempo
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { hashPassword } from '@/server/auth-password';
import { assertEnvironmentDatabase } from '@/server/domain/database-target';
import { initializeTenantConfiguration, initializeTenantAdminRoles } from '@/server/services/initialize-tenant';
import { provisionDevLocalAdmin, DEV_ADMIN_SOURCE } from '@/server/services/dev-admin';
import { audit } from '@/server/services/audit';
import { DomainError } from '@/server/services/errors';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { devAdminLogin, isIdentityHost } from '@/server/identity/config';

type Options = {
  environment: 'prod' | 'dev' | 'staging';
  organization: string;
  adminEmail: string;
  adminFirstName: string;
  adminLastName: string;
};

/** Marqueur de propriété du compte utilisé comme acteur d'amorçage. Il n'existe
 *  que dans ce script : c'est la trace explicite qui autorise l'élévation et le
 *  retrait, et rien d'autre. Aucun compte humain ne porte cette valeur. */
const BOOTSTRAP_ACTOR_SOURCE = 'bootstrap-actor';

/** Le code de sortie est fixé par le captureur de main(). Un échec doit LEVER,
 *  jamais appeler process.exit() : un exit contournerait le finally qui retire
 *  l'élévation temporaire et laisserait un acteur privilégié derrière lui. */
class BootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapError';
  }
}

function fail(message: string): never {
  console.error(`bootstrap: ${message}`);
  throw new BootstrapError(message);
}

function parseArgs(argv: string[]): Options {
  const allowed = new Set(['--environment', '--organization', '--admin-email', '--admin-first-name', '--admin-last-name']);
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(key ?? '') || !value || value.startsWith('--')) fail(`argument invalide : ${key ?? '(vide)'}`);
    if (options.has(key!)) fail(`argument dupliqué : ${key}`);
    options.set(key!, value!);
  }
  const need = (name: string) => {
    const value = options.get(name);
    if (!value) fail(`argument obligatoire manquant : ${name}`);
    return value;
  };
  const environment = need('--environment');
  if (environment !== 'prod' && environment !== 'dev' && environment !== 'staging') {
    fail('--environment doit valoir prod, dev ou staging.');
  }
  const organization = need('--organization').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(organization)) fail('--organization invalide (lettres minuscules, chiffres, tirets).');
  const adminEmail = need('--admin-email').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(adminEmail)) fail('--admin-email invalide.');
  const firstName = need('--admin-first-name');
  const lastName = need('--admin-last-name');
  if (!/^[A-Za-zÀ-ÿ' -]{1,60}$/.test(firstName) || !/^[A-Za-zÀ-ÿ' -]{1,60}$/.test(lastName)) {
    fail('--admin-first-name / --admin-last-name invalides.');
  }
  return { environment, organization, adminEmail, adminFirstName: firstName, adminLastName: lastName };
}

function client(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail('DATABASE_URL manquant.');
  // Garde du moteur : le nom de la base doit correspondre à TEMPO_ENV.
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  return new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString }) });
}

/** Un administrateur n'est « éligible » que s'il peut réellement ouvrir une
 *  session : actif, non supprimé, rattaché à l'organisation, avec une empreinte. */
function eligibleAdminWhere(organizationId: string) {
  return {
    organizationId,
    role: 'ADMIN' as const,
    status: 'ACTIVE' as const,
    deletedAt: null,
    passwordHash: { not: null as unknown as string },
  };
}

/** Adresse réservée à l'acteur d'amorçage. Le domaine « .invalid » (RFC 6761)
 *  ne peut recevoir aucun courriel : cette ligne n'est pas une personne. */
function bootstrapActorEmail(organization: string): string {
  return `tempo-bootstrap-actor@${organization}.invalid`;
}

/** Ramène tout acteur d'amorçage encore élevé de cette organisation à l'état non
 *  privilégié. Exécuté EN DÉBUT de passe : après un arrêt brutal entre
 *  l'élévation et la révocation, le point de départ redevient le même que si
 *  rien ne s'était passé. Borné par la marque : aucune ligne humaine atteignable. */
async function recoverStaleActors(db: PrismaClient, organizationId: string): Promise<void> {
  const stale = await db.user.updateMany({
    where: { organizationId, identitySource: BOOTSTRAP_ACTOR_SOURCE, isSuperAdmin: true },
    data: { isSuperAdmin: false, status: 'DISABLED', deletedAt: new Date() },
  });
  if (stale.count > 0) {
    await audit({
      organizationId,
      actorId: null,
      action: 'bootstrap.dev_actor_privilege_revoked',
      subjectType: 'user',
      subjectId: null,
      data: { reason: 'stale_actor_recovered', count: stale.count },
    });
    console.log(`bootstrap: ${stale.count} acteur(s) d’amorçage résiduel(s) ramenés à l’état non privilégié avant reprise.`);
  }
}

/** Crée ou RÉUTILISE l'acteur technique. La réutilisation est la règle : une
 *  relance ne doit pas laisser une ligne de plus à chaque passage. L'élévation
 *  n'est accordée qu'à une ligne portant déjà la marque. */
async function ensureBootstrapActor(db: PrismaClient, organizationId: string, email: string): Promise<string> {
  const existing = await db.user.findFirst({
    where: { organizationId, email, identitySource: BOOTSTRAP_ACTOR_SOURCE },
    select: { id: true, passwordHash: true, identitySubjectId: true },
  });
  if (existing) {
    // Contrôle des invariants AVANT toute élévation. Une ligne marquée qui porte
    // une empreinte ou un rattachement au magasin commun n'est plus un simple
    // outil technique : l'élever rouvrirait une voie d'authentification
    // privilégiée. Échec fermé — ce script ne répare pas, et ne touche jamais un
    // compte humain.
    if (existing.passwordHash !== null || existing.identitySubjectId !== null) {
      fail(
        `l’acteur d’amorçage marqué « ${email} » porte une empreinte de mot de passe ou un rattachement au magasin commun : `
        + 'élévation refusée. Vérifiez ce compte manuellement avant toute réinstallation.',
      );
    }
    const raised = await db.user.updateMany({
      where: { id: existing.id, organizationId, identitySource: BOOTSTRAP_ACTOR_SOURCE },
      data: { status: 'ACTIVE', isSuperAdmin: true, deletedAt: null },
    });
    if (raised.count !== 1) {
      fail(`l’acteur d’amorçage marqué n’a pas pu être réactivé (${raised.count} ligne modifiée).`);
    }
    return existing.id;
  }

  const created = await db.user.create({
    data: {
      organizationId,
      email,
      firstName: 'Amorçage',
      lastName: 'Tempo',
      displayName: 'Acteur d’amorçage (usage technique)',
      role: 'ADMIN',
      status: 'ACTIVE',
      // AUCUNE empreinte, volontairement : sans mot de passe, ce compte ne peut
      // pas ouvrir de session, même pendant la fenêtre où il est élevé.
      passwordHash: null,
      mustChangePassword: false,
      isSuperAdmin: true,
      identitySubjectId: null,
      identitySource: BOOTSTRAP_ACTOR_SOURCE,
    },
    select: { id: true },
  });
  await audit({
    organizationId,
    actorId: created.id,
    action: 'bootstrap.dev_actor_created',
    subjectType: 'user',
    subjectId: created.id,
    data: { reason: 'dev_local_admin_provisioning' },
  });
  return created.id;
}

/** Révocation bornée : la marque, l'organisation et l'identifiant sont exigés
 *  ensemble. Le compte redevient invisible (suppression douce), désactivé et
 *  sans élévation — et il reste réutilisable à la relance. */
async function revokeBootstrapActor(db: PrismaClient, organizationId: string, actorId: string): Promise<void> {
  const revoked = await db.user.updateMany({
    where: { id: actorId, organizationId, identitySource: BOOTSTRAP_ACTOR_SOURCE, deletedAt: null },
    data: { isSuperAdmin: false, status: 'DISABLED', deletedAt: new Date() },
  });
  if (revoked.count !== 1) {
    fail(`l’élévation de l’acteur d’amorçage n’a pas pu être retirée (${revoked.count} ligne modifiée).`);
  }
  await audit({
    organizationId,
    actorId,
    action: 'bootstrap.dev_actor_privilege_revoked',
    subjectType: 'user',
    subjectId: actorId,
    data: { reason: 'dev_local_admin_provisioned' },
  });
  console.log("bootstrap: acteur d’amorçage révoqué (sans empreinte, désactivé, plus aucune élévation).");
}

/** Preuve de fin : aucun acteur marqué ne reste privilégié, le compte dédié est
 *  bien établi, et le compte administrateur humain de cette organisation n'a
 *  jamais reçu l'élévation. */
async function assertDevEndState(
  db: PrismaClient,
  organizationId: string,
  login: string,
  adminEmail: string,
): Promise<void> {
  const privilegedActors = await db.user.count({
    where: { organizationId, identitySource: BOOTSTRAP_ACTOR_SOURCE, isSuperAdmin: true },
  });
  if (privilegedActors !== 0) {
    fail(`${privilegedActors} acteur(s) d’amorçage encore privilégié(s) en fin d’initialisation.`);
  }
  const dedicated = await db.user.count({
    where: { organizationId, email: login, identitySource: DEV_ADMIN_SOURCE, isSuperAdmin: true, status: 'ACTIVE', deletedAt: null },
  });
  if (dedicated !== 1) {
    fail(`compte admin local de développement absent ou non éligible après initialisation (${dedicated} trouvé).`);
  }
  const humanAdmin = await db.user.findFirst({
    where: { organizationId, email: adminEmail, identitySource: 'local' },
    select: { isSuperAdmin: true },
  });
  if (humanAdmin?.isSuperAdmin) {
    fail(`le compte administrateur « ${adminEmail} » détient la super-administration : l'amorçage ne doit jamais élever un compte humain.`);
  }
  console.log(`bootstrap: DEV établi — compte dédié « ${login} » seul privilégié, aucun acteur d’amorçage actif.`);
}

async function establishDevLocalAdmin(
  db: PrismaClient,
  context: { organizationId: string; organization: string; login: string; adminEmail: string },
): Promise<void> {
  const { organizationId, login } = context;

  // Point de départ normalisé, quel que soit l'état laissé par une exécution
  // interrompue.
  await recoverStaleActors(db, organizationId);

  const existing = await db.user.findUnique({
    where: { email: login },
    select: {
      id: true, organizationId: true, identitySource: true, identitySubjectId: true,
      isSuperAdmin: true, status: true, deletedAt: true, passwordHash: true,
    },
  });

  if (existing) {
    const coherent = existing.organizationId === organizationId
      && existing.identitySource === DEV_ADMIN_SOURCE
      && existing.identitySubjectId === null
      && existing.isSuperAdmin
      && existing.status === 'ACTIVE'
      && existing.deletedAt === null
      && typeof existing.passwordHash === 'string'
      && existing.passwordHash.startsWith('$2');
    if (!coherent) {
      // Échec fermé AVANT toute élévation : réparer un compte incohérent
      // exigerait de choisir qui a tort, ce que ce script ne fait pas.
      fail(`le compte « ${login} » existe déjà mais n'est pas le compte admin local attendu (organisation, source, statut, élévation ou empreinte incohérents). Aucune réparation automatique : corrigez le compte explicitement.`);
    }
    console.log(`bootstrap: compte admin local de développement « ${login} » déjà présent et cohérent — empreinte et sessions conservées, secret non comparé.`);
    await assertDevEndState(db, organizationId, login, context.adminEmail);
    return;
  }

  const actorId = await ensureBootstrapActor(db, organizationId, bootstrapActorEmail(context.organization));

  // Pas de finally : la révocation doit s'exécuter sur les deux chemins sans
  // masquer l'erreur d'origine. Un échec de provisionnement laisse donc un
  // acteur révoqué, jamais un acteur élevé.
  let provisioningError: unknown;
  try {
    const result = await provisionDevLocalAdmin({ id: actorId, organizationId });
    console.log(`bootstrap: compte admin local de développement « ${login} » ${result.created ? 'créé' : 'déjà présent'} — ${result.message}`);
  } catch (error) {
    if (error instanceof DomainError && error.code === 'dev_admin_environment') {
      provisioningError = new BootstrapError(`environnement dev non reconnu pour le compte local : ${error.message}`);
    } else {
      provisioningError = error;
    }
  }

  await revokeBootstrapActor(db, organizationId, actorId);

  if (provisioningError) throw provisioningError;
  await assertDevEndState(db, organizationId, login, context.adminEmail);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (currentRuntimeEnvironment() !== options.environment) {
    fail(`TEMPO_ENV=${currentRuntimeEnvironment()} ne correspond pas à --environment ${options.environment}.`);
  }
  const db = client();
  // Le client est déconnecté sur TOUTS les chemins : succès, échec métier levé
  // par fail() ou exception inattendue. Un client laissé ouvert en erreur
  // retiendrait un pool de connexions et ferait passer un échec pour un état
  // propre.
  try {
    const year = new Date().getFullYear();
  const adminPassword = (process.env.TEMPO_BOOTSTRAP_ADMIN_PASSWORD ?? '').trim();
  if (adminPassword.length < 12) {
    fail('TEMPO_BOOTSTRAP_ADMIN_PASSWORD absent ou trop court (12 caractères minimum).');
  }
  // Empreinte calculée HORS transaction : le hachage bcrypt ne doit pas retenir
  // un verrou de base de données.
  const passwordHash = await hashPassword(adminPassword);

  let organizationId: string;
  let createdOrganization = false;
  let createdAdmin = false;

  try {
    const result = await db.$transaction(async (tx) => {
      let organization = await tx.organization.findFirst({
        where: { OR: [{ slug: options.organization }, { name: options.organization }] },
        select: { id: true, slug: true },
      });
      let created = false;
      if (!organization) {
        organization = await tx.organization.create({
          data: {
            name: options.organization,
            slug: options.organization,
            locale: 'fr-FR',
            timezone: 'Europe/Paris',
            schoolHolidaysZone: 'B',
            settings: { productName: 'Tempo', signature: 'Les congés, sans le tableur.' },
          },
          select: { id: true, slug: true },
        });
        await initializeTenantConfiguration(tx, organization.id, year);
        created = true;
      }

      // Une organisation existante SANS administrateur éligible n'est pas une
      // initialisation terminée : on répare au lieu de passer son chemin.
      const existingAdmin = await tx.user.findFirst({
        where: eligibleAdminWhere(organization.id),
        select: { id: true },
      });
      let adminUserId: string;
      let adminCreated = false;
      if (existingAdmin) {
        adminUserId = existingAdmin.id;
      } else {
        const site = await tx.site.findFirst({ where: { organizationId: organization.id }, select: { id: true } });
        const schedule = await tx.workSchedule.findFirst({ where: { organizationId: organization.id }, select: { id: true } });
        const admin = await tx.user.create({
          data: {
            organizationId: organization.id,
            email: options.adminEmail,
            firstName: options.adminFirstName,
            lastName: options.adminLastName,
            displayName: `${options.adminFirstName} ${options.adminLastName}`,
            role: 'ADMIN',
            status: 'ACTIVE',
            passwordHash,
            // Le compte initial doit changer son mot de passe à la première
            // connexion : le secret sort d'un fichier 0600, il n'est pas « connu ».
            mustChangePassword: true,
            // Le compte administrateur humain n'est JAMAIS super-administrateur,
            // y compris en développement. L'élévation nécessaire au provisionnement
            // du compte admin local appartient à un acteur temporaire marqué, créé
            // et révoqué par ce script (voir BOOTSTRAP_ACTOR_SOURCE) : un compte
            // destiné à un humain ne traverse jamais un état privilégié.
            isSuperAdmin: false,
            siteId: site?.id ?? null,
            workScheduleId: schedule?.id ?? null,
          },
          select: { id: true },
        });
        adminUserId = admin.id;
        adminCreated = true;
        await initializeTenantAdminRoles(tx, organization.id, admin.id);
      }

      await audit({
        organizationId: organization.id,
        actorId: adminUserId,
        action: 'bootstrap.tenant_initialized',
        subjectType: 'organization',
        subjectId: organization.id,
        data: { environment: options.environment, createdOrganization: created, createdAdmin: adminCreated },
      }, tx);

      return { organizationId: organization.id, adminId: adminUserId, created, adminCreated };
    }, { isolationLevel: 'Serializable', maxWait: 10_000, timeout: 60_000 });

    organizationId = result.organizationId;
    createdOrganization = result.created;
    createdAdmin = result.adminCreated;
  } catch (error) {
    // Pas de déconnexion ici : le finally de main() s'en charge sur tous les
    // chemins, y compris les échecs levés plus bas.
    throw error;
  }

  console.log(`bootstrap: organisation « ${options.organization} » ${createdOrganization ? 'créée' : 'retrouvée'}, administrateur ${createdAdmin ? 'créé' : 'déjà présent'}.`);

  // ── Compte admin local de développement ────────────────────────────────────
  // Réservé à TEMPO_ENV=dev. Quatre règles, toutes vérifiables par le harnais :
  //   1. Idempotence sans rotation. provisionDevLocalAdmin REFAIT l'empreinte et
  //      SUPPRIME les sessions quand le compte existe déjà
  //      (src/server/services/dev-admin.ts:106-112) : on ne le rappelle donc que
  //      si le compte dédié est absent.
  //   2. Un compte existant et cohérent conserve son empreinte, y compris après
  //      un changement de mot de passe VOLONTAIRE. La cohérence structurelle est
  //      contrôlée, jamais le secret d'installation.
  //   3. L'acteur est un compte TEMPORAIRE marqué (BOOTSTRAP_ACTOR_SOURCE) et
  //      SANS empreinte de mot de passe : sans empreinte, aucune session
  //      (src/server/auth.ts:500 exige passwordHash). La marque est l'unique
  //      titre qui autorise à élever et à révoquer ce compte. Aucun
  //      administrateur humain établi n'est élevé, rétrogradé ni réutilisé.
  //   4. La révocation n'est pas confiée à un finally : elle s'exécute sur les
  //      deux chemins, succès comme échec, et l'erreur d'origine est conservée.
  //      Un arrêt brutal est rattrapé au passage suivant par la reprise de
  //      résidu, qui ramène tout acteur marqué à l'état non privilégié.
  if (options.environment === 'dev') {
    if (isIdentityHost()) {
      console.log("bootstrap: processus déclaré hôte du magasin — le compte admin local de développement n'est pas créé ici.");
    } else {
      await establishDevLocalAdmin(db, {
        organizationId,
        organization: options.organization,
        login: devAdminLogin(),
        adminEmail: options.adminEmail,
      });
    }
  }

  } finally {
    await db.$disconnect();
  }
}

main().catch(async (error) => {
  console.error(`bootstrap: échec — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
