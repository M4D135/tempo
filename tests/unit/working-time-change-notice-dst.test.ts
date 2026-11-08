import { describe, expect, it } from 'vitest';
import { civilTimeToInstant } from '@/lib/shift-time';
import { parseTeamPlanningSettings, defaultTeamPlanningSettings, simulateTeamPlanning, type PlanningMember, type PlanningShift } from '@/server/domain/team-planning';
import { explainShiftReplacement, type ExchangeShift } from '@/server/domain/shift-exchanges';
import { withinChangeNotice } from '@/server/domain/working-time';

// Relecture croisée de la vague 3 (constat R6, lot 16) : le délai de
// prévenance se compte en jours civils dans le fuseau de l'équipe, pas en
// tranches de 24 heures. La semaine d'un changement d'heure, l'échéance garde
// la même heure d'horloge que l'instant de la modification.
const PARIS = 'Europe/Paris';
const at = (date: string, minute: number) => civilTimeToInstant(date, minute, PARIS);

describe('constat R6 : délai de prévenance compté au calendrier du fuseau de l’équipe', () => {
  it('hors changement d’heure, sept jours civils valent sept fois 24 heures', () => {
    expect(withinChangeNotice(at('2026-10-20', 570), at('2026-10-13', 600), 7, PARIS)).toBe(true);
    expect(withinChangeNotice(at('2026-10-20', 600), at('2026-10-13', 600), 7, PARIS)).toBe(false);
  });

  it('passage à l’heure d’hiver (25/10/2026) : un service à 6 j 23 h 30 d’horloge reste dans le délai', () => {
    // Mardi 20/10 10:00 (UTC+2) → mardi 27/10 09:30 (UTC+1) : 7 j 0 h 30 réels.
    expect(withinChangeNotice(at('2026-10-27', 570), at('2026-10-20', 600), 7, PARIS)).toBe(true);
    expect(withinChangeNotice(at('2026-10-27', 599), at('2026-10-20', 600), 7, PARIS)).toBe(true);
    // L'échéance est mardi 27/10 à 10:00, heure de Paris.
    expect(withinChangeNotice(at('2026-10-27', 600), at('2026-10-20', 600), 7, PARIS)).toBe(false);
  });

  it('passage à l’heure d’été (28/03/2027) : un service à 7 j 0 h 30 d’horloge est hors délai', () => {
    // Mardi 23/03 10:00 (UTC+1) → mardi 30/03 10:30 (UTC+2) : 6 j 23 h 30 réels.
    expect(withinChangeNotice(at('2027-03-30', 630), at('2027-03-23', 600), 7, PARIS)).toBe(false);
    expect(withinChangeNotice(at('2027-03-30', 600), at('2027-03-23', 600), 7, PARIS)).toBe(false);
    expect(withinChangeNotice(at('2027-03-30', 599), at('2027-03-23', 600), 7, PARIS)).toBe(true);
  });

  it('garde la précision de l’instant de la modification et ignore un service déjà commencé', () => {
    const now = new Date(at('2026-10-20', 600).getTime() + 30_000);
    expect(withinChangeNotice(new Date(at('2026-10-27', 600).getTime() + 29_000), now, 7, PARIS)).toBe(true);
    expect(withinChangeNotice(new Date(at('2026-10-27', 600).getTime() + 30_000), now, 7, PARIS)).toBe(false);
    expect(withinChangeNotice(at('2026-10-20', 540), at('2026-10-20', 600), 7, PARIS)).toBe(false);
  });

  it('une heure d’horloge sautée à l’échéance est reportée après le saut, sans erreur', () => {
    // Dimanche 21/03/2027 02:30 n'existe pas le 28/03 : l'échéance passe à 03:00 (UTC+2).
    const now = new Date('2027-03-21T01:30:00.000Z');
    expect(withinChangeNotice(new Date('2027-03-28T00:59:00.000Z'), now, 7, PARIS)).toBe(true);
    expect(withinChangeNotice(new Date('2027-03-28T01:00:00.000Z'), now, 7, PARIS)).toBe(false);
    expect(withinChangeNotice(new Date('2027-03-28T01:29:00.000Z'), now, 7, PARIS)).toBe(false);
  });
});

describe('constat R6 : même échéance civile pour le planning et le remplacement', () => {
  const TEAM = 'team-1';
  const member = (id: string): PlanningMember => ({ id, primaryTeamId: TEAM, memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] });
  const settings = parseTeamPlanningSettings({ ...defaultTeamPlanningSettings('2026-10-01', PARIS), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
    slots: [{ code: 'D', label: 'Journée', startMinute: 570, endMinute: 1050, endDayOffset: 0, breakMinutes: 30 }],
    positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { D: 0 } }], cycle: { anchorDate: '2026-10-01', days: ['D'] } });
  const shift = (id: string, userId: string, date: string, startMinute = 570): PlanningShift => ({ id, teamId: TEAM, userId, date, slotCode: 'D', positionCode: 'GENERAL',
    startMinute, endMinute: startMinute + 480, endDayOffset: 0, breakMinutes: 30, requiredSkillIds: [], timeZone: PARIS, startsAt: at(date, startMinute), endsAt: at(date, startMinute + 480) });
  const notices = (issues: readonly { code: string; date: string }[]) => issues.filter((issue) => issue.code === 'short_notice').map((issue) => issue.date);

  for (const [label, date, now, expected] of [
    ['hiver : mardi 27/10/2026 09:30, modifié le 20/10 à 10:00', '2026-10-27', at('2026-10-20', 600), ['2026-10-27']],
    ['été : mardi 30/03/2027 09:30, modifié le 23/03 à 09:00', '2027-03-30', at('2027-03-23', 540), []],
  ] as const) {
    it(label, () => {
      const sim = simulateTeamPlanning({ teamId: TEAM, start: date, end: date, settings, members: [member('a')], shifts: [shift('d1', 'a', date, 600)],
        changeNotice: { previous: [shift('p1', 'a', date)], publishedDates: new Set([date]), now } });
      expect(notices(sim.issues)).toEqual(expected);
      const published: ExchangeShift = { ...shift('p1', 'a', date), active: true, published: true, version: 1 };
      const replacement = explainShiftReplacement({ shift: published, candidate: { ...member('b'), active: true }, assignments: [published],
        rules: { minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'CYCLE' }, now });
      expect(replacement.issues.some((issue) => issue.code === 'short_notice')).toBe(expected.length > 0);
    });
  }
});
