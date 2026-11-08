import { addDays, todayISO } from '@/lib/dates';
import { latestDatedRevision } from '@/lib/dated-revision';
import { analyzeAttendance, attendanceWorkDate, type AttendanceKind } from './attendance';
import { resolveAttendancePoints, type AttendanceRawPoint } from './attendance-sources';
import { requestCoversHalf, type PresenceRequest } from './presence';
import { teamMembershipOverlaps, type TeamMembershipPeriod } from './team-membership';

export const TEAM_NOW_STATES = ['WORKING', 'BREAK', 'OUT', 'EXPECTED', 'PLANNED_ABSENCE', 'REST', 'UNPUBLISHED', 'DISABLED', 'REVIEW', 'OTHER_TEAM'] as const;
export type TeamNowState = typeof TEAM_NOW_STATES[number];
export type TeamNowSource = 'punches' | 'approved_correction' | 'published_planning' | 'confirmed_leave' | 'configuration' | 'none';
export interface TeamNowPolicy { version: number; effectiveFrom: string; timeZone: string; attendanceEnabled: boolean; webClockEnabled: boolean; workDayStartMinutes: number }
export interface TeamNowPerson { id: string; name: string; primaryTeamId: string | null; memberships: Array<TeamMembershipPeriod & { teamId: string }> }
export interface TeamNowPunch extends AttendanceRawPoint { userId: string; teamId: string; workDate: string; timeZone: string }
export interface TeamNowCorrection { id: string; userId: string; teamId: string; workDate: string; timeZone: string; status: string; reviewedAt: number | null; createdAt: number; proposedPunches: unknown }
export interface TeamNowShift { userId: string; date: string; startsAt: number; endsAt: number; timeZone: string }
export interface TeamNowRow {
  userId: string; name: string; state: TeamNowState; source: TeamNowSource; workDate: string; timeZone: string;
  lastEvent: { kind: AttendanceKind; at: number } | null;
  planned: { date: string; startsAt: number; endsAt: number; timeZone: string } | null;
  workedMilliseconds: number | null; pendingCorrections: number; correctionDates: string[];
  note: string; otherTeamName: string | null;
}

export function teamNowPolicyAt(policies: readonly TeamNowPolicy[], now: number) {
  const eligible = policies.filter((policy) => policy.effectiveFrom <= attendanceWorkDate(now, policy.timeZone, policy.workDayStartMinutes));
  const policy = latestDatedRevision(eligible, '9999-12-31');
  return policy ? { policy, workDate: attendanceWorkDate(now, policy.timeZone, policy.workDayStartMinutes) } : null;
}

function localHalf(now: number, timeZone: string) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(now));
  return hour < 12 ? 'MORNING' as const : 'AFTERNOON' as const;
}
const belongs = (person: TeamNowPerson, teamId: string, date: string) => person.primaryTeamId === teamId
  || person.memberships.some((membership) => membership.teamId === teamId && teamMembershipOverlaps(membership, { start: date, end: date }));

/** État constaté à un instant : une attente publiée n’est jamais une absence
 * physique certaine ; aucune tolérance de durée ne devient une règle de retard. */
export function buildTeamAttendanceNow(input: {
  teamId: string; now: number; clockEnabled: boolean; fallbackTimeZone: string; policies: readonly TeamNowPolicy[];
  people: readonly TeamNowPerson[]; punches: readonly TeamNowPunch[]; corrections: readonly TeamNowCorrection[];
  shifts: readonly TeamNowShift[]; publishedDates: ReadonlySet<string>;
  requests: ReadonlyMap<string, readonly PresenceRequest[]>; managedTeamNames: ReadonlyMap<string, string>;
}) {
  const policy = teamNowPolicyAt(input.policies, input.now);
  const timeZone = policy?.policy.timeZone ?? input.fallbackTimeZone;
  const workDate = policy?.workDate ?? todayISO(timeZone, new Date(input.now));
  const today = todayISO(timeZone, new Date(input.now));
  type Group = { teamId: string; workDate: string; timeZone: string; raw: TeamNowPunch[]; corrections: TeamNowCorrection[] };
  const grouped = new Map<string, Map<string, Group>>();
  function group(item: TeamNowPunch | TeamNowCorrection) {
    let days = grouped.get(item.userId); if (!days) { days = new Map(); grouped.set(item.userId, days); }
    const key = `${item.teamId}:${item.workDate}`;
    let value = days.get(key); if (!value) { value = { teamId: item.teamId, workDate: item.workDate, timeZone: item.timeZone, raw: [], corrections: [] }; days.set(key, value); }
    return value;
  }
  for (const point of input.punches) group(point).raw.push(point);
  for (const correction of input.corrections) group(correction).corrections.push(correction);
  const shiftsByUser = new Map<string, TeamNowShift[]>();
  for (const shift of input.shifts) { const list = shiftsByUser.get(shift.userId) ?? []; list.push(shift); shiftsByUser.set(shift.userId, list); }
  const rows: TeamNowRow[] = [];
  for (const person of input.people) {
    const shifts = (shiftsByUser.get(person.id) ?? []).filter((shift) => belongs(person, input.teamId, shift.date)).sort((a, b) => a.startsAt - b.startsAt);
    const activeShift = shifts.find((shift) => shift.startsAt <= input.now && shift.endsAt > input.now);
    const planned = activeShift ?? shifts.find((shift) => shift.date === workDate && shift.endsAt > input.now) ?? shifts.findLast((shift) => shift.date === workDate) ?? null;
    const days = [...(grouped.get(person.id)?.values() ?? [])].map((day) => {
      const approved = day.corrections.filter((c) => c.status === 'APPROVED' && c.reviewedAt !== null)
        .sort((a, b) => b.reviewedAt! - a.reviewedAt! || b.createdAt - a.createdAt || b.id.localeCompare(a.id))[0];
      const points = resolveAttendancePoints(day.raw, approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt! } : null).filter((point) => point.at <= input.now);
      return { ...day, approved, analysis: analyzeAttendance(points, { now: input.now }) };
    });
    const latestGlobal = days.filter((day) => day.analysis.lastAt !== null).sort((a, b) => b.analysis.lastAt! - a.analysis.lastAt!)[0];
    const selectedDays = days.filter((day) => day.teamId === input.teamId && belongs(person, input.teamId, day.workDate));
    const openHere = selectedDays.filter((day) => day.analysis.state !== 'OUTSIDE').sort((a, b) => b.analysis.lastAt! - a.analysis.lastAt!)[0];
    const selected = openHere ?? selectedDays.filter((day) => day.workDate === (activeShift?.date ?? workDate))
      .sort((a, b) => (b.analysis.lastAt ?? 0) - (a.analysis.lastAt ?? 0))[0];
    // Un ancien rattachement n’ajoute pas une personne à l’effectif du jour ;
    // un service nocturne en cours reste rattaché à sa date de début.
    if (!belongs(person, input.teamId, today) && !(activeShift && belongs(person, input.teamId, activeShift.date))
      && !(openHere && openHere.workDate >= addDays(workDate, -1))) continue;
    const row: TeamNowRow = {
      userId: person.id, name: person.name, workDate: selected?.workDate ?? activeShift?.date ?? workDate,
      timeZone: selected?.timeZone ?? activeShift?.timeZone ?? timeZone, state: 'UNPUBLISHED', source: 'none',
      lastEvent: selected?.analysis.points.at(-1) ? { kind: selected.analysis.points.at(-1)!.kind, at: selected.analysis.points.at(-1)!.at } : null,
      planned: planned ? { date: planned.date, startsAt: planned.startsAt, endsAt: planned.endsAt, timeZone: planned.timeZone } : null,
      workedMilliseconds: selected && selected.analysis.points.length ? selected.analysis.workedMilliseconds : null,
      pendingCorrections: selectedDays.reduce((count, day) => count + day.corrections.filter((c) => c.status === 'PENDING').length, 0),
      correctionDates: [...new Set(selectedDays.filter((day) => day.corrections.some((c) => c.status === 'PENDING')).map((day) => day.workDate))].sort(),
      note: 'Aucun planning publié pour cette journée.', otherTeamName: null,
    };
    const absent = (input.requests.get(person.id) ?? []).some((request) => ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'].includes(request.status)
      && requestCoversHalf(request, todayISO(row.timeZone, new Date(input.now)), localHalf(input.now, row.timeZone)));
    const hasCurrentTrace = selected && selected.analysis.points.length > 0;
    if (latestGlobal && latestGlobal.teamId !== input.teamId && latestGlobal.analysis.state !== 'OUTSIDE') {
      row.state = latestGlobal.workDate < workDate ? 'REVIEW' : 'OTHER_TEAM'; row.source = latestGlobal.approved ? 'approved_correction' : 'punches';
      row.otherTeamName = input.managedTeamNames.get(latestGlobal.teamId) ?? null;
      row.note = row.otherTeamName ? `Une session du ${latestGlobal.workDate} reste ouverte dans l’équipe ${row.otherTeamName}.` : `Une session du ${latestGlobal.workDate} reste ouverte hors de cette équipe.`;
      row.lastEvent = null; row.workedMilliseconds = null;
    } else if (openHere) {
      row.source = openHere.approved ? 'approved_correction' : 'punches';
      const staleDay = openHere.workDate < workDate && !(activeShift && activeShift.date === openHere.workDate);
      if (staleDay || openHere.analysis.anomalies.length || (latestGlobal && latestGlobal.teamId !== input.teamId)) {
        row.state = 'REVIEW'; row.workedMilliseconds = null; row.note = `Entrée encore ouverte pour le ${openHere.workDate} ; situation à vérifier.`;
      } else {
        row.state = openHere.analysis.state === 'BREAK' ? 'BREAK' : 'WORKING';
        row.note = row.state === 'BREAK' ? 'Une pause est ouverte dans les pointages.' : 'Une entrée est ouverte dans les pointages.';
        if (absent) row.note += ' Une absence confirmée couvre aussi cet instant : vérifiez la journée.';
      }
    } else if (hasCurrentTrace && (!absent || selected.analysis.anomalies.length)) {
      row.source = selected.approved ? 'approved_correction' : 'punches';
      row.state = selected.analysis.anomalies.length ? 'REVIEW' : 'OUT';
      row.note = row.state === 'OUT' ? 'Une sortie est enregistrée ; aucune entrée n’est ouverte ici.' : 'La séquence enregistrée nécessite une vérification.';
    } else if (absent) {
      row.state = 'PLANNED_ABSENCE'; row.source = 'confirmed_leave'; row.note = 'Une absence confirmée couvre la demi-journée actuelle.';
    } else if (!input.clockEnabled || !policy?.policy.attendanceEnabled || !policy.policy.webClockEnabled) {
      row.state = 'DISABLED'; row.source = 'configuration'; row.note = 'Le pointage est désactivé pour la journée actuelle.';
    } else if (activeShift || planned) {
      row.state = 'EXPECTED'; row.source = 'published_planning';
      row.note = activeShift ? 'Service prévu en cours, sans entrée enregistrée. Présence à confirmer.'
        : planned!.startsAt > input.now ? 'Service prévu à venir ; aucune entrée enregistrée.' : 'Service prévu terminé, sans pointage enregistré. Journée à vérifier.';
    } else if (input.publishedDates.has(workDate)) {
      row.state = 'REST'; row.source = 'published_planning'; row.note = 'Aucun service attribué dans le planning publié de cette journée.';
    }
    rows.push(row);
  }
  const counts = Object.fromEntries(TEAM_NOW_STATES.map((state) => [state, 0])) as Record<TeamNowState, number>;
  for (const row of rows) counts[row.state]++;
  return { timeZone, workDate, rows, counts };
}
