import { addDays, eachDay, isValidISODate, diffDays } from '@/lib/dates';
import { civilTimeToInstant, ShiftTimeError } from '@/lib/shift-time';
import { requestCoversHalf, type PresenceRequest } from './presence';
import { generateTeamPlanning, planningSettingsAt, teamShiftMinutes, teamShiftInterval, teamShiftWorkingIntervals, TeamPlanningError, type PlanningShift, type PlanningMember, type PlanningCycleAssignment, type TeamPlanningRevision } from './team-planning';

export function validateEquityRange(start: string, end: string) {
  if (!isValidISODate(start) || !isValidISODate(end) || end < start || diffDays(start, end) > 365) throw new TeamPlanningError('invalid_equity_range', 'Choisissez une période d’équité de 1 à 366 jours.');
}
const confirmed = new Set(['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING']);
/** Une absence partielle retire uniquement son intersection réelle ; une pause
 * historique non située reste répartie au prorata, comme le prévu du pointage. */
export function availablePlanningCapacityMinutes(shift: PlanningShift, requests: readonly PresenceRequest[]) {
  const net = teamShiftMinutes(shift);
  const full = teamShiftInterval(shift);
  const working = shift.plannedBreaks?.length ? teamShiftWorkingIntervals(shift) : [full];
  let absent = 0;
  for (const date of eachDay(shift.date, addDays(shift.date, shift.endDayOffset))) for (const half of ['MORNING', 'AFTERNOON'] as const) {
    if (!requests.some((request) => confirmed.has(request.status) && requestCoversHalf(request, date, half))) continue;
    const start = civilTimeToInstant(date, half === 'MORNING' ? 0 : 720, shift.timeZone).getTime() / 60000;
    const end = civilTimeToInstant(half === 'MORNING' ? date : addDays(date, 1), half === 'MORNING' ? 720 : 0, shift.timeZone).getTime() / 60000;
    absent += working.reduce((sum, interval) => sum + Math.max(0, Math.min(end, interval.end) - Math.max(start, interval.start)), 0);
  }
  return shift.plannedBreaks?.length ? Math.max(0, net - absent) : net * Math.max(0, full.end - full.start - absent) / (full.end - full.start);
}
/** Capacity follows dated cycles or office half-days; confirmed leave is excluded.
 * An unknown historical rhythm is reported as unknown, never treated as full time. */
export function planningCapacityMinutes(input: { teamId: string; start: string; end: string; member: PlanningMember; assignments: readonly PlanningCycleAssignment[]; revisions: readonly TeamPlanningRevision[] }) {
  validateEquityRange(input.start, input.end);
  let minutes = 0;
  try {
    for (const start of eachDay(input.start, input.end).filter((_, index) => index % 62 === 0)) {
      const end = addDays(start, 61) < input.end ? addDays(start, 61) : input.end;
      const shifts = generateTeamPlanning({ teamId: input.teamId, start, end, settings: planningSettingsAt(input.revisions, start), revisions: input.revisions, members: [input.member], assignments: input.assignments.filter((assignment) => assignment.userId === input.member.id) });
      for (const shift of shifts) minutes += availablePlanningCapacityMinutes(shift, input.member.requests);
    }
    return minutes;
  } catch (error) {
    if (error instanceof TeamPlanningError || error instanceof ShiftTimeError) return null;
    throw error;
  }
}
/**
 * Constat G7 : la fenêtre d'équité d'une personne commence au plus tôt à la
 * première révision de configuration et, en cycle, à sa première affectation
 * qui touche la période. Avant, aucune capacité n'est connue : la fenêtre est
 * raccourcie au lieu de rendre toute la période inconnue. Null : aucune
 * fenêtre mesurable.
 */
export function equityWindowStart(input: { start: string; end: string; member: Pick<PlanningMember, 'id'>; assignments: readonly PlanningCycleAssignment[]; revisions: readonly TeamPlanningRevision[] }): string | null {
  const configured = input.revisions.map((revision) => revision.effectiveFrom).sort()[0];
  if (!configured) return null;
  let start = input.start > configured ? input.start : configured;
  if (start > input.end) return null;
  if (planningSettingsAt(input.revisions, start).mode === 'CYCLE') {
    const assigned = input.assignments.filter((assignment) => assignment.userId === input.member.id && assignment.startDate <= input.end && (assignment.endDate === null || assignment.endDate >= start))
      .map((assignment) => assignment.startDate).sort()[0];
    if (!assigned) return null;
    if (assigned > start) start = assigned;
  }
  return start;
}
export function normalizeShiftBurden(row: { minutes: number; nights: number; weekends: number }, capacityMinutes: number | null) {
  const known = capacityMinutes !== null && capacityMinutes > 0;
  return { capacityMinutes, loadRatio: known ? row.minutes / capacityMinutes : null,
    nightsPer100Hours: known ? row.nights * 6000 / capacityMinutes : null,
    weekendsPer100Hours: known ? row.weekends * 6000 / capacityMinutes : null };
}
