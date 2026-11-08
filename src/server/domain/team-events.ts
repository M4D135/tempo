import {
  addDays,
  assertISODate,
  diffDays,
  isValidISODate,
  rangesOverlap,
} from '@/lib/dates';
import {
  DurationError,
  validateParts,
  type DayPart,
} from '@/server/domain/duration';

export const TEAM_EVENT_RECURRENCES = [
  'NONE',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
] as const;

// Limite technique anti-saturation, indépendante des règles métier du tenant.
const MAX_TEAM_EVENT_SPAN_DAYS = 366;

export type TeamEventRecurrence = (typeof TEAM_EVENT_RECURRENCES)[number];

export interface TeamEventInput {
  teamId: string;
  eventTypeId: string;
  reminderOptionId?: string | null;
  title: string;
  description?: string | null;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  recurrence: TeamEventRecurrence;
  recurrenceInterval: number;
  recurrenceUntil?: string | null;
}

export interface NormalizedTeamEventInput extends TeamEventInput {
  description: string | null;
  recurrenceUntil: string | null;
  reminderOptionId: string | null;
}

export interface TeamEventRecurrenceSpec {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  recurrence: TeamEventRecurrence;
  recurrenceInterval: number;
  recurrenceUntil: string | null;
}

export interface TeamEventOccurrence {
  occurrenceIndex: number;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export interface TeamEventTypeInput {
  label: string;
  emoji: string;
  color: string;
  active: boolean;
  sortOrder: number;
}

export interface TeamEventReminderOptionInput {
  daysBefore: number;
  label: string;
  active: boolean;
  sortOrder: number;
}

export class TeamEventValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TeamEventValidationError';
  }
}

function validCivilDate(value: string, code: string, label: string): string {
  try {
    return assertISODate(value);
  } catch {
    throw new TeamEventValidationError(code, `${label} est invalide.`);
  }
}

function validateRecurrenceSpec(input: TeamEventRecurrenceSpec): void {
  validCivilDate(input.startDate, 'invalid_event_start', 'La date de début');
  validCivilDate(input.endDate, 'invalid_event_end', 'La date de fin');
  if (input.recurrenceUntil) {
    validCivilDate(
      input.recurrenceUntil,
      'invalid_event_recurrence_until',
      'La fin de récurrence',
    );
    if (input.recurrenceUntil < input.startDate) {
      throw new TeamEventValidationError(
        'invalid_event_recurrence_until',
        'La fin de récurrence doit être postérieure ou égale au premier événement.',
      );
    }
  }
  if (!TEAM_EVENT_RECURRENCES.includes(input.recurrence)) {
    throw new TeamEventValidationError(
      'invalid_event_recurrence',
      'La récurrence est inconnue.',
    );
  }
  if (
    !Number.isInteger(input.recurrenceInterval)
    || input.recurrenceInterval < 1
    || input.recurrenceInterval > 12
  ) {
    throw new TeamEventValidationError(
      'invalid_event_recurrence_interval',
      'L’intervalle de récurrence doit être compris entre 1 et 12.',
    );
  }
  const spanDays = diffDays(input.startDate, input.endDate);
  if (spanDays > MAX_TEAM_EVENT_SPAN_DAYS) {
    throw new TeamEventValidationError(
      'event_span_too_long',
      'Un événement ne peut pas couvrir plus de 366 jours.',
    );
  }
  if (input.recurrence !== 'NONE') {
    // 28/365 sont les cadences civiles minimales possibles. Une occurrence
    // doit finir avant la suivante pour éviter des milliers de chevauchements.
    const minimumCadenceDays = input.recurrence === 'WEEKLY'
      ? 7 * input.recurrenceInterval
      : input.recurrence === 'MONTHLY'
        ? 28 * input.recurrenceInterval
        : 365 * input.recurrenceInterval;
    if (spanDays >= minimumCadenceDays) {
      throw new TeamEventValidationError(
        'overlapping_event_recurrence',
        'La durée de l’événement doit être plus courte que sa fréquence de répétition.',
      );
    }
  }
  try {
    validateParts(
      input.startDate,
      input.endDate,
      input.startPart,
      input.endPart,
    );
  } catch (error) {
    if (error instanceof DurationError) {
      throw new TeamEventValidationError(
        `event_${error.code}`,
        error.message.replace('congé', 'événement'),
      );
    }
    throw error;
  }
}

export function normalizeTeamEventInput(
  input: TeamEventInput,
): NormalizedTeamEventInput {
  const teamId = input.teamId.trim();
  if (!teamId) {
    throw new TeamEventValidationError(
      'missing_event_team',
      'Une activité est requise.',
    );
  }
  const eventTypeId = input.eventTypeId.trim();
  if (!eventTypeId) {
    throw new TeamEventValidationError(
      'missing_event_type',
      'Un type d’événement est requis.',
    );
  }
  const reminderOptionId = input.reminderOptionId?.trim() || null;
  const title = input.title.trim();
  if (!title || title.length > 120) {
    throw new TeamEventValidationError(
      'invalid_event_title',
      'Le titre doit contenir entre 1 et 120 caractères.',
    );
  }
  const description = input.description?.trim() || null;
  if (description && description.length > 2_000) {
    throw new TeamEventValidationError(
      'invalid_event_description',
      'La description ne peut pas dépasser 2 000 caractères.',
    );
  }
  const recurrenceUntil = input.recurrenceUntil?.trim() || null;
  const recurrenceInterval = input.recurrence === 'NONE'
    ? 1
    : input.recurrenceInterval;
  const spec = {
    startDate: input.startDate,
    endDate: input.endDate,
    startPart: input.startPart,
    endPart: input.endPart,
    recurrence: input.recurrence,
    recurrenceInterval,
    recurrenceUntil: input.recurrence === 'NONE' ? null : recurrenceUntil,
  };
  validateRecurrenceSpec(spec);

  return {
    ...spec,
    teamId,
    eventTypeId,
    reminderOptionId,
    title,
    description,
  };
}

function normalizedLabel(value: string, maximum: number): string {
  const label = value.trim();
  if (!label || label.length > maximum) {
    throw new TeamEventValidationError(
      'invalid_event_config_label',
      `Le libellé doit contenir entre 1 et ${maximum} caractères.`,
    );
  }
  return label;
}

function normalizedSortOrder(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new TeamEventValidationError(
      'invalid_event_config_order',
      'L’ordre doit être un entier compris entre 0 et 10 000.',
    );
  }
  return value;
}

export function normalizeTeamEventTypeInput(
  input: TeamEventTypeInput,
): TeamEventTypeInput {
  const emoji = input.emoji.trim();
  if (!emoji || emoji.length > 16) {
    throw new TeamEventValidationError(
      'invalid_event_type_emoji',
      'Le pictogramme doit contenir entre 1 et 16 caractères.',
    );
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(input.color)) {
    throw new TeamEventValidationError(
      'invalid_event_type_color',
      'La couleur doit être au format hexadécimal.',
    );
  }
  return {
    label: normalizedLabel(input.label, 80),
    emoji,
    color: input.color.toUpperCase(),
    active: input.active,
    sortOrder: normalizedSortOrder(input.sortOrder),
  };
}

export function normalizeTeamEventReminderOptionInput(
  input: TeamEventReminderOptionInput,
): TeamEventReminderOptionInput {
  if (
    !Number.isInteger(input.daysBefore)
    || input.daysBefore < 0
    || input.daysBefore > 366
  ) {
    throw new TeamEventValidationError(
      'invalid_event_reminder_days',
      'Le délai doit être un nombre entier compris entre 0 et 366 jours.',
    );
  }
  return {
    daysBefore: input.daysBefore,
    label: normalizedLabel(input.label, 80),
    active: input.active,
    sortOrder: normalizedSortOrder(input.sortOrder),
  };
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function civilDaysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Ajoute des mois en conservant l'ancre, puis pince au dernier jour existant. */
function addMonthsClamped(anchor: string, months: number): string {
  validCivilDate(anchor, 'invalid_event_start', 'La date de début');
  const [year, month, day] = anchor.split('-').map(Number);
  const absoluteMonth = year * 12 + month - 1 + months;
  const targetYear = Math.floor(absoluteMonth / 12);
  const targetMonth = absoluteMonth - targetYear * 12 + 1;
  const targetDay = Math.min(day, civilDaysInMonth(targetYear, targetMonth));
  return [
    String(targetYear).padStart(4, '0'),
    String(targetMonth).padStart(2, '0'),
    String(targetDay).padStart(2, '0'),
  ].join('-');
}

function monthsBetween(a: string, b: string): number {
  const [aYear, aMonth] = a.split('-').map(Number);
  const [bYear, bMonth] = b.split('-').map(Number);
  return (bYear - aYear) * 12 + bMonth - aMonth;
}

function occurrenceStartAt(
  input: TeamEventRecurrenceSpec,
  occurrenceIndex: number,
): string | null {
  if (occurrenceIndex === 0 || input.recurrence === 'NONE') {
    return input.startDate;
  }
  if (input.recurrence === 'WEEKLY') {
    const date = addDays(
      input.startDate,
      occurrenceIndex * input.recurrenceInterval * 7,
    );
    return isValidISODate(date) ? date : null;
  }
  const unitMonths = input.recurrence === 'MONTHLY' ? 1 : 12;
  const date = addMonthsClamped(
    input.startDate,
    occurrenceIndex * input.recurrenceInterval * unitMonths,
  );
  return isValidISODate(date) ? date : null;
}

function firstCandidateIndex(
  input: TeamEventRecurrenceSpec,
  earliestStart: string,
): number {
  if (input.recurrence === 'NONE' || earliestStart <= input.startDate) return 0;
  if (input.recurrence === 'WEEKLY') {
    const step = input.recurrenceInterval * 7;
    return Math.max(0, Math.floor(diffDays(input.startDate, earliestStart) / step) - 1);
  }
  const unitMonths = input.recurrence === 'MONTHLY' ? 1 : 12;
  const step = input.recurrenceInterval * unitMonths;
  return Math.max(
    0,
    Math.floor(monthsBetween(input.startDate, earliestStart) / step) - 1,
  );
}

const MAX_OCCURRENCES_PER_WINDOW = 10_000;

/**
 * Déplie une série uniquement dans la fenêtre civile demandée. La durée et
 * les demi-journées de l'événement d'origine sont conservées.
 */
export function generateTeamEventOccurrences(
  input: TeamEventRecurrenceSpec,
  window: { start: string; end: string },
): TeamEventOccurrence[] {
  validateRecurrenceSpec(input);
  validCivilDate(window.start, 'invalid_event_window', 'Le début de fenêtre');
  validCivilDate(window.end, 'invalid_event_window', 'La fin de fenêtre');
  if (window.end < window.start) {
    throw new TeamEventValidationError(
      'invalid_event_window',
      'La fenêtre d’affichage est inversée.',
    );
  }

  const durationDays = diffDays(input.startDate, input.endDate);
  const earliestStart = addDays(window.start, -durationDays);
  let occurrenceIndex = firstCandidateIndex(input, earliestStart);
  const occurrences: TeamEventOccurrence[] = [];

  while (true) {
    const startDate = occurrenceStartAt(input, occurrenceIndex);
    if (!startDate) break;
    if (startDate > window.end) break;
    if (input.recurrenceUntil && startDate > input.recurrenceUntil) break;
    const endDate = addDays(startDate, durationDays);
    if (rangesOverlap(startDate, endDate, window.start, window.end)) {
      occurrences.push({
        occurrenceIndex,
        startDate,
        endDate,
        startPart: input.startPart,
        endPart: input.endPart,
      });
      if (occurrences.length > MAX_OCCURRENCES_PER_WINDOW) {
        throw new TeamEventValidationError(
          'event_window_too_large',
          'La fenêtre contient trop d’occurrences.',
        );
      }
    }
    if (input.recurrence === 'NONE') break;
    occurrenceIndex++;
  }
  return occurrences;
}
