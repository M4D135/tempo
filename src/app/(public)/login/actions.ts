'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { destroySession, LOGIN_EMAIL_MAX, LOGIN_PASSWORD_MAX, loginWithPassword } from '@/server/auth';
import { isAcceptableLogin } from '@/server/domain/login-identifier';

// Constat S5 : longueurs maximales, aucune chaîne de plusieurs Mo vers bcrypt.
// L'identifiant est un courriel OU un jeton d'identifiant sûr (compte admin local
// « admin » du développement) : une validation strictement « email » bloquerait
// la connexion réelle de ce compte.
const schema = z.object({
  email: z
    .string()
    .max(LOGIN_EMAIL_MAX, 'Identifiant invalide.')
    .trim()
    .toLowerCase()
    .refine((value) => value.length > 0 && isAcceptableLogin(value), 'Identifiant invalide.'),
  password: z.string().min(1, 'Mot de passe requis.').max(LOGIN_PASSWORD_MAX, 'Mot de passe trop long.'),
});

export interface LoginState {
  error?: string;
}

export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const parsed = schema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  }
  const result = await loginWithPassword(parsed.data.email, parsed.data.password);
  if (!result.ok) return { error: result.error };
  redirect('/accueil');
}

export async function logoutAction(): Promise<void> {
  await destroySession();
  redirect('/');
}
