import { isValidISODate } from '@/lib/dates';
import { civilTimeTransitionsAffecting } from '@/lib/shift-time';
import { AttendanceError, isAttendanceTimeZone } from './attendance';

export interface AttendancePolicyInput {
  effectiveFrom: string;
  timeZone: string;
  attendanceEnabled: boolean;
  webClockEnabled: boolean;
  workDayStartMinutes: number;
  attendanceToleranceMinutes: number;
  reminderEnabled?: boolean;
  reminderDelayMinutes?: number;
  reminderQuietStartMinutes?: number | null;
  reminderQuietEndMinutes?: number | null;
  reminderManagerEscalationMinutes?: number | null;
}

export function validateAttendancePolicy(input: AttendancePolicyInput): AttendancePolicyInput {
  if (!isValidISODate(input.effectiveFrom) || !isAttendanceTimeZone(input.timeZone)
    || !Number.isInteger(input.workDayStartMinutes) || input.workDayStartMinutes < 0 || input.workDayStartMinutes > 1439
    || !Number.isInteger(input.attendanceToleranceMinutes) || input.attendanceToleranceMinutes < 0 || input.attendanceToleranceMinutes > 1440
    || typeof input.attendanceEnabled !== 'boolean' || typeof input.webClockEnabled !== 'boolean') {
    throw new AttendanceError('invalid_policy', 'Vérifiez la date d’application, le fuseau, le début de journée et la tolérance en minutes.');
  }
  const reminderEnabled = input.reminderEnabled ?? false;
  const reminderDelayMinutes = input.reminderDelayMinutes ?? 30;
  const reminderQuietStartMinutes = input.reminderQuietStartMinutes ?? null;
  const reminderQuietEndMinutes = input.reminderQuietEndMinutes ?? null;
  const reminderManagerEscalationMinutes = input.reminderManagerEscalationMinutes ?? null;
  const minute = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) < 1440;
  if (typeof reminderEnabled !== 'boolean' || !Number.isInteger(reminderDelayMinutes) || reminderDelayMinutes < 5 || reminderDelayMinutes > 1440
    || ((reminderQuietStartMinutes === null) !== (reminderQuietEndMinutes === null))
    || (reminderQuietStartMinutes !== null && (!minute(reminderQuietStartMinutes) || !minute(reminderQuietEndMinutes) || reminderQuietStartMinutes === reminderQuietEndMinutes))
    || (reminderManagerEscalationMinutes !== null && (!Number.isInteger(reminderManagerEscalationMinutes) || reminderManagerEscalationMinutes < reminderDelayMinutes || reminderManagerEscalationMinutes > 10080))) {
    throw new AttendanceError('invalid_attendance_reminder', 'Choisissez un délai de 5 à 1 440 minutes, deux heures de silence différentes, et une remontée au responsable après le rappel personnel (au maximum 7 jours).');
  }
  // Une frontière de journée dans une heure doublée ou sautée ferait reculer
  // la date de service et tomber les rappels : refusée dès la saisie.
  const dstTransitions = civilTimeTransitionsAffecting(input.workDayStartMinutes, input.timeZone, input.effectiveFrom, 24);
  if (dstTransitions.length > 0) {
    const first = dstTransitions[0];
    const date = `${first.date.slice(8, 10)}/${first.date.slice(5, 7)}/${first.date.slice(0, 4)}`;
    const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    throw new AttendanceError('dst_work_day_start', `Le début de journée à ${hhmm(input.workDayStartMinutes)} tombe dans l’heure du changement d’heure du ${date} (de ${hhmm(first.rangeStartMinute)} à ${hhmm(first.rangeEndMinute)}). Choisissez une heure en dehors de cette plage.`);
  }
  // Projection explicite : une ancienne option d’appareil reçue à l’exécution
  // ne peut pas être recopiée vers une nouvelle révision.
  return {
    effectiveFrom: input.effectiveFrom,
    timeZone: input.timeZone,
    attendanceEnabled: input.attendanceEnabled,
    webClockEnabled: input.webClockEnabled,
    workDayStartMinutes: input.workDayStartMinutes,
    attendanceToleranceMinutes: input.attendanceToleranceMinutes,
    reminderEnabled, reminderDelayMinutes, reminderQuietStartMinutes, reminderQuietEndMinutes, reminderManagerEscalationMinutes,
  };
}
