// Fenêtre d'affichage ANNÉE et layout des semaines — moteur pur, sans I/O.
//
// La vue année est la lunette d'anticipation du manager : douze mois de
// présence en une seule page, avec les vacances scolaires et les fériés en
// superposition. Le layout découpe chaque mois en colonnes de semaines ISO
// (lunes premières) pour un rendu heatmap régulier, à l'image des
// histogrammes GitHub : une colonne = une semaine, une case = un jour.

import { eachDay, isValidISODate } from '@/lib/dates';

export interface CalendarYearWindow {
  year: string;
  yearStart: string;
  yearEnd: string;
  yearDays: string[];
}

export function isCalendarYear(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}$/.test(value)) return false;
  const year = Number(value);
  return year >= 2000 && year <= 2100;
}

/** Calendrier jj/mm/aaaa affiché en en-têtes compacts. */
export function compactFrenchDate(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

/**
 * Fenêtre civile d'une année complète.
 * Toute source d'événements (absences, fériés, vacances scolaires) doit
 * passer par cette borne : recoder ces limites en local désynchroniserait
 * la vue année des autres vues du calendrier.
 */
export function calendarYearWindow(input: {
  year: string;
  today?: string;
}): CalendarYearWindow {
  if (!isCalendarYear(input.year)) throw new Error('Année de calendrier invalide.');
  const yearStart = `${input.year}-01-01`;
  const yearEnd = `${input.year}-12-31`;
  const yearDays = eachDay(yearStart, yearEnd);
  return { year: input.year, yearStart, yearEnd, yearDays };
}

export interface YearMonthLayout {
  /** Mois civil "YYYY-MM". */
  month: string;
  /** Premier jour du mois. */
  start: string;
  /** Dernier jour du mois. */
  end: string;
  /** Jour de semaine ISO du 1er (1 = lundi … 7 = dimanche). */
  firstWeekday: number;
  /**
   * Rangées de la mois : chaque rangée couvre lundi → dimanche (7 cases),
   * complétées de "" hors du mois. Une rangée = une semaine civile.
   */
  weeks: string[][];
}

const MONTH_NAMES = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
] as const;

export function monthName(month: string): string {
  const index = Number(month.slice(5)) - 1;
  return MONTH_NAMES[index] ?? month;
}

function isoWeekdayOf(iso: string): number {
  if (!isValidISODate(iso)) throw new Error(`Date civile invalide : ${iso}`);
  const [y, m, d] = iso.split('-').map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = dimanche
  return js === 0 ? 7 : js;
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Layout de la heatmap d'un mois : colonnes = semaines ISO, cases = jours.
 * Le mois commence dans sa première colonne (avant les cellules vides) et
 * chaque colonne va du lundi au dimanche, quitte à sortir du mois — c'est
 * ce qui donne des colonnes régulières et comparables.
 */
export function yearMonthLayout(input: {
  month: string;
}): YearMonthLayout {
  if (!/^\d{4}-\d{2}$/.test(input.month)) throw new Error('Mois civil invalide.');
  const start = `${input.month}-01`;
  const nextMonth = input.month.slice(5) === '12'
    ? `${Number(input.month.slice(0, 4)) + 1}-01`
    : `${input.month.slice(0, 4)}-${String(Number(input.month.slice(5)) + 1).padStart(2, '0')}`;
  const end = addDays(`${nextMonth}-01`, -1);
  const firstWeekday = isoWeekdayOf(start);

  // Chaque vendredi soir termine la colonne semaine. On commence par le
  // lundi qui précède le 1er, puis on avance par pas de 7 jours jusqu'à
  // couvrir le mois (6 colonnes au maximum : un mois tient toujours dans
  // 31 jours = 5 semaines + 2, soit 6 colonnes).
  const firstColumnStart = addDays(start, 1 - firstWeekday);
  const weeks: string[][] = [];
  for (
    let columnStart = firstColumnStart;
    columnStart <= end;
    columnStart = addDays(columnStart, 7)
  ) {
    const week = Array.from({ length: 7 }, (_, index) => {
      const date = addDays(columnStart, index);
      return date >= start && date <= end ? date : '';
    });
    weeks.push(week);
  }

  return { month: input.month, start, end, firstWeekday, weeks };
}

export interface CalendarYearLayout {
  year: string;
  months: YearMonthLayout[];
}

/**
 * Layout de la carte de chaleur pour une fenêtre quelconque : un bloc par
 * mois touché, et seulement les jours de la fenêtre (une semaine donne un ou
 * deux blocs partiels, un trimestre trois mois complets).
 */
export function periodHeatmapLayout(start: string, end: string): YearMonthLayout[] {
  if (!isValidISODate(start) || !isValidISODate(end) || end < start) {
    throw new Error('Fenêtre de carte de chaleur invalide.');
  }
  const months: YearMonthLayout[] = [];
  for (let month = start.slice(0, 7); month <= end.slice(0, 7);) {
    const layout = yearMonthLayout({ month });
    const weeks = layout.weeks
      .map((week) => week.map((date) => (date && date >= start && date <= end ? date : '')))
      .filter((week) => week.some(Boolean));
    months.push({ ...layout, weeks });
    month = addDays(`${layout.end}`, 1).slice(0, 7);
  }
  return months;
}

/** Layout complet de l'année : les douze mois, chacun avec ses semaines. */
export function calendarYearLayout(year: string): CalendarYearLayout {
  if (!isCalendarYear(year)) throw new Error('Année de calendrier invalide.');
  const months = Array.from({ length: 12 }, (_, index) =>
    yearMonthLayout({ month: `${year}-${String(index + 1).padStart(2, '0')}` }));
  return { year, months };
}