// Couleurs de fond d'un classeur Excel, telles qu'Excel les affiche.
// Pur : aucune I/O. Une cellule peut désigner sa couleur de trois façons :
//   - ARGB explicite (« FF00B050 ») ;
//   - couleur du thème du classeur (« theme: 4 », avec ou sans teinte) : c'est
//     ce qu'enregistre Excel quand on choisit une couleur de la palette ;
//   - index de l'ancienne palette de 64 couleurs (« indexed: 10 »).
// La teinte suit ECMA-376 (§ 18.8.19) : elle assombrit (< 0) ou éclaircit
// (> 0) la luminance de la couleur dans l'espace TSL. Rien n'est deviné : une
// couleur qui ne se résout pas ainsi est rendue `null`, et l'appelant refuse.

import { SaxesParser } from 'saxes';

/** Ordre des couleurs de thème dans SpreadsheetML : les quatre premières sont croisées (fond 1 = lt1 en tête). */
const THEME_SLOTS = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const;

/** Palette indexée par défaut (0–63), puis premier plan (64) et arrière-plan (65) système. */
export const DEFAULT_INDEXED_COLORS: readonly string[] = [
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080',
  '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF',
  '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696',
  '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333',
  '000000', 'FFFFFF',
];

const HEX6 = /^[0-9A-F]{6}$/;

/**
 * Couleurs du thème d'un classeur (xl/theme/theme1.xml), dans l'ordre des
 * index de SpreadsheetML. `null` si le schéma de couleurs est absent ou
 * incomplet : mieux vaut refuser que lire une couleur au hasard.
 */
export function parseThemePalette(xml: string): string[] | null {
  const found = new Map<string, string>();
  let inScheme = false;
  let slot: string | null = null;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('opentag', (tag) => {
    const name = tag.name.split(':').at(-1) ?? '';
    if (name === 'clrScheme') { inScheme = true; return; }
    if (!inScheme) return;
    if ((THEME_SLOTS as readonly string[]).includes(name)) { slot = name; return; }
    if (!slot || found.has(slot)) return;
    const attributes = tag.attributes as Record<string, string>;
    const value = name === 'srgbClr' ? attributes.val : name === 'sysClr' ? attributes.lastClr : undefined;
    if (value && HEX6.test(value.toUpperCase())) found.set(slot, value.toUpperCase());
  });
  parser.on('closetag', (tag) => {
    const name = tag.name.split(':').at(-1) ?? '';
    if (name === 'clrScheme') inScheme = false;
    if (name === slot) slot = null;
  });
  try { parser.write(xml).close(); } catch { return null; }
  const palette = THEME_SLOTS.map((slotName) => found.get(slotName));
  return palette.every((color): color is string => !!color) ? palette : null;
}

function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  const hue = max === r ? ((g - b) / delta + (g < b ? 6 : 0)) / 6 : max === g ? ((b - r) / delta + 2) / 6 : ((r - g) / delta + 4) / 6;
  return [hue, saturation, lightness];
}

function fromHsl(hue: number, saturation: number, lightness: number): string {
  const channel = (offset: number) => {
    if (saturation === 0) return lightness;
    const q = lightness < 0.5 ? lightness * (1 + saturation) : lightness + saturation - lightness * saturation;
    const p = 2 * lightness - q;
    let t = hue + offset;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [channel(1 / 3), channel(0), channel(-1 / 3)]
    .map((value) => Math.round(Math.min(1, Math.max(0, value)) * 255).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

/** Applique une teinte Excel (−1 … 1) à une couleur « RRGGBB ». */
export function applyTint(hex: string, tint: number): string {
  if (!tint) return hex;
  const [hue, saturation, lightness] = toHsl(hex);
  const tinted = tint < 0 ? lightness * (1 + tint) : lightness * (1 - tint) + tint;
  return fromHsl(hue, saturation, tinted);
}

export type ExcelColorReference = { argb?: string; theme?: number; indexed?: number; tint?: number };

/**
 * Couleur affichée (« RRGGBB ») d'une référence de couleur, ou `null` si elle
 * ne se résout pas sans deviner : thème absent, index hors palette, palette
 * indexée personnalisée par le classeur.
 */
export function resolveExcelColor(
  color: ExcelColorReference,
  context: { theme: readonly string[] | null; customIndexedPalette: boolean },
): string | null {
  const tint = typeof color.tint === 'number' && Number.isFinite(color.tint) && Math.abs(color.tint) <= 1 ? color.tint : 0;
  let base: string | undefined;
  if (typeof color.argb === 'string' && /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color.argb)) base = color.argb.slice(-6).toUpperCase();
  else if (Number.isInteger(color.theme)) base = context.theme?.[color.theme as number];
  else if (Number.isInteger(color.indexed) && !context.customIndexedPalette) base = DEFAULT_INDEXED_COLORS[color.indexed as number];
  return base ? applyTint(base, tint) : null;
}
