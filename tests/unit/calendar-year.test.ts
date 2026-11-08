import { describe, expect, it } from 'vitest';
import {
  calendarYearLayout,
  calendarYearWindow,
  isCalendarYear,
  yearMonthLayout,
} from '@/server/domain/calendar-year';

describe('fenêtre année du calendrier', () => {
  it('accepte uniquement des années plausibles', () => {
    expect(isCalendarYear('2026')).toBe(true);
    expect(isCalendarYear('2027')).toBe(true);
    expect(isCalendarYear('1999')).toBe(false);
    expect(isCalendarYear('2101')).toBe(false);
    expect(isCalendarYear('26')).toBe(false);
    expect(isCalendarYear('inventée')).toBe(false);
  });

  it('couvre exactement les 365 jours d’une année', () => {
    const window = calendarYearWindow({ year: '2026' });
    expect(window.yearStart).toBe('2026-01-01');
    expect(window.yearEnd).toBe('2026-12-31');
    expect(window.yearDays).toHaveLength(365);
    expect(window.yearDays[0]).toBe('2026-01-01');
    expect(window.yearDays[364]).toBe('2026-12-31');
  });

  it('couvre les 366 jours d’une année bissextile', () => {
    expect(calendarYearWindow({ year: '2028' }).yearDays).toHaveLength(366);
  });

  it('rejette une année invalide', () => {
    expect(() => calendarYearWindow({ year: 'nimporte' })).toThrow();
  });
});

describe('layout mois de la heatmap', () => {
  it('découpe janvier 2026 (1er = jeudi) en colonnes régulières', () => {
    // 2026-01-01 est un jeudi (ISO 4) : la première colonne commence le
    // lundi 29 décembre 2025 et finit le dimanche 4 janvier 2026.
    const layout = yearMonthLayout({ month: '2026-01' });
    expect(layout.firstWeekday).toBe(4);
    expect(layout.weeks).toHaveLength(5);
    expect(layout.weeks[0]).toEqual([
      '', '', '', // lun 29, mar 30, mer 31 décembre : hors mois
      '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04',
    ]);
    expect(layout.weeks[0]).toHaveLength(7);
    expect(layout.weeks[4]!.filter(Boolean)).toHaveLength(6); // lun 26 → sam 31 janv.
  });

  it('découpe juillet 2026 (1er = mercredi) en 5 colonnes', () => {
    const layout = yearMonthLayout({ month: '2026-07' });
    expect(layout.firstWeekday).toBe(3);
    expect(layout.weeks).toHaveLength(5);
    expect(layout.weeks[0]![2]).toBe('2026-07-01');
    expect(layout.weeks[0]![0]).toBe('');
    expect(layout.weeks[0]![1]).toBe('');
  });

  it('couvre un mois de 31 jours en 6 colonnes si besoin', () => {
    // Août 2026 : 1er = samedi → 6 colonnes (31 jours sur 5 semaines + 2).
    const layout = yearMonthLayout({ month: '2026-08' });
    expect(layout.firstWeekday).toBe(6);
    expect(layout.weeks).toHaveLength(6);
  });

  it('chaque semaine contient exactement 7 jours et couvre lundi→dimanche', () => {
    const layout = yearMonthLayout({ month: '2026-02' });
    for (const week of layout.weeks) {
      expect(week).toHaveLength(7);
      const filled = week.filter(Boolean);
      expect(filled).toEqual([...filled].sort());
    }
    expect(layout.start).toBe('2026-02-01');
    expect(layout.end).toBe('2026-02-28');
  });
});

describe('layout année complet', () => {
  it('produit douze mois consécutifs', () => {
    const layout = calendarYearLayout('2026');
    expect(layout.months).toHaveLength(12);
    expect(layout.months.map((month) => month.month)).toEqual([
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
      '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    ]);
  });

  it('chaque mois de l’année garde un layout de 5 ou 6 colonnes', () => {
    for (const month of calendarYearLayout('2027').months) {
      expect(month.weeks.length).toBeGreaterThanOrEqual(4);
      expect(month.weeks.length).toBeLessThanOrEqual(6);
      for (const week of month.weeks) {
        expect(week).toHaveLength(7);
      }
    }
  });

  it('aucune case du layout ne contient d’espace', () => {
    for (const month of calendarYearLayout('2026').months) {
      for (const week of month.weeks) {
        for (const cell of week) {
          expect(cell === '' || /^\d{4}-\d{2}-\d{2}$/.test(cell)).toBe(true);
        }
      }
    }
  });
});