import { addDays, assertISODate } from '@/lib/dates';

export class ShiftTimeError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ShiftTimeError';
  }
}

function wallEpoch(year: number, month: number, day: number, hour: number, minute: number, second = 0) {
  const value = new Date(0);
  value.setUTCFullYear(year, month - 1, day);
  value.setUTCHours(hour, minute, second, 0);
  return value.getTime();
}

export type CivilTimeAdjustment = 'first_occurrence' | 'after_gap';

const formatters = new Map<string, Intl.DateTimeFormat>();
const resolutionMemo = new Map<string, number[]>();
const RESOLUTION_MEMO_LIMIT = 4096;

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
    return formatter;
  } catch {
    throw new ShiftTimeError('invalid_shift_timezone', 'Choisissez un fuseau horaire valide pour cette équipe.');
  }
}

function localEpochFromFormatter(formatter: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(instant))
    .filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  return wallEpoch(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
}

function memoizeCandidates(key: string, candidates: number[]): number[] {
  resolutionMemo.set(key, candidates);
  if (resolutionMemo.size > RESOLUTION_MEMO_LIMIT) {
    const oldest = resolutionMemo.keys().next().value;
    if (oldest !== undefined) resolutionMemo.delete(oldest);
  }
  return candidates;
}

function computeCandidates(date: string, minute: number, timeZone: string): number[] {
  try { assertISODate(date); } catch {
    throw new ShiftTimeError('invalid_shift_date', 'La date du service est invalide.');
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 2879) {
    throw new ShiftTimeError('invalid_shift_minute', 'L’horaire doit appartenir au jour du service ou au lendemain.');
  }
  const key = `${timeZone}|${date}|${minute}`;
  const cached = resolutionMemo.get(key);
  if (cached !== undefined) return cached;
  const formatter = getFormatter(timeZone);
  const effectiveDate = addDays(date, Math.floor(minute / 1440));
  const localMinute = minute % 1440;
  const [year, month, day] = effectiveDate.split('-').map(Number);
  const desired = wallEpoch(year, month, day, Math.floor(localMinute / 60), localMinute % 60);
  const localEpoch = (instant: number) => localEpochFromFormatter(formatter, instant);
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = desired + hours * 3_600_000;
    offsets.add(localEpoch(sample) - sample);
  }
  const candidates = [...offsets].map((offset) => desired - offset)
    .filter((instant) => localEpoch(instant) === desired)
    .sort((a, b) => a - b);
  return memoizeCandidates(key, candidates);
}

function transitionBetweenSeconds(low: number, high: number, localEpoch: (instant: number) => number): number | null {
  if (low > high) [low, high] = [high, low];
  const lo = Math.floor(low / 1000);
  const hi = Math.ceil(high / 1000);
  const offsetAt = (second: number) => {
    const instant = second * 1000;
    return localEpoch(instant) - instant;
  };
  const before = offsetAt(lo);
  if (offsetAt(hi) === before) return null;
  let left = lo;
  let right = hi;
  while (right - left > 1) {
    const middle = left + Math.floor((right - left) / 2);
    if (offsetAt(middle) === before) left = middle; else right = middle;
  }
  return right * 1000;
}

function skippedTransition(date: string, minute: number, timeZone: string): number | null {
  const formatter = getFormatter(timeZone);
  const effectiveDate = addDays(date, Math.floor(minute / 1440));
  const localMinute = minute % 1440;
  const [year, month, day] = effectiveDate.split('-').map(Number);
  const desired = wallEpoch(year, month, day, Math.floor(localMinute / 60), localMinute % 60);
  const localEpoch = (instant: number) => localEpochFromFormatter(formatter, instant);
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = desired + hours * 3_600_000;
    offsets.add(localEpoch(sample) - sample);
  }
  if (offsets.size < 2) return null;
  const instants = [...offsets].map((offset) => desired - offset).sort((a, b) => a - b);
  let low = instants[0];
  let high = instants[instants.length - 1];
  for (let index = 0; index < instants.length - 1; index++) {
    const a = instants[index];
    const b = instants[index + 1];
    if (localEpoch(a) - a !== localEpoch(b) - b) {
      low = a;
      high = b;
      break;
    }
  }
  const transition = transitionBetweenSeconds(low, high, localEpoch);
  if (transition === null) return null;
  const lastBefore = localEpoch(transition - 1000);
  const firstAfter = localEpoch(transition);
  if (firstAfter > lastBefore && desired >= lastBefore + 1000 && desired < firstAfter) return transition;
  return null;
}

function addMonthsISO(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const total = month - 1 + months;
  const nextYear = year + Math.floor(total / 12);
  const nextMonth = (total % 12 + 12) % 12 + 1;
  const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  const nextDay = Math.min(day, lastDay);
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(nextDay).padStart(2, '0')}`;
}

function noonInstant(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day, 12, 0, 0, 0);
}

function localDateFromInstant(instant: number, formatter: Intl.DateTimeFormat): string {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(instant))
    .filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function minuteOfDay(wall: number): number {
  return ((Math.floor(wall / 60_000) % 1440) + 1440) % 1440;
}

/** Conversion stricte d'un horaire civil. Une heure ambiguë ou inexistante
 * exige un choix explicite du gestionnaire, jamais un décalage silencieux.
 * minute peut dépasser 1440 pour la fin d'un service passant minuit. */
export function civilTimeToInstant(date: string, minute: number, timeZone: string): Date {
  const candidates = computeCandidates(date, minute, timeZone);
  if (candidates.length !== 1) {
    const effectiveDate = addDays(date, Math.floor(minute / 1440));
    const localMinute = minute % 1440;
    const hhmm = `${String(Math.floor(localMinute / 60)).padStart(2, '0')}:${String(localMinute % 60).padStart(2, '0')}`;
    throw new ShiftTimeError(candidates.length ? 'ambiguous_shift_time' : 'nonexistent_shift_time',
      `L’horaire ${hhmm} du ${effectiveDate} ${candidates.length ? 'se produit deux fois' : 'n’existe pas'} dans le fuseau ${timeZone}. Choisissez un autre horaire pour ce changement d’heure.`);
  }
  return new Date(candidates[0]);
}

/** Conversion qui tranche et le dit : heure doublée → première occurrence,
 * heure sautée → premier instant après le saut. L'appelant doit afficher
 * l'ajustement ; seul civilTimeToInstant reste strict. */
export function resolveCivilTime(date: string, minute: number, timeZone: string): { instant: Date; adjustment: CivilTimeAdjustment | null } {
  const candidates = computeCandidates(date, minute, timeZone);
  if (candidates.length === 1) return { instant: new Date(candidates[0]), adjustment: null };
  if (candidates.length > 1) return { instant: new Date(Math.min(...candidates)), adjustment: 'first_occurrence' };
  const transition = skippedTransition(date, minute, timeZone);
  if (transition !== null) return { instant: new Date(transition), adjustment: 'after_gap' };
  const effectiveDate = addDays(date, Math.floor(minute / 1440));
  const localMinute = minute % 1440;
  const hhmm = `${String(Math.floor(localMinute / 60)).padStart(2, '0')}:${String(localMinute % 60).padStart(2, '0')}`;
  throw new ShiftTimeError('nonexistent_shift_time', `L’horaire ${hhmm} du ${effectiveDate} n’existe pas dans le fuseau ${timeZone}. Choisissez un autre horaire pour ce changement d’heure.`);
}

/** Jours de [from, from + months mois[ où l'heure civile `minute` est doublée
 * ou sautée, avec la plage civile concernée [rangeStartMinute, rangeEndMinute[. */
export function civilTimeTransitionsAffecting(minute: number, timeZone: string, from: string, months: number): { date: string; kind: 'repeated' | 'skipped'; rangeStartMinute: number; rangeEndMinute: number }[] {
  try { assertISODate(from); } catch {
    throw new ShiftTimeError('invalid_shift_date', 'La date du service est invalide.');
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 1439) {
    throw new ShiftTimeError('invalid_shift_minute', 'L’horaire doit appartenir au jour du service.');
  }
  if (!Number.isInteger(months) || months <= 0) return [];
  const formatter = getFormatter(timeZone);
  const end = addMonthsISO(from, months);
  const results: { date: string; kind: 'repeated' | 'skipped'; rangeStartMinute: number; rangeEndMinute: number }[] = [];
  const seen = new Set<string>();
  let previousDate = addDays(from, -1);
  let previousOffset = localEpochFromFormatter(formatter, noonInstant(previousDate)) - noonInstant(previousDate);
  for (let date = from; date <= end; date = addDays(date, 1)) {
    const currentInstant = noonInstant(date);
    const currentOffset = localEpochFromFormatter(formatter, currentInstant) - currentInstant;
    if (currentOffset !== previousOffset) {
      const transition = transitionBetweenSeconds(noonInstant(previousDate), currentInstant, (instant) => localEpochFromFormatter(formatter, instant));
      if (transition !== null) {
        const lastBefore = localEpochFromFormatter(formatter, transition - 1000);
        const firstAfter = localEpochFromFormatter(formatter, transition);
        if (lastBefore !== firstAfter) {
          const kind = firstAfter > lastBefore ? 'skipped' : 'repeated';
          const rangeStartMinute = kind === 'skipped' ? minuteOfDay(lastBefore + 1000) : minuteOfDay(firstAfter);
          const rangeEndMinute = kind === 'skipped' ? minuteOfDay(firstAfter) : minuteOfDay(lastBefore + 1000);
          const affectedDate = localDateFromInstant(transition, formatter);
          if (affectedDate >= from && affectedDate < end && !seen.has(affectedDate) && minute >= rangeStartMinute && minute < rangeEndMinute) {
            seen.add(affectedDate);
            results.push({ date: affectedDate, kind, rangeStartMinute, rangeEndMinute });
          }
        }
      }
    }
    previousDate = date;
    previousOffset = currentOffset;
  }
  return results;
}

/** Minute d'horloge (0 à 1439) d'un instant dans un fuseau, secondes ignorées. */
export function civilMinuteOf(instant: Date, timeZone: string): number {
  return minuteOfDay(localEpochFromFormatter(getFormatter(timeZone), instant.getTime()));
}

/** Affichage d'un instant réel selon le fuseau du service publié. */
export function formatShiftInstant(instant: Date | string, timeZone: string): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(typeof instant === 'string' ? new Date(instant) : instant);
}
