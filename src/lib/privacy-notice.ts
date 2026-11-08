// Constat R3, relecture croisée de la vague 3 : mémoire « information
// consultée » de la note de la badgeuse. Un cookie fonctionnel, lu aussi par
// le serveur, pour que la note soit rendue dès le HTML : insérée après
// l'hydratation, elle décalait toute la badgeuse. Commodité d'affichage propre
// à l'appareil, jamais une preuve d'information.

const PREFIX = 'tempo-texte-vu_';
const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/** Nom du cookie, dérivé du lien public (qui nomme l'organisation). */
export function privacyNoticeCookieName(href: string): string {
  return PREFIX + href.replace(/[^A-Za-z0-9-]/g, '_');
}

/** Valeur d'un cookie dans un en-tête Cookie ou dans document.cookie. */
export function readCookieValue(header: string, name: string): string | null {
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** Cookie posé quand le texte est consulté ou la note masquée. */
export function privacyNoticeCookie(href: string, version: string, secure: boolean): string {
  return `${privacyNoticeCookieName(href)}=${encodeURIComponent(version)}; Path=/; Max-Age=${MAX_AGE_SECONDS}; SameSite=Lax${secure ? '; Secure' : ''}`;
}
