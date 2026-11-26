// Où mène la racine du site ?
//
// Tempo est d'abord l'outil d'une équipe : une personne qui ouvre l'adresse du
// serveur veut se connecter, pas lire une page de présentation. La racine
// conduit donc droit à la connexion. La vitrine n'est servie que si l'exploitant
// la demande explicitement (TEMPO_PUBLIC_LANDING=1), sur un site public.
//
// Fonctions pures : la page (src/app/(public)/page.tsx) les appelle, les tests
// aussi.

/** La vitrine publique est-elle demandée par l'exploitant ? */
export function isPublicLandingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEMPO_PUBLIC_LANDING === '1';
}

export type HomeDestination = '/premiere-installation' | '/accueil' | '/login';

/**
 * Destination d'une visite de la racine, ou `null` pour servir la vitrine.
 *
 * - instance vierge : l'assistant de première installation passe avant tout ;
 * - vitrine demandée : elle est servie à tout le monde, connecté ou non ;
 * - sinon : l'accueil de l'application pour une personne connectée, la page de
 *   connexion pour les autres.
 */
export function homeDestination(input: {
  firstRunPending: boolean;
  landingEnabled: boolean;
  signedIn: boolean;
}): HomeDestination | null {
  if (input.firstRunPending) return '/premiere-installation';
  if (input.landingEnabled) return null;
  return input.signedIn ? '/accueil' : '/login';
}
