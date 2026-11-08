import { describe, expect, it } from 'vitest';
import {
  closeoutYearDue,
  getCurrentPeriod,
  isAnnualPeriodStart,
  parseLeavePeriod,
  periodBoundsForYear,
  periodYearForDate,
} from '@/server/domain/period';

describe('période CP', () => {
  it('utilise le calendrier par défaut', () => {
    expect(getCurrentPeriod({}, '2026-07-28')).toEqual({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
    });
  });

  it('gère une période du 1er juin au 31 mai', () => {
    const settings = { leavePeriod: { startMonth: 6, startDay: 1 } };
    expect(getCurrentPeriod(settings, '2026-05-31')).toEqual({
      periodStart: '2025-06-01',
      periodEnd: '2026-05-31',
    });
    expect(getCurrentPeriod(settings, '2026-06-01')).toEqual({
      periodStart: '2026-06-01',
      periodEnd: '2027-05-31',
    });
  });

  it('refuse implicitement une date impossible', () => {
    expect(parseLeavePeriod({ leavePeriod: { startMonth: 2, startDay: 31 } })).toEqual({
      startMonth: 1,
      startDay: 1,
    });
  });

  it('n’accepte comme début que des jours présents chaque année', () => {
    expect(isAnnualPeriodStart(2, 28)).toBe(true);
    expect(isAnnualPeriodStart(2, 29)).toBe(false);
    expect(isAnnualPeriodStart(4, 30)).toBe(true);
    expect(isAnnualPeriodStart(4, 31)).toBe(false);
    expect(isAnnualPeriodStart(12, 31)).toBe(true);
    expect(isAnnualPeriodStart(0, 1)).toBe(false);
    expect(isAnnualPeriodStart(13, 1)).toBe(false);
    expect(isAnnualPeriodStart(6, 0)).toBe(false);
    expect(isAnnualPeriodStart(6.5, 1)).toBe(false);
    expect(isAnnualPeriodStart(6, 1.5)).toBe(false);
  });

  it('retombe sur l’année civile pour un 29 février ou des réglages illisibles', () => {
    const civil = { startMonth: 1, startDay: 1 };
    expect(parseLeavePeriod({ leavePeriod: { startMonth: 2, startDay: 29 } })).toEqual(civil);
    expect(parseLeavePeriod(null)).toEqual(civil);
    expect(parseLeavePeriod([])).toEqual(civil);
    expect(parseLeavePeriod({ leavePeriod: [6, 1] })).toEqual(civil);
    expect(parseLeavePeriod({ leavePeriod: { startMonth: 'juin', startDay: 1 } })).toEqual(civil);
    expect(parseLeavePeriod({ leavePeriod: { startMonth: 4, startDay: 15 } })).toEqual({ startMonth: 4, startDay: 15 });
  });

  it('borne un exercice par son année de début, veille du début suivant comprise', () => {
    expect(periodBoundsForYear(2026)).toEqual({ periodStart: '2026-01-01', periodEnd: '2026-12-31' });
    expect(periodBoundsForYear(2026, { startMonth: 4, startDay: 15 })).toEqual({
      periodStart: '2026-04-15',
      periodEnd: '2027-04-14',
    });
    // La veille du 1er mars suit le calendrier réel, bissextile ou non.
    expect(periodBoundsForYear(2027, { startMonth: 3, startDay: 1 }).periodEnd).toBe('2028-02-29');
    expect(periodBoundsForYear(2026, { startMonth: 3, startDay: 1 }).periodEnd).toBe('2027-02-28');
  });

  it('refuse des bornes pour une année ou un début invalides', () => {
    expect(() => periodBoundsForYear(2026.5)).toThrow(RangeError);
    expect(() => periodBoundsForYear(0)).toThrow(RangeError);
    expect(() => periodBoundsForYear(9999)).toThrow(RangeError);
    expect(() => periodBoundsForYear(2026, { startMonth: 2, startDay: 29 })).toThrow(RangeError);
  });

  it('rattache une date à l’année de début de son exercice', () => {
    const april = { startMonth: 4, startDay: 15 };
    expect(periodYearForDate('2026-04-14', april)).toBe(2025);
    expect(periodYearForDate('2026-04-15', april)).toBe(2026);
    expect(periodYearForDate('2026-12-31', april)).toBe(2026);
    expect(periodYearForDate('2027-01-10', april)).toBe(2026);
    expect(periodYearForDate('2027-04-14', april)).toBe(2026);
    expect(periodYearForDate('2027-04-15', april)).toBe(2027);
    expect(periodYearForDate('2026-01-01')).toBe(2026);
    expect(periodYearForDate('2026-12-31')).toBe(2026);
    expect(() => periodYearForDate('2026-02-30', april)).toThrow();
    expect(() => periodYearForDate('2026-04-15', { startMonth: 2, startDay: 29 })).toThrow(RangeError);
  });

  it('chaque date appartient à l’exercice dont les bornes la contiennent', () => {
    const june = { startMonth: 6, startDay: 1 };
    for (const date of ['2026-05-31', '2026-06-01', '2026-12-31', '2027-01-01', '2028-02-29']) {
      const { periodStart, periodEnd } = periodBoundsForYear(periodYearForDate(date, june), june);
      expect(periodStart <= date && date <= periodEnd).toBe(true);
    }
  });

  it('ne signale une clôture due que le premier jour du nouvel exercice', () => {
    expect(closeoutYearDue({}, '2027-01-01')).toBe(2026);
    expect(closeoutYearDue({}, '2026-12-31')).toBeNull();
    expect(closeoutYearDue({}, '2027-01-02')).toBeNull();

    const april = { leavePeriod: { startMonth: 4, startDay: 15 } };
    expect(closeoutYearDue(april, '2027-04-15')).toBe(2026);
    expect(closeoutYearDue(april, '2027-04-14')).toBeNull();
    expect(closeoutYearDue(april, '2027-04-16')).toBeNull();
    // Le 1er janvier n’est plus une échéance pour un exercice décalé.
    expect(closeoutYearDue(april, '2027-01-01')).toBeNull();
  });
});
