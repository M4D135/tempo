import { describe, expect, it } from 'vitest';
import {
  availableSchoolHolidayYears,
  isSchoolHolidayZone,
  officialSchoolHolidayPeriods,
  schoolHolidayCatalogStatus,
  schoolHolidayDaysInWindow,
  schoolHolidayPeriodsInWindow,
  validateSchoolHolidayPeriod,
} from '@/server/domain/school-holidays';

describe('catalogue officiel des vacances scolaires', () => {
  it('expose les zones reconnues et rejette les autres', () => {
    expect(isSchoolHolidayZone('A')).toBe(true);
    expect(isSchoolHolidayZone('CORSE')).toBe(true);
    expect(isSchoolHolidayZone('D')).toBe(false);
    expect(isSchoolHolidayZone(null)).toBe(false);
  });

  it('couvre les vacances et le pont scolaire de 2026-2027 dans chaque zone', () => {
    for (const zone of ['A', 'B', 'C', 'CORSE'] as const) {
      const periods = officialSchoolHolidayPeriods(zone, 2026);
      expect(periods.map((period) => period.name)).toEqual([
        'Vacances de la Toussaint',
        'Vacances de Noël',
        'Vacances d’hiver',
        'Vacances de printemps',
        'Pont de l’Ascension',
        'Grandes vacances',
      ]);
      for (const period of periods) {
        expect(period.startDate <= period.endDate).toBe(true);
      }
    }
  });

  it('fait tourner hiver et printemps entre les zones (C puis A puis B en 2026-2027)', () => {
    const winterStart = (zone: 'A' | 'B' | 'C') =>
      officialSchoolHolidayPeriods(zone, 2026).find((period) => period.name === 'Vacances d’hiver')!.startDate;
    expect(winterStart('C') < winterStart('A')).toBe(true);
    expect(winterStart('A') < winterStart('B')).toBe(true);
  });

  it('embarque la Corse 2025-2026 avec sa rentrée décalée', () => {
    expect(availableSchoolHolidayYears('CORSE')).toEqual([2025, 2026]);
    expect(officialSchoolHolidayPeriods('CORSE', 2025)).toContainEqual({
      name: 'Grandes vacances',
      startDate: '2026-07-04',
      endDate: '2026-09-02',
    });
  });

  it('embarque le calendrier national officiellement publié pour 2027-2028', () => {
    expect(availableSchoolHolidayYears('A')).toEqual([2025, 2026, 2027]);
    expect(availableSchoolHolidayYears('B')).toEqual([2025, 2026, 2027]);
    expect(availableSchoolHolidayYears('C')).toEqual([2025, 2026, 2027]);
    expect(officialSchoolHolidayPeriods('CORSE', 2027)).toEqual([]);

    expect(officialSchoolHolidayPeriods('A', 2027)).toEqual([
      { name: 'Vacances de la Toussaint', startDate: '2027-10-23', endDate: '2027-11-07' },
      { name: 'Vacances de Noël', startDate: '2027-12-18', endDate: '2028-01-02' },
      { name: 'Vacances d’hiver', startDate: '2028-02-19', endDate: '2028-03-05' },
      { name: 'Vacances de printemps', startDate: '2028-04-22', endDate: '2028-05-08' },
      { name: 'Pont de l’Ascension', startDate: '2028-05-26', endDate: '2028-05-27' },
      { name: 'Grandes vacances', startDate: '2028-07-04', endDate: '2028-08-31' },
    ]);
  });

  it('prolonge l’été 2026-2027 jusqu’à la veille de la rentrée nationale suivante', () => {
    for (const zone of ['A', 'B', 'C'] as const) {
      expect(officialSchoolHolidayPeriods(zone, 2026).at(-1)).toEqual({
        name: 'Grandes vacances',
        startDate: '2027-07-03',
        endDate: '2027-09-01',
      });
    }
  });

  it('signale durablement la couverture à préparer et les fins d’été provisoires', () => {
    const national = schoolHolidayCatalogStatus('A', '2026-08-26');
    expect(national).toMatchObject({
      targetSchoolYear: 2026,
      latestAvailableYear: 2027,
      targetAvailable: true,
      nextAvailable: true,
      provisionalSummerEnd: false,
    });
    expect(national.source?.url).toMatch(/^https:\/\/www\.legifrance\.gouv\.fr\//);

    const corsica = schoolHolidayCatalogStatus('CORSE', '2026-08-26');
    expect(corsica).toMatchObject({
      targetSchoolYear: 2026,
      latestAvailableYear: 2026,
      targetAvailable: true,
      nextAvailable: false,
      provisionalSummerEnd: true,
    });
    expect(corsica.source?.url).toMatch(/^https:\/\/www\.ac-corse\.fr\//);

    expect(schoolHolidayCatalogStatus('CORSE', '2027-07-01')).toMatchObject({
      targetSchoolYear: 2027,
      targetAvailable: false,
    });
    expect(() => schoolHolidayCatalogStatus('A', '2026-02-31')).toThrow(RangeError);
  });

  it('ne retourne jamais le catalogue lui-même : les appelants ne peuvent pas le muter', () => {
    const periods = officialSchoolHolidayPeriods('A', 2026);
    periods.push({ name: 'Piratée', startDate: '2027-01-01', endDate: '2027-01-02' });
    periods[0].name = 'Piratée aussi';
    expect(officialSchoolHolidayPeriods('A', 2026)).toHaveLength(6);
    expect(officialSchoolHolidayPeriods('A', 2026)[0].name).toBe('Vacances de la Toussaint');
  });
});

describe('validation et fenêtres des périodes', () => {
  it('valide les bornes d’une période manuelle', () => {
    expect(validateSchoolHolidayPeriod({
      name: 'Pont de mai',
      startDate: '2027-05-06',
      endDate: '2027-05-07',
    })).toBeNull();
    expect(validateSchoolHolidayPeriod({
      name: '',
      startDate: '2027-05-06',
      endDate: '2027-05-07',
    })).toContain('Nom');
    expect(validateSchoolHolidayPeriod({
      name: 'Inversée',
      startDate: '2027-05-08',
      endDate: '2027-05-07',
    })).toContain('suivre');
    expect(validateSchoolHolidayPeriod({
      name: 'Date impossible',
      startDate: '2027-02-31',
      endDate: '2027-03-02',
    })).toContain('Dates invalides');
  });

  it('borne les périodes à la fenêtre affichée', () => {
    const periods = [
      { name: 'Vacances d’hiver', startDate: '2026-02-07', endDate: '2026-02-22' },
    ];
    const clipped = schoolHolidayPeriodsInWindow(periods, {
      start: '2026-02-15',
      end: '2026-02-20',
    });
    expect(clipped).toHaveLength(1);
    expect(clipped[0]).toMatchObject({ clippedStart: '2026-02-15', clippedEnd: '2026-02-20' });

    expect(schoolHolidayPeriodsInWindow(periods, {
      start: '2026-03-01',
      end: '2026-03-31',
    })).toHaveLength(0);
  });

  it('indexe chaque jour couvert, sans doublon ni jour hors bornes', () => {
    const days = schoolHolidayDaysInWindow(
      [
        { name: 'Vacances de la Toussaint', startDate: '2026-10-17', endDate: '2026-11-01' },
        { name: 'Recouvrement', startDate: '2026-10-20', endDate: '2026-10-25' },
      ],
      { start: '2026-10-15', end: '2026-11-03' },
    );
    expect(days.get('2026-10-16')).toBeUndefined();
    expect(days.get('2026-10-17')).toBe('Vacances de la Toussaint');
    expect(days.get('2026-11-01')).toBe('Vacances de la Toussaint');
    expect(days.get('2026-11-02')).toBeUndefined();
    // Le premier recouvrement gagne, sans écraser les jours déjà attribués.
    expect(days.get('2026-10-24')).toBe('Vacances de la Toussaint');
    expect(days.size).toBe(16);
  });
});
