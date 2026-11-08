import { describe, expect, it } from 'vitest';
import { computeDuration, defaultSchedule, DurationError, type ScheduleDay } from '@/server/domain/duration';

const noHolidays = new Set<string>();

// Semaine du lundi 2026-07-20 au dimanche 2026-07-26.
// 2026-07-14 (mardi) est férié.

function partTimeNoWednesday(): ScheduleDay[] {
  return defaultSchedule().map((d) =>
    d.weekday === 3 ? { ...d, working: false, morningWorking: false, afternoonWorking: false } : d,
  );
}

describe('calcul de durée', () => {
  it('une journée complète travaillée = 1 jour', () => {
    const r = computeDuration({
      startDate: '2026-07-20', endDate: '2026-07-20',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(1);
    expect(r.calendarDays).toBe(1);
  });

  it('demi-journée matin et après-midi = 0,5', () => {
    for (const part of ['MORNING', 'AFTERNOON'] as const) {
      const r = computeDuration({
        startDate: '2026-07-20', endDate: '2026-07-20',
        startPart: part, endPart: part,
        schedule: defaultSchedule(), holidays: noHolidays,
      });
      expect(r.chargedDays).toBe(0.5);
    }
  });

  it('semaine complète = 5 jours travaillés sur 7 calendaires', () => {
    const r = computeDuration({
      startDate: '2026-07-20', endDate: '2026-07-26',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(5);
    expect(r.calendarDays).toBe(7);
    expect(r.nonWorkingSkipped).toBe(2);
  });

  it('vendredi → mardi avec week-end non travaillé = 3 jours (scénario 2)', () => {
    const r = computeDuration({
      startDate: '2026-07-24', endDate: '2026-07-28',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(3); // ven, lun, mar
  });

  it('jour férié au milieu non déduit (scénario 3)', () => {
    const r = computeDuration({
      startDate: '2026-07-13', endDate: '2026-07-15',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(), holidays: new Set(['2026-07-14']),
    });
    expect(r.chargedDays).toBe(2);
    expect(r.holidaysSkipped).toEqual(['2026-07-14']);
  });

  it('temps partiel sans mercredi : mercredi non déduit (scénario 4)', () => {
    const r = computeDuration({
      startDate: '2026-07-20', endDate: '2026-07-24',
      startPart: 'FULL', endPart: 'FULL',
      schedule: partTimeNoWednesday(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(4); // lun, mar, jeu, ven
  });

  it('début en après-midi et fin en matinée', () => {
    const r = computeDuration({
      startDate: '2026-07-20', endDate: '2026-07-22',
      startPart: 'AFTERNOON', endPart: 'MORNING',
      schedule: defaultSchedule(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(2); // 0,5 + 1 + 0,5
  });

  it('période traversant deux années', () => {
    const r = computeDuration({
      startDate: '2026-12-28', endDate: '2027-01-05',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(),
      holidays: new Set(['2026-12-25', '2027-01-01']),
    });
    // lun 28, mar 29, mer 30, jeu 31, [ven 1er férié], sam, dim, lun 4, mar 5
    expect(r.chargedDays).toBe(6);
  });

  it('demi-journée sur un rythme où la matinée n’est pas travaillée = 0', () => {
    const morningOff = defaultSchedule().map((d) =>
      d.weekday === 1 ? { ...d, morningWorking: false } : d,
    );
    const r = computeDuration({
      startDate: '2026-07-20', endDate: '2026-07-20',
      startPart: 'MORNING', endPart: 'MORNING',
      schedule: morningOff, holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(0);
  });

  it('rejette les combinaisons impossibles', () => {
    expect(() =>
      computeDuration({
        startDate: '2026-07-20', endDate: '2026-07-22',
        startPart: 'MORNING', endPart: 'FULL',
        schedule: defaultSchedule(), holidays: noHolidays,
      }),
    ).toThrow(DurationError);
    expect(() =>
      computeDuration({
        startDate: '2026-07-20', endDate: '2026-07-22',
        startPart: 'FULL', endPart: 'AFTERNOON',
        schedule: defaultSchedule(), holidays: noHolidays,
      }),
    ).toThrow(DurationError);
    expect(() =>
      computeDuration({
        startDate: '2026-07-22', endDate: '2026-07-20',
        startPart: 'FULL', endPart: 'FULL',
        schedule: defaultSchedule(), holidays: noHolidays,
      }),
    ).toThrow(DurationError);
    expect(() =>
      computeDuration({
        startDate: '2026-07-20', endDate: '2026-07-20',
        startPart: 'MORNING', endPart: 'AFTERNOON',
        schedule: defaultSchedule(), holidays: noHolidays,
      }),
    ).toThrow(DurationError);
  });

  it('week-end complet = 0 jour déduit', () => {
    const r = computeDuration({
      startDate: '2026-07-25', endDate: '2026-07-26',
      startPart: 'FULL', endPart: 'FULL',
      schedule: defaultSchedule(), holidays: noHolidays,
    });
    expect(r.chargedDays).toBe(0);
  });
});
