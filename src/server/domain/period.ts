import { addDays, assertISODate } from '@/lib/dates';

export interface LeavePeriodConfig {
  startMonth: number;
  startDay: number;
}

export const DEFAULT_LEAVE_PERIOD: LeavePeriodConfig = { startMonth: 1, startDay: 1 };

/** Début annuel défini chaque année ; le 29 février n’en est pas un. */
export function isAnnualPeriodStart(month: number, day: number): boolean {
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1) return false;
  return day <= [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function parseLeavePeriod(settings: unknown): LeavePeriodConfig {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return DEFAULT_LEAVE_PERIOD;
  const raw = (settings as Record<string, unknown>).leavePeriod;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_LEAVE_PERIOD;
  const startMonth = Number((raw as Record<string, unknown>).startMonth);
  const startDay = Number((raw as Record<string, unknown>).startDay);
  if (!isAnnualPeriodStart(startMonth, startDay)) return DEFAULT_LEAVE_PERIOD;
  return { startMonth, startDay };
}

/** `year` est l’année de début, y compris pour une date en janvier suivant. */
export function periodBoundsForYear(year: number, config: LeavePeriodConfig = DEFAULT_LEAVE_PERIOD) {
  if (!Number.isInteger(year) || year < 1 || year > 9998 || !isAnnualPeriodStart(config.startMonth, config.startDay)) {
    throw new RangeError('Période annuelle invalide.');
  }
  const suffix = `${String(config.startMonth).padStart(2, '0')}-${String(config.startDay).padStart(2, '0')}`;
  const periodStart = `${String(year).padStart(4, '0')}-${suffix}`;
  const nextPeriodStart = `${String(year + 1).padStart(4, '0')}-${suffix}`;
  return { periodStart, periodEnd: addDays(nextPeriodStart, -1) };
}

export function periodYearForDate(refDate: string, config: LeavePeriodConfig = DEFAULT_LEAVE_PERIOD): number {
  assertISODate(refDate);
  if (!isAnnualPeriodStart(config.startMonth, config.startDay)) throw new RangeError('Période annuelle invalide.');
  const [year, month, day] = refDate.split('-').map(Number);
  return config.startMonth > month || config.startMonth === month && config.startDay > day ? year - 1 : year;
}

export function getCurrentPeriod(
  settings: unknown,
  refDate: string,
): { periodStart: string; periodEnd: string } {
  const config = parseLeavePeriod(settings);
  return periodBoundsForYear(periodYearForDate(refDate, config), config);
}

/** Balayage quotidien : aucune clôture historique implicite après une panne. */
export function closeoutYearDue(settings: unknown, today: string): number | null {
  const config = parseLeavePeriod(settings);
  const current = periodYearForDate(today, config);
  return periodBoundsForYear(current, config).periodStart === today ? current - 1 : null;
}
