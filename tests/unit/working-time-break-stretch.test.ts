import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import type { AttendancePoint } from '@/server/domain/attendance';
import { attendanceWorkingTimeGuides } from '@/server/domain/attendance-working-time';
import { explainShiftReplacement, type ExchangeShift } from '@/server/domain/shift-exchanges';
import { defaultTeamPlanningSettings, parseTeamPlanningSettings, simulateTeamPlanning, type PlanningMember, type PlanningShift } from '@/server/domain/team-planning';
import { workingTimeIssues, workingTimeRules, type WorkingTimeShift } from '@/server/domain/working-time';

// Relecture croisée de la vague 3 (constat R2, lot 16) : le repère de pause du
// planning mesure, comme celui du pointage, la plus longue séquence de travail
// sans pause d'au moins 20 minutes consécutives, avec les instants réels des
// pauses positionnées. Ajouter du travail ne doit jamais effacer une alerte.
const PARIS = 'Europe/Paris';
const TEAM = 'T';
const minute = (date: string, civilMinute: number) => civilTimeToInstant(date, civilMinute, PARIS).getTime() / 60_000;
const hm = (value: string) => { const [hours, minutes] = value.split(':').map(Number); return hours * 60 + minutes; };

/** Service décrit en heures de Paris ; pauses positionnées [début, durée]. */
interface DayShift { start: string; end: string; pauses?: [string, number][]; breakMinutes?: number }

const settings = parseTeamPlanningSettings({ ...defaultTeamPlanningSettings('2026-10-01', PARIS), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
  slots: [{ code: 'X', label: 'Service', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 0 }],
  positions: [{ code: 'GENERAL', label: 'Équipe', skillIds: [], minimumBySlot: {} }], cycle: { anchorDate: '2026-10-01', days: ['X'] } });
const member = (id: string): PlanningMember => ({ id, primaryTeamId: TEAM, memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] });

function planningShift(date: string, item: DayShift, index: number, userId = 'u'): PlanningShift {
  const start = hm(item.start);
  const end = hm(item.end);
  const endDayOffset = end <= start ? 1 : 0;
  const pauses = item.pauses?.map(([at, durationMinutes]) => ({ startMinute: hm(at), dayOffset: (hm(at) < start ? 1 : 0) as 0 | 1, durationMinutes }));
  const breakMinutes = item.breakMinutes ?? pauses?.reduce((sum, pause) => sum + pause.durationMinutes, 0) ?? 0;
  return { id: `${userId}-${date}-${index}`, teamId: TEAM, userId, date, slotCode: 'X', positionCode: 'GENERAL', startMinute: start, endMinute: end, endDayOffset, breakMinutes,
    ...(pauses ? { plannedBreaks: pauses } : {}), requiredSkillIds: [], timeZone: PARIS,
    startsAt: civilTimeToInstant(date, start, PARIS), endsAt: civilTimeToInstant(addDays(date, endDayOffset), end, PARIS) };
}
function planningBreaks(date: string, day: DayShift[]) {
  const sim = simulateTeamPlanning({ teamId: TEAM, start: date, end: date, settings, members: [member('u')], shifts: day.map((item, index) => planningShift(date, item, index)) });
  return sim.issues.filter((issue) => issue.code === 'break');
}
/** La même journée pointée exactement comme planifiée. */
function attendanceNoBreak(date: string, day: DayShift[]) {
  const points: AttendancePoint[] = [];
  for (const shift of day.map((item, index) => planningShift(date, item, index))) {
    points.push({ kind: 'IN', at: new Date(shift.startsAt).getTime() });
    for (const pause of shift.plannedBreaks ?? []) {
      const at = civilTimeToInstant(addDays(date, pause.dayOffset), pause.startMinute, PARIS).getTime();
      points.push({ kind: 'BREAK_START', at }, { kind: 'BREAK_END', at: at + pause.durationMinutes * 60_000 });
    }
    points.push({ kind: 'OUT', at: new Date(shift.endsAt).getTime() });
  }
  return attendanceWorkingTimeGuides([{ workDate: date, points }]).get(date)!.markers.some((marker) => marker.code === 'NO_BREAK');
}

describe('constat R2 (relecture croisée) : pause du planning mesurée sur la plus longue séquence de travail', () => {
  const date = '2026-11-03';
  const wt = (id: string, from: string, to: string, breaks: [string, number][] = []): WorkingTimeShift => {
    const start = minute(date, hm(from));
    const end = minute(date, hm(to));
    const intervals = breaks.map(([at, duration]) => ({ start: minute(date, hm(at)), end: minute(date, hm(at)) + duration }));
    const breakMinutes = breaks.reduce((sum, [, duration]) => sum + duration, 0);
    return { id, date, start, end, breakMinutes, workedMinutes: end - start - breakMinutes, ...(intervals.length ? { breaks: intervals } : {}) };
  };
  const run = (shifts: WorkingTimeShift[], focus: string[]) => workingTimeIssues({ shifts, focusIds: new Set(focus), rulesAt: () => workingTimeRules({}), timeZoneAt: () => PARIS });
  const afternoon = wt('pm', '09:10', '16:10');
  const morning = wt('am', '07:00', '09:00', [['08:00', 20]]);

  it('cas A : la pause du matin ne couvre pas sept heures d’après-midi enchaînées après une coupure de 10 minutes', () => {
    expect(run([afternoon], ['pm']).map((issue) => issue.code)).toEqual(['break']);
    const chained = run([morning, afternoon], ['am', 'pm']).filter((issue) => issue.code === 'break');
    expect(chained).toEqual([expect.objectContaining({ shiftId: 'pm', message: 'Services enchaînés sur 7 h 40 sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail).' })]);
    expect(attendanceNoBreak(date, [{ start: '07:00', end: '09:00', pauses: [['08:00', 20]] }, { start: '09:10', end: '16:10' }])).toBe(true);
  });

  it('cas B : une pause positionnée à 08:30 laisse 9 h 10 de travail continu ensuite', () => {
    const issues = planningBreaks(date, [{ start: '08:00', end: '18:00', pauses: [['08:30', 20]] }]);
    expect(issues).toEqual([expect.objectContaining({ shiftId: 'u-2026-11-03-0', level: 'warn',
      message: 'Séquence de 9 h 10 de travail dans ce service sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail).' })]);
  });

  it('le remplacement rend le même constat que la simulation pour un service à pause positionnée', () => {
    const shift: ExchangeShift = { ...planningShift(date, { start: '08:00', end: '18:00', pauses: [['08:30', 20]] }, 0, 'other'), active: true, published: true, version: 1 };
    const result = explainShiftReplacement({ shift, candidate: { ...member('cand'), active: true }, assignments: [shift],
      rules: { minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'CYCLE', changeNoticeDays: 0 }, now: '2026-10-20T00:00:00.000Z' });
    const messages = result.issues.filter((issue) => issue.code === 'break').map((issue) => issue.message);
    expect(messages).toEqual(['Séquence de 9 h 10 de travail dans ce service sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail).']);
    expect(messages).toEqual(planningBreaks(date, [{ start: '08:00', end: '18:00', pauses: [['08:30', 20]] }]).map((issue) => issue.message));
  });

  it('une pause sans horaire est supposée prise d’un seul tenant au milieu du service, et le constat le dit', () => {
    expect(planningBreaks(date, [{ start: '08:00', end: '17:00', breakMinutes: 60 }])).toEqual([]);
    const long = planningBreaks(date, [{ start: '07:00', end: '21:00', breakMinutes: 30 }]);
    expect(long.map((issue) => issue.message)).toEqual(['Séquence de 6 h 45 de travail dans ce service sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail). La pause de ce service n’a pas d’horaire : elle est supposée prise d’un seul tenant au milieu du service. Positionnez-la pour affiner ce repère.']);
    // Cas A sans horaire de pause : pause supposée de 07:50 à 08:10, puis 7 h 50 de travail.
    const chained = planningBreaks(date, [{ start: '07:00', end: '09:00', breakMinutes: 20 }, { start: '09:10', end: '16:10' }]);
    expect(chained.map((issue) => issue.message)).toEqual(['Services enchaînés sur 7 h 50 sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail). Une pause sans horaire est supposée prise d’un seul tenant au milieu de son service. Positionnez-la pour affiner ce repère.']);
  });

  it('un constat par service, sur la plus longue séquence, porté par le dernier service concerné', () => {
    const issues = planningBreaks(date, [{ start: '06:00', end: '20:00', pauses: [['13:00', 30]] }]);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('Séquence de 7 h de travail dans ce service');
  });
});

describe('constat R2 (relecture croisée) : planning et pointage rendent le même verdict sur une même journée', () => {
  const cases: [string, string, DayShift[], boolean][] = [
    ['cas A : pause le matin puis sept heures enchaînées', '2026-11-03', [{ start: '07:00', end: '09:00', pauses: [['08:00', 20]] }, { start: '09:10', end: '16:10' }], true],
    ['cas B : pause positionnée trop tôt', '2026-11-03', [{ start: '08:00', end: '18:00', pauses: [['08:30', 20]] }], true],
    ['journée de bureau avec une heure de midi', '2026-11-03', [{ start: '08:00', end: '17:00', pauses: [['12:00', 60]] }], false],
    ['demi-journées séparées de 10 minutes', '2026-11-03', [{ start: '08:00', end: '12:00' }, { start: '12:10', end: '16:00' }], true],
    ['demi-journées séparées de 30 minutes', '2026-11-03', [{ start: '08:00', end: '12:00' }, { start: '12:30', end: '16:30' }], false],
    ['six heures pile sans pause', '2026-11-03', [{ start: '08:00', end: '14:00' }], true],
    ['5 h 59 sans pause', '2026-11-03', [{ start: '08:00', end: '13:59' }], false],
    ['deux pauses de 10 minutes ne font pas une pause de 20', '2026-11-03', [{ start: '08:00', end: '16:00', pauses: [['10:00', 10], ['12:00', 10]] }], true],
    ['quatorze heures coupées une seule fois', '2026-11-03', [{ start: '06:00', end: '20:00', pauses: [['13:00', 30]] }], true],
    ['quatorze heures coupées deux fois', '2026-11-03', [{ start: '06:00', end: '20:00', pauses: [['11:00', 20], ['15:30', 30]] }], false],
    ['nuit du passage à l’heure d’hiver : 5 h 30 d’horloge, 6 h 30 réelles', '2026-10-25', [{ start: '00:00', end: '05:30' }], true],
    ['nuit du passage à l’heure d’été : 6 h 30 d’horloge, 5 h 30 réelles', '2027-03-28', [{ start: '00:00', end: '06:30' }], false],
    ['nuit sur deux dates avec une pause après minuit', '2026-11-03', [{ start: '21:00', end: '07:00', pauses: [['02:00', 30]] }], false],
  ];

  it.each(cases)('%s', (_label, date, day, expected) => {
    expect(attendanceNoBreak(date, day)).toBe(expected);
    expect(planningBreaks(date, day).length > 0).toBe(expected);
  });
});
