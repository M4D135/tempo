import { assertISODate } from '@/lib/dates';

export type DailyMessageModeValue = 'DAILY_RANDOM' | 'MANUAL';

// ── Apparence du bandeau LED ────────────────────────────────────────────────

export type DailyMessageFontFamilyValue = 'SYSTEM' | 'SERIF' | 'MONO' | 'ROUNDED';
export type DailyMessageBannerHeightValue = 'COMPACT' | 'NORMAL' | 'LARGE';

export const LED_FONT_FAMILIES: readonly DailyMessageFontFamilyValue[] = [
  'SYSTEM', 'SERIF', 'MONO', 'ROUNDED',
];
export const LED_FONT_FAMILY_LABELS: Record<DailyMessageFontFamilyValue, string> = {
  SYSTEM: 'Police de l’application',
  SERIF: 'Avec empattements (serif)',
  MONO: 'Monospace',
  ROUNDED: 'Arrondie',
};
export const LED_FONT_FAMILY_STACKS: Record<DailyMessageFontFamilyValue, string> = {
  SYSTEM: 'inherit',
  SERIF: 'Georgia, "Times New Roman", serif',
  MONO: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  ROUNDED: '"Comic Sans MS", "Segoe UI Rounded", ui-rounded, sans-serif',
};
export const LED_BANNER_HEIGHTS: readonly DailyMessageBannerHeightValue[] = [
  'COMPACT', 'NORMAL', 'LARGE',
];
export const LED_BANNER_HEIGHT_LABELS: Record<DailyMessageBannerHeightValue, string> = {
  COMPACT: 'Compacte',
  NORMAL: 'Normale',
  LARGE: 'Haute',
};

export const LED_MIN_FONT_SCALE = 70;
export const LED_MAX_FONT_SCALE = 160;

export interface DailyMessageAppearance {
  bgColor: string | null;
  textColor: string | null;
  fontFamily: DailyMessageFontFamilyValue;
  fontScale: number;
  height: DailyMessageBannerHeightValue;
}

export const DEFAULT_LED_APPEARANCE: DailyMessageAppearance = {
  bgColor: null,
  textColor: null,
  fontFamily: 'SYSTEM',
  fontScale: 100,
  height: 'NORMAL',
};

/** Hexadécimal #rgb ou #rrggbb, sinon rejeté. */
export function normalizeHexColor(
  value: string | null | undefined,
): string | null {
  if (value == null || !value.trim()) return null;
  const trimmed = value.trim();
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(trimmed);
  if (short) {
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  }
  if (!/^#[\da-f]{6}$/i.test(trimmed)) {
    throw new DailyMessageValidationError(
      'invalid_color',
      `Couleur invalide (« ${trimmed} ») : format attendu #rrvvbb.`,
    );
  }
  return trimmed.toLowerCase();
}

export function normalizeDailyMessageAppearance(
  input: Partial<DailyMessageAppearance> | null | undefined,
): DailyMessageAppearance {
  if (input == null) return { ...DEFAULT_LED_APPEARANCE };
  const fontFamily = input.fontFamily ?? 'SYSTEM';
  if (!LED_FONT_FAMILIES.includes(fontFamily)) {
    throw new DailyMessageValidationError(
      'invalid_font_family',
      'Police de bandeau inconnue.',
    );
  }
  const height = input.height ?? 'NORMAL';
  if (!LED_BANNER_HEIGHTS.includes(height)) {
    throw new DailyMessageValidationError(
      'invalid_banner_height',
      'Hauteur de bandeau inconnue.',
    );
  }
  const fontScale = input.fontScale ?? 100;
  if (
    !Number.isInteger(fontScale)
    || fontScale < LED_MIN_FONT_SCALE
    || fontScale > LED_MAX_FONT_SCALE
  ) {
    throw new DailyMessageValidationError(
      'invalid_font_scale',
      `Le corps de police doit rester entre ${LED_MIN_FONT_SCALE} et ${LED_MAX_FONT_SCALE} %.`,
    );
  }
  return {
    bgColor: normalizeHexColor(input.bgColor),
    textColor: normalizeHexColor(input.textColor),
    fontFamily,
    fontScale,
    height,
  };
}

export interface DailyMessageInput {
  teamId?: string | null;
  text: string;
  origin?: string | null;
  culture?: string | null;
  country?: string | null;
  theme: string;
  tone: string;
  active?: boolean;
  author?: string | null;
  source?: string | null;
}

export interface DailyMessageConfigInput {
  teamId: string;
  enabled?: boolean;
  label?: string | null;
  mode: DailyMessageModeValue;
  filterThemes?: string[];
  filterTones?: string[];
  filterOrigins?: string[];
  filterCultures?: string[];
  filterCountries?: string[];
  manualMessageId?: string | null;
  appearance?: Partial<DailyMessageAppearance> | null;
}

export interface DailyMessageCandidate {
  id: string;
  teamId: string | null;
  text: string;
  origin: string | null;
  culture: string | null;
  country: string | null;
  theme: string;
  tone: string;
  active: boolean;
  author?: string | null;
  source?: string | null;
}

export interface DailyMessageSelectionConfig {
  teamId: string;
  enabled: boolean;
  mode: DailyMessageModeValue;
  filterThemes: string[];
  filterTones: string[];
  filterOrigins: string[];
  filterCultures: string[];
  filterCountries: string[];
  manualMessageId: string | null;
}

export class DailyMessageValidationError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DailyMessageValidationError';
  }
}

function requiredText(value: string, label: string, max: number): string {
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    throw new DailyMessageValidationError('required_field', `${label} est requis.`);
  }
  if (normalized.length > max) {
    throw new DailyMessageValidationError(
      'field_too_long',
      `${label} ne peut pas dépasser ${max} caractères.`,
    );
  }
  return normalized;
}

function optionalText(
  value: string | null | undefined,
  label: string,
  max: number,
): string | null {
  if (value == null || !value.trim()) return null;
  return requiredText(value, label, max);
}

function identifier(value: string, label: string): string {
  return requiredText(value, label, 191);
}

function filterValues(values: string[] | undefined, label: string): string[] {
  const normalized = (values ?? [])
    .map((value) => requiredText(value, label, 80));
  const unique = [...new Map(
    normalized.map((value) => [value.toLocaleLowerCase('fr-FR'), value]),
  ).values()];
  if (unique.length > 30) {
    throw new DailyMessageValidationError(
      'too_many_filters',
      `${label} ne peut pas contenir plus de 30 valeurs.`,
    );
  }
  return unique;
}

export function normalizeDailyMessageInput(input: DailyMessageInput) {
  return {
    teamId: optionalText(input.teamId, 'Équipe', 191),
    text: requiredText(input.text, 'Le message', 500),
    origin: optionalText(input.origin, 'L’origine', 100),
    culture: optionalText(input.culture, 'La culture', 100),
    country: optionalText(input.country, 'Le pays', 100),
    theme: requiredText(input.theme, 'Le thème', 80),
    tone: requiredText(input.tone, 'Le ton', 80),
    active: input.active ?? true,
    author: optionalText(input.author, 'L’auteur', 120),
    source: optionalText(input.source, 'La source', 240),
  };
}

export function normalizeDailyMessageConfigInput(
  input: DailyMessageConfigInput,
) {
  const mode = input.mode;
  if (mode !== 'DAILY_RANDOM' && mode !== 'MANUAL') {
    throw new DailyMessageValidationError(
      'invalid_mode',
      'Le mode de sélection est invalide.',
    );
  }
  const manualMessageId = optionalText(
    input.manualMessageId,
    'Message choisi',
    191,
  );
  if (mode === 'MANUAL' && !manualMessageId) {
    throw new DailyMessageValidationError(
      'manual_message_required',
      'Choisissez le message à afficher en mode manuel.',
    );
  }
  return {
    teamId: identifier(input.teamId, 'Équipe'),
    enabled: input.enabled ?? true,
    label: optionalText(input.label, 'Le titre du panneau', 80),
    mode,
    filterThemes: filterValues(input.filterThemes, 'Les thèmes'),
    filterTones: filterValues(input.filterTones, 'Les tons'),
    filterOrigins: filterValues(input.filterOrigins, 'Les origines'),
    filterCultures: filterValues(input.filterCultures, 'Les cultures'),
    filterCountries: filterValues(input.filterCountries, 'Les pays'),
    manualMessageId: mode === 'MANUAL' ? manualMessageId : null,
    appearance: normalizeDailyMessageAppearance(input.appearance),
  };
}

function canonical(value: string | null): string {
  return (value ?? '').trim().toLocaleLowerCase('fr-FR');
}

function acceptsFilter(value: string | null, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  const expected = canonical(value);
  return filters.some((filter) => canonical(filter) === expected);
}

export function filterDailyMessageCandidates(
  candidates: readonly DailyMessageCandidate[],
  config: DailyMessageSelectionConfig,
): DailyMessageCandidate[] {
  if (!config.enabled) return [];
  return candidates.filter((message) => (
    message.active
    && (message.teamId === null || message.teamId === config.teamId)
    && acceptsFilter(message.theme, config.filterThemes)
    && acceptsFilter(message.tone, config.filterTones)
    && acceptsFilter(message.origin, config.filterOrigins)
    && acceptsFilter(message.culture, config.filterCultures)
    && acceptsFilter(message.country, config.filterCountries)
  ));
}

/** FNV-1a 32 bits, stable entre runtimes JavaScript. */
export function stableDailyMessageHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Sélection pure : aucune écriture ni aléa runtime. Une équipe conserve le
 * même message pendant toute la date civile, y compris après redémarrage.
 */
export function selectDailyMessage(
  candidates: readonly DailyMessageCandidate[],
  config: DailyMessageSelectionConfig,
  civilDate: string,
): DailyMessageCandidate | null {
  try {
    assertISODate(civilDate);
  } catch {
    throw new DailyMessageValidationError(
      'invalid_civil_date',
      'La date civile du message du jour est invalide.',
    );
  }

  if (!config.enabled) return null;
  if (config.mode === 'MANUAL') {
    return candidates.find((message) => (
      message.id === config.manualMessageId
      && message.active
      && (message.teamId === null || message.teamId === config.teamId)
    )) ?? null;
  }
  const eligible = filterDailyMessageCandidates(candidates, config);
  if (eligible.length === 0) return null;

  const ordered = [...eligible].sort((left, right) => (
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  ));
  const index = stableDailyMessageHash(
    `${config.teamId}${civilDate}`,
  ) % ordered.length;
  return ordered[index] ?? null;
}
