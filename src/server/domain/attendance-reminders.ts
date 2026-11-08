import { resolveCivilTime } from '@/lib/shift-time';
import { analyzeAttendance, type AttendancePoint } from './attendance';

export interface AttendanceReminderRule {
  effectiveFrom: string; createdAt: Date; workDayStartMinutes?: number; timeZone: string; reminderEnabled: boolean; reminderDelayMinutes: number;
  reminderQuietStartMinutes: number | null; reminderQuietEndMinutes: number | null; reminderManagerEscalationMinutes: number | null;
}
export function attendanceReminderInQuietHours(now: number, rule: Pick<AttendanceReminderRule, 'timeZone' | 'reminderQuietStartMinutes' | 'reminderQuietEndMinutes'>) {
  const start = rule.reminderQuietStartMinutes; const end = rule.reminderQuietEndMinutes;
  if (start === null || end === null) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: rule.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  const minute = parts.hour * 60 + parts.minute;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
/** Défaut F8 : sans service publié, rappel de repli ce nombre de minutes après l'entrée. */
export const ATTENDANCE_FALLBACK_REMINDER_MINUTES = 10 * 60;
/** Seule une session encore ouverte permet de rappeler : après la fin du service publié,
 * ou, sans service publié, 10 heures après l'entrée.
 * Aucun rappel ne modifie la chronologie, ni ne qualifie une présence/absence. */
export function attendanceReminderEligibility(input: { points: readonly AttendancePoint[]; rule: AttendanceReminderRule; now: number; plannedEndAt: number | null; pendingCorrection: boolean }) {
  const analysis = analyzeAttendance(input.points);
  const startsAt = analysis.sessionStart;
  const activatedAt = Math.max(input.rule.createdAt.getTime(), resolveCivilTime(input.rule.effectiveFrom, input.rule.workDayStartMinutes ?? 0, input.rule.timeZone).instant.getTime());
  if (!input.rule.reminderEnabled || analysis.state === 'OUTSIDE' || analysis.anomalies.length || startsAt === null || startsAt < activatedAt || (input.plannedEndAt !== null && input.plannedEndAt <= startsAt) || input.pendingCorrection || attendanceReminderInQuietHours(input.now, input.rule)) return null;
  // Repli : la fin « prévue » est placée pour que le rappel personnel parte 10 h après l'entrée.
  const fallback = input.plannedEndAt === null;
  const plannedEndAt = input.plannedEndAt ?? startsAt + (ATTENDANCE_FALLBACK_REMINDER_MINUTES - input.rule.reminderDelayMinutes) * 60000;
  const lateMinutes = (input.now - plannedEndAt) / 60000;
  if (lateMinutes < input.rule.reminderDelayMinutes) return null;
  return { sessionStart: startsAt, personal: true, fallback, manager: input.rule.reminderManagerEscalationMinutes !== null && lateMinutes >= input.rule.reminderManagerEscalationMinutes };
}
