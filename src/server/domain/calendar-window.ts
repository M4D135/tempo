// Fenêtre d'affichage du calendrier, pure et testée.
//
// Une vue SEMAINE traverse librement mois et années : la fenêtre réelle est
// calculée à partir d'une ANCRE (jeudi du mois demandé) et couvre toujours
// ses sept jours civils consécutifs — jamais un découpage calendaire. Les
// vues MOIS/PLANNING restent bornées au mois affiché. Tout consommateur
// (page calendrier, exports ICS, dashboard) doit passer par ici : recoder
// ces bornes en local désynchroniserait fériés, vacances scolaires et
// rattachements datés.

import { addDays, eachDay, isoWeekday, isValidISODate } from '@/lib/dates';

export const CALENDAR_VIEWS = ['planning', 'equipe', 'semaine', 'mois', 'agenda', 'trimestre', 'semestre', 'annee'] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

export function isCalendarView(value: string | null | undefined): value is CalendarView {
  return !!value && CALENDAR_VIEWS.includes(value as CalendarView);
}

export function isCalendarMonth(value: string | null | undefined): value is string {
  return !!value && /^\d{4}-\d{2}$/.test(value) && isValidISODate(`${value}-01`);
}

/** Déplacement de mois civils, sans conversion dans le fuseau de la machine. */
export function shiftCalendarMonth(month: string, offset: number): string {
  if (!isCalendarMonth(month) || !Number.isSafeInteger(offset)) {
    throw new Error('Déplacement de calendrier invalide.');
  }
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + offset;
  const year = Math.floor(total / 12);
  const result = `${String(year).padStart(4, '0')}-${String(total - year * 12 + 1).padStart(2, '0')}`;
  if (!isCalendarMonth(result)) throw new Error('Mois de calendrier hors limites.');
  return result;
}

/** Trimestres et semestres civils contenant le mois choisi. */
export function calendarMultiMonthWindow(month: string, count: 3 | 6) {
  if (!isCalendarMonth(month)) throw new Error('Mois de calendrier invalide.');
  const first = Math.floor((Number(month.slice(5)) - 1) / count) * count + 1;
  const firstMonth = `${month.slice(0, 4)}-${String(first).padStart(2, '0')}`;
  const months = Array.from({ length: count }, (_, index) => shiftCalendarMonth(firstMonth, index));
  const start = `${firstMonth}-01`;
  const end = addDays(`${shiftCalendarMonth(firstMonth, count)}-01`, -1);
  return {
    start,
    end,
    months,
    previousMonth: shiftCalendarMonth(firstMonth, -count),
    nextMonth: shiftCalendarMonth(firstMonth, count),
  };
}

export interface CalendarWindow {
  monthStart: string;
  monthEnd: string;
  nextMonthStart: string;
  monthDays: string[];
  selectedDay: string | null;
  anchorDay: string | null;
  weekNavigation: boolean;
  weekStart: string;
  weekEnd: string;
  visibleStart: string;
  visibleEnd: string;
  visibleDays: string[];
}

/**
 * Fenêtre civile réellement nécessaire au calendrier.
 *
 * Les vues hebdomadaires ne sont pas tronquées aux limites du mois : les
 * requêtes doivent charger les sept jours de la semaine, y compris lors d'un
 * changement de mois ou d'année.
 */
export function calendarWindow(input: {
  month: string;
  view: CalendarView;
  requestedDay?: string;
  requestedAnchor?: string;
  today: string;
}): CalendarWindow {
  if (!isCalendarMonth(input.month)) throw new Error('Mois de calendrier invalide.');
  const monthStart = `${input.month}-01`;

  const nextMonthStart = input.month.slice(5) === '12'
    ? `${Number(input.month.slice(0, 4)) + 1}-01-01`
    : `${input.month.slice(0, 4)}-${String(Number(input.month.slice(5)) + 1).padStart(2, '0')}-01`;
  const monthEnd = addDays(nextMonthStart, -1);
  const monthDays = eachDay(monthStart, monthEnd);
  const multiMonth = input.view === 'trimestre' || input.view === 'semestre'
    ? calendarMultiMonthWindow(input.month, input.view === 'trimestre' ? 3 : 6)
    : null;
  const selectedDay = input.requestedDay
    && isValidISODate(input.requestedDay)
    && (multiMonth
      ? input.requestedDay >= multiMonth.start && input.requestedDay <= multiMonth.end
      : input.requestedDay.startsWith(`${input.month}-`))
    ? input.requestedDay
    : null;
  const anchorDay = input.requestedAnchor
    && isValidISODate(input.requestedAnchor)
    && input.requestedAnchor.startsWith(`${input.month}-`)
    ? input.requestedAnchor
    : null;
  const weekNavigation = input.view === 'semaine' || input.view === 'equipe';
  const weekAnchor = anchorDay
    ?? selectedDay
    ?? (input.today.startsWith(input.month) ? input.today : monthStart);
  const weekStart = addDays(weekAnchor, 1 - isoWeekday(weekAnchor));
  const weekEnd = addDays(weekStart, 6);
  const visibleStart = weekNavigation ? weekStart : multiMonth?.start ?? monthStart;
  const visibleEnd = weekNavigation ? weekEnd : multiMonth?.end ?? monthEnd;

  return {
    monthStart,
    monthEnd,
    nextMonthStart,
    monthDays,
    selectedDay,
    anchorDay,
    weekNavigation,
    weekStart,
    weekEnd,
    visibleStart,
    visibleEnd,
    visibleDays: eachDay(visibleStart, visibleEnd),
  };
}
