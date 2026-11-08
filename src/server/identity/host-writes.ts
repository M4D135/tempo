// Écritures de l'hôte sur le magasin commun : SEULE voie cohérente.
//
// Sur l'hôte, `IdentitySubject` et la ligne `User` qui le porte vivent dans la
// MÊME base. Écrire l'un sans l'autre laissait un compte dont l'empreinte locale
// (celle du retour arrière) divergeait du magasin : après un reset par la route
// interne, la personne se reconnectait avec son ANCIEN mot de passe. Chaque
// mutation ci-dessous écrit les deux lignes dans la MÊME transaction.
//
// Ordre de verrouillage imposé : **User d'abord, puis IdentitySubject** — le même
// que les services d'administration et la migration juste-à-temps. Deux ordres
// opposés interbloqueraient sous concurrence.
//
// Règles :
//  - un sujet `DELETED` est absent : aucune mutation n'est appliquée ;
//  - un reset n'active JAMAIS un sujet désactivé ;
//  - l'empreinte locale est alignée sur celle du sujet (retour arrière honnête) ;
//  - le tenant de l'audit vient du compte hôte qui porte le sujet, jamais d'un
//    paramètre d'appel ;
//  - aucune de ces fonctions n'ouvre de voie partielle : sans transaction, le
//    serveur refuse l'opération (503) au lieu d'écrire à moitié.

import type { Prisma } from '@/generated/prisma/client';
import { hashPassword } from '@/server/auth-password';
import { audit } from '@/server/services/audit';
import {
  changeSubjectPasswordWithProof,
  deleteSubject,
  setEmailSubject,
  setStatusSubject,
  type SubjectStatus,
} from './store';

/** Réinitialisation : seul un sujet ACTIF est réinitialisable. */
export type HostPasswordOutcome = { kind: 'applied'; version: number } | { kind: 'unknown' } | { kind: 'inactive' };
/** Adresse partagée : seule la collision locale est possible en plus. */
export type HostEmailOutcome = { kind: 'applied'; version: number } | { kind: 'unknown' } | { kind: 'conflict' };
/** Statut et suppression : le sujet absent est le seul refus. */
export type HostStatusOutcome = { kind: 'applied'; version: number } | { kind: 'unknown' };

interface Holder {
  id: string;
  organizationId: string;
}

/** Verrouille (le cas échéant) la ligne locale qui porte ce sujet. */
async function lockHolder(tx: Prisma.TransactionClient, subjectId: string): Promise<Holder | null> {
  const holder = await tx.user.findFirst({
    where: { identitySubjectId: subjectId },
    select: { id: true, organizationId: true },
  });
  if (!holder) return null;
  await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', holder.id);
  return holder;
}

async function lockSubject(tx: Prisma.TransactionClient, subjectId: string): Promise<{ status: string } | null> {
  await tx.$queryRawUnsafe('SELECT id FROM "IdentitySubject" WHERE id = $1 FOR UPDATE', subjectId);
  return tx.identitySubject.findUnique({ where: { id: subjectId }, select: { status: true } });
}

async function trace(
  tx: Prisma.TransactionClient,
  holder: Holder | null,
  subjectId: string,
  action: string,
): Promise<void> {
  if (!holder) return;
  await audit({
    organizationId: holder.organizationId, actorId: null,
    action, subjectType: 'identity_subject', subjectId,
  }, tx);
}

/** Réinitialisation par l'hôte : sujet ET empreinte locale, jamais l'un sans l'autre. */
export async function hostSetPassword(
  subjectId: string,
  password: string,
  tx: Prisma.TransactionClient,
): Promise<HostPasswordOutcome> {
  const holder = await lockHolder(tx, subjectId);
  const subject = await lockSubject(tx, subjectId);
  if (!subject || subject.status === 'DELETED') return { kind: 'unknown' };
  // Un reset sur un sujet désactivé est accepté mais ne l'ACTIVE PAS : le compte
  // reste fermé, personne ne se connecte avec le nouveau mot de passe tant que le
  // statut n'est pas rouvert explicitement.
  const passwordHash = await hashPassword(password);
  const updated = await tx.identitySubject.update({
    where: { id: subjectId },
    data: { passwordHash, passwordChangedAt: new Date(), version: { increment: 1 } },
  });
  if (holder) {
    await tx.user.update({
      where: { id: holder.id },
      data: { passwordHash, mustChangePassword: true },
    });
  }
  await trace(tx, holder, subjectId, 'identity.password_reset');
  return { kind: 'applied', version: updated.version };
}

/**
 * Changement sur preuve du mot de passe courant : une SEULE empreinte est calculée
 * et écrite à la fois sur le sujet et sur la ligne locale. Deux appels séparés à
 * `hashPassword` produiraient deux empreintes différentes du même mot de passe —
 * « cohérent » ne se vérifierait plus.
 */
export async function hostChangePassword(
  subjectId: string,
  currentPassword: string,
  newPassword: string,
  tx: Prisma.TransactionClient,
): Promise<HostPasswordOutcome> {
  const holder = await lockHolder(tx, subjectId);
  const passwordHash = await hashPassword(newPassword);
  const outcome = await changeSubjectPasswordWithProof(subjectId, currentPassword, newPassword, tx, passwordHash);
  if (outcome.kind === 'unknown') return { kind: 'unknown' };
  if (outcome.kind === 'invalid') return { kind: 'inactive' };
  if (holder) {
    await tx.user.update({
      where: { id: holder.id },
      data: { passwordHash: outcome.passwordHash, mustChangePassword: false },
    });
  }
  await trace(tx, holder, subjectId, 'identity.password_changed');
  return { kind: 'applied', version: outcome.version };
}

/** Activation/désactivation : le statut local suit celui du magasin. */
export async function hostSetStatus(
  subjectId: string,
  status: SubjectStatus,
  tx: Prisma.TransactionClient,
): Promise<HostStatusOutcome> {
  const holder = await lockHolder(tx, subjectId);
  const subject = await lockSubject(tx, subjectId);
  if (!subject || subject.status === 'DELETED') return { kind: 'unknown' };
  const updated = await setStatusSubject(subjectId, status, tx);
  if (!updated) return { kind: 'unknown' };
  if (holder) {
    await tx.user.update({
      where: { id: holder.id },
      data: { status: status === 'ACTIVE' ? 'ACTIVE' : 'DISABLED' },
    });
  }
  await trace(tx, holder, subjectId, 'identity.status_changed');
  return { kind: 'applied', version: updated.version };
}

/** Suppression : sujet vidé, ligne locale détachée SANS empreinte de secours. */
export async function hostDelete(
  subjectId: string,
  tx: Prisma.TransactionClient,
): Promise<HostStatusOutcome> {
  const holder = await lockHolder(tx, subjectId);
  const subject = await lockSubject(tx, subjectId);
  if (!subject || subject.status === 'DELETED') return { kind: 'unknown' };
  const updated = await deleteSubject(subjectId, tx);
  if (!updated) return { kind: 'unknown' };
  if (holder) {
    // Aucune empreinte locale n'est conservée : repasser en mode local ne doit
    // pas rendre utilisable un mot de passe qui vient d'être retiré du magasin.
    await tx.user.update({
      where: { id: holder.id },
      data: { identitySubjectId: null, identitySource: 'local', passwordHash: null, status: 'DISABLED' },
    });
  }
  await trace(tx, holder, subjectId, 'identity.deleted');
  return { kind: 'applied', version: updated.version };
}

/** Adresse partagée : le courriel local reste celui du magasin. */
export async function hostSetEmail(
  subjectId: string,
  email: string,
  tx: Prisma.TransactionClient,
): Promise<HostEmailOutcome> {
  const holder = await lockHolder(tx, subjectId);
  const subject = await lockSubject(tx, subjectId);
  if (!subject || subject.status === 'DELETED') return { kind: 'unknown' };
  if (holder) {
    const clash = await tx.user.findFirst({
      where: { organizationId: holder.organizationId, email, NOT: { id: holder.id } },
      select: { id: true },
    });
    if (clash) return { kind: 'conflict' };
  }
  const result = await setEmailSubject(subjectId, email, tx);
  if (result.kind === 'conflict') return { kind: 'conflict' };
  if (result.kind === 'unknown' || !result.subject) return { kind: 'unknown' };
  if (holder) {
    await tx.user.update({ where: { id: holder.id }, data: { email } });
  }
  await trace(tx, holder, subjectId, 'identity.email_changed');
  return { kind: 'applied', version: result.subject.version };
}
