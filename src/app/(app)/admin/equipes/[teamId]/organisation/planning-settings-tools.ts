import { addDays, diffDays, eachDay, isValidISODate } from '@/lib/dates';
import { defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, planningDstAdjustmentMessage, planningSettingsAt, planningCycle, planningShiftDstAdjustments, teamShiftMinutes, type TeamPlanningRevision, type TeamPlanningSettings } from '@/server/domain/team-planning';

export type PlanningPreset = 'OFFICE' | '2x8' | '3x8';
export type MissingMinimum = { positionCode: string; slotCode: string };
const equivalentSlot: Record<string, string> = { AM: 'M', PM: 'A', M: 'AM', A: 'PM' };
const modulo = (value: number, length: number) => ((value % length) + length) % length;

/** Un exemple modifie les horaires et la séquence, jamais les règles d’équipe.
 * Un minimum sans correspondance demande une saisie, sans valeur inventée. */
export function preparePlanningPreset(current: TeamPlanningSettings, kind: PlanningPreset, date: string) {
  const office = defaultTeamPlanningSettings(date, current.timezone);
  const slots: TeamPlanningSettings['slots'] = kind === 'OFFICE' ? office.slots : [
    { code: 'M', label: 'Matin', startMinute: 360, endMinute: 840, endDayOffset: 0, breakMinutes: 0 },
    { code: 'A', label: 'Après-midi', startMinute: 840, endMinute: 1320, endDayOffset: 0, breakMinutes: 0 },
    ...(kind === '3x8' ? [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1 as const, breakMinutes: 0 }] : []),
  ];
  const missingMinimums: MissingMinimum[] = [];
  const positions = current.positions.map((position) => ({ ...position, skillIds: [...position.skillIds], minimumBySlot: Object.fromEntries(slots.flatMap((slot) => {
    const sourceCode = current.slots.some((old) => old.code === slot.code) ? slot.code : equivalentSlot[slot.code];
    if (sourceCode && current.slots.some((old) => old.code === sourceCode) && Number.isFinite(position.minimumBySlot[sourceCode])) return [[slot.code, position.minimumBySlot[sourceCode]]];
    missingMinimums.push({ positionCode: position.code, slotCode: slot.code });
    return [];
  })) }));
  const settings: TeamPlanningSettings = { ...current, slots, positions, mode: kind === 'OFFICE' ? 'OFFICE' : 'CYCLE',
    coverageWeekdays: [...current.coverageWeekdays],
    cycle: { anchorDate: date, days: kind === 'OFFICE' ? office.cycle.days : kind === '3x8' ? ['M', 'M', 'A', 'A', 'N', 'N', null, null, null, null] : ['M', 'M', 'A', 'A', null, null] } };
  return { settings, missingMinimums };
}

export function cycleDayAt(settings: TeamPlanningSettings, date: string, offset: number, cycleCode?: string | null): number {
  const cycle = planningCycle(settings, cycleCode);
  return modulo(diffDays(cycle.anchorDate, date) + offset, cycle.days.length) + 1;
}

export function offsetForCycleDay(settings: TeamPlanningSettings, startDate: string, day: number, cycleCode?: string | null): number {
  const cycle = planningCycle(settings, cycleCode);
  return modulo(day - 1 - diffDays(cycle.anchorDate, startDate), cycle.days.length);
}

export function rotationPreview(settings: TeamPlanningSettings, startDate: string, offset = 0, options: { revisions?: readonly TeamPlanningRevision[]; positionCode?: string; endDate?: string; cycleCode?: string | null } = {}) {
  if (!isValidISODate(startDate)) throw new Error('Choisissez une date valide pour voir l’aperçu.');
  const end = options.endDate && isValidISODate(options.endDate) && options.endDate < addDays(startDate, 13) ? options.endDate : addDays(startDate, 13);
  if (end < startDate) throw new Error('La fin doit suivre le début de l’affectation.');
  const base = parseTeamPlanningSettings(settings);
  const rows = eachDay(startDate, end).map((date) => {
    try {
      const current = options.revisions ? planningSettingsAt(options.revisions, date) : base;
      const generated = generateTeamPlanning({ teamId: 'illustration', start: date, end: date, settings: current,
        members: [{ id: 'illustration', primaryTeamId: 'illustration', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] }],
        assignments: [{ userId: 'illustration', startDate, endDate: end, offset, cycleCode: options.cycleCode, positionCode: options.positionCode ?? current.positions[0].code }] });
      return { date, cycleDay: current.mode === 'CYCLE' ? cycleDayAt(current, date, offset, options.cycleCode) : null,
        shifts: generated.map((shift) => ({ ...shift, label: current.slots.find((slot) => slot.code === shift.slotCode)?.label ?? shift.slotCode, minutes: teamShiftMinutes(shift) })), error: null,
        notices: generated.flatMap((shift) => planningShiftDstAdjustments(shift).map(planningDstAdjustmentMessage)) };
    } catch (error) {
      return { date, cycleDay: null, shifts: [], error: error instanceof Error ? error.message : 'Ces horaires ne peuvent pas être calculés.', notices: [] as string[] };
    }
  });
  return { rows, end, workingDays: rows.filter((row) => row.shifts.length > 0).length, restDays: rows.filter((row) => !row.error && row.shifts.length === 0).length,
    totalMinutes: rows.flatMap((row) => row.shifts).reduce((sum, shift) => sum + shift.minutes, 0) };
}
