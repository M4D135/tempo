import { addDays, isoWeekday, isValidISODate } from '@/lib/dates';
import { allowedAttendanceKinds, analyzeAttendance, AttendanceError, type AttendancePoint, type AttendanceState } from './attendance';

/**
 * Repères d'aide à l'examen des pointages (constat R2, rapport H §8).
 * Valeurs du Code du travail à défaut d'accord (rapport H §A) : un accord
 * collectif peut fixer d'autres limites. Ces repères ne bloquent rien, ne
 * qualifient rien et ne disent jamais qu'une journée est admise ou non.
 *
 * - journée : plus de 600 minutes de travail effectif (10 h exactement n'est pas signalé) ;
 * - pause : une séquence de travail qui atteint 360 minutes sans interruption
 *   d'au moins 20 minutes consécutives (pause pointée ou sortie puis entrée) ;
 * - repos : moins de 660 minutes entre la dernière sortie d'une journée et la
 *   reprise de la journée travaillée suivante (une pause restée ouverte
 *   jusqu'à la sortie appartient encore à la journée) ;
 * - semaine : plus de 2 880 minutes du lundi au dimanche (semaine ISO), chaque
 *   journée comptée sur son jour de début comme dans le planning.
 *
 * Toutes les durées se mesurent entre instants réels : un changement d'heure
 * allonge ou raccourcit la nuit concernée, jamais un forfait d'horloge.
 * Seuls les segments terminés comptent ; une session ouverte n'est jamais
 * extrapolée.
 */
export const ATTENDANCE_WORKING_TIME_GUIDES = {
  maxDayMinutes: 600,
  breakDueMinutes: 360,
  minBreakMinutes: 20,
  minRestMinutes: 660,
  maxWeekMinutes: 2880,
} as const;

export const ATTENDANCE_MARKER_CODES = ['LONG_DAY', 'NO_BREAK', 'SHORT_REST', 'LONG_WEEK'] as const;
export type AttendanceMarkerCode = typeof ATTENDANCE_MARKER_CODES[number];
export const ATTENDANCE_MARKER_LABELS: Record<AttendanceMarkerCode, string> = {
  LONG_DAY: 'Journée de plus de 10 h',
  NO_BREAK: '6 h de travail sans pause de 20 min',
  SHORT_REST: 'Repos de moins de 11 h avant la reprise',
  LONG_WEEK: 'Semaine de plus de 48 h',
};

/** `minutes` : durée mesurée, à la précision des sources (journée, plus longue
 * séquence sans pause, repos ou total connu de la semaine). */
export interface AttendanceMarker { code: AttendanceMarkerCode; minutes: number; weekStart?: string }
export interface AttendanceWorkSegment { start: number; end: number }
export interface AttendanceGuideDay { workDate: string; points: readonly AttendancePoint[] }
export interface AttendanceGuideResult {
  workedMilliseconds: number; breakMilliseconds: number; longestStretchMilliseconds: number; markers: AttendanceMarker[];
}

const MINUTE = 60_000;
const mondayOf = (date: string) => addDays(date, 1 - isoWeekday(date));

/** Rejoue la journée avec la même règle de transition que `analyzeAttendance`
 * (un événement inattendu est ignoré) : intervalles de travail terminés et
 * instant de la dernière sortie acceptée. */
function replayAttendance(points: readonly AttendancePoint[]) {
  const ordered = analyzeAttendance(points).points;
  const segments: AttendanceWorkSegment[] = [];
  let state: AttendanceState = 'OUTSIDE';
  let start: number | null = null;
  let lastOut: number | null = null;
  for (const point of ordered) {
    if (!allowedAttendanceKinds(state).includes(point.kind)) continue;
    if (state === 'WORKING' && start !== null && (point.kind === 'BREAK_START' || point.kind === 'OUT')) segments.push({ start, end: point.at });
    if (point.kind === 'OUT') lastOut = point.at;
    state = point.kind === 'IN' || point.kind === 'BREAK_END' ? 'WORKING' : point.kind === 'BREAK_START' ? 'BREAK' : 'OUTSIDE';
    start = state === 'WORKING' ? point.at : null;
  }
  return { segments, lastOut };
}

/** Intervalles de travail terminés, dans l'ordre et avec la même règle de
 * transition que `analyzeAttendance` : un événement inattendu est ignoré. */
export function attendanceWorkSegments(points: readonly AttendancePoint[]): AttendanceWorkSegment[] {
  return replayAttendance(points).segments;
}

/** Plus longue séquence de travail sans interruption d'au moins 20 minutes. */
function longestStretch(segments: readonly AttendanceWorkSegment[]) {
  let longest = 0; let current = 0; let previousEnd: number | null = null;
  for (const segment of segments) {
    if (previousEnd !== null && segment.start - previousEnd >= ATTENDANCE_WORKING_TIME_GUIDES.minBreakMinutes * MINUTE) current = 0;
    current += segment.end - segment.start;
    longest = Math.max(longest, current);
    previousEnd = segment.end;
  }
  return longest;
}

/**
 * Repères d'une personne sur les journées fournies (une entrée par jour de
 * travail, points déjà résolus avec la correction approuvée). Le repos d'une
 * journée se compare à la dernière journée travaillée fournie avant elle ; la
 * semaine ne totalise que les journées fournies. Un contexte incomplet ne
 * produit donc jamais de repère supplémentaire, seulement moins de repères.
 */
export function attendanceWorkingTimeGuides(days: readonly AttendanceGuideDay[]): Map<string, AttendanceGuideResult> {
  const seen = new Set<string>();
  for (const day of days) {
    if (!isValidISODate(day.workDate)) throw new AttendanceError('guide_date', 'Une journée de pointage porte une date invalide. Contactez un administrateur.');
    if (seen.has(day.workDate)) throw new AttendanceError('guide_duplicate', 'Chaque journée de travail doit être fournie une seule fois pour calculer les repères.');
    seen.add(day.workDate);
  }
  const ordered = [...days].sort((left, right) => left.workDate.localeCompare(right.workDate));
  const results = new Map<string, AttendanceGuideResult>();
  const weekTotals = new Map<string, number>();
  let previousEnd: number | null = null;
  for (const day of ordered) {
    const analysis = analyzeAttendance(day.points, { closedDay: true });
    const { segments, lastOut } = replayAttendance(day.points);
    const stretch = longestStretch(segments);
    const markers: AttendanceMarker[] = [];
    if (analysis.workedMilliseconds > ATTENDANCE_WORKING_TIME_GUIDES.maxDayMinutes * MINUTE) markers.push({ code: 'LONG_DAY', minutes: analysis.workedMilliseconds / MINUTE });
    if (stretch >= ATTENDANCE_WORKING_TIME_GUIDES.breakDueMinutes * MINUTE) markers.push({ code: 'NO_BREAK', minutes: stretch / MINUTE });
    if (segments.length) {
      if (previousEnd !== null) {
        const rest = segments[0].start - previousEnd;
        if (rest < ATTENDANCE_WORKING_TIME_GUIDES.minRestMinutes * MINUTE) markers.push({ code: 'SHORT_REST', minutes: Math.max(0, rest) / MINUTE });
      }
      // Le repos part de la sortie, pas du début d'une pause restée ouverte jusqu'à elle.
      // Une journée restée ouverte n'a pas de fin connue : le repos suivant n'est pas mesuré.
      previousEnd = analysis.state === 'OUTSIDE' ? lastOut : null;
    } else if (analysis.state !== 'OUTSIDE') previousEnd = null;
    const week = mondayOf(day.workDate);
    weekTotals.set(week, (weekTotals.get(week) ?? 0) + analysis.workedMilliseconds);
    results.set(day.workDate, { workedMilliseconds: analysis.workedMilliseconds, breakMilliseconds: analysis.breakMilliseconds, longestStretchMilliseconds: stretch, markers });
  }
  // Le repère de semaine se pose sur le jour où le cumul dépasse 48 h et
  // donne le total connu de toute la semaine.
  const cumulative = new Map<string, number>();
  for (const day of ordered) {
    const week = mondayOf(day.workDate);
    const before = cumulative.get(week) ?? 0;
    const after = before + results.get(day.workDate)!.workedMilliseconds;
    cumulative.set(week, after);
    const limit = ATTENDANCE_WORKING_TIME_GUIDES.maxWeekMinutes * MINUTE;
    if (before <= limit && after > limit) results.get(day.workDate)!.markers.push({ code: 'LONG_WEEK', minutes: weekTotals.get(week)! / MINUTE, weekStart: week });
  }
  return results;
}

/** Journées à lire autour d'une période pour que ses repères soient complets :
 * semaines ISO entières, et au moins les deux veilles du premier jour pour le repos. */
export function attendanceGuideContext(from: string, to: string) {
  const monday = mondayOf(from);
  const restStart = addDays(from, -2);
  return { from: monday < restStart ? monday : restStart, to: addDays(mondayOf(to), 6) };
}
