// Choix d'affichage du calendrier : une FORME (planning, frise compacte,
// grille calendrier, liste, carte de chaleur) et une PÉRIODE (semaine, mois,
// trimestre, semestre, année), choisies indépendamment. Moteur pur, sans I/O.
//
// Toutes les combinaisons existent. Les anciennes vues uniques (`vue=planning`,
// `vue=equipe`, `vue=annee`…) restent acceptées dans les liens et préférences :
// elles sont traduites en couple forme × période.

import { addDays, diffDays, eachDay, isoWeekday, isValidISODate } from '@/lib/dates';
import { calendarMultiMonthWindow, isCalendarMonth, isCalendarView, shiftCalendarMonth, type CalendarView } from './calendar-window';

export const CALENDAR_DISPLAYS = ['planning', 'compact', 'calendrier', 'liste', 'chaleur'] as const;
export type CalendarDisplay = (typeof CALENDAR_DISPLAYS)[number];

export const CALENDAR_PERIODS = ['semaine', 'mois', 'trimestre', 'semestre', 'annee'] as const;
export type CalendarPeriod = (typeof CALENDAR_PERIODS)[number];

export interface CalendarChoice {
  display: CalendarDisplay;
  period: CalendarPeriod;
}

export const DEFAULT_CALENDAR_CHOICE: CalendarChoice = { display: 'planning', period: 'mois' };

export const CALENDAR_DISPLAY_LABELS: Record<CalendarDisplay, string> = {
  planning: 'Planning',
  compact: 'Frise compacte',
  calendrier: 'Calendrier',
  liste: 'Liste',
  chaleur: 'Carte de chaleur',
};

export const CALENDAR_DISPLAY_HINTS: Record<CalendarDisplay, string> = {
  planning: 'Une ligne par personne, matin et après-midi séparés.',
  compact: 'Une barre par personne et par jour, pour voir beaucoup de monde d’un coup d’œil.',
  calendrier: 'Des cases par jour avec les absents, comme un calendrier mural.',
  liste: 'Les journées concernées, l’une sous l’autre.',
  chaleur: 'L’intensité des absences jour par jour et les périodes tendues.',
};

export const CALENDAR_PERIOD_LABELS: Record<CalendarPeriod, string> = {
  semaine: 'Semaine',
  mois: 'Mois',
  trimestre: 'Trimestre',
  semestre: 'Semestre',
  annee: 'Année',
};

/** Ancienne vue unique → couple forme × période. */
export const LEGACY_CALENDAR_VIEWS: Record<CalendarView, CalendarChoice> = {
  planning: { display: 'planning', period: 'mois' },
  equipe: { display: 'compact', period: 'semaine' },
  semaine: { display: 'planning', period: 'semaine' },
  mois: { display: 'calendrier', period: 'mois' },
  agenda: { display: 'liste', period: 'mois' },
  trimestre: { display: 'planning', period: 'trimestre' },
  semestre: { display: 'planning', period: 'semestre' },
  annee: { display: 'chaleur', period: 'annee' },
};

export function isCalendarDisplay(value: string | null | undefined): value is CalendarDisplay {
  return !!value && (CALENDAR_DISPLAYS as readonly string[]).includes(value);
}

export function isCalendarPeriod(value: string | null | undefined): value is CalendarPeriod {
  return !!value && (CALENDAR_PERIODS as readonly string[]).includes(value);
}

/** Forme enregistrée dans le profil et les préférences : « planning-trimestre ». */
export function encodeCalendarChoice(choice: CalendarChoice): string {
  return `${choice.display}-${choice.period}`;
}

/** Lit une préférence enregistrée, nouvelle (« liste-semestre ») ou ancienne (« equipe »). */
export function parseCalendarChoice(value: string | null | undefined): CalendarChoice | null {
  if (!value) return null;
  if (isCalendarView(value)) return LEGACY_CALENDAR_VIEWS[value];
  const [display, period, extra] = value.split('-');
  if (extra !== undefined || !isCalendarDisplay(display) || !isCalendarPeriod(period)) return null;
  return { display, period };
}

export function isCalendarChoiceValue(value: string | null | undefined): boolean {
  return parseCalendarChoice(value) !== null;
}

/**
 * Résolution du choix affiché : l'URL prime (forme et période peuvent y être
 * données séparément), puis l'ancienne `vue=` de l'URL, puis le profil, puis
 * la préférence enregistrée, puis le défaut. Une seule moitié dans l'URL
 * complète l'autre depuis la préférence la plus proche.
 */
export function resolveCalendarChoice(input: {
  requestedDisplay?: string | null;
  requestedPeriod?: string | null;
  requestedView?: string | null;
  accountPreference?: string | null;
  savedPreference?: string | null;
}): CalendarChoice {
  const fallback = (isCalendarView(input.requestedView) ? LEGACY_CALENDAR_VIEWS[input.requestedView] : null)
    ?? parseCalendarChoice(input.accountPreference)
    ?? parseCalendarChoice(input.savedPreference)
    ?? DEFAULT_CALENDAR_CHOICE;
  return {
    display: isCalendarDisplay(input.requestedDisplay) ? input.requestedDisplay : fallback.display,
    period: isCalendarPeriod(input.requestedPeriod) ? input.requestedPeriod : fallback.period,
  };
}

export interface CalendarPeriodWindow {
  period: CalendarPeriod;
  /** Mois de référence de la vue (« YYYY-MM »). */
  month: string;
  start: string;
  end: string;
  days: string[];
  /** Mois civils touchés par la fenêtre, dans l'ordre. */
  months: string[];
  /** Jour sélectionné valide dans la fenêtre, sinon null. */
  selectedDay: string | null;
  /** Ancre d'une semaine (jour du mois de référence), sinon null. */
  anchorDay: string | null;
  /** Paramètres d'URL de la période précédente, suivante et du jour même. */
  previous: { month: string; anchor: string | null };
  next: { month: string; anchor: string | null };
  current: { month: string; anchor: string | null };
}

function monthEnd(month: string): string {
  return addDays(`${shiftCalendarMonth(month, 1)}-01`, -1);
}

function monthsBetween(start: string, end: string): string[] {
  const months: string[] = [];
  let cursor = start.slice(0, 7);
  while (cursor <= end.slice(0, 7)) {
    months.push(cursor);
    cursor = shiftCalendarMonth(cursor, 1);
  }
  return months;
}

/**
 * Fenêtre civile réellement couverte par une période.
 *
 * - semaine : sept jours consécutifs du lundi au dimanche autour de l'ancre,
 *   y compris à cheval sur deux mois ou deux années ;
 * - mois : le mois civil ;
 * - trimestre et semestre : les trimestres et semestres civils qui contiennent
 *   le mois demandé ;
 * - année : l'année civile du mois demandé.
 */
export function calendarPeriodWindow(input: {
  period: CalendarPeriod;
  month: string;
  today: string;
  requestedDay?: string | null;
  requestedAnchor?: string | null;
}): CalendarPeriodWindow {
  if (!isCalendarMonth(input.month)) throw new Error('Mois de calendrier invalide.');
  if (!isValidISODate(input.today)) throw new Error('Date du jour invalide.');
  const month = input.month;
  const todayMonth = input.today.slice(0, 7);

  let start: string;
  let end: string;
  let anchorDay: string | null = null;
  let previous: CalendarPeriodWindow['previous'];
  let next: CalendarPeriodWindow['next'];
  let current: CalendarPeriodWindow['current'];

  if (input.period === 'semaine') {
    const requestedAnchor = input.requestedAnchor && isValidISODate(input.requestedAnchor) && input.requestedAnchor.startsWith(`${month}-`)
      ? input.requestedAnchor
      : null;
    const requestedDay = input.requestedDay && isValidISODate(input.requestedDay) && input.requestedDay.startsWith(`${month}-`)
      ? input.requestedDay
      : null;
    anchorDay = requestedAnchor;
    const anchor = requestedAnchor ?? requestedDay ?? (input.today.startsWith(month) ? input.today : `${month}-01`);
    start = addDays(anchor, 1 - isoWeekday(anchor));
    end = addDays(start, 6);
    // Le jeudi garde l'ancre dans le mois majoritaire de la semaine voisine.
    const previousAnchor = addDays(start, -4);
    const nextAnchor = addDays(start, 10);
    previous = { month: previousAnchor.slice(0, 7), anchor: previousAnchor };
    next = { month: nextAnchor.slice(0, 7), anchor: nextAnchor };
    current = { month: todayMonth, anchor: input.today };
  } else if (input.period === 'mois') {
    start = `${month}-01`;
    end = monthEnd(month);
    previous = { month: shiftCalendarMonth(month, -1), anchor: null };
    next = { month: shiftCalendarMonth(month, 1), anchor: null };
    current = { month: todayMonth, anchor: null };
  } else if (input.period === 'trimestre' || input.period === 'semestre') {
    const window = calendarMultiMonthWindow(month, input.period === 'trimestre' ? 3 : 6);
    start = window.start;
    end = window.end;
    previous = { month: window.previousMonth, anchor: null };
    next = { month: window.nextMonth, anchor: null };
    current = { month: todayMonth, anchor: null };
  } else {
    const year = Number(month.slice(0, 4));
    start = `${month.slice(0, 4)}-01-01`;
    end = `${month.slice(0, 4)}-12-31`;
    previous = { month: `${String(year - 1).padStart(4, '0')}-01`, anchor: null };
    next = { month: `${String(year + 1).padStart(4, '0')}-01`, anchor: null };
    current = { month: `${input.today.slice(0, 4)}-01`, anchor: null };
  }

  const selectedDay = input.requestedDay
    && isValidISODate(input.requestedDay)
    && input.requestedDay >= start
    && input.requestedDay <= end
    ? input.requestedDay
    : null;

  return {
    period: input.period,
    month,
    start,
    end,
    days: eachDay(start, end),
    months: monthsBetween(start, end),
    selectedDay,
    anchorDay,
    previous,
    next,
    current,
  };
}

const PERIOD_NAV_LABELS: Record<CalendarPeriod, { previous: string; next: string }> = {
  semaine: { previous: 'Semaine précédente', next: 'Semaine suivante' },
  mois: { previous: 'Mois précédent', next: 'Mois suivant' },
  trimestre: { previous: 'Trimestre précédent', next: 'Trimestre suivant' },
  semestre: { previous: 'Semestre précédent', next: 'Semestre suivant' },
  annee: { previous: 'Année précédente', next: 'Année suivante' },
};

export function calendarPeriodNavLabels(period: CalendarPeriod) {
  return PERIOD_NAV_LABELS[period];
}

const MONTH_NAMES = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

function frenchDay(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]}`;
}

/** Libellé lisible de la fenêtre, ex. « 29 décembre 2025 – 4 janvier 2026 », « 1er trimestre 2026 ». */
export function calendarPeriodLabel(window: Pick<CalendarPeriodWindow, 'period' | 'start' | 'end' | 'month'>): string {
  const year = window.start.slice(0, 4);
  switch (window.period) {
    case 'semaine': {
      const sameYear = window.start.slice(0, 4) === window.end.slice(0, 4);
      return `${frenchDay(window.start)}${sameYear ? '' : ` ${window.start.slice(0, 4)}`} – ${frenchDay(window.end)} ${window.end.slice(0, 4)}`;
    }
    case 'mois':
      return `${MONTH_NAMES[Number(window.month.slice(5, 7)) - 1]} ${window.month.slice(0, 4)}`;
    case 'trimestre': {
      const quarter = Math.floor((Number(window.start.slice(5, 7)) - 1) / 3) + 1;
      return `${quarter === 1 ? '1er' : `${quarter}e`} trimestre ${year} (${MONTH_NAMES[Number(window.start.slice(5, 7)) - 1]} – ${MONTH_NAMES[Number(window.end.slice(5, 7)) - 1]})`;
    }
    case 'semestre': {
      const half = Number(window.start.slice(5, 7)) <= 6 ? 1 : 2;
      return `${half === 1 ? '1er' : '2e'} semestre ${year} (${MONTH_NAMES[Number(window.start.slice(5, 7)) - 1]} – ${MONTH_NAMES[Number(window.end.slice(5, 7)) - 1]})`;
    }
    case 'annee':
      return `Année ${year}`;
  }
}

/** Paramètres d'URL canoniques d'un choix, sans l'ancienne `vue=`. */
export function calendarChoiceParams(choice: CalendarChoice): Record<'affichage' | 'periode', string> {
  return { affichage: choice.display, periode: choice.period };
}

// ── Bornes, liens et colonnes ────────────────────────────────────────────

/**
 * Mois navigables depuis l'URL. Au-delà, les fenêtres trimestre, semestre ou
 * année débordent du calendrier civil représentable (0000, 9999) : la page
 * revient alors sur le mois courant au lieu d'échouer.
 */
export const CALENDAR_MONTH_BOUNDS = { min: '1900-01', max: '2199-12' } as const;

export function isNavigableCalendarMonth(value: string | null | undefined): value is string {
  return isCalendarMonth(value)
    && value >= CALENDAR_MONTH_BOUNDS.min
    && value <= CALENDAR_MONTH_BOUNDS.max;
}

/** État d'URL du calendrier, sérialisé dans un ordre stable. */
export interface CalendarHrefState {
  month: string;
  anchor?: string | null;
  day?: string | null;
  team?: string | null;
  search?: string | null;
  pendingOnly?: boolean;
  selection?: boolean;
  choice: CalendarChoice;
}

export function calendarHref(state: CalendarHrefState): string {
  const params = new URLSearchParams({ mois: state.month });
  if (state.anchor) params.set('ancre', state.anchor);
  if (state.day) params.set('jour', state.day);
  if (state.team) params.set('equipe', state.team);
  if (state.search) params.set('recherche', state.search);
  if (state.pendingOnly) params.set('filtre_nv', '1');
  params.set('affichage', state.choice.display);
  params.set('periode', state.choice.period);
  if (state.selection) params.set('selection', '1');
  return `/calendrier?${params.toString()}`;
}

/** Liens de navigation d'une fenêtre : précédent, suivant, aujourd'hui, jour, semaine. */
export function calendarNavigationHrefs(
  window: CalendarPeriodWindow,
  base: Omit<CalendarHrefState, 'month' | 'anchor' | 'day'>,
) {
  const weekly = window.period === 'semaine';
  // Le jeudi d'une semaine fixe toujours la même fenêtre, même sans `ancre=`.
  const stableAnchor = weekly ? addDays(window.start, 3) : null;
  const withState = (state: Pick<CalendarHrefState, 'month' | 'anchor' | 'day'>, choice = base.choice) =>
    calendarHref({ ...base, ...state, choice });
  return {
    previous: withState({ month: window.previous.month, anchor: window.previous.anchor }),
    next: withState({ month: window.next.month, anchor: window.next.anchor }),
    today: withState({ month: window.current.month, anchor: window.current.anchor }),
    current: withState({ month: stableAnchor?.slice(0, 7) ?? window.month, anchor: stableAnchor }),
    day: (date: string) => withState(weekly
      ? { month: date.slice(0, 7), anchor: date, day: date }
      : { month: window.month, day: date }),
    /** Semaine civile contenant `date`, dans la même forme d'affichage. */
    week: (date: string) => {
      const thursday = addDays(date, 4 - isoWeekday(date));
      return withState({ month: thursday.slice(0, 7), anchor: thursday }, { display: base.choice.display, period: 'semaine' });
    },
  };
}

/**
 * Fenêtre transmise à « Horaires & postes ». Cette page refuse plus de 62
 * jours : une période longue est ramenée à 62 jours autour du jour choisi,
 * sinon d'aujourd'hui, sinon du début, sans sortir de la fenêtre affichée.
 */
export const TEAM_PLANNING_MAX_SPAN_DAYS = 61;

export function teamPlanningRange(input: {
  start: string;
  end: string;
  today: string;
  selectedDay?: string | null;
}): { start: string; end: string } {
  if (diffDays(input.start, input.end) <= TEAM_PLANNING_MAX_SPAN_DAYS) {
    return { start: input.start, end: input.end };
  }
  const inWindow = (date: string | null | undefined): date is string =>
    !!date && date >= input.start && date <= input.end;
  const anchor = inWindow(input.selectedDay)
    ? input.selectedDay
    : inWindow(input.today) ? input.today : input.start;
  const latestStart = addDays(input.end, -TEAM_PLANNING_MAX_SPAN_DAYS);
  const start = anchor > latestStart ? latestStart : anchor;
  return { start, end: addDays(start, TEAM_PLANNING_MAX_SPAN_DAYS) };
}

/** Semaine ISO 8601 (la semaine 1 contient le premier jeudi de l'année). */
export function isoWeekOf(date: string): { year: number; week: number } {
  const thursday = addDays(date, 4 - isoWeekday(date));
  const year = Number(thursday.slice(0, 4));
  return { year, week: Math.floor(diffDays(`${thursday.slice(0, 4)}-01-01`, thursday) / 7) + 1 };
}

export interface CalendarWeekColumn {
  key: string;
  year: number;
  week: number;
  /** Lundi et dimanche de la semaine civile. */
  start: string;
  end: string;
  /** Jours de la semaine compris dans la fenêtre. */
  days: string[];
}

/** Semaines civiles (lundi → dimanche) qui touchent une fenêtre, jours bornés. */
export function calendarWeekColumns(start: string, end: string): CalendarWeekColumn[] {
  const columns: CalendarWeekColumn[] = [];
  for (let monday = addDays(start, 1 - isoWeekday(start)); monday <= end; monday = addDays(monday, 7)) {
    const sunday = addDays(monday, 6);
    const { year, week } = isoWeekOf(monday);
    columns.push({
      key: `${year}-S${String(week).padStart(2, '0')}`,
      year,
      week,
      start: monday,
      end: sunday,
      days: eachDay(monday > start ? monday : start, sunday < end ? sunday : end),
    });
  }
  return columns;
}

/** Regroupe des colonnes consécutives par mois civil, pour les en-têtes. */
export function calendarMonthSpans(days: readonly string[]): { month: string; count: number }[] {
  const spans: { month: string; count: number }[] = [];
  for (const day of days) {
    const month = day.slice(0, 7);
    const last = spans.at(-1);
    if (last?.month === month) last.count += 1;
    else spans.push({ month, count: 1 });
  }
  return spans;
}

/** « 3 août », « 1er janvier ». */
export function frenchDayMonth(iso: string): string {
  const day = Number(iso.slice(8, 10));
  return `${day === 1 ? '1er' : day} ${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]}`;
}

/** « le 3 août », « du 3 au 7 août », « du 30 juillet au 2 août ». */
export function frenchDayRange(start: string, end: string): string {
  if (start === end) return `le ${frenchDayMonth(start)}`;
  if (start.slice(0, 7) === end.slice(0, 7)) {
    const day = Number(start.slice(8, 10));
    return `du ${day === 1 ? '1er' : day} au ${frenchDayMonth(end)}`;
  }
  return `du ${frenchDayMonth(start)} au ${frenchDayMonth(end)}`;
}

/** Forme large (une colonne par jour ou par semaine) : sur mobile, un message propose la Liste. */
export function isWideCalendarChoice(choice: CalendarChoice): boolean {
  return (choice.display === 'planning' || choice.display === 'compact')
    && choice.period !== 'semaine'
    && choice.period !== 'mois';
}

/** La sélection matin/après-midi n'existe que là où chaque demi-journée a sa case. */
export function supportsHalfDaySelection(choice: CalendarChoice): boolean {
  return (choice.display === 'planning' || choice.display === 'compact')
    && (choice.period === 'semaine' || choice.period === 'mois');
}
