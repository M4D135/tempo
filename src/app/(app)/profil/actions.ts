'use server';

import { z } from 'zod';
import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { createHash } from 'node:crypto';
import { db } from '@/server/db';
import {
  SESSION_COOKIE,
  LOGIN_EMAIL_MAX,
  LOGIN_PASSWORD_MAX,
  renewSessionForSubject,
  requirePasswordChangeUser,
  requireUser,
} from '@/server/auth';
import { IdentityUnavailableError } from '@/server/identity/authority';
import { changeAccountPasswordWithProof, linkAccountByAuthorityProof } from '@/server/services/identity-admin';
import { audit } from '@/server/services/audit';
import { todayISO } from '@/lib/dates';
import { birthDateValidationError } from '@/server/domain/birthdays';

const schema = z.object({
  current: z.string().min(1, 'Mot de passe actuel requis.'),
  next: z.string().min(10, 'Le nouveau mot de passe doit faire au moins 10 caractères.').max(200),
  confirm: z.string(),
}).refine((d) => d.next === d.confirm, { message: 'La confirmation ne correspond pas.', path: ['confirm'] });

export interface PasswordState {
  ok?: boolean;
  error?: string;
}

export async function changePasswordAction(_prev: PasswordState, formData: FormData): Promise<PasswordState> {
  // Seule cette mutation emploie la garde brute : elle reste disponible quand
  // mustChangePassword bloque toutes les autres actions et routes API.
  const user = await requirePasswordChangeUser();
  const parsed = schema.safeParse({
    current: formData.get('current'),
    next: formData.get('next'),
    confirm: formData.get('confirm'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  }
  // Le hash n'est jamais transporté par la session. En mode partagé, la vérification
  // et l'écriture sont faites par l'autorité, SUR PREUVE du mot de passe courant :
  // aucun privilège d'administration n'intervient, et le changement est le même
  // dans les deux environnements.
  const result = await changeAccountPasswordWithProof({
    userId: user.id,
    organizationId: user.organizationId,
    currentPassword: parsed.data.current,
    newPassword: parsed.data.next,
  });
  if (!result.ok) {
    // Compte adossé au magasin commun : le mot de passe se change dans
    // l'environnement principal. Rien n'a été modifié ici, aucune empreinte
    // locale de secours n'est posée pour masquer la frontière.
    if (result.reason === 'host_only') {
      return { error: 'Votre mot de passe est commun aux deux environnements : changez-le depuis l’environnement principal (lien « Environnement principal » ci-dessous).' };
    }
    return { error: 'Mot de passe actuel incorrect.' };
  }
  // Invalide les autres sessions (la révocation versionnée coupe aussi celles de
  // l'autre environnement) ; la session courante porte la nouvelle version pour
  // que la personne ne soit pas déconnectée de son propre poste.
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const currentId = token ? createHash('sha256').update(token).digest('hex') : null;
  if (currentId) {
    await db.session.update({ where: { id: currentId }, data: { subjectVersion: result.version } }).catch(() => {});
  }
  await db.session.deleteMany({
    where: { userId: user.id, ...(currentId ? { id: { not: currentId } } : {}) },
  });
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'user.change_password',
    subjectType: 'user',
    subjectId: user.id,
  });
  revalidatePath('/', 'layout');
  return { ok: true };
}

const prefsSchema = z.object({
  notifyDecisions: z.boolean(),
  notifyApprovals: z.boolean(),
  notifyReminders: z.boolean(),
});

export async function updateNotificationPrefsAction(
  input: z.input<typeof prefsSchema>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const parsed = prefsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Préférences invalides.' };
  await db.user.update({ where: { id: user.id }, data: parsed.data });
  return { ok: true };
}

export interface BirthdayState {
  ok?: boolean;
  error?: string;
}

export async function updateBirthDateAction(
  _prev: BirthdayState,
  formData: FormData,
): Promise<BirthdayState> {
  const user = await requireUser();
  const birthDate = String(formData.get('birthDate') ?? '').trim();
  const birthdayVisible = birthDate !== '' && formData.get('birthdayVisible') === 'true';
  const error = birthDateValidationError(birthDate, todayISO(user.timezone));
  if (error) return { error };

  await db.user.update({
    where: { id: user.id },
    data: { birthDate: birthDate || null, birthdayVisible },
  });
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'user.update_birth_date',
    subjectType: 'user',
    subjectId: user.id,
    // La date elle-même est une donnée personnelle et ne va pas dans l'audit.
    data: { configured: birthDate !== '', visibleToTeam: birthdayVisible },
  });
  revalidatePath('/profil');
  revalidatePath('/calendrier');
  return { ok: true };
}

export interface LinkState {
  ok?: boolean;
  error?: string;
}

const linkSchema = z.object({
  login: z.string().min(3, 'Identifiant requis.').max(LOGIN_EMAIL_MAX, 'Identifiant trop long.'),
  password: z.string().min(1, 'Mot de passe requis.').max(LOGIN_PASSWORD_MAX, 'Mot de passe trop long.'),
});

/**
 * Rattache le compte de la personne elle-même à son identité de l'environnement
 * principal, sur preuve d'authentification auprès de l'autorité. Le mot de passe
 * est présenté à l'autorité et n'est jamais écrit ni consigné ici.
 */
export async function linkPrincipalIdentityAction(_prev: LinkState, formData: FormData): Promise<LinkState> {
  const parsed = linkSchema.safeParse({
    login: String(formData.get('login') ?? '').trim(),
    password: String(formData.get('password') ?? ''),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  const user = await requireUser();

  try {
    const result = await linkAccountByAuthorityProof({
      userId: user.id,
      organizationId: user.organizationId,
      login: parsed.data.login,
      password: parsed.data.password,
    });
    if (!result.ok) {
      const messages: Record<typeof result.reason, string> = {
        local_mode: 'Aucune identité commune n’est active dans cet environnement.',
        invalid_credentials: 'Identifiant ou mot de passe incorrect dans l’environnement principal.',
        email_mismatch: 'L’adresse authentifiée ne correspond pas à celle de ce compte. Demandez l’assistance de votre administrateur.',
        privileged: 'Un compte d’administration ne peut pas être rattaché ainsi.',
        inactive: 'Ce compte est désactivé : adressez-vous à votre administrateur.',
        already_linked: 'Ce compte est déjà rattaché à une autre identité.',
        identity_taken: 'Cette identité est déjà utilisée par un autre compte de votre organisation.',
        not_found: 'Compte introuvable.',
      };
      return { error: messages[result.reason] };
    }
    // La session en cours a été ouverte sans version du sujet : sans renouvellement,
    // le contrôle de révocation la supprimerait dès la requête suivante et la
    // personne serait déconnectée juste après avoir réussi. Les autres sessions
    // locales du compte sont révoquées au passage.
    // Conserver la version de la preuve : une révocation postérieure doit couper
    // cette session, jamais être contournée en adoptant la nouvelle version.
    await renewSessionForSubject(user.id, result.subjectVersion);
    revalidatePath('/profil');
    return { ok: true };
  } catch (error) {
    if (error instanceof IdentityUnavailableError) {
      return { error: 'Service de connexion indisponible. Réessayez dans un instant ou contactez votre administrateur.' };
    }
    throw error;
  }
}
