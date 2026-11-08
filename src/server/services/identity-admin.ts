// Service central des mutations d'identité commune DEV/PROD.
//
// Toutes les voies qui touchent une identité (écran administrateur, import CSV,
// validation d'une demande de compte, offboarding, profil) passent ici. Le
// service applique les règles qui, réparties dans les actions, avaient laissé
// passer la prise de main DEV→PROD (constat R9) :
//
//   1. Les identités sont écrites par le SEUL environnement hôte. Un client (DEV)
//      qui tente une mutation reçoit une erreur explicite et AUCUN appel réseau
//      n'est émis : le jeton détenu par DEV ne permet que d'authentifier.
//   2. Une adresse déjà prise est un conflit refusé, jamais un sujet réutilisé :
//      create→poser-un-mot-de-passe ne peut plus prendre la main sur un compte.
//   3. Sur l'hôte, sujet et ligne locale sont dans la MÊME base : ils sont écrits
//      dans une seule transaction. Il ne peut donc pas exister d'état « compte
//      désactivé localement mais sujet actif » après un échec partiel.
//   4. Toute lecture/écriture reste bornée à l'organisation de l'acteur ; les
//      comptes protégés (super-administrateurs) gardent leur garde existante.
//   5. Aucun rapprochement sur la seule égalité du courriel, jamais de liaison
//      automatique à un compte local privilégié.

import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS, type Permission } from '@/server/acl/permissions';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { EMAIL_MAX_LENGTH, normalizeLogin } from '@/server/domain/login-identifier';
import type { Prisma } from '@/generated/prisma/client';
import { getIdentityAuthority } from '@/server/identity/authority';
import { devSelfProvisionOrganization, identityMode, isIdentityHost } from '@/server/identity/config';
import {
  createSubject,
  deleteSubject,
  discardOrphanSubject,
  findSubjectForMigration,
  setPasswordSubject,
  setEmailSubject,
  setStatusSubject,
} from '@/server/identity/store';
import { DomainError } from './errors';
import { audit } from './audit';
import { withSerializable } from './transactions';

export const HOST_MUTATION_MESSAGE =
  'Les identités partagées sont gérées par l’environnement principal : cette opération y est réservée.';

export const LOCAL_ONLY_MUTATION_MESSAGE =
  'Cet environnement ne modifie que ses propres comptes : l’identité partagée reste inchangée.';

type Tx = Prisma.TransactionClient;

const LINK_PRIVILEGED_PERMISSIONS: readonly Permission[] = [
  ...ADMIN_SURFACE_PERMISSIONS, 'request.approve.any', 'request.cancel.any',
  'request.view.all', 'calendar.event.manage.all',
];

/** Le processus peut-il écrire le magasin d'identités ? */
export function identityCanMutate(): boolean {
  return identityMode() === 'shared' && isIdentityHost();
}

/** Vrai si le compte local est adossé au magasin partagé. */
export function isSharedAccount(user: { identitySource: string; identitySubjectId: string | null }): boolean {
  return identityMode() === 'shared' && user.identitySource === 'shared' && Boolean(user.identitySubjectId);
}

function requireHost(): void {
  if (identityMode() === 'shared' && !isIdentityHost()) {
    throw new DomainError('identity_host_only', HOST_MUTATION_MESSAGE, 403);
  }
}

/**
 * Verrou d'exclusion sur la ligne User, à prendre AVANT toute lecture suivie d'une
 * écriture sur l'identité. Sans lui, une migration juste-à-temps concurrente
 * pouvait créer le sujet ENTRE la lecture et l'écriture de ces mutations : la
 * lecture, faite avant le COMMIT de l'autre transaction, ne voyait aucun sujet et
 * l'empreinte du magasin restait périmée (ou l'inverse). Le verrou sérialise les
 * deux voies sur la MÊME ligne, dans le MÊME ordre (User puis IdentitySubject).
 */
async function lockUserRow(tx: Tx, userId: string): Promise<void> {
  await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', userId);
}

/**
 * Migration juste-à-temps, sur l'hôte uniquement : un compte déjà présent dans la
 * base hôte, dont le mot de passe vient d'être vérifié contre sa PROPRE empreinte
 * bcrypt, reçoit un sujet partagé. Personne ne saisit le mot de passe d'un tiers,
 * le super-administrateur n'est pas verrouillé, et l'empreinte locale est conservée
 * pour permettre un retour arrière vers le mode local.
 *
 * Tout se passe dans UNE transaction sérialisable avec verrou de la ligne User :
 * sans cela, une réinitialisation ou une désactivation concurrente pouvait s'insérer
 * entre la lecture de l'empreinte et la création du sujet, et laisser un sujet
 * authentifiable portant un mot de passe périmé (ou survivre à une désactivation).
 * Le `passwordHash` du sujet est celui lu SOUS verrou, jamais une valeur lue avant.
 */
export async function migrateLocalCredentialOnHost(
  login: string,
  password: string,
): Promise<{ subjectId: string; email: string; version: number } | null> {
  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared' || !authority.host) return null;
  const email = normalizeLogin(login);
  try {
    return await withSerializable(async (tx) => {
      // Verrou d'exclusion sur la ligne : la réinitialisation concurrente attend
      // notre COMMIT et écrira alors le sujet ET la ligne, cohéremment.
      await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE lower(email) = $1 FOR UPDATE', email);
      const user = await tx.user.findUnique({
        where: { email },
        select: {
          id: true, email: true, passwordHash: true, identitySubjectId: true,
          identitySource: true, status: true, deletedAt: true, organizationId: true,
        },
      });
      if (!user?.passwordHash || user.identitySubjectId || user.identitySource !== 'local') return null;
      if (user.status !== 'ACTIVE' || user.deletedAt) return null;
      if (!(await verifyPassword(password, user.passwordHash))) return null;

      const existing = await findSubjectForMigration(user.email, tx);
      if (existing) {
        // Un sujet porte déjà cette adresse : on ne s'y rattache que s'il s'agit de
        // la MÊME empreinte (même mot de passe). Sinon, refus : prise de main.
        if (existing.status !== 'ACTIVE' || existing.passwordHash !== user.passwordHash) {
          logger.warn({ account: user.id }, 'identity.migration_refused');
          return null;
        }
        await tx.user.update({
          where: { id: user.id },
          data: { identitySubjectId: existing.id, identitySource: 'shared' },
        });
        await audit({
          organizationId: user.organizationId, actorId: user.id,
          action: 'identity.subject_linked', subjectType: 'user', subjectId: user.id,
        }, tx);
        return { subjectId: existing.id, email: user.email, version: existing.version };
      }

      const created = await createSubject({ email: user.email, passwordHash: user.passwordHash }, tx);
      if (created.kind === 'conflict') return null;
      await tx.user.update({
        where: { id: user.id },
        data: { identitySubjectId: created.subject.id, identitySource: 'shared' },
      });
      await audit({
        organizationId: user.organizationId, actorId: user.id,
        action: 'identity.subject_migrated', subjectType: 'user', subjectId: user.id,
      }, tx);
      return { subjectId: created.subject.id, email: created.subject.email, version: created.subject.version };
    });
  } catch (error) {
    // Échec fermé : aucun sujet n'est laissé orphelin (tout était transactionnel).
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'identity.migration_failed');
    return null;
  }
}

/**
 * Migration contrôlée de TOUTES les empreintes déjà présentes dans la base de
 * l'hôte, à préparer avant la bascule. Un compte PROD créé avant l'activation et
 * jamais reconnecté depuis n'a pas de sujet : sans cette étape, il ne pourrait
 * pas se connecter depuis DEV (l'autorité ne connaît que le magasin).
 *
 * Règles :
 *  - le sujet reprend l'empreinte bcrypt DÉJÀ présente dans la base hôte : aucun
 *    mot de passe n'est demandé à un administrateur, aucun secret n'est saisi ;
 *  - une adresse déjà portée par un sujet d'une autre empreinte est un CONFLIT
 *    signalé, jamais écrasé ;
 *  - chaque compte est migré dans sa propre transaction sérialisable avec verrou
 *    de la ligne : pas de sujet orphelin ni d'empreinte périmée en cas d'arrêt ;
 *  - idempotent : relancer ne fait rien de plus ;
 *  - le compte admin local de développement n'est jamais migré (il n'est pas
 *    adossé au magasin commun).
 */
export interface HostCredentialMigrationReport {
  scanned: number;
  migrated: number;
  alreadyLinked: number;
  skipped: number;
  conflicts: number;
  failed: number;
}

export async function migrateExistingHostCredentials(
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<HostCredentialMigrationReport> {
  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared' || !authority.host) {
    throw new DomainError('identity_host_only', HOST_MUTATION_MESSAGE, 403);
  }
  const report: HostCredentialMigrationReport = { scanned: 0, migrated: 0, alreadyLinked: 0, skipped: 0, conflicts: 0, failed: 0 };
  const batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100));
  let cursor: string | null = null;
  for (;;) {
    const where: Prisma.UserWhereInput = {
      identitySource: 'local',
      identitySubjectId: null,
      status: 'ACTIVE',
      deletedAt: null,
    };
    if (cursor) where.id = { gt: cursor };
    const batch = await db.user.findMany({
      where,
      select: { id: true, email: true, passwordHash: true, organizationId: true },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    if (!batch.length) break;
    cursor = batch[batch.length - 1]!.id;
    for (const row of batch) {
      report.scanned += 1;
      if (!row.passwordHash) { report.skipped += 1; continue; }
      if (options.dryRun) {
        // Simulation : LIRE sans écrire, mais annoncer les VRAIS conflits. Compter
        // tout comme « préparé » ferait passer une bascule qui échouerait.
        const existing = await findSubjectForMigration(row.email, db);
        if (existing) {
          if (existing.status !== 'ACTIVE' || existing.passwordHash !== row.passwordHash) {
            report.conflicts += 1;
            continue;
          }
          report.alreadyLinked += 1;
          continue;
        }
        report.migrated += 1;
        continue;
      }
      try {
        const outcome = await withSerializable(async (tx) => {
          await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', row.id);
          const user = await tx.user.findUnique({
            where: { id: row.id },
            select: { id: true, email: true, passwordHash: true, identitySubjectId: true, identitySource: true, status: true, deletedAt: true },
          });
          if (!user?.passwordHash || user.identitySubjectId || user.identitySource !== 'local') return 'skipped' as const;
          if (user.status !== 'ACTIVE' || user.deletedAt) return 'skipped' as const;
          let outcome: 'migrated' | 'linked' = 'migrated';
          const existing = await findSubjectForMigration(user.email, tx);
          if (existing) {
            if (existing.status !== 'ACTIVE' || existing.passwordHash !== user.passwordHash) return 'conflict' as const;
            await tx.user.update({ where: { id: user.id }, data: { identitySubjectId: existing.id, identitySource: 'shared' } });
            outcome = 'linked';
          } else {
            const created = await createSubject({ email: user.email, passwordHash: user.passwordHash }, tx);
            if (created.kind === 'conflict') return 'conflict' as const;
            await tx.user.update({
              where: { id: user.id },
              data: { identitySubjectId: created.subject.id, identitySource: 'shared' },
            });
          }
          await audit({
            organizationId: row.organizationId, actorId: null,
            action: 'identity.subject_prepared', subjectType: 'user', subjectId: row.id,
          }, tx);
          return outcome;
        });
        report[outcome === 'migrated' ? 'migrated' : outcome === 'linked' ? 'alreadyLinked' : outcome === 'conflict' ? 'conflicts' : 'skipped'] += 1;
      } catch (error) {
        report.failed += 1;
        logger.error({ err: error instanceof Error ? error.message : String(error), account: row.id }, 'identity.preparation_failed');
      }
    }
  }
  return report;
}

/**
 * Crée l'identité d'un nouveau compte. En mode local, aucune identité distincte
 * n'est créée (empreinte dans User). En mode partagé, seul l'hôte peut créer ;
 * une adresse déjà prise est refusée. Le sujet créé peut être compensé si la
 * transaction locale échoue (aucun orphelin silencieux).
 */
export async function provisionIdentityForNewAccount(input: {
  email: string;
  password: string;
}): Promise<{ subjectId: string | null }> {
  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared') return { subjectId: null };
  requireHost();
  const result = await authority.createIdentity({ email: input.email, password: input.password });
  if (result.kind === 'conflict') {
    throw new DomainError('identity_exists', 'Une identité existe déjà avec cette adresse email dans l’environnement principal.', 409);
  }
  return { subjectId: result.subjectId };
}

/**
 * Compensation après l'échec de la transaction locale qui suivait une création.
 * L'échec de la compensation n'est jamais silencieux : il est journalisé ET écrit
 * dans l'audit, pour qu'un sujet orphelin reste visible et traitable.
 */
export async function compensateOrphanSubject(
  subjectId: string | null,
  context?: { organizationId: string; actorId: string | null },
): Promise<void> {
  if (!subjectId) return;
  if (!identityCanMutate()) return;
  try {
    await discardOrphanSubject(subjectId);
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'identity.compensation_failed');
    if (context) {
      await audit({
        organizationId: context.organizationId, actorId: context.actorId,
        action: 'identity.compensation_failed', subjectType: 'identity_subject', subjectId,
      }).catch(() => {});
    }
  }
}

/** Mot de passe d'un compte : sujet partagé + ligne locale écrits ensemble. */
export async function setAccountPassword(input: {
  userId: string;
  organizationId: string;
  password: string;
  mustChangePassword: boolean;
  tx: Tx;
}): Promise<{ shared: boolean }> {
  await lockUserRow(input.tx, input.userId);
  const user = await input.tx.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId, deletedAt: null },
    select: { id: true, identitySubjectId: true, identitySource: true },
  });
  if (!user) throw new DomainError('user_not_found', 'Utilisateur introuvable dans votre organisation.');
  const shared = isSharedAccount(user);
  if (shared) requireHost();
  const passwordHash = await hashPassword(input.password);
  if (shared && user.identitySubjectId) {
    const updated = await setPasswordSubject(user.identitySubjectId, { passwordHash }, input.tx);
    if (!updated) {
      throw new DomainError('identity_unknown', 'Identité inconnue de l’autorité : aucune modification appliquée.', 409);
    }
  }
  await input.tx.user.update({
    where: { id: user.id },
    data: { passwordHash, mustChangePassword: input.mustChangePassword },
  });
  return { shared };
}

/** Mot de passe changé par la personne elle-même (preuve du mot de passe courant).
 *  `host_only` : le compte est adossé au magasin commun et cet environnement ne
 *  peut pas l'écrire — la personne change son mot de passe dans l'environnement
 *  principal. Aucun appel réseau n'est émis depuis un client. */
export async function changeAccountPasswordWithProof(input: {
  userId: string;
  organizationId: string;
  currentPassword: string;
  newPassword: string;
}): Promise<{ ok: true; version: number } | { ok: false; reason: 'invalid_current' | 'host_only' }> {
  const user = await db.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId },
    select: { id: true, identitySubjectId: true, identitySource: true },
  });
  if (!user) return { ok: false, reason: 'invalid_current' };
  const authority = getIdentityAuthority();
  if (isSharedAccount(user)) {
    // Écriture du magasin commun : réservée à l'hôte, même avec le mot de passe
    // courant. Un client DEV n'a aucune voie d'écriture, et rien n'est modifié
    // localement (pas d'empreinte de secours qui divergerait du magasin).
    if (!authority.host) return { ok: false, reason: 'host_only' };
    return authority.changePasswordWithProof({
      subjectId: user.identitySubjectId,
      userId: user.id,
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
    });
  }
  const full = await db.user.findUnique({ where: { id: user.id }, select: { passwordHash: true } });
  if (!full?.passwordHash || !(await verifyPassword(input.currentPassword, full.passwordHash))) {
    return { ok: false, reason: 'invalid_current' };
  }
  await db.user.update({
    where: { id: user.id },
    data: { passwordHash: await hashPassword(input.newPassword), mustChangePassword: false },
  });
  return { ok: true, version: 0 };
}

/**
 * Activation / désactivation. Sur l'hôte, le sujet et la ligne locale basculent
 * dans la même transaction. En DEV, l'opération reste strictement locale : elle ne
 * peut pas bloquer la connexion d'une personne en PROD.
 */
export async function setAccountStatus(input: {
  userId: string;
  organizationId: string;
  active: boolean;
  tx: Tx;
}): Promise<{ shared: boolean; localOnly: boolean }> {
  await lockUserRow(input.tx, input.userId);
  const user = await input.tx.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId, deletedAt: null },
    select: { id: true, identitySubjectId: true, identitySource: true },
  });
  if (!user) throw new DomainError('user_not_found', 'Utilisateur introuvable dans votre organisation.');
  const shared = isSharedAccount(user);
  if (shared && isIdentityHost()) {
    // Même base, même transaction : le sujet et la ligne locale basculent ensemble.
    const updated = await setStatusSubject(
      user.identitySubjectId as string,
      input.active ? 'ACTIVE' : 'DISABLED',
      input.tx,
    );
    if (!updated) {
      throw new DomainError('identity_unknown', 'Identité inconnue de l’autorité : aucune modification appliquée.', 409);
    }
    await applyLocalStatus(input.tx, user.id, input.active, input.organizationId);
    return { shared: true, localOnly: false };
  }
  // DEV (client) ou mode local : seule la ligne locale est modifiée.
  await applyLocalStatus(input.tx, user.id, input.active, input.organizationId);
  return { shared, localOnly: shared };
}

async function applyLocalStatus(client: Tx | typeof db, userId: string, active: boolean, organizationId: string): Promise<void> {
  await client.user.update({
    where: { id: userId, organizationId },
    data: { status: active ? 'ACTIVE' : 'DISABLED', deactivatedAt: active ? null : new Date() },
  });
}

/**
 * Suppression de l'identité d'un compte. Sur l'hôte, sujet et anonymisation
 * locale sont écrits dans la même transaction : pas de sujet orphelin ni de
 * compte anonymisé encore authentifiable. En DEV, la ligne est simplement
 * détachée du sujet, qui reste la propriété de l'environnement principal.
 */
export async function detachAccountIdentity(input: {
  userId: string;
  organizationId: string;
  tx: Tx;
}): Promise<{ shared: boolean; localOnly: boolean }> {
  await lockUserRow(input.tx, input.userId);
  const user = await input.tx.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId },
    select: { id: true, identitySubjectId: true, identitySource: true },
  });
  if (!user) throw new DomainError('user_not_found', 'Utilisateur introuvable dans votre organisation.');
  const shared = isSharedAccount(user);
  if (shared && isIdentityHost()) {
    const deleted = await deleteSubject(user.identitySubjectId as string, input.tx);
    if (!deleted) {
      throw new DomainError('identity_unknown', 'Identité inconnue de l’autorité : aucune modification appliquée.', 409);
    }
  }
  await input.tx.user.update({
    where: { id: user.id },
    data: { identitySubjectId: null, identitySource: 'local' },
  });
  return { shared, localOnly: shared && !isIdentityHost() };
}

/**
 * Changement de l'adresse partagée, avec collision refusée.
 *
 * La comparaison se fait AVANT toute réservation de mutation : une fiche qu'on
 * enregistre sans toucher à l'adresse (changement de nom, d'équipe, de droits)
 * n'est pas une opération d'identité. Sans cette règle, éditer un compte partagé
 * depuis DEV serait refusé et ferait grimper la `version` du sujet en PROD,
 * révoquant les sessions pour rien.
 */
export async function changeAccountEmail(input: {
  userId: string;
  organizationId: string;
  email: string;
  tx?: Tx;
}): Promise<{ shared: boolean }> {
  const client = input.tx ?? db;
  if (input.tx) await lockUserRow(input.tx, input.userId);
  const user = await client.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId, deletedAt: null },
    select: { id: true, email: true, identitySubjectId: true, identitySource: true },
  });
  if (!user) throw new DomainError('user_not_found', 'Utilisateur introuvable dans votre organisation.');
  const shared = isSharedAccount(user);
  const next = normalizeLogin(input.email);
  if (shared && next === normalizeLogin(user.email)) {
    // Adresse inchangée : aucune écriture du magasin commun, aucune version touchée.
    return { shared: true };
  }
  if (shared) {
    requireHost();
    if (!input.tx) throw new DomainError('identity_tx_required', 'Opération à effectuer dans une transaction.', 422);
    const result = await setEmailSubject(user.identitySubjectId as string, next, input.tx);
    if (result.kind === 'conflict') {
      throw new DomainError('identity_exists', 'Une identité existe déjà avec cette adresse email dans l’environnement principal.', 409);
    }
    if (result.kind === 'unknown') {
      throw new DomainError('identity_unknown', 'Identité inconnue de l’autorité : aucune modification appliquée.', 409);
    }
  }
  return { shared };
}

/**
 * Ouvre une ligne DEV VIERGE pour une personne authentifiée auprès de l'autorité
 * mais sans compte dans cet environnement (chemin minimal praticable, revue 2).
 *
 * Règles :
 *  - la PREUVE vient de l'autorité : `authenticate` avec l'identifiant et le mot de
 *    passe que la personne saisit elle-même. Aucun admin ne fournit le mot de passe
 *    d'un tiers, aucun secret DEV ne donne accès à un compte ;
 *  - l'organisation est celle que le SERVEUR a désignée (`TEMPO_DEV_SELF_PROVISION_ORG`)
 *    et l'organisation d'origine déclarée par l'HÔTE doit correspondre : le tenant
 *    n'est jamais choisi par le navigateur ;
 *  - la ligne créée ne porte AUCUN droit hérité : ni rôle ACL, ni surcharge, ni
 *    solde, ni équipe, ni droit d'administration ;
 *  - une fiche existant déjà sous cette adresse ne donne JAMAIS ses droits par
 *    simple égalité de courriel : l'ouverture est refusée et l'opérateur doit
 *    trancher ;
 *  - idempotent : la personne qui revient est retrouvée sur son identifiant opaque.
 */
export async function provisionDevAccountFromAuthority(input: {
  login: string;
  password: string;
}): Promise<
  | { ok: true; userId: string; subjectId: string; subjectVersion: number }
  | { ok: false; reason: 'local_mode' | 'not_configured' | 'invalid_credentials' | 'origin_mismatch' | 'email_taken' | 'identity_taken' }
> {
  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared') return { ok: false, reason: 'local_mode' };
  const configuredOrg = devSelfProvisionOrganization();
  if (!configuredOrg) return { ok: false, reason: 'not_configured' };
  // Mêmes bornes que les formulaires : aucun appel d'autorité pour une entrée
  // excessive, y compris depuis un autre appelant serveur.
  if (!input.password || input.password.length > 200 || input.login.length > EMAIL_MAX_LENGTH) {
    return { ok: false, reason: 'invalid_credentials' };
  }

  const identity = await authority.authenticate(input.login, input.password);
  if (!identity) return { ok: false, reason: 'invalid_credentials' };
  // L'origine déclarée par l'hôte est comparée à l'organisation d'accueil DANS la
  // transaction : sans elle, ou hors de cette organisation, aucune ligne n'est
  // ouverte. On ne devine jamais un tenant.
  if (!identity.organizationSlug) return { ok: false, reason: 'origin_mismatch' };

  return withSerializable(async (tx) => {
    // L'organisation d'accueil est résolue CÔTÉ SERVEUR (slug ou identifiant d'une
    // organisation de cet environnement). Le navigateur n'a aucun mot à dire.
    const organization = await tx.organization.findFirst({
      where: { OR: [{ slug: configuredOrg }, { id: configuredOrg }] },
      select: { id: true, slug: true },
    });
    if (!organization) return { ok: false, reason: 'not_configured' as const };
    // L'origine déclarée par l'hôte doit être CELE de l'organisation d'accueil :
    // une identité venant d'ailleurs n'y est pas ouverte.
    if (identity.organizationSlug !== organization.slug) {
      return { ok: false, reason: 'origin_mismatch' as const };
    }

    const existing = await tx.user.findFirst({
      where: { identitySubjectId: identity.subjectId },
      select: { id: true, organizationId: true, status: true, deletedAt: true },
    });
    if (existing) {
      if (existing.organizationId !== organization.id) return { ok: false, reason: 'identity_taken' as const };
      if (existing.status !== 'ACTIVE' || existing.deletedAt) return { ok: false, reason: 'identity_taken' as const };
      return { ok: true as const, userId: existing.id, subjectId: identity.subjectId, subjectVersion: identity.version };
    }

    // Collision d'adresse : l'adresse est UNIQUE dans cet environnement, donc une
    // fiche préexistante — où qu'elle soit — interdit l'ouverture. Ses droits ne
    // sont JAMAIS transmis par simple égalité de courriel, et aucune fusion n'a
    // lieu : c'est à l'opérateur de trancher.
    const emailClash = await tx.user.findFirst({
      where: { email: identity.email },
      select: { id: true },
    });
    if (emailClash) return { ok: false, reason: 'email_taken' as const };

    const created = await tx.user.create({
      data: {
        organizationId: organization.id,
        email: identity.email,
        firstName: 'Nouveau',
        lastName: 'compte',
        displayName: 'Nouveau compte',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        isSuperAdmin: false,
        passwordHash: null,
        mustChangePassword: false,
        identitySubjectId: identity.subjectId,
        identitySource: 'shared',
      },
      select: { id: true },
    });
    await audit({
      organizationId: organization.id, actorId: created.id,
      action: 'identity.local_account_self_provisioned', subjectType: 'user', subjectId: created.id,
    }, tx);
    return { ok: true as const, userId: created.id, subjectId: identity.subjectId, subjectVersion: identity.version };
  });
}

/**
 * Rattache le compte local de la PERSONNE ELLE-MÊME à son identité de
 * l'environnement principal, sur PREUVE d'authentification auprès de l'autorité.
 *
 * C'est le seul chemin de rattachement proposé aux utilisateurs :
 *  - l'identifiant et le mot de passe saisis sont présentés à l'AUTORITÉ, jamais
 *    comparés à une empreinte locale ; ils ne sont ni stockés ni écrits en base ;
 *  - le sujet rattaché est celui que l'autorité a authentifié, jamais un
 *    identifiant choisi par l'appelant ;
 *  - l'adresse authentifiée doit être CELLE du compte local : on ne peut pas
 *    accrocher son identité principale à la fiche de quelqu'un d'autre ;
 *  - un compte privilégié ou déjà rattaché est refusé ;
 *  - l'empreinte locale est retirée : la source de vérité devient le magasin
 *    commun, sans empreinte de secours qui divergerait.
 */
export async function linkAccountByAuthorityProof(input: {
  userId: string;
  organizationId: string;
  login: string;
  password: string;
}): Promise<
  | { ok: true; subjectId: string; subjectVersion: number }
  | { ok: false; reason: 'local_mode' | 'invalid_credentials' | 'email_mismatch' | 'privileged' | 'inactive' | 'already_linked' | 'identity_taken' | 'not_found' }
> {
  const authority = getIdentityAuthority();
  if (authority.mode !== 'shared') return { ok: false, reason: 'local_mode' };
  // Mêmes bornes que les formulaires : aucun appel d'autorité pour une entrée
  // excessive, y compris depuis un autre appelant serveur.
  if (!input.password || input.password.length > 200 || input.login.length > EMAIL_MAX_LENGTH) {
    return { ok: false, reason: 'invalid_credentials' };
  }

  // Preuve : l'autorité authentifie. Aucun repli local si elle est injoignable.
  const identity = await authority.authenticate(input.login, input.password);
  if (!identity) return { ok: false, reason: 'invalid_credentials' };

  return withSerializable(async (tx) => {
    await lockUserRow(tx, input.userId);
    // Le compte est RELU sous verrou, statut et suppression compris : la session
    // ouverte avant la désactivation ne doit pas suffire à obtenir un rattachement.
    const user = await tx.user.findFirst({
      where: { id: input.userId, organizationId: input.organizationId },
      select: {
        id: true, email: true, status: true, deletedAt: true, role: true,
        isSuperAdmin: true, identitySubjectId: true, identitySource: true,
      },
    });
    if (!user || user.deletedAt) return { ok: false, reason: 'not_found' as const };
    if (user.status !== 'ACTIVE') return { ok: false, reason: 'inactive' as const };
    if (user.isSuperAdmin || user.role === 'ADMIN') return { ok: false, reason: 'privileged' as const };
    // Privilège vérifié sur les DROITS FRAIS relus dans la transaction : rôle
    // historique, rôles ACL actifs et surcharges individuelles. Un ADMIN sans
    // drapeau super-admin, ou un compte élevé par ACL/override, est refusé de la
    // même façon qu'un super-administrateur — sinon l'élévation passerait par le
    // rattachement d'une identité extérieure.
    const permissions = await getFreshEffectivePermissions(user.id, tx);
    if (!permissions) return { ok: false, reason: 'inactive' as const };
    if (LINK_PRIVILEGED_PERMISSIONS.some((permission) => permissions.has(permission))) {
      return { ok: false, reason: 'privileged' as const };
    }
    // La preuve ne vaut que pour la version authentifiée. Une réinitialisation
    // intervenue depuis doit la révoquer, même si le sujet est toujours ACTIVE.
    // Vérifier aussi le cas idempotent avant de renouveler sa session.
    const state = await authority.state(identity.subjectId);
    if (!state || state.status !== 'ACTIVE' || state.version !== identity.version) {
      return { ok: false, reason: 'invalid_credentials' as const };
    }
    if (user.identitySubjectId === identity.subjectId && user.identitySource === 'shared') {
      return { ok: true, subjectId: identity.subjectId, subjectVersion: identity.version };
    }
    if (user.identitySubjectId) return { ok: false, reason: 'already_linked' as const };
    if (normalizeLogin(user.email) !== normalizeLogin(identity.email)) {
      return { ok: false, reason: 'email_mismatch' as const };
    }
    const holder = await tx.user.findFirst({
      where: { organizationId: input.organizationId, identitySubjectId: identity.subjectId },
      select: { id: true },
    });
    if (holder && holder.id !== user.id) return { ok: false, reason: 'identity_taken' as const };
    await tx.user.update({
      where: { id: user.id },
      data: { identitySubjectId: identity.subjectId, identitySource: 'shared', passwordHash: null, mustChangePassword: false },
    });
    await audit({
      organizationId: input.organizationId, actorId: user.id,
      action: 'identity.subject_bound_by_proof', subjectType: 'user', subjectId: user.id,
    }, tx);
    return { ok: true, subjectId: identity.subjectId, subjectVersion: identity.version };
  });
}

/** État pour l'écran d'administration : aucun secret, aucune URL technique. */
export interface IdentityTransitionState {
  mode: 'local' | 'shared';
  host: boolean;
  totalAccounts: number;
  linkedAccounts: number;
  unlinkedAccounts: number;
  unlinkedSample: { id: string; displayName: string; updatedAt: Date }[];
  authorityReachable: boolean | null;
}

export async function identityTransitionSummary(
  organizationId: string,
  options: { probe?: boolean } = {},
): Promise<IdentityTransitionState> {
  const authority = getIdentityAuthority();
  const [totalAccounts, linkedAccounts, unlinkedSample] = await Promise.all([
    db.user.count({ where: { organizationId, deletedAt: null } }),
    db.user.count({ where: { organizationId, deletedAt: null, identitySource: 'shared' } }),
    db.user.findMany({
      where: { organizationId, deletedAt: null, identitySource: { not: 'shared' } },
      select: { id: true, displayName: true, updatedAt: true },
      orderBy: { createdAt: 'asc' },
      take: 10,
    }),
  ]);
  let authorityReachable: boolean | null = null;
  if (options.probe && authority.mode === 'shared' && !authority.host) {
    // Sonde de joignabilité : on interroge l'état d'un identifiant qui ne peut
    // pas exister. Une réponse (même 404) prouve que l'autorité répond.
    try {
      await authority.state('probe-unavailable');
      authorityReachable = true;
    } catch {
      authorityReachable = false;
    }
  }
  return {
    mode: authority.mode,
    host: authority.host,
    totalAccounts,
    linkedAccounts,
    unlinkedAccounts: totalAccounts - linkedAccounts,
    unlinkedSample: unlinkedSample.map((user) => ({
      id: user.id,
      displayName: user.displayName ?? '—',
      updatedAt: user.updatedAt,
    })),
    authorityReachable,
  };
}
