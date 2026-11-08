import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { resolveCivilTime } from '@/lib/shift-time';
import { workingTimeIssues, workingTimeRules, workingTimeSettingNotices, type WorkingTimeSettings, type WorkingTimeShift } from '@/server/domain/working-time';
import { parseTeamPlanningSettings, defaultTeamPlanningSettings } from '@/server/domain/team-planning';

function shift(date: string, minutes: number, startMinute = 360, timezone = 'UTC'): WorkingTimeShift {
  const start = resolveCivilTime(date, startMinute, timezone).instant.getTime() / 60_000;
  return { id: `${date}-${startMinute}`, date, start, end: start + minutes, workedMinutes: minutes, breakMinutes: 0 };
}
function weeks(start: string, count: number, hours: number) {
  return Array.from({ length: count }, (_, week) => Array.from({ length: Math.ceil(hours / 8) }, (_, day) =>
    shift(addDays(start, 7 * week + day), Math.min(8, hours - 8 * day) * 60))).flat();
}
function average(shifts: WorkingTimeShift[], focus = shifts, settings: WorkingTimeSettings = {}, timezone = 'UTC') {
  return workingTimeIssues({ shifts, focusIds: new Set(focus.map((row) => row.id)), rulesAt: () => workingTimeRules(settings), timeZoneAt: () => timezone })
    .filter((issue) => issue.code === 'average_weekly_hours');
}

describe('moyenne sur douze semaines civiles consécutives', () => {
  it('accepte exactement 44 heures et détecte une minute de plus, sans multiplier les alertes', () => {
    const rows = weeks('2027-01-04', 12, 44);
    expect(average(rows)).toEqual([]);
    const last = rows.at(-1)!;
    last.end++; last.workedMinutes++;
    expect(average(rows)).toEqual([expect.objectContaining({ level: 'warn', message: expect.stringContaining('repère de 44 h') })]);
  });
  it.each(['avant', 'après'])('lit les onze semaines %s le service examiné, y compris à cheval sur deux années', (side) => {
    const focus = shift('2027-01-04', 60);
    const rows = weeks(side === 'avant' ? '2026-10-19' : '2027-01-11', 11, 48);
    expect(average([...rows, focus], [focus])).toHaveLength(1);
    expect(average(rows, [focus])).toEqual([]);
    expect(average([...rows, focus], [focus], { maxAverageWeekMinutes: 0 })).toEqual([]);
    expect(average([...rows, focus], [focus], { averageWeeklyHoursSeverity: 'BLOCK' })[0].level).toBe('block');
    expect(average([...rows, focus], [focus], { maxAverageWeekMinutes: 48 * 60 })).toEqual([]);
  });
  it('ne compte ni une treizième semaine, ni deux fois les services et chevauchements', () => {
    const rows = weeks('2027-01-04', 12, 44);
    const old = weeks('2026-12-28', 1, 48);
    const focus = rows.filter((row) => row.date >= '2027-03-22');
    expect(average([...old, ...rows, ...rows, { ...focus[0], id: 'overlap' }], focus)).toEqual([]);
  });
  it('répartit une nuit du dimanche au lundi et exclut sa partie antérieure à la fenêtre', () => {
    const night = shift('2027-01-03', 4 * 60, 22 * 60);
    const focus = shift('2027-03-28', 4 * 60);
    expect(average([night, focus], [focus], { maxAverageWeekMinutes: 30 })).toEqual([]); // 2 h + 4 h = 12 × 30 min
    focus.end++; focus.workedMinutes++;
    expect(average([night, focus], [focus], { maxAverageWeekMinutes: 30 })).toHaveLength(1);
    night.breaks = [{ start: night.end - 60, end: night.end }]; night.breakMinutes = 60; night.workedMinutes -= 60;
    expect(average([night, focus], [focus], { maxAverageWeekMinutes: 30 })).toEqual([]);
  });
  it.each([['2027-03-28', 7], ['2027-10-31', 9]] as const)('compte les instants réels pendant le changement d’heure du %s', (date, hours) => {
    const row = shift(date, 8 * 60, 0, 'Europe/Paris');
    row.end = resolveCivilTime(date, 8 * 60, 'Europe/Paris').instant.getTime() / 60_000;
    row.workedMinutes = row.end - row.start;
    expect(row.workedMinutes).toBe(hours * 60);
    expect(average([row], [row], { maxAverageWeekMinutes: hours * 5 }, 'Europe/Paris')).toEqual([]);
    expect(average([row], [row], { maxAverageWeekMinutes: hours * 5 - 1 }, 'Europe/Paris')).toHaveLength(1);
  });
  it('déduit les pauses et indique explicitement celles placées par hypothèse', () => {
    const row = shift('2027-01-04', 8 * 60);
    row.breakMinutes = 60; row.workedMinutes = 420;
    expect(average([row], [row], { maxAverageWeekMinutes: 35 })).toEqual([]);
    expect(average([row], [row], { maxAverageWeekMinutes: 34 })[0].message).toContain('pauses sans horaire');
    row.breaks = [{ start: row.start + 180, end: row.start + 240 }];
    expect(average([row], [row], { maxAverageWeekMinutes: 34 })[0].message).not.toContain('pauses sans horaire');
  });
  it('conserve les règles datées du service examiné', () => {
    const rows = weeks('2027-01-04', 12, 48);
    const focus = rows.at(-1)!;
    const issues = workingTimeIssues({ shifts: rows, focusIds: new Set([focus.id]), timeZoneAt: () => 'UTC', rulesAt: (date) =>
      workingTimeRules({ maxAverageWeekMinutes: date === focus.date ? 48 * 60 : 44 * 60 }) });
    expect(issues.filter((issue) => issue.code === 'average_weekly_hours')).toEqual([]);
  });
  it('valide les réglages côté serveur et signale une référence assouplie ou désactivée', () => {
    const base = defaultTeamPlanningSettings('2027-01-04', 'UTC');
    expect(parseTeamPlanningSettings({ ...base, maxAverageWeekMinutes: 2640, averageWeeklyHoursSeverity: 'BLOCK' }).averageWeeklyHoursSeverity).toBe('BLOCK');
    for (const value of [-1, 10081, 0.5, NaN, Infinity]) expect(() => parseTeamPlanningSettings({ ...base, maxAverageWeekMinutes: value })).toThrow();
    expect(() => parseTeamPlanningSettings({ ...base, averageWeeklyHoursSeverity: 'IGNORE' })).toThrow();
    expect(workingTimeSettingNotices({ ...base, maxAverageWeekMinutes: 2880 })).toContainEqual(expect.stringContaining('44 heures sur douze semaines'));
    expect(workingTimeSettingNotices({ ...base, maxAverageWeekMinutes: 0 })).toContainEqual(expect.stringContaining('douze semaines est désactivé'));
  });
});
