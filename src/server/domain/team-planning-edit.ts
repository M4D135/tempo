import { z } from 'zod';
import { addDays } from '@/lib/dates';
import { civilTimeToInstant, resolveCivilTime } from '@/lib/shift-time';
import { TeamPlanningError, teamShiftMinutes, plannedBreakSchema, validatePlannedBreaks, type PlanningBreak, type PlanningSlot, type TeamPlanningSettings } from './team-planning';

const timingSchema = z.object({
  startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(0).max(1439),
  endDayOffset: z.union([z.literal(0), z.literal(1)]), breakMinutes: z.number().int().min(0).max(240),
  plannedBreaks: z.array(plannedBreakSchema).max(12).optional(),
}).strict();
export type DraftShiftTiming = z.infer<typeof timingSchema>;

function samePlannedBreaks(a?: readonly PlanningBreak[], b?: readonly PlanningBreak[]) {
  if ((a?.length ?? 0) === 0 && (b?.length ?? 0) === 0) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((pause, index) => pause.startMinute === b[index].startMinute && pause.dayOffset === b[index].dayOffset && pause.durationMinutes === b[index].durationMinutes);
}

function sameTiming(timing: DraftShiftTiming, slot: PlanningSlot) {
  return timing.startMinute === slot.startMinute
    && timing.endMinute === slot.endMinute
    && timing.endDayOffset === slot.endDayOffset
    && timing.breakMinutes === slot.breakMinutes
    && samePlannedBreaks(timing.plannedBreaks, slot.plannedBreaks);
}

/** Une exception change uniquement ce service ; les paramètres du cycle restent intacts. */
export function resolveDraftShiftTiming(settings: TeamPlanningSettings, slot: PlanningSlot, date: string, value?: DraftShiftTiming) {
  const parsed = timingSchema.safeParse(value ?? { startMinute: slot.startMinute, endMinute: slot.endMinute, endDayOffset: slot.endDayOffset, breakMinutes: slot.breakMinutes, ...(slot.plannedBreaks ? { plannedBreaks: slot.plannedBreaks } : {}) });
  if (!parsed.success) throw new TeamPlanningError('invalid_shift_timing', 'Saisissez des heures valides et une pause entière entre 0 et 240 minutes.');
  const timing = parsed.data;
  const length = timing.endMinute + timing.endDayOffset * 1440 - timing.startMinute;
  if (length <= 0 || length > 1440) throw new TeamPlanningError('invalid_shift_timing', 'La fin doit suivre le début, sur un service de 24 heures au maximum.');
  if (settings.mode === 'OFFICE' && (timing.endDayOffset !== 0 || (slot.startMinute < 720 ? timing.startMinute >= 720 || timing.endMinute > 720 : timing.startMinute < 720))) {
    throw new TeamPlanningError('office_half', 'En bureau, gardez ce service dans la demi-journée du créneau choisi (frontière à midi).');
  }
  validatePlannedBreaks(timing);
  const identical = sameTiming(timing, slot);
  const result = { ...timing, timeZone: settings.timezone,
    startsAt: identical ? resolveCivilTime(date, timing.startMinute, settings.timezone).instant : civilTimeToInstant(date, timing.startMinute, settings.timezone),
    endsAt: identical ? resolveCivilTime(addDays(date, timing.endDayOffset), timing.endMinute, settings.timezone).instant : civilTimeToInstant(addDays(date, timing.endDayOffset), timing.endMinute, settings.timezone) };
  teamShiftMinutes({ ...result, date });
  return result;
}
