// Pagination, mise en page et légende pures de l'export visuel du calendrier.
// Aucune I/O, aucun DOM : le dessin canvas/pdf-lib côté navigateur s'appuie sur
// ces calculs (unités : points PDF, ou pixels à l'échelle 1 pour le PNG), qui
// restent testables hors navigateur. Le nombre de pages annoncé à l'aperçu est
// exactement celui du fichier produit.

import { addDays, eachDay, isoWeekday } from '@/lib/dates';
import {
  MAX_VISUAL_EXPORT_PAGES,
  VISUAL_EXPORT_PENDING_LABEL,
  cellLeaveTypeCode,
  isPendingCell,
  type VisualExportFormat,
  type VisualExportLayout,
  type VisualExportSnapshot,
} from './calendar-visual-export';

export { MAX_VISUAL_EXPORT_PAGES } from './calendar-visual-export';

/** Nombre maximal de jours (colonnes) d'une page « Détaillée » : deux semaines. */
export const MAX_DAYS_PER_PAGE = 14;
/** Au-delà, « Toute la période sur une page » devient illisible (≈ 5 pt par jour en A3). */
export const MAX_PERIOD_LAYOUT_DAYS = 186;
/** Garde-fou PNG : aucun axe ne doit dépasser cette taille, ni le total de pixels. */
export const PNG_MAX_AXIS = 8192;
export const PNG_MAX_PIXELS = 32_000_000;
/** Échelles de rendu PNG essayées, de la plus nette à la plus légère. */
export const PNG_SCALES = [2, 1.5, 1] as const;
/** Résolution des pages PDF (≈ 180 ppp). */
export const PDF_RENDER_SCALE = 2.5;

export const PAPER = {
  A4: { width: 841.89, height: 595.28 },
  A3: { width: 1190.55, height: 841.89 },
} as const;

export const FRAME = {
  margin: 22,
  titleHeight: 40,
  footerHeight: 16,
  legendGap: 8,
  legendLineHeight: 12,
  legendFontSize: 7.5,
  legendSwatch: 9,
  legendItemGap: 14,
} as const;

/** Largeur minimale d'une image PNG, pour que titre et légende restent lisibles. */
export const PNG_MIN_WIDTH = 680;

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size <= 0) throw new Error('La taille de page doit être un entier positif.');
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function chunkRanges(length: number, size: number): Array<{ start: number; end: number }> {
  if (!Number.isInteger(size) || size <= 0) throw new Error('La taille de page doit être un entier positif.');
  const out: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < length; start += size) out.push({ start, end: Math.min(start + size, length) });
  return out;
}

// ── Découpage des jours ─────────────────────────────────────────────────────

/** Semaines ISO entières : une coupure avant chaque lundi (la première peut être partielle). */
export function splitDaysByWeeks(days: readonly string[], weeksPerChunk: number): string[][] {
  if (!Number.isInteger(weeksPerChunk) || weeksPerChunk <= 0) throw new Error('Le nombre de semaines doit être un entier positif.');
  const weeks: string[][] = [];
  for (const day of days) {
    if (weeks.length === 0 || isoWeekday(day) === 1) weeks.push([]);
    weeks[weeks.length - 1].push(day);
  }
  return chunkArray(weeks, weeksPerChunk).map((group) => group.flat());
}

export function splitDaysByMonth(days: readonly string[]): string[][] {
  const months: string[][] = [];
  for (const day of days) {
    if (months.length === 0 || months[months.length - 1][0].slice(0, 7) !== day.slice(0, 7)) months.push([]);
    months[months.length - 1].push(day);
  }
  return months;
}

// ── Cases ───────────────────────────────────────────────────────────────────

export type CellKind =
  | 'present'
  | 'absent'
  | 'pending'
  | 'nonWorking'
  | 'holiday'
  | 'outside'
  | 'unknown';

export interface CellDisplay {
  kind: CellKind;
  /** Texte imprimé dans la case : aucune case n'est laissée sans repère. */
  code: string;
  pending: boolean;
  /** Code du type public, pour sa couleur ; null pour une absence au type non communiqué. */
  typeCode: string | null;
}

/**
 * Traduit une valeur de cellule du snapshot en code + état affichables.
 * 'type:CP' → CP ; 'pending:type:CP' → CP avec repère NV ; 'absent' (type non
 * communiqué) → ABS ; férié → F ; non travaillé → – ; inconnu → ?.
 * 'ABS' (et non 'A') évite la confusion avec « A = après-midi ».
 */
export function cellDisplay(value: string): CellDisplay {
  if (value === 'present') return { kind: 'present', code: '', pending: false, typeCode: null };
  if (value === 'non_travaille') return { kind: 'nonWorking', code: '–', pending: false, typeCode: null };
  if (value.startsWith('ferie:') || value === 'ferie') return { kind: 'holiday', code: 'F', pending: false, typeCode: null };
  if (value === 'hors_equipe') return { kind: 'outside', code: '', pending: false, typeCode: null };
  const typeCode = cellLeaveTypeCode(value);
  if (isPendingCell(value)) return { kind: 'pending', code: typeCode ?? 'ABS', pending: true, typeCode };
  if (typeCode) return { kind: 'absent', code: typeCode, pending: false, typeCode };
  if (value === 'absent') return { kind: 'absent', code: 'ABS', pending: false, typeCode: null };
  return { kind: 'unknown', code: '?', pending: false, typeCode: null };
}

/** Jours fériés de l'export : date → libellé(s), tous sites confondus. */
export function collectHolidays(snapshot: VisualExportSnapshot): Map<string, string> {
  const labels = new Map<string, Set<string>>();
  for (const group of snapshot.groups) {
    for (const member of group.members) {
      for (const day of member.days) {
        for (const value of [day.morning, day.afternoon]) {
          if (!value.startsWith('ferie:')) continue;
          const label = value.slice('ferie:'.length).trim() || 'Jour férié';
          const set = labels.get(day.date) ?? new Set<string>();
          set.add(label);
          labels.set(day.date, set);
        }
      }
    }
  }
  return new Map([...labels.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, set]) => [date, [...set].join(' / ')]));
}

// ── Légende ─────────────────────────────────────────────────────────────────

export type LegendSwatch =
  | { kind: 'halves' }
  | { kind: 'present' }
  | { kind: 'type'; code: string; color: string | null }
  | { kind: 'private' }
  | { kind: 'pending' }
  | { kind: 'holiday' }
  | { kind: 'weekend' }
  | { kind: 'nonWorking' }
  | { kind: 'outside' }
  | { kind: 'temporary' }
  | { kind: 'unknown' };

export interface LegendEntry {
  swatch: LegendSwatch;
  /** Texte imprimé : libellés publics uniquement, aucun identifiant technique. */
  text: string;
}

/**
 * Légende complète d'un export : repères toujours utiles (demi-journées,
 * présent, férié, week-end, non travaillé), puis seulement ce qui figure dans
 * le document (types publics, ABS, NV, hors équipe, contrat temporaire).
 */
export function buildVisualExportLegend(snapshot: VisualExportSnapshot): LegendEntry[] {
  let hasPrivate = false;
  let hasPending = false;
  let hasOutside = false;
  let hasUnknown = false;
  let hasTemporary = false;
  const usedCodes = new Set<string>();
  for (const group of snapshot.groups) {
    for (const member of group.members) {
      if (member.temporaryContract === true) hasTemporary = true;
      for (const day of member.days) {
        for (const value of [day.morning, day.afternoon]) {
          const display = cellDisplay(value);
          if (display.pending) hasPending = true;
          if (display.typeCode) usedCodes.add(display.typeCode);
          else if (display.code === 'ABS') hasPrivate = true;
          if (display.kind === 'outside') hasOutside = true;
          if (display.kind === 'unknown') hasUnknown = true;
        }
      }
    }
  }
  const entries: LegendEntry[] = [
    { swatch: { kind: 'halves' }, text: 'Demi-journées : matin à gauche, après-midi à droite' },
    { swatch: { kind: 'present' }, text: 'Présent' },
  ];
  for (const type of snapshot.leaveTypes) {
    if (!usedCodes.has(type.code)) continue;
    entries.push({ swatch: { kind: 'type', code: type.code, color: type.color }, text: `${type.code} : ${type.label}` });
  }
  if (hasPrivate) entries.push({ swatch: { kind: 'private' }, text: 'ABS : absence (type non communiqué)' });
  if (hasPending) entries.push({ swatch: { kind: 'pending' }, text: VISUAL_EXPORT_PENDING_LABEL });
  entries.push({ swatch: { kind: 'holiday' }, text: 'F : jour férié' });
  entries.push({ swatch: { kind: 'weekend' }, text: 'Week-end' });
  entries.push({ swatch: { kind: 'nonWorking' }, text: '– : non travaillé' });
  if (hasOutside) entries.push({ swatch: { kind: 'outside' }, text: 'Hors de l’équipe à ces dates' });
  if (hasTemporary) entries.push({ swatch: { kind: 'temporary' }, text: 'Contrat temporaire' });
  if (hasUnknown) entries.push({ swatch: { kind: 'unknown' }, text: '? : état non déterminé' });
  return entries;
}

/** Largeur estimée (prudente) d'un texte : le rendu réel est toujours plus étroit. */
export function estimateTextWidth(text: string, fontSize: number): number {
  return [...text].length * fontSize * 0.6;
}

export function truncateToWidth(text: string, maxWidth: number, fontSize: number): string {
  if (estimateTextWidth(text, fontSize) <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1 && estimateTextWidth(`${chars.join('')}…`, fontSize) > maxWidth) chars.pop();
  return `${chars.join('').trimEnd()}…`;
}

export interface LegendItemLayout {
  entry: LegendEntry;
  text: string;
  x: number;
}

export interface LegendLayout {
  lines: LegendItemLayout[][];
  /** Une ligne est réservée aux jours fériés nommés quand l'export en contient. */
  holidayLine: boolean;
  height: number;
}

export function layoutLegend(entries: readonly LegendEntry[], width: number, holidayLine: boolean): LegendLayout {
  const { legendFontSize: font, legendSwatch: swatch, legendItemGap: gap } = FRAME;
  const lines: LegendItemLayout[][] = [];
  let line: LegendItemLayout[] = [];
  let x = 0;
  for (const entry of entries) {
    const text = truncateToWidth(entry.text, Math.max(40, width - swatch - 4), font);
    const itemWidth = swatch + 4 + estimateTextWidth(text, font);
    if (line.length > 0 && x + itemWidth > width) {
      lines.push(line);
      line = [];
      x = 0;
    }
    line.push({ entry, text, x });
    x += itemWidth + gap;
  }
  if (line.length > 0) lines.push(line);
  const lineCount = lines.length + (holidayLine ? 1 : 0);
  return { lines, holidayLine, height: FRAME.legendGap + lineCount * FRAME.legendLineHeight };
}

/** Ligne des fériés d'une page : « Jours fériés : 01/11 Toussaint · 11/11 Armistice ». */
export function holidayLegendText(holidays: ReadonlyMap<string, string>, days: readonly string[], width: number): string | null {
  const items = days.filter((day) => holidays.has(day)).map((day) => `${day.slice(8, 10)}/${day.slice(5, 7)} ${holidays.get(day)}`);
  if (items.length === 0) return null;
  return truncateToWidth(`Jours fériés : ${items.join(' · ')}`, width, FRAME.legendFontSize);
}

// ── Géométrie ───────────────────────────────────────────────────────────────

export type DayLabelMode = 'full' | 'short' | 'compact';

export interface ExportGeometry {
  format: VisualExportFormat;
  layout: VisualExportLayout | null;
  paper: keyof typeof PAPER | null;
  width: number;
  /** Hauteur de page PDF (fixe) ; pour le PNG, hauteur de l'image unique. */
  height: number;
  margin: number;
  nameCol: number;
  dayCol: number;
  rowHeight: number;
  groupHeaderHeight: number;
  dayHeaderHeight: number;
  dayLabel: DayLabelMode;
  titleHeight: number;
  footerHeight: number;
}

function dayLabelMode(dayCol: number): DayLabelMode {
  if (dayCol >= 34) return 'full';
  if (dayCol >= 16) return 'short';
  return 'compact';
}

function dayHeaderHeightFor(mode: DayLabelMode): number {
  return mode === 'full' ? 36 : mode === 'short' ? 32 : 24;
}

const LAYOUT_SPECS: Record<VisualExportLayout, { paper: keyof typeof PAPER; nameCol: number; rowHeight: number; groupHeaderHeight: number }> = {
  detailed: { paper: 'A4', nameCol: 150, rowHeight: 20, groupHeaderHeight: 16 },
  month: { paper: 'A4', nameCol: 124, rowHeight: 17, groupHeaderHeight: 14 },
  period: { paper: 'A3', nameCol: 140, rowHeight: 15, groupHeaderHeight: 14 },
};

const PNG_SPEC = { nameCol: 170, dayCol: 34, rowHeight: 22, groupHeaderHeight: 18 } as const;

function pdfGeometry(layout: VisualExportLayout, dayCount: number): ExportGeometry {
  const spec = LAYOUT_SPECS[layout];
  const paper = PAPER[spec.paper];
  const gridWidth = paper.width - FRAME.margin * 2 - spec.nameCol;
  const columns = layout === 'detailed' ? MAX_DAYS_PER_PAGE : layout === 'month' ? 31 : Math.max(1, dayCount);
  const dayCol = Math.min(60, gridWidth / columns);
  const dayLabel = dayLabelMode(dayCol);
  return {
    format: 'pdf',
    layout,
    paper: spec.paper,
    width: paper.width,
    height: paper.height,
    margin: FRAME.margin,
    nameCol: spec.nameCol,
    dayCol,
    rowHeight: spec.rowHeight,
    groupHeaderHeight: spec.groupHeaderHeight,
    dayHeaderHeight: dayHeaderHeightFor(dayLabel),
    dayLabel,
    titleHeight: FRAME.titleHeight,
    footerHeight: FRAME.footerHeight,
  };
}

function pngGeometry(dayCount: number): ExportGeometry {
  const dayLabel = dayLabelMode(PNG_SPEC.dayCol);
  return {
    format: 'png',
    layout: null,
    paper: null,
    width: Math.max(PNG_MIN_WIDTH, FRAME.margin * 2 + PNG_SPEC.nameCol + dayCount * PNG_SPEC.dayCol),
    height: 0,
    margin: FRAME.margin,
    nameCol: PNG_SPEC.nameCol,
    dayCol: PNG_SPEC.dayCol,
    rowHeight: PNG_SPEC.rowHeight,
    groupHeaderHeight: PNG_SPEC.groupHeaderHeight,
    dayHeaderHeight: dayHeaderHeightFor(dayLabel),
    dayLabel,
    titleHeight: FRAME.titleHeight,
    footerHeight: FRAME.footerHeight,
  };
}

// ── Lignes et pages ─────────────────────────────────────────────────────────

export interface ExportRow {
  memberId: string;
  name: string;
  groupId: string;
  groupName: string;
  temporaryContract: boolean;
}

export function flattenSnapshotRows(snapshot: VisualExportSnapshot): ExportRow[] {
  return snapshot.groups.flatMap((group) =>
    group.members.map((member) => ({
      memberId: member.id,
      name: member.name,
      groupId: group.id,
      groupName: group.name,
      temporaryContract: member.temporaryContract === true,
    })),
  );
}

export type PageItem =
  | { kind: 'group'; groupId: string; name: string; continued: boolean }
  | { kind: 'member'; row: number };

function packRows(rows: readonly ExportRow[], capacity: number, rowHeight: number, groupHeight: number): PageItem[][] {
  const pages: PageItem[][] = [];
  let current: PageItem[] = [];
  let used = 0;
  rows.forEach((row, index) => {
    const newGroup = index === 0 || rows[index - 1].groupId !== row.groupId;
    let cost = rowHeight + (newGroup || current.length === 0 ? groupHeight : 0);
    if (current.length > 0 && used + cost > capacity) {
      pages.push(current);
      current = [];
      used = 0;
      cost = rowHeight + groupHeight;
    }
    if (current.length === 0 || newGroup) current.push({ kind: 'group', groupId: row.groupId, name: row.groupName, continued: !newGroup });
    current.push({ kind: 'member', row: index });
    used += cost;
  });
  if (current.length > 0) pages.push(current);
  return pages;
}

/**
 * Répartit les lignes sur le minimum de pages, puis équilibre : la plus petite
 * capacité qui garde ce nombre de pages évite une dernière page presque vide.
 * L'en-tête d'équipe est répété (« suite ») en haut de chaque page.
 */
export function paginateRows(rows: readonly ExportRow[], capacity: number, rowHeight: number, groupHeight: number): PageItem[][] {
  if (rows.length === 0) return [];
  const minimum = rowHeight + groupHeight;
  const maxCapacity = Math.max(minimum, Math.floor(capacity));
  const greedy = packRows(rows, maxCapacity, rowHeight, groupHeight);
  if (greedy.length <= 1) return greedy;
  let lo = minimum;
  let hi = maxCapacity;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (packRows(rows, mid, rowHeight, groupHeight).length <= greedy.length) hi = mid;
    else lo = mid + 1;
  }
  return packRows(rows, lo, rowHeight, groupHeight);
}

export function itemsHeight(items: readonly PageItem[], geometry: Pick<ExportGeometry, 'rowHeight' | 'groupHeaderHeight'>): number {
  return items.reduce((sum, item) => sum + (item.kind === 'group' ? geometry.groupHeaderHeight : geometry.rowHeight), 0);
}

export interface ExportPage {
  index: number;
  total: number;
  days: string[];
  items: PageItem[];
  memberCount: number;
  /** Hauteur de la page (PDF : celle du papier ; PNG : celle de l'image). */
  height: number;
}

export type ExportIssueCode = 'empty' | 'too_many_pages' | 'period_too_long' | 'png_too_large' | 'too_dense';

export interface ExportIssue {
  code: ExportIssueCode;
  message: string;
}

export interface ExportPlan {
  format: VisualExportFormat;
  layout: VisualExportLayout | null;
  geometry: ExportGeometry;
  days: string[];
  rows: ExportRow[];
  pages: ExportPage[];
  pageCount: number;
  legend: LegendLayout;
  holidays: Map<string, string>;
  /** Hauteur disponible pour les lignes d'une page PDF. */
  rowCapacity: number;
  /** PNG : taille à l'échelle 1 et échelle retenue (null si aucune ne tient). */
  png: { width: number; height: number; scale: number | null } | null;
  issue: ExportIssue | null;
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString('fr-FR').replace(/\s/g, '\u00a0');
}

/** Échelle PNG la plus nette qui respecte les limites, ou null. */
export function pngScaleFor(width: number, height: number): number | null {
  for (const scale of PNG_SCALES) {
    const w = Math.ceil(width * scale);
    const h = Math.ceil(height * scale);
    if (w <= PNG_MAX_AXIS && h <= PNG_MAX_AXIS && w * h <= PNG_MAX_PIXELS) return scale;
  }
  return null;
}

export interface PlanOptions {
  format: VisualExportFormat;
  layout?: VisualExportLayout;
}

/**
 * Découpe l'export en pages. PDF : colonnes par semaines entières (Détaillée),
 * par mois, ou toute la période ; lignes réparties selon la hauteur utile.
 * PNG : une seule image, tous les jours et toutes les personnes. L'union des
 * pages couvre tous les jours et toutes les personnes, sans doublon.
 */
export function planVisualExport(snapshot: VisualExportSnapshot, options: PlanOptions = { format: 'pdf' }): ExportPlan {
  const format = options.format;
  const layout: VisualExportLayout | null = format === 'pdf' ? options.layout ?? 'detailed' : null;
  const days = eachDay(snapshot.meta.dateRange.start, snapshot.meta.dateRange.end);
  const rows = flattenSnapshotRows(snapshot);
  const holidays = collectHolidays(snapshot);
  const entries = buildVisualExportLegend(snapshot);

  if (format === 'png') {
    const geometry = pngGeometry(days.length);
    const legend = layoutLegend(entries, geometry.width - geometry.margin * 2, holidays.size > 0);
    const items = packRows(rows, Number.POSITIVE_INFINITY, geometry.rowHeight, geometry.groupHeaderHeight)[0] ?? [];
    const height = geometry.margin * 2 + geometry.titleHeight + geometry.dayHeaderHeight + itemsHeight(items, geometry) + legend.height + geometry.footerHeight;
    geometry.height = height;
    const scale = pngScaleFor(geometry.width, height);
    const pages: ExportPage[] = rows.length === 0 ? [] : [{ index: 0, total: 1, days, items, memberCount: rows.length, height }];
    let issue: ExportIssue | null = null;
    if (rows.length === 0) issue = { code: 'empty', message: 'Aucune personne à exporter pour cette période et ces filtres.' };
    else if (scale === null) {
      const w = Math.ceil(geometry.width);
      const h = Math.ceil(height);
      const overAxis = w > PNG_MAX_AXIS || h > PNG_MAX_AXIS;
      issue = {
        code: 'png_too_large',
        message: overAxis
          ? `L’image ferait ${formatInteger(w)} × ${formatInteger(h)} pixels, au-delà de la limite de ${formatInteger(PNG_MAX_AXIS)} pixels par côté. Choisissez le PDF ou une période plus courte.`
          : `L’image ferait ${formatInteger(w)} × ${formatInteger(h)} pixels, soit ${formatInteger((w * h) / 1_000_000)} mégapixels, au-delà du plafond de ${formatInteger(PNG_MAX_PIXELS / 1_000_000)} mégapixels. Choisissez le PDF ou une période plus courte.`,
      };
    }
    return { format, layout, geometry, days, rows, pages, pageCount: pages.length, legend, holidays, rowCapacity: Number.POSITIVE_INFINITY, png: { width: geometry.width, height, scale }, issue };
  }

  const effectiveLayout = layout ?? 'detailed';
  const geometry = pdfGeometry(effectiveLayout, days.length);
  const legend = layoutLegend(entries, geometry.width - geometry.margin * 2, holidays.size > 0);
  const rowCapacity = geometry.height - geometry.margin * 2 - geometry.titleHeight - geometry.dayHeaderHeight - legend.height - geometry.footerHeight;
  const base = { format, layout: effectiveLayout, geometry, days, rows, legend, holidays, rowCapacity, png: null };

  if (rows.length === 0) {
    return { ...base, pages: [], pageCount: 0, issue: { code: 'empty', message: 'Aucune personne à exporter pour cette période et ces filtres.' } };
  }
  if (effectiveLayout === 'period' && days.length > MAX_PERIOD_LAYOUT_DAYS) {
    return {
      ...base,
      pages: [],
      pageCount: 0,
      issue: { code: 'period_too_long', message: `« Toute la période sur une page » est limitée à ${MAX_PERIOD_LAYOUT_DAYS} jours (six mois). Choisissez « Un mois par page » ou une période plus courte.` },
    };
  }
  if (rowCapacity < geometry.rowHeight + geometry.groupHeaderHeight) {
    return { ...base, pages: [], pageCount: 0, issue: { code: 'too_dense', message: 'La légende ne laisse plus de place aux lignes : choisissez une mise en page plus grande.' } };
  }

  const dayChunks = effectiveLayout === 'detailed'
    ? splitDaysByWeeks(days, MAX_DAYS_PER_PAGE / 7)
    : effectiveLayout === 'month'
      ? splitDaysByMonth(days)
      : [days];
  const rowPages = paginateRows(rows, rowCapacity, geometry.rowHeight, geometry.groupHeaderHeight);
  if (rowPages.length === 1) {
    // Tout le monde tient sur une page : lignes agrandies (au plus × 1,6) pour
    // occuper la feuille plutôt que d'en laisser la moitié vide.
    const groupCount = rowPages[0].filter((item) => item.kind === 'group').length;
    const available = rowCapacity - groupCount * geometry.groupHeaderHeight;
    const stretched = Math.floor(Math.min(geometry.rowHeight * 1.6, available / rows.length));
    if (stretched > geometry.rowHeight) geometry.rowHeight = stretched;
  }
  const pageCount = dayChunks.length * rowPages.length;
  if (pageCount > MAX_VISUAL_EXPORT_PAGES) {
    const hint = effectiveLayout === 'detailed'
      ? 'Choisissez « Un mois par page », une équipe ou une période plus courte.'
      : 'Choisissez une équipe, filtrez les personnes ou réduisez la période.';
    return {
      ...base,
      pages: [],
      pageCount,
      issue: { code: 'too_many_pages', message: `Ce document ferait ${formatInteger(pageCount)} pages, au-delà de la limite de ${MAX_VISUAL_EXPORT_PAGES}. ${hint}` },
    };
  }

  const pages: ExportPage[] = [];
  for (const chunk of dayChunks) {
    for (const items of rowPages) {
      pages.push({
        index: pages.length,
        total: pageCount,
        days: chunk,
        items,
        memberCount: items.filter((item) => item.kind === 'member').length,
        height: geometry.height,
      });
    }
  }
  return { ...base, pages, pageCount, issue: null };
}

// ── Préréglages de période ──────────────────────────────────────────────────

export interface ExportPreset {
  id: 'displayed' | 'month' | 'quarter' | 'half';
  label: string;
  start: string;
  end: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function lastDayOfMonth(year: number, month: number): string {
  const nextMonthFirst = month === 12 ? `${year + 1}-01-01` : `${year}-${pad2(month + 1)}-01`;
  return addDays(nextMonthFirst, -1);
}

/** Presets de période basés sur la date de début de la fenêtre affichée. */
export function exportPresets(start: string, end: string): ExportPreset[] {
  const year = Number(start.slice(0, 4));
  const month = Number(start.slice(5, 7));
  const monthStart = `${start.slice(0, 7)}-01`;
  const monthEnd = lastDayOfMonth(year, month);
  const quarterStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
  const quarterStart = `${year}-${pad2(quarterStartMonth)}-01`;
  const quarterEnd = lastDayOfMonth(year, quarterStartMonth + 2);
  const halfStartMonth = month <= 6 ? 1 : 7;
  const halfStart = `${year}-${pad2(halfStartMonth)}-01`;
  const halfEnd = lastDayOfMonth(year, halfStartMonth + 5);
  return [
    { id: 'displayed', label: 'Période affichée', start, end },
    { id: 'month', label: 'Mois entier', start: monthStart, end: monthEnd },
    { id: 'quarter', label: 'Trimestre', start: quarterStart, end: quarterEnd },
    { id: 'half', label: 'Semestre', start: halfStart, end: halfEnd },
  ];
}
