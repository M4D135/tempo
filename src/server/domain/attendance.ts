import { addDays, todayISO } from '@/lib/dates';

export const ATTENDANCE_KINDS = ['IN', 'BREAK_START', 'BREAK_END', 'OUT'] as const;
export type AttendanceKind = (typeof ATTENDANCE_KINDS)[number];
export type AttendanceState = 'OUTSIDE' | 'WORKING' | 'BREAK';
export interface AttendancePoint { id?: string; kind: AttendanceKind; at: number }
export interface AttendanceAnomaly { code: 'unexpected_event' | 'missing_out'; index: number; kind?: AttendanceKind }

export class AttendanceError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'AttendanceError'; }
}

export function isAttendanceKind(value: unknown): value is AttendanceKind {
  return typeof value === 'string' && (ATTENDANCE_KINDS as readonly string[]).includes(value);
}

// Un formateur heure:minute par fuseau valide, réutilisé (constat P4). Un
// fuseau invalide n'entre jamais dans le cache.
const clockFormatters = new Map<string, Intl.DateTimeFormat>();
function clockFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (!timeZone || timeZone.length > 100) return null;
  let formatter = clockFormatters.get(timeZone);
  if (!formatter) {
    try { formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
    catch { return null; }
    clockFormatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isAttendanceTimeZone(value: string): boolean {
  return clockFormatter(value) !== null;
}

function assertInstant(at: number) {
  if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) {
    throw new AttendanceError('invalid_instant', 'L’horodatage du pointage est invalide.');
  }
}

/** Jour de début d’un service. Les pauses et la sortie héritent ensuite du jour
 * de son entrée : un service de nuit ne se coupe pas à minuit ni au changement d’heure. */
export function attendanceWorkDate(at: number, timeZone: string, workDayStartMinutes = 0): string {
  assertInstant(at);
  const formatter = clockFormatter(timeZone);
  if (!formatter || !Number.isInteger(workDayStartMinutes) || workDayStartMinutes < 0 || workDayStartMinutes > 1439) {
    throw new AttendanceError('invalid_policy', 'Le fuseau et le début de journée doivent être configurés dans l’équipe.');
  }
  const instant = new Date(at);
  const parts = Object.fromEntries(formatter.formatToParts(instant).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  const date = todayISO(timeZone, instant);
  return parts.hour * 60 + parts.minute < workDayStartMinutes ? addDays(date, -1) : date;
}

export function allowedAttendanceKinds(state: AttendanceState): AttendanceKind[] {
  if (state === 'OUTSIDE') return ['IN'];
  if (state === 'WORKING') return ['BREAK_START', 'OUT'];
  return ['BREAK_END', 'OUT'];
}

export function assertAttendanceTransition(state: AttendanceState, kind: AttendanceKind): void {
  if (!allowedAttendanceKinds(state).includes(kind)) {
    throw new AttendanceError('invalid_transition', 'Ce pointage ne correspond plus à votre état actuel. Actualisez la page.');
  }
}

/** Durées réelles entre instants, aucune durée forfaitaire et aucun arrondi de paie.
 * Les événements incorrects sont signalés et ne créent pas d’intervalle fictif. */
export function analyzeAttendance(points: readonly AttendancePoint[], options: { now?: number; closedDay?: boolean } = {}) {
  if (points.length > 512) throw new AttendanceError('too_many_punches', 'Cette journée contient trop de pointages pour être calculée. Contactez un responsable.');
  const ordered = points.map((point, index) => {
    assertInstant(point.at);
    if (!isAttendanceKind(point.kind)) throw new AttendanceError('invalid_kind', 'Le type de pointage est inconnu.');
    return { ...point, index };
  }).sort((left, right) => left.at - right.at || left.index - right.index);
  if (options.now !== undefined) assertInstant(options.now);
  let state: AttendanceState = 'OUTSIDE';
  let segmentStart: number | null = null;
  let sessionStart: number | null = null;
  let workedMilliseconds = 0;
  let breakMilliseconds = 0;
  const anomalies: AttendanceAnomaly[] = [];
  for (const point of ordered) {
    if (!allowedAttendanceKinds(state).includes(point.kind)) {
      anomalies.push({ code: 'unexpected_event', index: point.index, kind: point.kind });
      continue;
    }
    if (point.kind === 'IN') {
      state = 'WORKING'; segmentStart = point.at; sessionStart = point.at;
    } else if (point.kind === 'BREAK_START') {
      workedMilliseconds += point.at - segmentStart!;
      state = 'BREAK'; segmentStart = point.at;
    } else if (point.kind === 'BREAK_END') {
      breakMilliseconds += point.at - segmentStart!;
      state = 'WORKING'; segmentStart = point.at;
    } else {
      if (state === 'BREAK') breakMilliseconds += point.at - segmentStart!;
      else workedMilliseconds += point.at - segmentStart!;
      state = 'OUTSIDE'; segmentStart = null; sessionStart = null;
    }
  }
  if (state !== 'OUTSIDE' && segmentStart !== null) {
    if (options.now !== undefined && options.now > segmentStart) {
      if (state === 'BREAK') breakMilliseconds += options.now - segmentStart;
      else workedMilliseconds += options.now - segmentStart;
    }
    if (options.closedDay) anomalies.push({ code: 'missing_out', index: ordered.at(-1)?.index ?? 0 });
  }
  return {
    state, sessionStart, lastAt: ordered.at(-1)?.at ?? null,
    workedMilliseconds, breakMilliseconds, anomalies,
    complete: state === 'OUTSIDE' && anomalies.length === 0,
    points: ordered.map((point) => ({ ...(point.id ? { id: point.id } : {}), kind: point.kind, at: point.at })),
  };
}

export function attendanceVariance(input: {
  expectedMinutes: number | null; workedMilliseconds: number; toleranceMinutes: number; complete: boolean; pointCount: number;
}) {
  if ((input.expectedMinutes !== null && (!Number.isFinite(input.expectedMinutes) || input.expectedMinutes < 0))
    || !Number.isFinite(input.workedMilliseconds) || input.workedMilliseconds < 0
    || !Number.isFinite(input.toleranceMinutes) || input.toleranceMinutes < 0) {
    throw new AttendanceError('invalid_duration', 'Le prévu et la tolérance doivent être configurés avec des durées valides.');
  }
  const actualMinutes = input.workedMilliseconds / 60_000;
  const deltaMinutes = input.expectedMinutes === null ? null : actualMinutes - input.expectedMinutes;
  const status = !input.complete ? 'INCOMPLETE'
    : input.expectedMinutes === null ? 'NO_PLAN'
    : input.pointCount === 0 && input.expectedMinutes > 0 ? 'MISSING'
    : Math.abs(deltaMinutes!) <= input.toleranceMinutes ? 'MATCH'
    : deltaMinutes! < 0 ? 'SHORT' : 'EXCESS';
  return { expectedMinutes: input.expectedMinutes, actualMinutes, deltaMinutes, status };
}

/** La correction remplace le calcul de la journée après validation ; jamais les
 * événements bruts. Un zéro réalisé justifié peut être proposé avec une liste vide. */
export function validateAttendanceCorrection(input: { points: readonly AttendancePoint[]; reason: string }) {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 2000) throw new AttendanceError('invalid_reason', 'Expliquez la correction en 3 à 2 000 caractères.');
  if (input.points.length > 64) throw new AttendanceError('too_many_corrections', 'Une correction accepte au maximum 64 événements.');
  for (let index = 1; index < input.points.length; index++) {
    if (input.points[index].at <= input.points[index - 1].at) throw new AttendanceError('correction_order', 'Les horaires corrigés doivent se suivre sans doublon.');
  }
  const result = analyzeAttendance(input.points, { closedDay: true });
  if (!result.complete) throw new AttendanceError('correction_incomplete', 'La correction doit contenir des entrées, pauses et sorties cohérentes.');
  if (input.points.length && input.points.at(-1)!.at - input.points[0].at > 36 * 60 * 60_000) {
    throw new AttendanceError('correction_span', 'La correction dépasse 36 heures. Séparez les journées de travail.');
  }
  return { points: result.points, reason };
}
