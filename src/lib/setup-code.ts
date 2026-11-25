// Code de première installation — forme et saisie (sans dépendance serveur :
// ce module est partagé par l'assistant du navigateur et par le serveur).
//
// La normalisation est un CONTRAT : l'installateur calcule en shell l'empreinte
// du code normalisé (« printf '%s' CODE | sha256sum »), le serveur fait de même.

/** Alphabet sans caractères ambigus (ni 0/O, ni 1/I/L) : le code se recopie à
 *  la main, parfois depuis la console d'un serveur. */
export const SETUP_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** Longueur des codes générés : huit symboles, « ABCD-EFGH ». Le code ne se
 *  vérifie qu'en ligne, auprès du serveur, qui borne les tentatives par adresse :
 *  31^8 — environ 850 milliards de codes — ne se devine pas à ce rythme. */
export const SETUP_CODE_LENGTH = 8;
/** Les installations antérieures affichaient seize symboles : ces codes restent
 *  valables tant que leur assistant n'a pas abouti. */
export const SETUP_CODE_LEGACY_LENGTH = 16;
/** Borne de saisie : tirets et espaces compris, bien au-delà du code formaté. */
export const SETUP_CODE_INPUT_MAX = 64;

/** Forme canonique : majuscules, sans séparateur. « abcd-efgh » et « ABCD EFGH »
 *  désignent le même code. */
export function normalizeSetupCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isWellFormedSetupCode(raw: string): boolean {
  if (raw.length > SETUP_CODE_INPUT_MAX) return false;
  const normalized = normalizeSetupCode(raw);
  return (normalized.length === SETUP_CODE_LENGTH || normalized.length === SETUP_CODE_LEGACY_LENGTH)
    && [...normalized].every((character) => SETUP_CODE_ALPHABET.includes(character));
}

/** Affichage par groupes de quatre : « ABCD-EFGH ». */
export function formatSetupCode(raw: string): string {
  return normalizeSetupCode(raw).match(/.{1,4}/g)?.join('-') ?? '';
}
