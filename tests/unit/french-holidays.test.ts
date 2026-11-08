import { describe, expect, it } from 'vitest';
import {
  FRENCH_HOLIDAY_ZONES,
  frenchHolidays,
  frenchHolidaysForYears,
  isFrenchHolidayZone,
  planFrenchHolidaySync,
  validateHolidayYearRange,
  type ExistingHoliday,
} from '@/server/domain/french-holidays';

describe('catalogue français des jours fériés', () => {
  it('calcule les onze dates métropolitaines dans l’ordre', () => {
    const holidays = frenchHolidays(2026, 'metropole');

    expect(holidays).toHaveLength(11);
    expect(holidays.map((holiday) => holiday.date)).toEqual([
      '2026-01-01',
      '2026-04-06',
      '2026-05-01',
      '2026-05-08',
      '2026-05-14',
      '2026-05-25',
      '2026-07-14',
      '2026-08-15',
      '2026-11-01',
      '2026-11-11',
      '2026-12-25',
    ]);
  });

  it('ajoute les deux jours locaux d’Alsace-Moselle', () => {
    const holidays = frenchHolidays(2026, 'alsace-moselle');

    expect(holidays).toHaveLength(13);
    expect(holidays).toContainEqual({ date: '2026-04-03', name: 'Vendredi saint' });
    expect(holidays).toContainEqual({ date: '2026-12-26', name: '2ème jour de Noël' });
  });

  it.each([
    ['guadeloupe', '2026-05-27'],
    ['guyane', '2026-06-10'],
    ['la-reunion', '2026-12-20'],
    ['martinique', '2026-05-22'],
    ['mayotte', '2026-04-27'],
    ['saint-barthelemy', '2026-10-09'],
    ['saint-martin', '2026-05-28'],
  ] as const)('ajoute l’abolition de l’esclavage pour %s', (zone, date) => {
    expect(frenchHolidays(2026, zone)).toContainEqual({
      date,
      name: 'Abolition de l’esclavage',
    });
  });

  it('expose uniquement les zones prises en charge', () => {
    expect(FRENCH_HOLIDAY_ZONES).toHaveLength(13);
    expect(isFrenchHolidayZone('metropole')).toBe(true);
    expect(isFrenchHolidayZone('ile-de-france')).toBe(false);
    expect(() => frenchHolidays(2026, 'inconnue' as 'metropole')).toThrow(
      'Zone française inconnue',
    );
  });

  it('génère plusieurs années sans doublon ni dépendance à la date courante', () => {
    const first = frenchHolidaysForYears({ startYear: 2025, endYear: 2027 }, 'metropole');
    const second = frenchHolidaysForYears({ startYear: 2025, endYear: 2027 }, 'metropole');

    expect(first).toEqual(second);
    expect(first).toHaveLength(33);
    expect(new Set(first.map((holiday) => holiday.date)).size).toBe(33);
    expect(first[0]?.date).toBe('2025-01-01');
    expect(first.at(-1)?.date).toBe('2027-12-25');
  });

  it('borne explicitement la génération', () => {
    expect(validateHolidayYearRange({ startYear: 1999, endYear: 2000 })).toContain('2000');
    expect(validateHolidayYearRange({ startYear: 2027, endYear: 2026 })).toContain('fin');
    expect(validateHolidayYearRange({ startYear: 2026, endYear: 2031 })).toContain('5 années');
    expect(validateHolidayYearRange({ startYear: 2026, endYear: 2030 })).toBeNull();
    expect(() => frenchHolidays(2101)).toThrow(RangeError);
  });
});

describe('plan de synchronisation du catalogue', () => {
  const existing = (
    id: string,
    date: string,
    name: string,
    source: ExistingHoliday['source'],
  ): ExistingHoliday => ({ id, date, name, source });

  it('compte exactement créations, corrections, inchangés et retraits', () => {
    const expected = frenchHolidays(2026, 'metropole');
    const rows: ExistingHoliday[] = [
      existing('same', '2026-01-01', '1er janvier', 'OFFICIAL_FR'),
      existing('legacy', '2026-05-01', 'Fête du Travail', 'MANUAL'),
      existing('stale', '2026-12-26', '2ème jour de Noël', 'OFFICIAL_FR'),
      existing('bridge', '2026-05-15', 'Pont offert', 'MANUAL'),
    ];

    const plan = planFrenchHolidaySync(
      rows,
      expected,
      { startYear: 2026, endYear: 2026 },
    );

    expect(plan.create).toHaveLength(9);
    expect(plan.update).toEqual([
      { id: 'legacy', date: '2026-05-01', name: '1er mai' },
    ]);
    expect(plan.unchanged.map((holiday) => holiday.id)).toEqual(['same']);
    expect(plan.remove.map((holiday) => holiday.id)).toEqual(['stale']);
    expect(plan.conflicts).toHaveLength(0);
  });

  it('refuse d’écraser un jour manuel différent sur une date officielle', () => {
    const plan = planFrenchHolidaySync(
      [existing('manual', '2026-07-14', 'Journée société', 'MANUAL')],
      frenchHolidays(2026),
      { startYear: 2026, endYear: 2026 },
    );

    expect(plan.conflicts.map((holiday) => holiday.id)).toEqual(['manual']);
  });

  it('ne retire pas un jour manuel dont le nom ressemble à un férié hors de sa date', () => {
    const plan = planFrenchHolidaySync(
      [existing('custom', '2026-06-01', 'Noël', 'MANUAL')],
      frenchHolidays(2026),
      { startYear: 2026, endYear: 2026 },
    );

    expect(plan.remove).toHaveLength(0);
  });
});
