// Anonymisation de la copie DEV rafraîchie depuis PROD (constat X7, suite).
//
// DEV est un clone de PROD joignable derrière une authentification Caddy : il
// ne doit plus porter les identités, les mots de passe ni les textes libres
// des personnes. Le module refuse toute base qui n'est pas une copie de
// travail (nom en « _test »), jamais PROD ni la base DEV active.

import type { Prisma } from '@/generated/prisma/client';

type Client = Pick<Prisma.TransactionClient, '$executeRawUnsafe' | '$queryRawUnsafe' | 'user'>;

const MASKED = "'Texte anonymisé'";
/** Textes libres saisis par des personnes : masqués, nullabilité conservée. */
const FREE_TEXT: ReadonlyArray<[table: string, column: string]> = [
  ['AccountRequest', 'message'], ['AccountRequest', 'decisionNote'], ['ApprovalStep', 'comment'],
  ['AttendanceCorrection', 'reason'], ['AttendanceCorrection', 'reviewComment'], ['BalanceAdjustmentRequest', 'reason'],
  ['ImportRowIssue', 'message'], ['LeaveBalanceTransaction', 'reason'], ['LeaveHandover', 'handoverNote'],
  ['LeaveRequest', 'handoverNote'], ['LeaveRequest', 'privateReason'], ['LeaveRequest', 'publicComment'],
  ['Message', 'body'], ['Message', 'subject'], ['Notification', 'body'], ['Notification', 'title'],
  ['ShiftHandover', 'title'], ['ShiftHandover', 'instructions'], ['ShiftHandover', 'incidents'], ['ShiftHandover', 'followUp'],
  ['ShiftHandoverRevision', 'title'], ['ShiftHandoverRevision', 'instructions'], ['ShiftHandoverRevision', 'incidents'], ['ShiftHandoverRevision', 'followUp'],
  ['ShiftSwapRequest', 'message'], ['TeamEvent', 'title'], ['TeamResponsibilityRequest', 'message'], ['TeamResponsibilityRequest', 'decisionNote'],
  ['TrialRequest', 'message'],
];

export interface DevAnonymizationInput {
  /** Mot de passe posé sur les comptes PUREMENT locaux de la copie. */
  devPasswordHash: string;
  keepEmail?: string | null;
  devAdminLogin?: string | null;
  /** Empreinte DÉDIÉE du compte admin local, issue d'un secret lu hors source et
   *  distinct du mot de passe DEV commun : sinon une seule fuite ouvrirait à la
   *  fois tous les comptes locaux et la porte d'administration. */
  devAdminSecretHash?: string | null;
  /** Organisation dans laquelle créer le compte admin local. Obligatoire pour la
   *  création : aucune organisation n'est choisie « par défaut » en base. */
  organizationId?: string | null;
}

export interface DevAnonymizationResult {
  users: number;
  devAdminCreated: boolean;
  /** Raison lisible quand le compte admin local n'a pas été créé. Jamais de secret. */
  devAdminSkipped: string | null;
}

export async function anonymizeDevCopy(
  client: Client,
  input: DevAnonymizationInput,
): Promise<DevAnonymizationResult> {
  const [{ name }] = await client.$queryRawUnsafe<Array<{ name: string }>>('SELECT current_database() AS name');
  if (!/_test$/.test(name)) throw new Error(`Anonymisation refusée : « ${name} » n'est pas une copie de travail (_test).`);
  // L'appelant ouvre une transaction. La garde SQL n'autorise que le masque
  // constant du motif, dans une copie _test ; les faits du grand livre restent fixes.
  await client.$executeRawUnsafe("SET LOCAL tempo.dev_anonymize = '1'");
  const keep = input.keepEmail?.trim().toLowerCase() || null;
  // L'identifiant du compte admin local est contrôlé AVANT le masque des courriels :
  // c'est l'état réel de la copie qui décide, pas l'état après renommage.
  const handleSnapshot = await snapshotHandle(client, input.devAdminLogin);
  // Le magasin d'identités n'a rien à faire dans une copie DEV : il porte les
  // vraies adresses et les vraies empreintes bcrypt de PROD. Il est intégralement
  // vidé ; la copie ne conserve que l'identifiant OPAQUE du sujet (User
  // .identitySubjectId), seul lien nécessaire pour retrouver la ligne locale quand
  // l'autorité de l'environnement principal a authentifié la personne.
  await client.$executeRawUnsafe('DELETE FROM "IdentitySubject"');
  // Sessions : une session copiée depuis PROD resterait valide en DEV (le sujet
  // opaque, lui conservé, répondrait à l'autorité). Elles sont toutes supprimées :
  // personne ne doit se retrouver connecté dans la copie parce que PROD l'était.
  await client.$executeRawUnsafe('DELETE FROM "Session"');
  // Identités : courriel unique et non routable, nom générique, aucune date de
  // naissance ni photo. Le compte plateforme désigné garde son courriel.
  //
  // Mot de passe : le secret DEV commun ne reste posé que sur les comptes PUREMENT
  // locaux. Un compte adossé à l'autorité partagée voit son empreinte retirée —
  // sinon un seul mot de passe DEV ouvrirait tous les comptes partagés, et la
  // copie moins protégée de PROD contiendrait encore les empreintes de PROD.
  const users = await client.$executeRawUnsafe(`
    UPDATE "User" AS u SET
      email = CASE WHEN lower(u.email) = $1 THEN u.email ELSE 'personne-' || n.rank || '@dev.tempo.invalid' END,
      "firstName" = CASE WHEN lower(u.email) = $1 THEN u."firstName" ELSE 'Personne' END,
      "lastName" = CASE WHEN lower(u.email) = $1 THEN u."lastName" ELSE 'n° ' || n.rank END,
      "displayName" = NULL, "birthDate" = NULL, "avatarImage" = NULL,
      "passwordHash" = CASE WHEN u."identitySource" = 'shared' THEN NULL ELSE $2 END,
      "mustChangePassword" = false
    FROM (SELECT id, row_number() OVER (ORDER BY "createdAt", id) AS rank FROM "User") AS n
    WHERE u.id = n.id`, keep ?? '', input.devPasswordHash);
  // Le compte partagé rattaché n'a plus d'empreinte : il ne peut plus être forcé
  // à « changer » un mot de passe qu'il n'a pas.
  await client.$executeRawUnsafe(`UPDATE "User" SET "mustChangePassword" = false WHERE "identitySource" = 'shared'`);
  await client.$executeRawUnsafe(`UPDATE "AccountRequest" SET email = 'demande-' || substr(md5(id), 1, 12) || '@dev.tempo.invalid', "firstName" = 'Personne', "lastName" = 'Demandeuse'`);
  await client.$executeRawUnsafe(`UPDATE "TrialRequest" SET email = 'essai-' || substr(md5(id), 1, 12) || '@dev.tempo.invalid', "firstName" = 'Personne', "lastName" = 'Essai'`);
  for (const [table, column] of FREE_TEXT) {
    await client.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = CASE WHEN "${column}" IS NULL THEN NULL ELSE ${MASKED} END WHERE "${column}" IS NOT NULL`);
  }
  // Commentaires recopiés dans l'historique des demandes.
  await client.$executeRawUnsafe(`UPDATE "LeaveRequestEvent" SET data = data - 'comment' WHERE data ? 'comment'`);
  // Lot 17 : aucune tâche planifiée ne tourne sur DEV. Le suivi copié de PROD
  // y afficherait un bandeau « tâche manquante » trompeur ; table vide, aucun.
  await client.$executeRawUnsafe(`DELETE FROM "JobRun"`);
  // Compte admin local de développement : la copie de PROD ne le contient pas,
  // et les comptes partagés n'ont plus d'empreinte locale. Sans lui, une panne de
  // l'autorité rendrait DEV inutilisable après chaque rafraîchissement. Il n'est
  // créé qu'avec son SECRET DÉDIÉ, dans une organisation explicite, et jamais en
  // promouvant un compte ordinaire qui porterait le même identifiant.
  const devAdmin = await ensureDevLocalAdmin(client, input, handleSnapshot);
  await client.$executeRawUnsafe("SET LOCAL tempo.dev_anonymize = ''");
  return { users, devAdminCreated: devAdmin.created, devAdminSkipped: devAdmin.skipped };
}

/** État de l'identifiant choisi pour le compte admin local, relevé avant le masque. */
interface HandleSnapshot {
  id: string;
  organizationId: string;
  identitySource: string;
}

async function snapshotHandle(client: Client, login: string | null | undefined): Promise<HandleSnapshot | null> {
  const handle = (login ?? '').trim().toLowerCase();
  if (!handle || handle.includes('@')) return null;
  const [row] = await client.$queryRawUnsafe<Array<HandleSnapshot>>(
    'SELECT id, "organizationId", "identitySource" FROM "User" WHERE lower(email) = $1 LIMIT 1', handle,
  );
  return row ?? null;
}

/** Compte admin local (identifiant littéral, jamais une adresse email) créé dans la
 *  copie. Toute élévation implicite est refusée : un compte ordinaire portant le
 *  même identifiant est signalé, pas promu. */
async function ensureDevLocalAdmin(
  client: Client,
  input: DevAnonymizationInput,
  existing: HandleSnapshot | null,
): Promise<{ created: boolean; skipped: string | null }> {
  const handle = (input.devAdminLogin ?? '').trim().toLowerCase();
  if (!handle || handle.includes('@') || handle.length < 2) return { created: false, skipped: 'identifiant absent ou invalide' };
  const secretHash = (input.devAdminSecretHash ?? '').trim();
  if (!secretHash) return { created: false, skipped: 'aucun secret dédié configuré pour le compte admin local' };
  if (secretHash === input.devPasswordHash) {
    return { created: false, skipped: 'secret dédié identique au mot de passe DEV commun' };
  }
  if (!input.organizationId) return { created: false, skipped: 'organisation non désignée (TEMPO_DEV_ADMIN_ORG)' };

  if (existing && existing.organizationId !== input.organizationId) {
    return { created: false, skipped: 'identifiant déjà porté par une autre organisation' };
  }
  if (existing && existing.identitySource !== 'dev-local') {
    // Jamais d'élévation implicite : le compte ordinaire garde ses droits, l'admin
    // local n'est pas créé et l'opérateur est averti.
    return { created: false, skipped: 'un compte ordinaire porte déjà cet identifiant' };
  }

  if (existing) {
    // Le masque des courriels vient de passer : la ligne relevée avant l'anonymisation
    // porte désormais une adresse fabriquée. Sans remise à l'identifiant littéral,
    // une SECONDE anonymisation rendrait le compte admin local injoignable.
    await client.$executeRawUnsafe(
      `UPDATE "User" SET "email" = $2, "passwordHash" = $3, "mustChangePassword" = false, "status" = 'ACTIVE',
        "isSuperAdmin" = true, "identitySubjectId" = NULL, "identitySource" = 'dev-local'
       WHERE id = $1`,
      existing.id, handle, secretHash,
    );
    return { created: false, skipped: null };
  }

  const [org] = await client.$queryRawUnsafe<Array<{ id: string }>>(
    'SELECT id FROM "Organization" WHERE id = $1 LIMIT 1', input.organizationId,
  );
  if (!org) return { created: false, skipped: 'organisation désignée introuvable dans la copie' };
  await client.user.create({
    data: {
      organizationId: org.id,
      email: handle,
      firstName: 'Admin',
      lastName: 'local',
      displayName: 'Admin local (développement)',
      role: 'ADMIN',
      status: 'ACTIVE',
      passwordHash: secretHash,
      mustChangePassword: false,
      isSuperAdmin: true,
      identitySubjectId: null,
      identitySource: 'dev-local',
    },
  });
  return { created: true, skipped: null };
}
