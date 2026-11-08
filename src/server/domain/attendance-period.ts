import { addDays, eachDay, isoWeekday, isValidISODate } from '@/lib/dates';
import { analyzeAttendance, AttendanceError, type AttendancePoint } from './attendance';

export function attendancePeriod(anchor: string, mode: string) {
  if (!isValidISODate(anchor) || !['week', 'month'].includes(mode)) throw new AttendanceError('invalid_attendance_period', 'Choisissez une date et un bilan par semaine ou par mois.');
  const from = mode === 'week' ? addDays(anchor, 1 - isoWeekday(anchor)) : `${anchor.slice(0, 7)}-01`;
  const to = mode === 'week' ? addDays(from, 6) : eachDay(from, addDays(from, 31)).filter((date) => date.startsWith(from.slice(0, 7))).at(-1)!;
  return { from, to, dates: eachDay(from, to), mode: mode as 'week' | 'month' };
}

export interface AttendancePeriodTotals {
  expectedMinutes: number; workedMilliseconds: number; breakMilliseconds: number; provisionalMilliseconds: number;
  deltaMinutes: number; comparableDays: number; knownDays: number; unknownDays: number; missingDays: number; openDays: number; incompleteDays: number;
  approvedMilliseconds: number; approvedDays: number; pendingDays: number; unpublishedDays: number; days: number;
}
export const emptyAttendancePeriodTotals = (): AttendancePeriodTotals => ({ expectedMinutes: 0, workedMilliseconds: 0, breakMilliseconds: 0,
  provisionalMilliseconds: 0, deltaMinutes: 0, comparableDays: 0, knownDays: 0, unknownDays: 0, missingDays: 0, openDays: 0, incompleteDays: 0, approvedMilliseconds: 0, approvedDays: 0, pendingDays: 0, unpublishedDays: 0, days: 0 });

/**
 * Les jours sans pointage ne deviennent jamais des zéros réalisés connus.
 * Constat P7 : un repos (prévu à zéro) ou un jour non échu n'est pas
 * « inconnu » ; `missingDays` compte, comme `NO_PUNCH` dans la file, les
 * services terminés sans aucun pointage ni correction. `ended` : service
 * publié terminé, ou journée passée sans planning.
 */
export function attendancePeriodDay(input: { points: readonly AttendancePoint[]; expectedMinutes: number | null; corrected: boolean; approved: boolean; pending: boolean; now: number; ended: boolean }) {
  const recorded = analyzeAttendance(input.points, { closedDay: true });
  const live = analyzeAttendance(input.points, { now: input.now });
  const known = input.points.length > 0 || input.corrected;
  const unknown = !known && input.ended && input.expectedMinutes !== 0;
  const comparable = known && recorded.complete && input.expectedMinutes !== null;
  return { expectedMinutes: input.expectedMinutes ?? 0, workedMilliseconds: recorded.workedMilliseconds, breakMilliseconds: recorded.breakMilliseconds,
    provisionalMilliseconds: Math.max(0, live.workedMilliseconds - recorded.workedMilliseconds), deltaMinutes: comparable ? recorded.workedMilliseconds / 60000 - input.expectedMinutes! : 0,
    comparableDays: Number(comparable), knownDays: Number(known), unknownDays: Number(unknown), missingDays: Number(unknown && input.expectedMinutes !== null), openDays: Number(recorded.state !== 'OUTSIDE'),
    incompleteDays: Number(recorded.anomalies.some((item) => item.code === 'unexpected_event')), approvedMilliseconds: input.approved ? recorded.workedMilliseconds : 0, approvedDays: Number(input.approved), pendingDays: Number(input.pending), unpublishedDays: Number(input.expectedMinutes === null), days: 1 } satisfies AttendancePeriodTotals;
}
export function addAttendancePeriodTotals(target: AttendancePeriodTotals, source: AttendancePeriodTotals) {
  for (const key of Object.keys(target) as Array<keyof AttendancePeriodTotals>) target[key] += source[key];
  return target;
}
