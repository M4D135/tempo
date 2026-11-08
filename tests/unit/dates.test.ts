import { describe, expect, it } from 'vitest';
import {
  addDays, diffDays, easterSunday, eachDay, formatDaysFr, formatRangeFr,
  fromOrdinal, isValidISODate, isoWeekday, rangesOverlap, toOrdinal,
} from '@/lib/dates';
import { frenchHolidays } from '@/server/domain/french-holidays';

describe('dates civiles', () => {
  it('valide les dates ISO', () => {
    expect(isValidISODate('2026-02-28')).toBe(true);
    expect(isValidISODate('2026-02-30')).toBe(false);
    expect(isValidISODate('2024-02-29')).toBe(true); // bissextile
    expect(isValidISODate('2026-13-01')).toBe(false);
    expect(isValidISODate('26-01-01')).toBe(false);
  });

  it('ordinal aller-retour', () => {
    for (const d of ['1970-01-01', '2000-02-29', '2026-07-24', '2099-12-31']) {
      expect(fromOrdinal(toOrdinal(d))).toBe(d);
    }
    expect(toOrdinal('1970-01-01')).toBe(0);
  });

  it('addDays traverse mois et années', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
  });

  it('diffDays et eachDay', () => {
    expect(diffDays('2026-07-01', '2026-07-31')).toBe(30);
    expect(eachDay('2026-07-30', '2026-08-02')).toEqual([
      '2026-07-30', '2026-07-31', '2026-08-01', '2026-08-02',
    ]);
    expect(() => eachDay('2026-08-02', '2026-07-30')).toThrow();
  });

  it('jour de semaine ISO', () => {
    expect(isoWeekday('2026-07-24')).toBe(5); // vendredi
    expect(isoWeekday('2026-07-25')).toBe(6); // samedi
    expect(isoWeekday('2026-07-26')).toBe(7); // dimanche
    expect(isoWeekday('2026-07-27')).toBe(1); // lundi
  });

  it('chevauchement de périodes', () => {
    expect(rangesOverlap('2026-07-01', '2026-07-10', '2026-07-10', '2026-07-20')).toBe(true);
    expect(rangesOverlap('2026-07-01', '2026-07-09', '2026-07-10', '2026-07-20')).toBe(false);
  });

  it('Pâques (Meeus-Butcher)', () => {
    expect(easterSunday(2024)).toBe('2024-03-31');
    expect(easterSunday(2025)).toBe('2025-04-20');
    expect(easterSunday(2026)).toBe('2026-04-05');
    expect(easterSunday(2027)).toBe('2027-03-28');
  });

  it('jours fériés français', () => {
    const h = frenchHolidays(2026);
    expect(h).toHaveLength(11);
    const dates = h.map((x) => x.date);
    expect(dates).toContain('2026-04-06'); // lundi de Pâques
    expect(dates).toContain('2026-05-14'); // Ascension
    expect(dates).toContain('2026-05-25'); // lundi de Pentecôte
    expect(dates).toContain('2026-07-14');
  });

  it('formatage français', () => {
    expect(formatDaysFr(1)).toBe('1 jour');
    expect(formatDaysFr(1.5)).toBe('1,5 jour');
    expect(formatDaysFr(2)).toBe('2 jours');
    expect(formatRangeFr('2026-03-03', '2026-03-03')).toMatch(/^le 3 mars 2026$/);
    expect(formatRangeFr('2026-03-03', '2026-03-07')).toMatch(/^du 3 mars 2026 au 7 mars 2026$/);
  });
});
