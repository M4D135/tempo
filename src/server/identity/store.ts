// Magasin de l'autorité d'identité commune — SEUL accès à la table IdentitySubject.
//
// Ce module ne contient AUCUNE donnée métier : identifiant, empreinte du mot de
// passe, statut et version de révocation. Il est appelé par le serveur interne
// (authority-server), par l'autorité en process (hôte) et par les services de
// provisionnement. Les mots de passe ne sont jamais journalisés ; seules des
// empreintes bcrypt sont stockées.
//
// Règles d' sécurité vérifiées par les tests :
//   - `createSubject` NE RENVOIE JAMAIS un sujet existant comme succès : une
//     collision d'adresse est un conflit (409 côté HTTP). Sans cela, un client
//     pourrait créer→poser-un-mot-de-passe sur l'identité d'une autre personne.
//   - `setPasswordSubject` ne réactive jamais un sujet désactivé.
//   - Toute mutation incrémente `version`, utilisée pour révoquer les sessions
//     ouvertes dans l'AUTRE environnement.
//
// Le client Prisma est injectable (`client`) : les tests branchent un magasin
// distinct (base _test séparée) sans toucher au singleton applicatif.

import { db } from '@/server/db';
import { Prisma } from '@/generated/prisma/client';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { normalizeLogin } from '@/server/domain/login-identifier';

export type SubjectStatus = 'ACTIVE' | 'DISABLED' | 'DELETED';
const SUBJECT_STATUSES: readonly SubjectStatus[] = ['ACTIVE', 'DISABLED', 'DELETED'];

/** `IdentitySubject.version` est un `Int` PostgreSQL : la borne haute du schéma
 *  fait foi. Une valeur hors plage (ou non entière) n'est pas une version, c'est
 *  une anomalie de réponse — jamais un « très grand nombre » toléré. */
export const SUBJECT_VERSION_MAX = 2_147_483_647;

export function isSubjectVersion(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= SUBJECT_VERSION_MAX;
}

export function isSubjectStatus(value: unknown): value is SubjectStatus {
  return typeof value === 'string' && (SUBJECT_STATUSES as readonly string[]).includes(value);
}

/** Ce dont le magasin a besoin : le délégué IdentitySubject, qu'il vienne du
 *  singleton applicatif, d'une transaction ou d'un client de test. */
/**
 * Client minimal du magasin de l'hôte. `identitySubject` est le siège du magasin ;
 * `user` n'est lu qu'ENDOSSEMENT pour rattacher un sujet à son organisation
 * d'origine (lecture seule, jamais une mutation — les écritures de `User` vivent
 * dans `host-writes.ts`).
 */
export type StoreClient = Pick<Prisma.TransactionClient, 'identitySubject' | 'user'>;

export interface SubjectRecord {
  id: string;
  email: string;
  status: SubjectStatus;
  version: number;
}

export type CreateSubjectResult =
  | { kind: 'created'; subject: SubjectRecord }
  | { kind: 'conflict'; subject: SubjectRecord | null };

function toRecord(row: {
  id: string; email: string; status: string; version: number;
}): SubjectRecord {
  const status = (SUBJECT_STATUSES as readonly string[]).includes(row.status)
    ? (row.status as SubjectStatus)
    : 'DISABLED';
  // Un sujet sans empreinte ne peut pas s'authentifier : il est traité comme
  // désactivé, jamais comme un compte ouvert.
  return { id: row.id, email: row.email, status, version: row.version };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function isNotFound(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}

async function byId(client: StoreClient, subjectId: string): Promise<SubjectRecord | null> {
  const row = await client.identitySubject.findUnique({
    where: { id: subjectId },
    select: { id: true, email: true, status: true, version: true },
  });
  return row ? toRecord(row) : null;
}

/** Vérifie les identifiants dans le magasin. null = identifiants incorrects
 *  (adresse inconnue, empreinte absente, statut non ACTIVE ou mot de passe faux).
 *  Le version courante est renvoyée : elle sera gravée dans la session. */
export async function authenticateSubject(
  login: string,
  password: string,
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  const email = normalizeLogin(login);
  const subject = await client.identitySubject.findUnique({ where: { email } });
  if (!subject || !subject.passwordHash || subject.status !== 'ACTIVE') return null;
  const ok = await verifyPassword(password, subject.passwordHash);
  if (!ok) return null;
  return toRecord(subject);
}

/**
 * Organisation d'ORIGINE d'un sujet, telle que la connaît l'hôte : le slug de
 * l'organisation du compte local qui porte ce sujet dans le magasin de l'hôte.
 * Le client DEV s'en sert pour refuser d'ouvrir un compte dans une organisation
 * que le navigateur aurait choisie — la source de vérité est l'hôte.
 * `null` : aucun compte hôte ne porte ce sujet (identité créée hors de tout
 * compte, ou compte supprimé).
 */
export async function subjectOriginOrganizationSlug(
  subjectId: string,
  client: StoreClient = db,
): Promise<string | null> {
  const holder = await client.user.findFirst({
    where: { identitySubjectId: subjectId },
    select: { organization: { select: { slug: true } } },
  });
  return holder?.organization.slug ?? null;
}

/** Vérifie le mot de passe courant d'un sujet sans le modifier (preuve d'identité
 *  exigée avant tout changement de mot de passe partagé). */
export async function verifySubjectPassword(
  subjectId: string,
  password: string,
  client: StoreClient = db,
): Promise<boolean> {
  const subject = await client.identitySubject.findUnique({
    where: { id: subjectId },
    select: { passwordHash: true, status: true },
  });
  if (!subject?.passwordHash || subject.status !== 'ACTIVE') return false;
  return verifyPassword(password, subject.passwordHash);
}

export async function findSubjectByEmail(
  email: string,
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  const row = await client.identitySubject.findUnique({
    where: { email: normalizeLogin(email) },
    select: { id: true, email: true, status: true, version: true },
  });
  return row ? toRecord(row) : null;
}

export async function getSubjectStatus(
  subjectId: string,
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  return byId(client, subjectId);
}

/** Lecture de l'empreinte, réservée à la migration juste-à-temps sur l'hôte :
 *  elle permet de vérifier que le sujet déjà présent porte bien la MÊME
 *  empreinte que le compte local qu'on rattache (aucune prise de main). */
export async function findSubjectForMigration(
  email: string,
  client: StoreClient = db,
): Promise<{ id: string; passwordHash: string | null; status: SubjectStatus; version: number } | null> {
  const row = await client.identitySubject.findUnique({
    where: { email: normalizeLogin(email) },
    select: { id: true, passwordHash: true, status: true, version: true },
  });
  if (!row) return null;
  const status = (SUBJECT_STATUSES as readonly string[]).includes(row.status)
    ? (row.status as SubjectStatus)
    : 'DISABLED';
  return { id: row.id, passwordHash: row.passwordHash, status, version: row.version };
}

/**
 * Crée le sujet partagé. Une adresse déjà prise est un CONFLIT, jamais un succès :
 * le sujet existant n'est pas renvoyé comme s'il appartenait à l'appelant.
 * `passwordHash` permet la migration juste-à-temps d'un compte existant (on
 * reprend l'empreinte déjà présente dans la base hôte, sans repartir d'un mot de
 * passe transmis par un administrateur).
 */
export async function createSubject(
  input: { email: string; password?: string; passwordHash?: string; status?: SubjectStatus },
  client: StoreClient = db,
): Promise<CreateSubjectResult> {
  const email = normalizeLogin(input.email);
  if (!email) return { kind: 'conflict', subject: null };
  const passwordHash = input.passwordHash ?? (input.password ? await hashPassword(input.password) : null);
  // ON CONFLICT DO NOTHING ne met pas la transaction PostgreSQL de l'appelant
  // en échec. Un catch P2002 suivi d'une lecture échouerait avec SQL 25P02 dans
  // l'import, et annulerait aussi ses lignes saines. RETURNING distingue notre
  // insertion d'une identité préexistante, sans jamais s'en approprier le sujet.
  const [created] = await client.identitySubject.createManyAndReturn({
    data: {
      email,
      passwordHash,
      status: input.status ?? 'ACTIVE',
      passwordChangedAt: passwordHash ? new Date() : null,
    },
    skipDuplicates: true,
  });
  if (created) return { kind: 'created', subject: toRecord(created) };
  return { kind: 'conflict', subject: await findSubjectByEmail(email, client) };
}

/** Pose une nouvelle empreinte et incrémente la version (révoque les sessions).
 *  NE réactive jamais un sujet désactivé ou supprimé. null si sujet inconnu. */
export async function setPasswordSubject(
  subjectId: string,
  input: { password?: string; passwordHash?: string },
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  const passwordHash = input.passwordHash ?? (input.password ? await hashPassword(input.password) : null);
  if (!passwordHash) return null;
  try {
    const updated = await client.identitySubject.update({
      where: { id: subjectId },
      data: { passwordHash, passwordChangedAt: new Date(), version: { increment: 1 } },
    });
    return toRecord(updated);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Changement du mot de passe d'un sujet SUR PREUVE du mot de passe courant, dans
 * la transaction de l'appelant et SOUS verrou de la ligne.
 *
 * Vérifier la preuve hors transaction puis écrire permettait à deux changements
 * simultanés de passer tous deux la vérification du même ancien mot de passe et de
 * s'écraser : le second recevait un succès alors que sa preuve était périmée. Le
 * verrou sérialise les deux ; le perdant reçoit `invalid`.
 */
export async function changeSubjectPasswordWithProof(
  subjectId: string,
  currentPassword: string,
  newPassword: string,
  tx: Prisma.TransactionClient,
  precomputedHash?: string,
): Promise<{ kind: 'changed'; version: number; passwordHash: string } | { kind: 'invalid' } | { kind: 'unknown' }> {
  await tx.$queryRawUnsafe('SELECT id FROM "IdentitySubject" WHERE id = $1 FOR UPDATE', subjectId);
  const current = await tx.identitySubject.findUnique({
    where: { id: subjectId },
    select: { passwordHash: true, status: true },
  });
  if (!current) return { kind: 'unknown' };
  if (!current.passwordHash || current.status !== 'ACTIVE') return { kind: 'invalid' };
  if (!(await verifyPassword(currentPassword, current.passwordHash))) return { kind: 'invalid' };
  // UNE seule empreinte est calculée et renvoyée : la ligne locale doit porter
  // exactement la même, sinon « cohérent » ne veut plus rien dire (deux empreintes
  // bcrypt différentes du même mot de passe ne se comparent pas).
  const passwordHash = precomputedHash ?? await hashPassword(newPassword);
  const updated = await setPasswordSubject(subjectId, { passwordHash }, tx);
  if (!updated) return { kind: 'unknown' };
  return { kind: 'changed', version: updated.version, passwordHash };
}

/** Désactive/réactive et incrémente la version (révoque les sessions connues). */
export async function setStatusSubject(
  subjectId: string,
  status: SubjectStatus,
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  try {
    const updated = await client.identitySubject.update({
      where: { id: subjectId },
      data: { status, version: { increment: 1 } },
    });
    return toRecord(updated);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Supprime l'identité : empreinte retirée, statut DELETED, version incrémentée. */
export async function deleteSubject(
  subjectId: string,
  client: StoreClient = db,
): Promise<SubjectRecord | null> {
  try {
    const updated = await client.identitySubject.update({
      where: { id: subjectId },
      data: { passwordHash: null, status: 'DELETED', version: { increment: 1 } },
    });
    return toRecord(updated);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Change l'adresse partagée. Conflit si l'adresse est déjà prise (le magasin
 *  indexe les sujets par adresse : sans propagation, la personne perdrait l'accès). */
export async function setEmailSubject(
  subjectId: string,
  email: string,
  client: StoreClient = db,
): Promise<{ kind: 'updated'; subject: SubjectRecord } | { kind: 'conflict' } | { kind: 'unknown' }> {
  const next = normalizeLogin(email);
  try {
    const updated = await client.identitySubject.update({
      where: { id: subjectId },
      data: { email: next },
    });
    return { kind: 'updated', subject: toRecord(updated) };
  } catch (error) {
    if (isNotFound(error)) return { kind: 'unknown' };
    if (isUniqueViolation(error)) return { kind: 'conflict' };
    throw error;
  }
}

/** Supprime un sujet que VIENT de créer une opération locale qui a échoué
 *  (compensation idempotente). La suppression n'est acceptée que si le sujet est
 *  encore à sa version initiale (1) : dès qu'une mutation est survenue (mot de
 *  passe posé, statut changé), quelqu'un d'autre s'en sert et on ne détruit rien. */
export async function discardOrphanSubject(
  subjectId: string,
  client: StoreClient = db,
): Promise<boolean> {
  const row = await client.identitySubject.findUnique({
    where: { id: subjectId },
    select: { version: true },
  });
  if (!row || row.version !== 1) return false;
  try {
    await client.identitySubject.delete({ where: { id: subjectId } });
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
