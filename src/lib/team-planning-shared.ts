import { addDays } from '@/lib/dates';
import { resolveCivilTime, ShiftTimeError } from '@/lib/shift-time';
import { latestDatedRevision } from './dated-revision';
import type { TeamPlanningSettings, TeamPlanningRevision, PlanningShift, PlanningBreak } from '@/server/domain/team-planning';

export function planningCycle(settings: TeamPlanningSettings, cycleCode?: string | null): TeamPlanningSettings['cycle'] {
  if (cycleCode == null) return settings.cycle;
  const cycle = settings.namedCycles?.find((cycle) => cycle.code === cycleCode);
  if (!cycle) throw new TeamPlanningError('unknown_cycle', 'Ce cycle nommé n’existe pas dans les horaires applicables. Choisissez un cycle disponible pour toute la période.');
  return cycle;
}

export function planningSettingsAt(revisions: readonly TeamPlanningRevision[], date: string): TeamPlanningSettings {
  const revision = latestDatedRevision(revisions, date);
  if (!revision) throw new TeamPlanningError('missing_configuration', 'Aucun paramétrage ne s’applique à cette date.');
  return revision.settings;
}

export class TeamPlanningError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'TeamPlanningError'; }
}

/** [] signifie une pause historique sans horaire connu. */
export function parsePlannedBreaks(value: unknown): PlanningBreak[] {
  if (value === undefined || value === null) return [];
  const valid = Array.isArray(value) && value.length <= 12 && value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item)
    && Object.keys(item).every((key) => ['startMinute', 'dayOffset', 'durationMinutes'].includes(key))
    && Number.isInteger(item.startMinute) && item.startMinute >= 0 && item.startMinute <= 1439
    && (item.dayOffset === 0 || item.dayOffset === 1)
    && Number.isInteger(item.durationMinutes) && item.durationMinutes >= 1 && item.durationMinutes <= 240);
  if (!valid) throw new TeamPlanningError('invalid_planned_break', 'Indiquez au maximum 12 pauses, avec une heure, un jour et une durée entière de 1 à 240 minutes.');
  return (value as PlanningBreak[]).map(({ startMinute, dayOffset, durationMinutes }) => ({ startMinute, dayOffset, durationMinutes }));
}

export function validatePlannedBreaks(timing: { startMinute: number; endMinute: number; endDayOffset: number; breakMinutes: number; plannedBreaks?: readonly PlanningBreak[] }): void {
  if (timing.plannedBreaks === undefined) return;
  const pauses = parsePlannedBreaks(timing.plannedBreaks);
  if (!pauses.length) return;
  if (pauses.reduce((sum, pause) => sum + pause.durationMinutes, 0) !== timing.breakMinutes) throw new TeamPlanningError('invalid_planned_break', 'La somme des pauses positionnées doit être égale à la durée totale de pause.');
  const end = timing.endMinute + timing.endDayOffset * 1440;
  const intervals = pauses.map((pause) => ({ start: pause.startMinute + pause.dayOffset * 1440, end: pause.startMinute + pause.dayOffset * 1440 + pause.durationMinutes })).sort((a, b) => a.start - b.start);
  if (intervals.some((pause, index) => pause.start < timing.startMinute || pause.end > end || (index > 0 && intervals[index - 1].end > pause.start))) throw new TeamPlanningError('invalid_planned_break', 'Placez les pauses à l’intérieur du service, sans chevauchement.');
}

export type ShiftBreakTiming = Pick<PlanningShift, 'startsAt' | 'endsAt' | 'breakMinutes'> & Partial<Pick<PlanningShift, 'date' | 'startMinute' | 'endMinute' | 'endDayOffset' | 'timeZone' | 'plannedBreaks'>>;

export function plannedBreakIntervals(shift: ShiftBreakTiming): { start: number; end: number }[] {
  const plannedBreaks = shift.plannedBreaks === undefined ? [] : parsePlannedBreaks(shift.plannedBreaks);
  if (!plannedBreaks.length) return [];
  if (!shift.date || !shift.timeZone || shift.startMinute === undefined || shift.endMinute === undefined || shift.endDayOffset === undefined) throw new TeamPlanningError('invalid_planned_break', 'Les pauses positionnées nécessitent la date, les horaires et le fuseau du service.');
  validatePlannedBreaks({ startMinute: shift.startMinute, endMinute: shift.endMinute, endDayOffset: shift.endDayOffset, breakMinutes: shift.breakMinutes, plannedBreaks: shift.plannedBreaks });
  const interval = teamShiftInterval(shift);
  let pauses: { start: number; end: number }[];
  try {
    pauses = plannedBreaks.map((pause) => {
      const start = resolveCivilTime(addDays(shift.date!, pause.dayOffset), pause.startMinute, shift.timeZone!).instant.getTime() / 60_000;
      return { start, end: start + pause.durationMinutes };
    }).sort((a, b) => a.start - b.start);
  } catch (error) {
    if (!(error instanceof ShiftTimeError)) throw error;
    throw new TeamPlanningError('invalid_planned_break', `Pause invalide : ${error.message}`);
  }
  if (pauses.some((pause, index) => pause.start < interval.start || pause.end > interval.end || (index > 0 && pauses[index - 1].end > pause.start))) throw new TeamPlanningError('invalid_planned_break', 'Les pauses doivent rester dans le service et ne pas se chevaucher en durée réelle, changement d’heure compris.');
  return pauses;
}

export function teamShiftWorkingIntervals(shift: PlanningShift): { start: number; end: number }[] {
  const interval = teamShiftInterval(shift);
  const intervals: { start: number; end: number }[] = [];
  let cursor = interval.start;
  for (const pause of plannedBreakIntervals(shift)) {
    if (pause.start > cursor) intervals.push({ start: cursor, end: pause.start });
    cursor = pause.end;
  }
  if (cursor < interval.end) intervals.push({ start: cursor, end: interval.end });
  return intervals;
}

export function teamShiftInterval(shift: Pick<PlanningShift, 'startsAt' | 'endsAt'>): { start: number; end: number } {
  const interval = { start: new Date(shift.startsAt).getTime() / 60_000, end: new Date(shift.endsAt).getTime() / 60_000 };
  if (!Number.isFinite(interval.start) || !Number.isFinite(interval.end) || interval.end <= interval.start) throw new TeamPlanningError('invalid_instant', 'Les instants du créneau sont invalides.');
  return interval;
}

/** La pause est soustraite à la durée réellement écoulée, changements d’heure compris. */
export function teamShiftMinutes(shift: Pick<PlanningShift, 'startsAt' | 'endsAt' | 'breakMinutes'> & Partial<Pick<PlanningShift, 'date' | 'startMinute' | 'endMinute' | 'endDayOffset' | 'timeZone' | 'plannedBreaks'>>): number {
  const interval = teamShiftInterval(shift);
  if (!Number.isInteger(shift.breakMinutes) || shift.breakMinutes < 0 || shift.breakMinutes >= interval.end - interval.start) {
    throw new TeamPlanningError('invalid_shift_duration', `Le créneau${shift.date ? ` du ${shift.date}` : ''} doit conserver une durée réelle travaillée positive. Réduisez la pause ou modifiez les horaires : la pause doit être plus courte que la durée écoulée, changement d’heure compris.`);
  }
  if (shift.plannedBreaks !== undefined) plannedBreakIntervals(shift);
  return interval.end - interval.start - shift.breakMinutes;
}
