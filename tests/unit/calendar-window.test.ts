import { describe, expect, it } from 'vitest';
import {
  calendarWindow,
  calendarMultiMonthWindow,
  shiftCalendarMonth,
  isCalendarMonth,
  isCalendarView,
} from '@/server/domain/calendar-window';

describe('fenêtre du calendrier', () => {
  it('reconnaît uniquement les vues proposées', () => {
    expect(isCalendarView('planning')).toBe(true);
    expect(isCalendarView('equipe')).toBe(true);
    expect(isCalendarView('inventee')).toBe(false);
  });

  it('rejette les mois impossibles venant de l’URL', () => {
    expect(isCalendarMonth('2026-08')).toBe(true);
    expect(isCalendarMonth('2026-13')).toBe(false);
    expect(isCalendarMonth('2026-00')).toBe(false);
    expect(isCalendarMonth('inventé')).toBe(false);
  });

  it('garde les vues mensuelles dans le mois demandé', () => {
    const result = calendarWindow({
      month: '2026-08',
      view: 'mois',
      today: '2026-08-12',
    });

    expect(result.visibleStart).toBe('2026-08-01');
    expect(result.visibleEnd).toBe('2026-08-31');
    expect(result.visibleDays).toHaveLength(31);
    expect(result.weekNavigation).toBe(false);
  });

  it('charge les sept jours d’une semaine à cheval sur deux mois', () => {
    const result = calendarWindow({
      month: '2026-08',
      view: 'semaine',
      requestedDay: '2026-08-31',
      today: '2026-07-28',
    });

    expect(result.visibleStart).toBe('2026-08-31');
    expect(result.visibleEnd).toBe('2026-09-06');
    expect(result.visibleDays).toEqual([
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-09-04',
      '2026-09-05',
      '2026-09-06',
    ]);
  });

  it('applique la même semaine complète à la vue équipe compacte', () => {
    const result = calendarWindow({
      month: '2026-12',
      view: 'equipe',
      requestedDay: '2026-12-31',
      today: '2026-07-28',
    });

    expect(result.visibleStart).toBe('2026-12-28');
    expect(result.visibleEnd).toBe('2027-01-03');
    expect(result.visibleDays).toHaveLength(7);
  });

  it('neutralise un jour invalide ou appartenant à un autre mois', () => {
    const result = calendarWindow({
      month: '2026-08',
      view: 'semaine',
      requestedDay: '2026-09-02',
      today: '2026-07-28',
    });

    expect(result.selectedDay).toBeNull();
    expect(result.weekStart).toBe('2026-07-27');
  });

  it('n’ouvre pas le détail lorsqu’une ancre sert seulement à naviguer', () => {
    const result = calendarWindow({
      month: '2026-09',
      view: 'semaine',
      requestedAnchor: '2026-09-03',
      today: '2026-07-28',
    });

    expect(result.anchorDay).toBe('2026-09-03');
    expect(result.selectedDay).toBeNull();
    expect(result.weekStart).toBe('2026-08-31');
    expect(result.weekEnd).toBe('2026-09-06');
  });

  it('affiche tout le trimestre civil contenant le mois choisi', () => {
    const result = calendarWindow({
      month: '2026-11', view: 'trimestre', today: '2026-10-20',
      requestedDay: '2026-12-24',
    });
    expect(result.visibleStart).toBe('2026-10-01');
    expect(result.visibleEnd).toBe('2026-12-31');
    expect(result.visibleDays).toHaveLength(92);
    expect(result.selectedDay).toBe('2026-12-24');
    expect(calendarMultiMonthWindow('2026-11', 3)).toMatchObject({
      months: ['2026-10', '2026-11', '2026-12'],
      previousMonth: '2026-07',
      nextMonth: '2027-01',
    });
  });

  it('inclut le 29 février dans le semestre et exclut les détails hors période', () => {
    const result = calendarWindow({
      month: '2028-04', view: 'semestre', today: '2026-10-20',
      requestedDay: '2028-07-01',
    });
    expect(result.visibleStart).toBe('2028-01-01');
    expect(result.visibleEnd).toBe('2028-06-30');
    expect(result.visibleDays).toHaveLength(182);
    expect(result.visibleDays).toContain('2028-02-29');
    expect(result.selectedDay).toBeNull();
    expect(calendarMultiMonthWindow('2028-02', 6).previousMonth).toBe('2027-07');
  });

  it('déplace les périodes entre années et refuse les mois invalides', () => {
    expect(shiftCalendarMonth('2026-01', -6)).toBe('2025-07');
    expect(shiftCalendarMonth('2026-12', 3)).toBe('2027-03');
    expect(() => shiftCalendarMonth('2026-13', 1)).toThrow();
    expect(() => shiftCalendarMonth('2026-01', 0.5)).toThrow();
    expect(isCalendarView('trimestre')).toBe(true);
    expect(isCalendarView('semestre')).toBe(true);
  });
});
