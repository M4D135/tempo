import { tempo } from '@/server/tempo';

// Moteur de calcul de durée d'absence.
// Déterministe et pur : toutes les entrées sont fournies, aucune I/O.
// Granularité : la demi-journée (0,5). Les quantités en jours restent donc
// exactes en arithmétique flottante (multiples de 0,5 = puissances de 2).

export type DayPart = 'FULL' | 'MORNING' | 'AFTERNOON';

export interface ScheduleDay {
  weekday: number; // 1 = lundi … 7 = dimanche
  working: boolean;
  morningWorking: boolean;
  afternoonWorking: boolean;
}

/** Rythme lundi→vendredi, journées complètes. */
export function defaultSchedule(): ScheduleDay[] {
  return tempo('defaultSchedule');
}

export interface DurationInput {
  startDate: string;
  endDate: string;
  startPart: DayPart; // FULL ou AFTERNOON (multi-jours) ; MORNING/AFTERNOON si journée unique
  endPart: DayPart;   // FULL ou MORNING (multi-jours)
  schedule: ScheduleDay[];
  holidays: ReadonlySet<string>; // dates civiles ISO fériées applicables au site
}

export type DayReason = 'worked' | 'weekend' | 'holiday' | 'not_scheduled';

export interface DayBreakdown {
  date: string;
  /** Portion déduite du solde pour ce jour : 0, 0.5 ou 1. */
  charged: number;
  reason: DayReason;
}

export interface DurationResult {
  calendarDays: number;
  /** Quantité déduite, en jours (granularité 0,5). */
  chargedDays: number;
  breakdown: DayBreakdown[];
  holidaysSkipped: string[];
  nonWorkingSkipped: number;
}

export class DurationError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'DurationError';
  }
}

export function validateParts(startDate: string, endDate: string, startPart: DayPart, endPart: DayPart): void {
  tempo('validateParts', { startDate, endDate, startPart, endPart }, DurationError);
}

export function computeDuration(input: DurationInput): DurationResult {
  const { startDate, endDate, startPart, endPart, schedule, holidays } = input;
  return tempo('computeDuration', [{ startDate, endDate, startPart, endPart }, schedule, [...holidays]], DurationError);
}
