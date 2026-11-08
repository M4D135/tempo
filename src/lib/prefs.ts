// Préférences d'affichage persistées côté serveur (cookies httpOnly).
//
// Un cookie `tempo:pref:<nom>` est lu côté serveur : la page est rendue
// directement avec la bonne préférence — aucun flash, aucun mismatch
// d'hydratation (contrairement à localStorage qui n'existe que côté client).
// L'URL explicite prime toujours sur le cookie ; un changement via l'UI
// réécrit le cookie (voir prefs-actions.ts).

import { cookies } from 'next/headers';

const PREFIX = 'tempo:pref:';

/** Noms de préférences autorisés (whitelist anti-abus). */
export const PREF_KEYS = [
  'cal:vue',
  'cal:equipe',
  'cal:annee:mode',
  'cal:annee:densite',
  'sidebar',
  'nav:ordre',
  'theme',
  'police',
  'nav:masques',
  'nav:liens',
  'accueil:ordre',
  'accueil:masques',
  'mes-conges:tab',
] as const;

export type PrefKey = (typeof PREF_KEYS)[number];

/** Lit une préférence côté serveur. Retourne null si absente. */
export async function getPref(key: PrefKey): Promise<string | null> {
  const jar = await cookies();
  return jar.get(`${PREFIX}${key}`)?.value ?? null;
}

/** Résultat d'un enregistrement de préférence (constat U9 : route /api/v1/prefs). */
export type PrefSaveResult = { ok: true } | { ok: false; error: string };
