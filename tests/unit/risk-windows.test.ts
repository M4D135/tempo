import { describe, expect, it } from 'vitest';
import {
  detectRiskWindows,
  type RiskDayInput,
} from '@/server/domain/risk-windows';

function workedDay(
  date: string,
  overrides: Partial<RiskDayInput> = {},
): RiskDayInput {
  return {
    date,
    scheduled: 10,
    away: 0,
    minimumRequired: 0,
    belowMinimum: false,
    schoolHoliday: false,
    ...overrides,
  };
}

describe('fenêtres d’anticipation — moteur pur', () => {
  it('ne signale rien quand l’équipe est complète', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 1 }));
    expect(detectRiskWindows(days)).toEqual([]);
  });

  it('signale une fenêtre quand la moitié de l’équipe est absente', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 5 }));
    const windows = detectRiskWindows(days);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.start).toBe('2026-08-03');
    expect(windows[0]!.end).toBe('2026-08-05');
    expect(windows[0]!.awayRatioMax).toBe(0.5);
    expect(windows[0]!.scoredDays).toBe(3);
  });

  it('ignore les fenêtres plus courtes que minWindowDays', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 5 }));
    const windows = detectRiskWindows(days, { minWindowDays: 4 });
    expect(windows).toEqual([]);
  });

  it('traverse un week-end sans couper la fenêtre', () => {
    // Mercredi 5 et lundi 10 (week-end 8-9 non travaillés : neutres).
    const days = [
      workedDay('2026-08-05', { away: 6 }),
      workedDay('2026-08-10', { away: 7 }),
    ];
    const windows = detectRiskWindows(days, { minWindowDays: 2 });
    expect(windows).toHaveLength(1);
    expect(windows[0]!.start).toBe('2026-08-05');
    expect(windows[0]!.end).toBe('2026-08-10');
  });

  it('ferme la fenêtre après un trou de jours calmes trop long', () => {
    const days = [
      workedDay('2026-08-03', { away: 6 }),
      workedDay('2026-08-04', { away: 6 }),
      workedDay('2026-08-05', { away: 6 }),
      workedDay('2026-08-06'),
      workedDay('2026-08-07'),
      workedDay('2026-08-08', { scheduled: 0 }), // samedi : neutre
      workedDay('2026-08-09', { scheduled: 0 }), // dimanche : neutre
      workedDay('2026-08-10'),
      workedDay('2026-08-11', { away: 7 }),
      workedDay('2026-08-12', { away: 7 }),
      workedDay('2026-08-13', { away: 7 }),
    ];
    // Du 6 au 10 (3 jours travaillés calmes) : plus que mergeGapDays=2.
    const windows = detectRiskWindows(days, { minWindowDays: 2 });
    expect(windows).toHaveLength(2);
    expect(windows[0]!.end).toBe('2026-08-05');
    expect(windows[1]!.start).toBe('2026-08-11');
  });

  it('fusionne deux segments proches séparés par un jour calme', () => {
    const days = [
      workedDay('2026-08-03', { away: 6 }),
      workedDay('2026-08-04', { away: 0 }), // jour calme isolé
      workedDay('2026-08-05', { away: 7 }),
    ];
    const windows = detectRiskWindows(days, { minWindowDays: 2 });
    expect(windows).toHaveLength(1);
    expect(windows[0]!.start).toBe('2026-08-03');
    expect(windows[0]!.end).toBe('2026-08-05');
  });

  it('rehausse la sévérité quand la couverture minimale n’est pas atteinte', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 4, belowMinimum: true }));
    const [window] = detectRiskWindows(days);
    expect(window!.severity).toBe('haute');
    expect(window!.belowMinimumDays).toBe(3);
    expect(window!.reasons[0]).toContain('couverture minimale');
  });

  it('rehausse la sévérité quand les vacances scolaires couvrent une part notable', () => {
    const days = ['2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23']
      .map((date) => workedDay(date, { away: 6, schoolHoliday: true }));
    const [window] = detectRiskWindows(days, { minWindowDays: 3 });
    expect(window!.severity).toBe('haute');
    expect(window!.schoolHolidayDays).toBe(5);
  });

  it('conserve une sévérité moyenne à 60 % d’absence sans vacances scolaires', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 6 }));
    const [window] = detectRiskWindows(days);
    expect(window!.awayRatioMax).toBe(0.6);
    expect(window!.severity).toBe('moyenne');
  });

  it('classe haute un pic massif même sans vacances scolaires', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 9 }));
    const [window] = detectRiskWindows(days);
    expect(window!.awayRatioMax).toBe(0.9);
    expect(window!.severity).toBe('haute');
  });

  it('classe faible une concentration modérée isolée', () => {
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 5 }));
    const [window] = detectRiskWindows(days);
    expect(window!.severity).toBe('faible');
  });

  it('ignore les jours sans créneau travaillé (fériés)', () => {
    const days = [
      workedDay('2026-08-03', { away: 6 }),
      workedDay('2026-08-04', { scheduled: 0 }),
      workedDay('2026-08-05', { away: 6 }),
    ];
    const windows = detectRiskWindows(days, { minWindowDays: 2 });
    expect(windows).toHaveLength(1);
    expect(windows[0]!.start).toBe('2026-08-03');
    expect(windows[0]!.end).toBe('2026-08-05');
  });

  it('ne signale rien sur une plage vide', () => {
    expect(detectRiskWindows([])).toEqual([]);
  });

  it('signale les jours sous la couverture minimale même sans ratio d’absence élevé', () => {
    // 6 absents sur 10 → ratio 0.6, sous le seuil 0.8 fixé au détecteur,
    // mais la couverture minimale de l'équipe n'est pas atteinte.
    const days = ['2026-08-03', '2026-08-04', '2026-08-05'].map((date) =>
      workedDay(date, { away: 6, belowMinimum: true }));
    const windows = detectRiskWindows(days, { awayRatioThreshold: 0.8 });
    expect(windows).toHaveLength(1);
    expect(windows[0]!.belowMinimumDays).toBe(3);
    expect(windows[0]!.severity).toBe('haute');
  });
});