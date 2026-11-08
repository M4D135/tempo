// Réglages de célébration par organisation : anniversaires (emoji, couleur,
// carte du jour J, alerte collègues) et décorations saisonnières.
// Stockés dans Organization.settings.celebrations — réglages libres prévus
// pour ça, aucune migration nécessaire. Fail-closed sur des valeurs saines.

import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { DomainError, forbidden } from '@/server/services/errors';
import { lockOrganizationSettings } from '@/server/services/organization-settings';
import { withSerializable } from '@/server/services/transactions';
import { AMBIENCE_CATALOG, type AmbienceOverride } from '@/lib/ambience';
import { cache } from 'react';

type CelebrationActor = { id: string; organizationId: string };

export interface CelebrationSettings {
  /** Emoji principal de la carte d'anniversaire (un seul graphème). */
  birthdayEmoji: string;
  /** Couleur d'accent hexadécimale, ou null pour la teinte solaire du thème. */
  birthdayColor: string | null;
  /** Carte décorée affichée à la personne le jour J. */
  birthdaySelfCard: boolean;
  /** Alerte « pensez à leur souhaiter » pour les collègues du périmètre. */
  birthdayTeamAlert: boolean;
  /** Décorations saisonnières sur l'accueil personnel. */
  seasonsEnabled: boolean;
  /** Intensité du halo saisonnier (normal ou davantage atténué). */
  seasonDensity: 'normal' | 'subtle';
  /** Personnalisation des moments d'ambiance, par identifiant de moment. */
  ambience: Record<string, AmbienceOverride>;
}

export const DEFAULT_CELEBRATION_SETTINGS: CelebrationSettings = {
  birthdayEmoji: '🎂',
  birthdayColor: null,
  birthdaySelfCard: true,
  birthdayTeamAlert: true,
  seasonsEnabled: true,
  seasonDensity: 'normal',
  ambience: {},
};

const EMOJI_MAX_RUNES = 12;
// Exactement UN emoji : une base pictographique suivie de ses modificateurs
// (variation, ton de peau) et d’éventuelles liaisons ZWJ, ou une paire
// d’indicateurs régionaux (drapeau). Plusieurs emoji côte à côte ou du texte
// sont rejetés.
const EMOJI_PATTERN =
  /^(?:\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}])*(?:\u200D\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}])*)*|[\u{1F1E6}-\u{1F1FF}]{2})$/u;

function normalizeHexColor(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') {
    throw new DomainError('invalid_color', 'Couleur invalide (format attendu #rrvvbb).');
  }
  const trimmed = value.trim();
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(trimmed);
  if (short) {
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  }
  if (!/^#[\da-f]{6}$/i.test(trimmed)) {
    throw new DomainError('invalid_color', 'Couleur invalide (format attendu #rrvvbb).');
  }
  return trimmed.toLowerCase();
}

function normalizeSettings(raw: unknown): CelebrationSettings {
  const source = (raw ?? {}) as Partial<Record<keyof CelebrationSettings, unknown>>;
  const emoji = typeof source.birthdayEmoji === 'string' && source.birthdayEmoji.trim()
    ? source.birthdayEmoji.trim()
    : DEFAULT_CELEBRATION_SETTINGS.birthdayEmoji;
  if ([...emoji].length > EMOJI_MAX_RUNES || !EMOJI_PATTERN.test(emoji)) {
    throw new DomainError('invalid_emoji', 'Emoji invalide (un seul emoji, sans texte).');
  }
  const density = source.seasonDensity === 'subtle' ? 'subtle' : 'normal';
  const ambience = normalizeAmbienceOverrides(source.ambience);
  return {
    birthdayEmoji: emoji,
    birthdayColor: normalizeHexColor(source.birthdayColor),
    birthdaySelfCard: source.birthdaySelfCard !== false,
    birthdayTeamAlert: source.birthdayTeamAlert !== false,
    seasonsEnabled: source.seasonsEnabled !== false,
    seasonDensity: density,
    ambience,
  };
}

/**
 * Réglages d'ambiance tolérants : seuls les identifiants connus du
 * catalogue passent, chaque emoji est validé, chaque couleur normalisée —
 * une entrée corrompue est ignorée sans toucher au reste.
 */
function normalizeAmbienceOverrides(raw: unknown): Record<string, AmbienceOverride> {
  const result: Record<string, AmbienceOverride> = {};
  if (raw == null || typeof raw !== 'object') return result;
  const known = new Set(AMBIENCE_CATALOG.map((moment) => moment.id));
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!known.has(id) || value == null || typeof value !== 'object') continue;
    const entry = value as { enabled?: unknown; glyphs?: unknown; accent?: unknown };
    let glyphs: string[] | undefined;
    if (Array.isArray(entry.glyphs)) {
      const valid = entry.glyphs
        .filter((glyph): glyph is string => typeof glyph === 'string')
        .filter((glyph) => EMOJI_PATTERN.test(glyph))
        .slice(0, 4);
      if (valid.length > 0) glyphs = valid;
    }
    let accent: string | null | undefined;
    if (entry.accent != null && entry.accent !== '') {
      try {
        accent = normalizeHexColor(entry.accent);
      } catch {
        continue; // couleur invalide : entrée ignorée
      }
    }
    result[id] = {
      enabled: entry.enabled !== false,
      ...(glyphs ? { glyphs } : {}),
      ...(accent ? { accent } : {}),
    };
  }
  return result;
}

/** Lecture tolérante : une valeur corrompue retombe sur les défauts. */
/** Constat U9 : lu par le layout et l'accueil d'un même rendu ; une seule lecture. */
export const getCelebrationSettings = cache(async (
  organizationId: string,
): Promise<CelebrationSettings> => {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  const raw = (organization?.settings as Record<string, unknown> | null)
    ?.celebrations;
  try {
    return normalizeSettings(raw);
  } catch {
    return { ...DEFAULT_CELEBRATION_SETTINGS };
  }
});

export async function setCelebrationSettings(
  actor: CelebrationActor,
  input: Partial<CelebrationSettings>,
): Promise<CelebrationSettings> {
  if (!(await checkPermission(actor.id, 'user.manage'))) {
    throw forbidden('Régler les célébrations est réservé à l’administration.');
  }
  const merged = normalizeSettings(input);
  // Rapport G §12 : verrou d'organisation et relecture fraîche dans la
  // transaction ; un autre réglage enregistré en même temps n'est plus effacé.
  await withSerializable(async (tx) => {
    const current = await lockOrganizationSettings(tx, actor.organizationId);
    await tx.organization.update({
      where: { id: actor.organizationId },
      data: {
        settings: {
          ...current,
          celebrations: JSON.parse(JSON.stringify(merged)) as Prisma.InputJsonObject,
        },
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'celebrations.update',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      data: { after: JSON.parse(JSON.stringify(merged)) as Prisma.InputJsonObject },
    }, tx);
  });
  return merged;
}
