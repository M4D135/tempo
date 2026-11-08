// Moteur de calcul de durée d'absence.
// Déterministe et pur : toutes les entrées sont fournies, aucune I/O.
// Granularité : la demi-journée (0,5). Les quantités en jours restent donc
// exactes en arithmétique flottante (multiples de 0,5 = puissances de 2).

import { eachDay, isoWeekday } from '@/lib/dates';

export type DayPart = 'FULL' | 'MORNING' | 'AFTERNOON';

export interface ScheduleDay {
  weekday: number; // 1 = lundi … 7 = dimanche
  working: boolean;
  morningWorking: boolean;
  afternoonWorking: boolean;
}

/** Rythme lundi→vendredi, journées complètes. */
export function defaultSchedule(): ScheduleDay[] {
  return [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    working: weekday <= 5,
    morningWorking: weekday <= 5,
    afternoonWorking: weekday <= 5,
  }));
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
  if (endDate < startDate) {
    throw new DurationError('invalid_range', 'La date de fin est antérieure à la date de début.');
  }
  if (startDate === endDate) {
    const ok =
      (startPart === 'FULL' && endPart === 'FULL') ||
      (startPart === 'MORNING' && endPart === 'MORNING') ||
      (startPart === 'AFTERNOON' && endPart === 'AFTERNOON');
    if (!ok) {
      throw new DurationError('invalid_parts', 'Combinaison de demi-journées impossible sur une journée unique.');
    }
  } else {
    if (startPart === 'MORNING') {
      throw new DurationError('invalid_parts', 'Un congé de plusieurs jours ne peut pas commencer par « matin uniquement ».');
    }
    if (endPart === 'AFTERNOON') {
      throw new DurationError('invalid_parts', 'Un congé de plusieurs jours ne peut pas finir par « après-midi uniquement ».');
    }
  }
}

export function computeDuration(input: DurationInput): DurationResult {
  const { startDate, endDate, startPart, endPart, holidays } = input;
  validateParts(startDate, endDate, startPart, endPart);

  const byWeekday = new Map(input.schedule.map((d) => [d.weekday, d]));
  const days = eachDay(startDate, endDate);
  const breakdown: DayBreakdown[] = [];
  const holidaysSkipped: string[] = [];
  let nonWorkingSkipped = 0;
  let charged = 0;

  for (const date of days) {
    const weekday = isoWeekday(date);
    const sched = byWeekday.get(weekday);
    const isFirst = date === startDate;
    const isLast = date === endDate;

    if (holidays.has(date)) {
      breakdown.push({ date, charged: 0, reason: 'holiday' });
      holidaysSkipped.push(date);
      continue;
    }
    if (!sched || !sched.working) {
      const reason: DayReason = weekday >= 6 ? 'weekend' : 'not_scheduled';
      breakdown.push({ date, charged: 0, reason });
      nonWorkingSkipped++;
      continue;
    }

    // Demi-journées demandées pour ce jour précis
    let wantMorning = true;
    let wantAfternoon = true;
    if (isFirst && startPart === 'AFTERNOON') wantMorning = false;
    if (isFirst && isLast && startPart === 'MORNING') wantAfternoon = false;
    if (isLast && endPart === 'MORNING') wantAfternoon = false;

    // Croisement avec le rythme de travail (temps partiel à la demi-journée)
    const morning = wantMorning && sched.morningWorking ? 0.5 : 0;
    const afternoon = wantAfternoon && sched.afternoonWorking ? 0.5 : 0;
    const portion = morning + afternoon;

    if (portion === 0) {
      breakdown.push({ date, charged: 0, reason: 'not_scheduled' });
      nonWorkingSkipped++;
    } else {
      breakdown.push({ date, charged: portion, reason: 'worked' });
      charged += portion;
    }
  }

  return {
    calendarDays: days.length,
    chargedDays: charged,
    breakdown,
    holidaysSkipped,
    nonWorkingSkipped,
  };
}
