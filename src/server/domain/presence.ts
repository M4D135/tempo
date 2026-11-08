// Lecture pure d'un créneau de présence pour le tableau de bord.
// Une demande en attente reste une présence avec signal « tentative » ;
// une annulation/réduction en attente conserve l'absence approuvée d'origine.

import { isoWeekday } from '@/lib/dates';
import type { DayPart, ScheduleDay } from '@/server/domain/duration';

export type PresenceHalf = 'MORNING' | 'AFTERNOON';
export type PresenceState = 'not_scheduled' | 'present' | 'tentative' | 'away';
export type CalendarPresenceState = PresenceState | 'outside_membership';

export interface PresenceRequest {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  status: string;
}

export interface PresenceMember {
  activeStart: string;
  activeEnd: string;
  schedule: readonly ScheduleDay[] | null | undefined;
  requests: readonly PresenceRequest[];
  /** Dates fériées propres au calendrier du site de cette personne. */
  holidays?: ReadonlySet<string>;
  plannedHalves?: Record<string, Partial<Record<PresenceHalf, boolean>>>;
}

export interface PresenceHalfSummary {
  scheduled: number;
  away: number;
  tentative: number;
  present: number;
}

const CONFIRMED_AWAY_STATUSES = new Set([
  'APPROVED',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
]);
const TENTATIVE_STATUSES = new Set(['PENDING', 'CHANGES_REQUESTED']);

export function requestCoversHalf(
  request: Pick<PresenceRequest, 'startDate' | 'endDate' | 'startPart' | 'endPart'>,
  date: string,
  half: PresenceHalf,
): boolean {
  if (date < request.startDate || date > request.endDate) return false;
  if (request.startDate === request.endDate) {
    return request.startPart === 'FULL' || request.startPart === half;
  }
  if (date === request.startDate && request.startPart === 'AFTERNOON') {
    return half === 'AFTERNOON';
  }
  if (date === request.endDate && request.endPart === 'MORNING') {
    return half === 'MORNING';
  }
  return true;
}

export function isScheduledHalf(
  schedule: readonly ScheduleDay[] | null | undefined,
  date: string,
  half: PresenceHalf,
): boolean {
  if (!schedule || schedule.length === 0) return isoWeekday(date) <= 5;
  const day = schedule.find((item) => item.weekday === isoWeekday(date));
  if (!day?.working) return false;
  return half === 'MORNING' ? day.morningWorking : day.afternoonWorking;
}

export function classifyPresenceHalf(input: {
  schedule: readonly ScheduleDay[] | null | undefined;
  requests: readonly PresenceRequest[];
  date: string;
  half: PresenceHalf;
  nonWorking?: boolean;
  scheduled?: boolean;
}): PresenceState {
  if (input.scheduled === false) return 'not_scheduled';
  if (input.scheduled === undefined && (input.nonWorking || !isScheduledHalf(input.schedule, input.date, input.half))) return 'not_scheduled';
  const matching = input.requests.filter((request) =>
    requestCoversHalf(request, input.date, input.half),
  );
  if (matching.some((request) => CONFIRMED_AWAY_STATUSES.has(request.status))) return 'away';
  if (matching.some((request) => TENTATIVE_STATUSES.has(request.status))) return 'tentative';
  return 'present';
}

/**
 * Lecture d'un créneau dans un calendrier d'équipe.
 *
 * Cette variante ajoute les deux dimensions que le simple rythme individuel ne
 * peut pas connaître : la période exacte de rattachement et les journées
 * collectivement non travaillées (fériés). Elle sert de source commune aux vues
 * compactes et au détail quotidien.
 */
export function classifyCalendarPresenceHalf(input: {
  activeStart: string;
  activeEnd: string;
  schedule: readonly ScheduleDay[] | null | undefined;
  requests: readonly PresenceRequest[];
  date: string;
  half: PresenceHalf;
  nonWorking?: boolean;
  scheduled?: boolean;
}): CalendarPresenceState {
  if (input.date < input.activeStart || input.date > input.activeEnd) {
    return 'outside_membership';
  }
  return classifyPresenceHalf({
    schedule: input.schedule,
    requests: input.requests,
    date: input.date,
    half: input.half,
    nonWorking: input.nonWorking,
    scheduled: input.scheduled,
  });
}

/**
 * Compte une demi-journée sans assimiler « non planifié » à « présent ».
 * Les rattachements d'équipe sont inclusifs et les jours fériés peuvent
 * neutraliser le créneau entier.
 */
export function summarizePresenceHalf(input: {
  members: readonly PresenceMember[];
  date: string;
  half: PresenceHalf;
  nonWorking?: boolean;
}): PresenceHalfSummary {
  if (input.nonWorking) {
    return { scheduled: 0, away: 0, tentative: 0, present: 0 };
  }

  let scheduled = 0;
  let away = 0;
  let tentative = 0;
  for (const member of input.members) {
    if (input.date < member.activeStart || input.date > member.activeEnd) continue;
    const state = classifyPresenceHalf({
      schedule: member.schedule,
      requests: member.requests,
      date: input.date,
      half: input.half,
      nonWorking: member.holidays?.has(input.date),
      scheduled: member.plannedHalves?.[input.date]?.[input.half],
    });
    if (state === 'not_scheduled') continue;
    scheduled += 1;
    if (state === 'away') away += 1;
    if (state === 'tentative') tentative += 1;
  }

  return {
    scheduled,
    away,
    tentative,
    // Une demande en attente est signalée mais ne retire pas la présence.
    present: scheduled - away,
  };
}
