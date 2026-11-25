// Première installation : création de l'organisation et de son premier compte
// administrateur depuis l'assistant « /premiere-installation ».
//
// Trois conditions, toutes vérifiées côté serveur et toutes revérifiées SOUS
// VERROU au moment d'écrire :
//   1. la porte a été posée par l'exploitant (ligne « FirstRunSetup ») — sans
//      elle, l'assistant n'existe pas ;
//   2. la base est réellement vierge : aucune organisation, aucun compte ;
//   3. le code d'installation remis par l'exploitant est exact.
// La création referme la porte dans la MÊME transaction : il n'existe aucun état
// où une organisation est créée et l'assistant encore ouvert.
//
// Le compte créé est identique à celui que produit l'amorçage en ligne de
// commande (deploy/linux/bootstrap/bootstrap-tenant.ts) : administrateur de
// l'organisation, jamais super-administrateur. Seule différence : la personne a
// choisi son mot de passe elle-même, il n'est donc pas à changer.

import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import { hashPassword } from '@/server/auth-password';
import {
  FIRST_RUN_SETUP_ID,
  isSetupCodeHash,
  isSetupOrganizationSlug,
  setupCodeMatches,
  type FirstRunSetupInput,
} from '@/server/domain/first-run-setup';
import { isSchoolHolidayZone } from '@/server/domain/school-holidays';
import { personDisplayName } from '@/server/domain/person-name';
import { audit } from './audit';
import { DomainError } from './errors';
import { identityCanMutate, migrateExistingHostCredentials } from './identity-admin';
import { initializeTenantAdminRoles, initializeTenantConfiguration } from './initialize-tenant';
import { withSerializable } from './transactions';

/** absent : jamais posée — l'assistant n'existe pas sur cette instance.
 *  pending : posée, base vierge — l'assistant attend le premier compte.
 *  closed : terminée, ou la base n'est plus vierge — l'assistant est fermé. */
export type FirstRunState = 'absent' | 'pending' | 'closed';

type Reader = Pick<typeof db, 'firstRunSetup' | 'organization' | 'user'>;

async function isVirgin(client: Reader): Promise<boolean> {
  const [organization, user] = await Promise.all([
    client.organization.findFirst({ select: { id: true } }),
    client.user.findFirst({ select: { id: true } }),
  ]);
  return !organization && !user;
}

export async function getFirstRunState(client: Reader = db): Promise<FirstRunState> {
  const setup = await client.firstRunSetup.findUnique({
    where: { id: FIRST_RUN_SETUP_ID },
    select: { completedAt: true },
  });
  if (!setup) return 'absent';
  if (setup.completedAt) return 'closed';
  return (await isVirgin(client)) ? 'pending' : 'closed';
}

/**
 * Pour les pages publiques (accueil, connexion) : jamais d'exception. Une base
 * injoignable ne doit pas transformer la page de connexion en erreur à cause de
 * cette seule question ; elle répond « non » et la page suit son cours habituel.
 */
export async function isFirstRunPending(): Promise<boolean> {
  try {
    return (await getFirstRunState()) === 'pending';
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'first_run.state_unavailable');
    return false;
  }
}

export type ArmOutcome = 'armed' | 'already-armed' | 'rearmed' | 'already-completed';

/**
 * Pose la porte. Réservé à l'outillage d'exploitation (amorçage du pack Linux,
 * exécuté dans le conteneur applicatif) : aucune route ni action ne l'appelle.
 *
 * Idempotent : la même empreinte ne change rien. Une empreinte différente,
 * tant que l'assistant n'a pas abouti, REMPLACE le code — c'est la voie de
 * secours d'un code perdu, et elle exige d'être déjà dans le conteneur.
 * Une base qui contient déjà une organisation ou un compte est refusée.
 */
export async function armFirstRunSetup(input: { codeHash: string; organizationSlug: string }): Promise<ArmOutcome> {
  if (!isSetupCodeHash(input.codeHash)) {
    throw new DomainError('first_run_invalid_code_hash', 'Empreinte du code d’installation invalide (SHA-256 hexadécimal attendu).', 400);
  }
  if (!isSetupOrganizationSlug(input.organizationSlug)) {
    throw new DomainError('first_run_invalid_slug', 'Identifiant d’organisation invalide (lettres minuscules, chiffres et tirets, 3 à 64 caractères).', 400);
  }
  return withSerializable(async (tx) => {
    await tx.$queryRawUnsafe('SELECT id FROM "FirstRunSetup" WHERE id = $1 FOR UPDATE', FIRST_RUN_SETUP_ID);
    const existing = await tx.firstRunSetup.findUnique({ where: { id: FIRST_RUN_SETUP_ID } });
    if (existing?.completedAt) return 'already-completed';
    if (!(await isVirgin(tx))) {
      throw new DomainError(
        'first_run_not_virgin',
        'Cette base contient déjà une organisation ou des comptes : la première installation ne peut pas y être ouverte.',
        409,
      );
    }
    if (!existing) {
      await tx.firstRunSetup.create({
        data: { id: FIRST_RUN_SETUP_ID, codeHash: input.codeHash, organizationSlug: input.organizationSlug },
      });
      return 'armed';
    }
    if (existing.codeHash === input.codeHash && existing.organizationSlug === input.organizationSlug) {
      return 'already-armed';
    }
    await tx.firstRunSetup.update({
      where: { id: FIRST_RUN_SETUP_ID },
      data: { codeHash: input.codeHash, organizationSlug: input.organizationSlug, armedAt: new Date() },
    });
    return 'rearmed';
  });
}

/** Le code saisi ouvre-t-il l'assistant ? Faux dès que la porte est absente ou
 *  fermée : la réponse ne distingue pas « mauvais code » de « rien à ouvrir ». */
export async function verifyFirstRunCode(code: string): Promise<boolean> {
  const setup = await db.firstRunSetup.findUnique({
    where: { id: FIRST_RUN_SETUP_ID },
    select: { codeHash: true, completedAt: true },
  });
  if (!setup || setup.completedAt) return false;
  if (!setupCodeMatches(code, setup.codeHash)) return false;
  return isVirgin(db);
}

export type CompleteOutcome =
  | { ok: true; organizationId: string; adminId: string }
  | { ok: false; reason: 'closed' | 'code' };

/** Refus levé DANS la transaction pour l'annuler entièrement ; jamais rejoué. */
class FirstRunRefusal extends Error {
  constructor(public readonly reason: 'closed' | 'code') {
    super(`first-run refused: ${reason}`);
    this.name = 'FirstRunRefusal';
  }
}

/**
 * Crée l'organisation, sa configuration initiale et son administrateur, puis
 * referme la porte — le tout dans UNE transaction sérialisable, sous verrou de
 * la ligne « FirstRunSetup ». Deux soumissions simultanées ne peuvent pas créer
 * deux organisations : la seconde attend le verrou puis lit la porte fermée.
 */
export async function completeFirstRunSetup(input: FirstRunSetupInput): Promise<CompleteOutcome> {
  if (!(await verifyFirstRunCode(input.code))) {
    return { ok: false, reason: (await getFirstRunState()) === 'pending' ? 'code' : 'closed' };
  }
  // Empreinte calculée HORS transaction : bcrypt ne doit pas retenir un verrou.
  const passwordHash = await hashPassword(input.password);
  const year = new Date().getFullYear();

  let created: { organizationId: string; adminId: string };
  try {
    created = await withSerializable(async (tx) => {
      await tx.$queryRawUnsafe('SELECT id FROM "FirstRunSetup" WHERE id = $1 FOR UPDATE', FIRST_RUN_SETUP_ID);
      const setup = await tx.firstRunSetup.findUnique({ where: { id: FIRST_RUN_SETUP_ID } });
      if (!setup || setup.completedAt || !(await isVirgin(tx))) throw new FirstRunRefusal('closed');
      // Le code a pu être remplacé par l'exploitant entre la vérification et le
      // verrou : c'est l'empreinte lue SOUS verrou qui fait foi.
      if (!setupCodeMatches(input.code, setup.codeHash)) throw new FirstRunRefusal('code');

      const organization = await tx.organization.create({
        data: {
          name: input.organizationName,
          slug: setup.organizationSlug,
          locale: 'fr-FR',
          timezone: 'Europe/Paris',
          schoolHolidaysZone: isSchoolHolidayZone(input.schoolHolidaysZone) ? input.schoolHolidaysZone : null,
          settings: { productName: 'Tempo', signature: 'Les congés, sans le tableur.' },
        },
        select: { id: true },
      });
      const { siteId, workScheduleId } = await initializeTenantConfiguration(tx, organization.id, year);
      const admin = await tx.user.create({
        data: {
          organizationId: organization.id,
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          displayName: personDisplayName(input.firstName, input.lastName),
          role: 'ADMIN',
          status: 'ACTIVE',
          passwordHash,
          mustChangePassword: false,
          // Comme l'amorçage en ligne de commande : le compte d'une personne
          // n'est jamais super-administrateur.
          isSuperAdmin: false,
          siteId,
          workScheduleId,
        },
        select: { id: true },
      });
      await initializeTenantAdminRoles(tx, organization.id, admin.id);
      await tx.firstRunSetup.update({
        where: { id: FIRST_RUN_SETUP_ID },
        data: { completedAt: new Date() },
      });
      await audit({
        organizationId: organization.id,
        actorId: admin.id,
        action: 'setup.first_run_completed',
        subjectType: 'organization',
        subjectId: organization.id,
        data: { createdOrganization: true, createdAdmin: true },
      }, tx);
      return { organizationId: organization.id, adminId: admin.id };
    });
  } catch (error) {
    if (error instanceof FirstRunRefusal) return { ok: false, reason: error.reason };
    throw error;
  }

  // Sur l'hôte du magasin d'identités, le compte reçoit tout de suite son sujet,
  // comme le fait l'installation après l'amorçage. Un échec ici ne retire rien :
  // la connexion rattache elle-même un compte local dont le mot de passe est
  // vérifié (migration juste-à-temps).
  if (identityCanMutate()) {
    try {
      await migrateExistingHostCredentials();
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'first_run.identity_preparation_deferred');
    }
  }
  logger.info({ organization: created.organizationId }, 'first_run.completed');
  return { ok: true, ...created };
}
