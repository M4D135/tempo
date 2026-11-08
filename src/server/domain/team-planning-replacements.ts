import { simulateTeamPlanning, teamShiftMinutes, type PlanningCycleAssignment, type PlanningIssue, type PlanningMember, type PlanningShift, type TeamPlanningRevision } from './team-planning';
import { planningCapacityMinutes } from './shift-equity';

const issueKey = (issue: PlanningIssue) => JSON.stringify([issue.code, issue.level, issue.date, issue.shiftId ?? null, issue.slotCode ?? null, issue.positionCode ?? null, issue.message]);

/** Compare seulement les conséquences pour le candidat, sans exposer les absences sources.
 * Constat G5 : seules les alertes créées par l'affectation comptent (un congé
 * déjà posé sur un autre service du candidat ne l'écarte plus) ; le tri suit
 * la charge rapportée à la capacité, pas les minutes brutes. */
export function suggestDraftShiftReplacements(input: {
  teamId: string; start: string; end: string; shift: PlanningShift; shifts: readonly PlanningShift[];
  members: readonly (PlanningMember & { name: string })[]; revisions: readonly TeamPlanningRevision[]; neighbouringShifts: readonly PlanningShift[];
  assignments?: readonly PlanningCycleAssignment[];
}) {
  return input.members.filter((member) => member.id !== input.shift.userId).map((member) => {
    const simulate = (shifts: readonly PlanningShift[]) => simulateTeamPlanning({ teamId: input.teamId, start: input.start, end: input.end,
      settings: input.revisions[0].settings, revisions: input.revisions, members: [member], shifts,
      neighbouringShifts: input.neighbouringShifts.filter((shift) => shift.userId === member.id), coverageDates: new Set() }).issues.filter((issue) => issue.userId === member.id);
    const own = input.shifts.filter((shift) => shift.id !== input.shift.id && shift.userId === member.id);
    const before = new Set(simulate(own).map(issueKey));
    const shifts = [...own, { ...input.shift, userId: member.id }];
    const issues = simulate(shifts).filter((issue) => !before.has(issueKey(issue)));
    const distinct = [...new Map(issues.map(({ code, level, message }) => [code, { code, level, message }])).values()];
    let plannedMinutes: number | null = 0;
    try { plannedMinutes = shifts.reduce((sum, shift) => sum + teamShiftMinutes(shift), 0); } catch { plannedMinutes = null; }
    const capacityMinutes = planningCapacityMinutes({ teamId: input.teamId, start: input.start, end: input.end, member, assignments: input.assignments ?? [], revisions: input.revisions });
    const loadRatio = plannedMinutes !== null && capacityMinutes ? plannedMinutes / capacityMinutes : null;
    return { userId: member.id, name: member.name, eligible: !issues.some((issue) => issue.level === 'block'), issues: distinct, plannedMinutes, capacityMinutes, loadRatio };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.issues.length - b.issues.length || (a.loadRatio ?? Infinity) - (b.loadRatio ?? Infinity) || a.name.localeCompare(b.name, 'fr'));
}
