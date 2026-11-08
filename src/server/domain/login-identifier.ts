// Identifiant de connexion. Historiquement un courriel ; le compte admin local
// de développement se connecte avec l'identifiant littéral « admin ». On accepte
// donc soit un courriel, soit un jeton d'identifiant sûr (sans arobase), pour ne
// pas qu'une validation « type email » en amont empêche la connexion réelle.
// La recherche en base se fait sur la colonne email (exacte) : un jeton qui ne
// correspond à aucun compte renvoie la même erreur générique qu'un mot de passe
// erroné — aucune énumération de comptes.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Jeton d'identifiant : minuscules, chiffres, point, tiret bas, tiret. Interdit
// de commencer/finir par un séparateur et d'être vide. Jamais d'espace ni d'@.
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/** Bornes hautes : une entrée plus longue est une anomalie, pas un cas d'usage.
 *  Elles sont appliquées avant tout calcul bcrypt (constat S5). */
export const EMAIL_MAX_LENGTH = 320;
export const HANDLE_MAX_LENGTH = 64;

export function isEmailLike(value: string): boolean {
  return value.length <= EMAIL_MAX_LENGTH && EMAIL_RE.test(value);
}

export function isLoginHandle(value: string): boolean {
  return value.length <= HANDLE_MAX_LENGTH && HANDLE_RE.test(value);
}

/** Identifiant accepté au formulaire de connexion (déjà normalisé en minuscules). */
export function isAcceptableLogin(value: string): boolean {
  return isEmailLike(value) || isLoginHandle(value);
}

export function normalizeLogin(raw: string): string {
  return raw.trim().toLowerCase();
}
