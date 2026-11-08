import { describe, expect, it } from 'vitest';
import { addDays, diffDays, eachDay } from '@/lib/dates';
import { workingTimeContextDays, workingTimeIssues, workingTimeRules, type WorkingTimeShift } from '@/server/domain/working-time';

// Relecture croisée de la vague 3 (constat R2, lot 16) : la fenêtre de
// services voisins lue autour d'un service doit laisser voir toute série de
// jours d'affilée qui dépasse le repère réglé, jusqu'à 31 jours.
const target = '2027-02-15';
const shift = (date: string): WorkingTimeShift => {
  const start = Date.parse(`${date}T06:00:00.000Z`) / 60_000;
  return { id: date, date, start, end: start + 420, workedMinutes: 400, breakMinutes: 20 };
};
/** Série de `length` jours commençant `before` jours avant la cible, lue dans ±`days` jours. */
function detected(maxConsecutiveDays: number, length: number, before: number, days: number) {
  const visible = eachDay(addDays(target, -before), addDays(target, length - before - 1)).filter((date) => Math.abs(diffDays(target, date)) <= days);
  const rules = workingTimeRules({ maxConsecutiveDays, minWeeklyRestMinutes: 0 });
  return workingTimeIssues({ shifts: visible.map(shift), focusIds: new Set([target]), rulesAt: () => rules, timeZoneAt: () => 'UTC' })
    .some((issue) => issue.code === 'consecutive_days');
}

describe('constat R2 (relecture croisée) : fenêtre de lecture des jours d’affilée', () => {
  it('lit douze semaines par défaut, et conserve la marge des autres repères si la moyenne est désactivée', () => {
    expect(workingTimeContextDays([])).toBe(84);
    expect(workingTimeContextDays([{}])).toBe(84);
    expect(workingTimeContextDays([{ maxAverageWeekMinutes: 0 }, {}])).toBe(84);
    expect(workingTimeContextDays([{ maxConsecutiveDays: 12, maxAverageWeekMinutes: 0 }, { maxConsecutiveDays: 6, maxAverageWeekMinutes: 0 }])).toBe(13);
    expect(workingTimeContextDays([{ maxConsecutiveDays: 31, maxAverageWeekMinutes: 0 }])).toBe(32);
    expect(workingTimeContextDays([{ maxConsecutiveDays: 0, maxAverageWeekMinutes: 0 }])).toBe(8);
  });

  it.each([6, 8, 12, 20, 31])('repère %i : toute série d’un jour de trop qui touche le service est signalée, quelle que soit sa position', (max) => {
    const days = workingTimeContextDays([{ maxConsecutiveDays: max }]);
    for (let before = 0; before <= max; before++) expect(detected(max, max + 1, before, days)).toBe(true);
    // Une série juste au repère n'est jamais signalée.
    for (let before = 0; before < max; before++) expect(detected(max, max, before, days)).toBe(false);
  });

  it('l’ancienne fenêtre de huit jours tronquait une série de treize jours pour un repère de 12', () => {
    expect(detected(12, 13, 9, 8)).toBe(false);
    expect(detected(12, 13, 9, workingTimeContextDays([{ maxConsecutiveDays: 12 }]))).toBe(true);
  });
});
