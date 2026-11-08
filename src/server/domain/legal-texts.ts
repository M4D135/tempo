// Constat R3 (rapport H §4 et §9) : deux textes publics par organisation,
// l'information des personnes sur leurs données et la déclaration
// d'accessibilité. Tempo ne fournit AUCUN texte par défaut : sans saisie de
// l'administration, ni page ni lien. Le texte est rendu sans HTML : paragraphes,
// intertitres « ## », listes « - » et la mise en forme en ligne de la
// documentation (gras, code, liens https).
//
// Stockage : Organization.settings.legalTexts, écrit sous le verrou
// d'organisation (rapport G §12).

export const LEGAL_TEXT_KINDS = ['privacy', 'accessibility'] as const;
export type LegalTextKind = (typeof LEGAL_TEXT_KINDS)[number];

export const LEGAL_TEXTS_SETTINGS_KEY = 'legalTexts';
/** Longueur maximale d'un texte enregistré, après normalisation. */
export const LEGAL_TEXT_MAX_LENGTH = 20_000;

export const LEGAL_TEXT_PAGES: Record<LegalTextKind, { path: '/confidentialite' | '/accessibilite'; title: string; linkLabel: string }> = {
  privacy: { path: '/confidentialite', title: 'Vos données personnelles', linkLabel: 'Données personnelles' },
  accessibility: { path: '/accessibilite', title: 'Déclaration d’accessibilité', linkLabel: 'Accessibilité' },
};

// Alias (et non interface) : la valeur est sérialisée telle quelle en JSON.
export type LegalText = {
  body: string;
  /** Instant ISO du dernier enregistrement. */
  updatedAt: string;
};
export type LegalTexts = Record<LegalTextKind, LegalText | null>;

export interface LegalTextLink {
  kind: LegalTextKind;
  href: string;
  label: string;
  updatedAt: string;
}

export class LegalTextError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'LegalTextError';
  }
}

export function isLegalTextKind(value: unknown): value is LegalTextKind {
  return typeof value === 'string' && (LEGAL_TEXT_KINDS as readonly string[]).includes(value);
}

const tooLong = () => new LegalTextError(
  'legal_text_too_long',
  `Le texte dépasse ${LEGAL_TEXT_MAX_LENGTH.toLocaleString('fr-FR')} caractères : raccourcissez-le, par exemple en renvoyant vers un document de l’organisation.`,
);

/**
 * Espaces et tabulations de fin de ligne retirés en temps linéaire. Relecture
 * R3 : l'expression « [ \t]+$ » repartait de chaque blanc d'une longue série
 * (coût quadratique, 1,5 s pour 40 000 caractères).
 */
function trimLineEnds(text: string): string {
  return text.split('\n').map((line) => {
    let end = line.length;
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
    return line.slice(0, end);
  }).join('\n');
}

/**
 * Normalise une saisie : fins de ligne unifiées, caractères de contrôle
 * retirés (sauf tabulation et saut de ligne), espaces de fin de ligne et
 * lignes vides en série réduits. Un texte vide vaut retrait (null).
 */
export function normalizeLegalTextBody(raw: unknown): string | null {
  if (typeof raw !== 'string') throw new LegalTextError('invalid_legal_text', 'Le texte envoyé est invalide. Rechargez la page puis recommencez.');
  // Garde avant tout traitement : une charge démesurée n'est pas parcourue.
  if (raw.length > LEGAL_TEXT_MAX_LENGTH * 2) throw tooLong();
  const text = trimLineEnds(raw
    .replace(/\r\n?/g, '\n')
    // Caractères de contrôle invisibles, sauf tabulation et saut de ligne.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  if (text.length > LEGAL_TEXT_MAX_LENGTH) throw tooLong();
  return text;
}

function legalTextOrNull(value: unknown): LegalText | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { body, updatedAt } = value as Record<string, unknown>;
  if (typeof body !== 'string' || !body.trim() || body.length > LEGAL_TEXT_MAX_LENGTH) return null;
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return null;
  return { body, updatedAt };
}

/** Lecture défensive de Organization.settings : une valeur corrompue vaut absence. */
export function readLegalTexts(settings: unknown): LegalTexts {
  const record = settings !== null && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const stored = record[LEGAL_TEXTS_SETTINGS_KEY];
  const texts = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  return { privacy: legalTextOrNull(texts.privacy), accessibility: legalTextOrNull(texts.accessibility) };
}

/** Nouvelle valeur de settings.legalTexts : un seul texte remplacé ou retiré. */
export function legalTextsWith(settings: unknown, kind: LegalTextKind, text: LegalText | null): Partial<Record<LegalTextKind, LegalText>> {
  const current = readLegalTexts(settings);
  const next: Partial<Record<LegalTextKind, LegalText>> = {};
  for (const candidate of LEGAL_TEXT_KINDS) {
    const value = candidate === kind ? text : current[candidate];
    if (value) next[candidate] = value;
  }
  return next;
}

/** Lien explicite vers la page publique : l'organisation est toujours nommée. */
export function legalTextHref(kind: LegalTextKind, organizationSlug: string): string {
  return `${LEGAL_TEXT_PAGES[kind].path}?espace=${encodeURIComponent(organizationSlug)}`;
}

/** Liens des seuls textes publiés, dans un ordre stable. */
export function legalTextLinks(organizationSlug: string, texts: LegalTexts): LegalTextLink[] {
  return LEGAL_TEXT_KINDS.flatMap((kind) => {
    const text = texts[kind];
    return text ? [{ kind, href: legalTextHref(kind, organizationSlug), label: LEGAL_TEXT_PAGES[kind].linkLabel, updatedAt: text.updatedAt }] : [];
  });
}

/**
 * Borne du code d'espace reçu dans l'URL. Relecture R3 : le code est dérivé du
 * nom de l'organisation sans limite (scripts/bootstrap-prod.ts) ; la borne de
 * 64 du formulaire rendait en 404 les liens produits pour un nom plus long.
 * Celle-ci ne sert qu'à écarter une valeur démesurée.
 */
export const WORKSPACE_CODE_MAX_LENGTH = 200;

/**
 * Code d'espace saisi ou reçu dans l'URL, normalisé comme le formulaire public
 * de demande de compte (espaces retirés, minuscules). Vide → aucun code ;
 * démesuré → invalide.
 */
export function normalizeWorkspaceCode(value: unknown): { ok: true; slug: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, slug: null };
  if (typeof value !== 'string') return { ok: false };
  const slug = value.trim().toLowerCase();
  if (!slug) return { ok: true, slug: null };
  return slug.length > WORKSPACE_CODE_MAX_LENGTH ? { ok: false } : { ok: true, slug };
}

export type LegalTextBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: string[] };

/**
 * Découpe un texte en blocs sans jamais produire de HTML : une ligne vide
 * sépare les paragraphes, « # » à « ### » ouvrent un intertitre, « - », « * »
 * ou « • » une liste. Les autres lignes restent dans leur paragraphe.
 */
export function parseLegalTextBlocks(body: string): LegalTextBlock[] {
  const blocks: LegalTextBlock[] = [];
  let paragraph: string[] | null = null;
  let list: string[] | null = null;
  const flush = () => {
    if (paragraph) blocks.push({ kind: 'paragraph', lines: paragraph });
    if (list) blocks.push({ kind: 'list', items: list });
    paragraph = null;
    list = null;
  };
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    if (heading) { flush(); blocks.push({ kind: 'heading', text: heading[1].trim() }); continue; }
    const item = /^[-*•]\s+(.+)$/.exec(line);
    if (item) {
      if (paragraph) flush();
      (list ??= []).push(item[1].trim());
      continue;
    }
    if (list) flush();
    (paragraph ??= []).push(line);
  }
  flush();
  return blocks;
}
