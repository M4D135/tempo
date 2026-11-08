// Assistant de planification des pauses — moteur métier pur et explicable.
//
// Frontière de confidentialité :
// - ce moteur ne connaît ni type d'absence, ni motif, ni commentaire ;
// - l'appelant ne lui fournit que des congés de repos éligibles et approuvés ;
// - les demandes en attente sont analysées dans un canal séparé ;
// - aucune donnée médicale, familiale, d'âge ou de performance n'entre ici.
//
// Il ne produit volontairement aucun score, classement ou décision automatique.

import {
  addDays,
  diffDays,
  eachDay,
  isValidISODate,
  isoWeekday,
} from '@/lib/dates';
import type { DayPart, ScheduleDay } from '@/server/domain/duration';

export const REST_PLANNING_ENGINE_VERSION = '1.0.0';

export interface RestPlanningConfig {
  /** Profondeur maximale de l'historique utile au moteur. */
  lookbackDays: number;
  /** Horizons de lecture du planning. L'UI attend au minimum 30, 60 et 90. */
  horizons: readonly number[];
  /** Une coupure est dite significative à partir de ce nombre de jours posés. */
  significantBreakMinDays: number;
  /** Une coupure au plus égale à ce seuil compte comme courte pour la fragmentation. */
  shortBreakMaxDays: number;
  /** Historique minimal avant de présenter un état de planning. */
  minimumHistoryDays: number;
  /** Borne de sécurité pour l'extension sur les jours non travaillés adjacents. */
  adjacentNonWorkingCapDays: number;
}

export const DEFAULT_REST_PLANNING_CONFIG: Readonly<RestPlanningConfig> = {
  lookbackDays: 365,
  horizons: [30, 60, 90],
  significantBreakMinDays: 3,
  shortBreakMaxDays: 1,
  minimumHistoryDays: 90,
  adjacentNonWorkingCapDays: 21,
};

export interface RestLeaveInput {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export interface PendingRestLeaveInput extends RestLeaveInput {
  /** Nature du changement non encore décidé. */
  kind?: 'request' | 'cancellation' | 'shortening';
}

export interface RestBalanceInput {
  entitled: number;
  consumed: number;
  reserved: number;
  available: number;
  accountCount: number;
}

export interface RestPlanningInput {
  today: string;
  /** Congés de repos approuvés, déjà filtrés par la couche de service. */
  approvedLeaves: readonly RestLeaveInput[];
  /** Demandes non approuvées, toujours séparées des faits approuvés. */
  pendingLeaves: readonly PendingRestLeaveInput[];
  schedule: readonly ScheduleDay[];
  holidays: ReadonlySet<string>;
  balance: RestBalanceInput | null;
  /** Première date pour laquelle la source affirme disposer de données. */
  observedFrom: string | null;
  scheduleSource: 'configured' | 'default';
  config?: Partial<RestPlanningConfig>;
}

export type RestPlanningConfidence = 'insufficient' | 'limited' | 'good';
export type RestPlanningState =
  | 'data_insufficient'
  | 'no_approved_break'
  | 'short_breaks_only'
  | 'continuous_break_planned'
  | 'planned';

export type FragmentationPattern = 'none' | 'short_only' | 'mixed' | 'continuous';

export interface RestBreak {
  /** Première et dernière dates réellement posées. */
  leaveStart: string;
  leaveEnd: string;
  /** Coupure civile étendue aux jours non travaillés adjacents. */
  calendarStart: string;
  calendarEnd: string;
  /** Quantité posée selon le rythme individuel, par pas de 0,5. */
  leaveDays: number;
  calendarDays: number;
  adjacentNonWorkingDays: number;
  significant: boolean;
}

export interface HorizonPlanning {
  days: number;
  approvedDays: number;
  breakCount: number;
  longestBreakDays: number;
}

export interface RestPlanningRule {
  code:
    | 'DATA_INSUFFICIENT'
    | 'DATA_WINDOW'
    | 'SCHEDULE_DEFAULT'
    | 'PART_TIME_CONFIGURED'
    | 'LAST_SIGNIFICANT_BREAK'
    | 'NO_SIGNIFICANT_BREAK_IN_WINDOW'
    | 'NEXT_APPROVED_BREAK'
    | 'NO_APPROVED_BREAK_90D'
    | 'SHORT_BREAKS_ONLY'
    | 'CONTINUOUS_BREAK_PLANNED'
    | 'MIXED_BREAK_PATTERN'
    | 'PENDING_SEPARATE'
    | 'BALANCE_FACTS'
    | 'BALANCE_MISSING'
    | 'INVALID_SOURCE_RECORDS';
  dimension: 'data' | 'rhythm' | 'history' | 'planning' | 'pending' | 'balance';
  tone: 'neutral' | 'info' | 'positive' | 'unknown';
  title: string;
  detail: string;
}

export interface RestPlanningResult {
  engineVersion: typeof REST_PLANNING_ENGINE_VERSION;
  state: RestPlanningState;
  confidence: RestPlanningConfidence;
  config: RestPlanningConfig;
  dataQuality: {
    observedFrom: string | null;
    observedDays: number;
    historyCoverageRatio: number;
    scheduleSource: 'configured' | 'default';
    scheduleDaysPerWeek: number;
    balanceAvailable: boolean;
    validApprovedRecords: number;
    invalidRecords: number;
  };
  lastSignificantBreak: (RestBreak & { daysSinceEnd: number }) | null;
  nextApprovedBreak: (RestBreak & { daysUntilStart: number; ongoing: boolean }) | null;
  horizons: HorizonPlanning[];
  fragmentation: {
    pattern: FragmentationPattern;
    breakCount90: number;
    shortBreakCount90: number;
    significantBreakCount90: number;
  };
  pending: {
    /** Total des demandes et modifications encore à décider. */
    requestCount90: number;
    newRequestCount90: number;
    modificationCount90: number;
    cancellationCount90: number;
    shorteningCount90: number;
    /** Jours des nouvelles demandes seulement, jamais des modifications. */
    requestedDays90: number;
    nextStart: string | null;
  };
  balance: RestBalanceInput | null;
  rules: RestPlanningRule[];
}

interface Slot {
  key: string;
  date: string;
  part: 'MORNING' | 'AFTERNOON';
}

interface ExpandedSlots {
  keys: Set<string>;
  validRecords: RestLeaveInput[];
  invalidRecords: number;
}

/**
 * Filtre de confidentialité commun à la couche de chargement.
 * Un type est utilisable uniquement s'il est public, actif et explicitement
 * marqué comme pause de repos par l'organisation.
 * Les catégories maladie, familiales ou masquées ne peuvent donc pas entrer.
 */
export function isEligibleRestLeaveType(input: {
  active: boolean;
  countsAsRest: boolean;
  privacyLevel: 'PUBLIC' | 'MASKED' | 'SENSITIVE';
}): boolean {
  return input.active && input.countsAsRest && input.privacyLevel === 'PUBLIC';
}

/**
 * Canaux d'un statut de demande.
 * Une annulation/réduction en attente conserve le fait approuvé d'origine tout
 * en exposant séparément la modification à décider.
 */
export function restPlanningChannelsForStatus(status: string): {
  approved: boolean;
  pendingKind: PendingRestLeaveInput['kind'] | null;
} {
  switch (status) {
    case 'APPROVED':
      return { approved: true, pendingKind: null };
    case 'CANCELLATION_PENDING':
      return { approved: true, pendingKind: 'cancellation' };
    case 'SHORTEN_PENDING':
      return { approved: true, pendingKind: 'shortening' };
    case 'PENDING':
    case 'CHANGES_REQUESTED':
      return { approved: false, pendingKind: 'request' };
    default:
      return { approved: false, pendingKind: null };
  }
}

function resolvedConfig(partial?: Partial<RestPlanningConfig>): RestPlanningConfig {
  const rawHorizons = partial?.horizons ?? DEFAULT_REST_PLANNING_CONFIG.horizons;
  const horizons = [...new Set(rawHorizons)]
    .filter((days) => Number.isInteger(days) && days > 0)
    .sort((a, b) => a - b);
  for (const required of [30, 60, 90]) {
    if (!horizons.includes(required)) horizons.push(required);
  }
  horizons.sort((a, b) => a - b);
  return {
    lookbackDays: Math.max(30, Math.round(partial?.lookbackDays ?? DEFAULT_REST_PLANNING_CONFIG.lookbackDays)),
    horizons,
    significantBreakMinDays: Math.max(
      0.5,
      Math.round((partial?.significantBreakMinDays ?? DEFAULT_REST_PLANNING_CONFIG.significantBreakMinDays) * 2) / 2,
    ),
    shortBreakMaxDays: Math.max(
      0.5,
      Math.round((partial?.shortBreakMaxDays ?? DEFAULT_REST_PLANNING_CONFIG.shortBreakMaxDays) * 2) / 2,
    ),
    minimumHistoryDays: Math.max(
      1,
      Math.round(partial?.minimumHistoryDays ?? DEFAULT_REST_PLANNING_CONFIG.minimumHistoryDays),
    ),
    adjacentNonWorkingCapDays: Math.max(
      1,
      Math.min(62, Math.round(
        partial?.adjacentNonWorkingCapDays ?? DEFAULT_REST_PLANNING_CONFIG.adjacentNonWorkingCapDays,
      )),
    ),
  };
}

function scheduleMap(schedule: readonly ScheduleDay[]): Map<number, ScheduleDay> {
  return new Map(schedule.map((day) => [day.weekday, day]));
}

function workingPartsAt(
  date: string,
  byWeekday: ReadonlyMap<number, ScheduleDay>,
  holidays: ReadonlySet<string>,
): Array<'MORNING' | 'AFTERNOON'> {
  if (holidays.has(date)) return [];
  const day = byWeekday.get(isoWeekday(date));
  if (!day?.working) return [];
  const parts: Array<'MORNING' | 'AFTERNOON'> = [];
  if (day.morningWorking) parts.push('MORNING');
  if (day.afternoonWorking) parts.push('AFTERNOON');
  return parts;
}

function slotKey(date: string, part: 'MORNING' | 'AFTERNOON'): string {
  return `${date}#${part === 'MORNING' ? 'M' : 'A'}`;
}

function isValidLeave(leave: RestLeaveInput): boolean {
  if (!isValidISODate(leave.startDate) || !isValidISODate(leave.endDate) || leave.endDate < leave.startDate) {
    return false;
  }
  if (leave.startDate === leave.endDate) {
    return (
      (leave.startPart === 'FULL' && leave.endPart === 'FULL')
      || (leave.startPart === 'MORNING' && leave.endPart === 'MORNING')
      || (leave.startPart === 'AFTERNOON' && leave.endPart === 'AFTERNOON')
    );
  }
  return leave.startPart !== 'MORNING' && leave.endPart !== 'AFTERNOON';
}

function wantedParts(leave: RestLeaveInput, date: string): Array<'MORNING' | 'AFTERNOON'> {
  if (leave.startDate === leave.endDate) {
    if (leave.startPart === 'MORNING') return ['MORNING'];
    if (leave.startPart === 'AFTERNOON') return ['AFTERNOON'];
    return ['MORNING', 'AFTERNOON'];
  }
  const parts: Array<'MORNING' | 'AFTERNOON'> = ['MORNING', 'AFTERNOON'];
  if (date === leave.startDate && leave.startPart === 'AFTERNOON') parts.shift();
  if (date === leave.endDate && leave.endPart === 'MORNING') parts.pop();
  return parts;
}

function expandLeaves(
  leaves: readonly RestLeaveInput[],
  rangeStart: string,
  rangeEnd: string,
  byWeekday: ReadonlyMap<number, ScheduleDay>,
  holidays: ReadonlySet<string>,
): ExpandedSlots {
  const keys = new Set<string>();
  const validRecords: RestLeaveInput[] = [];
  let invalidRecords = 0;
  for (const leave of leaves) {
    if (!isValidLeave(leave)) {
      invalidRecords++;
      continue;
    }
    validRecords.push(leave);
    if (leave.endDate < rangeStart || leave.startDate > rangeEnd) continue;
    const start = leave.startDate < rangeStart ? rangeStart : leave.startDate;
    const end = leave.endDate > rangeEnd ? rangeEnd : leave.endDate;
    for (const date of eachDay(start, end)) {
      const scheduled = new Set(workingPartsAt(date, byWeekday, holidays));
      for (const part of wantedParts(leave, date)) {
        if (scheduled.has(part)) keys.add(slotKey(date, part));
      }
    }
  }
  return { keys, validRecords, invalidRecords };
}

function workingSlots(
  rangeStart: string,
  rangeEnd: string,
  byWeekday: ReadonlyMap<number, ScheduleDay>,
  holidays: ReadonlySet<string>,
): Slot[] {
  const slots: Slot[] = [];
  for (const date of eachDay(rangeStart, rangeEnd)) {
    for (const part of workingPartsAt(date, byWeekday, holidays)) {
      slots.push({ key: slotKey(date, part), date, part });
    }
  }
  return slots;
}

function buildBreaks(
  slots: readonly Slot[],
  absentKeys: ReadonlySet<string>,
  byWeekday: ReadonlyMap<number, ScheduleDay>,
  holidays: ReadonlySet<string>,
  config: RestPlanningConfig,
): RestBreak[] {
  const groups: Slot[][] = [];
  let current: Slot[] | null = null;
  for (const slot of slots) {
    if (!absentKeys.has(slot.key)) {
      current = null;
      continue;
    }
    if (!current) {
      current = [];
      groups.push(current);
    }
    current.push(slot);
  }

  return groups.map((group) => {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const firstDayParts = workingPartsAt(first.date, byWeekday, holidays);
    const lastDayParts = workingPartsAt(last.date, byWeekday, holidays);

    let calendarStart = first.date;
    if (firstDayParts[0] === first.part) {
      for (let i = 0; i < config.adjacentNonWorkingCapDays; i++) {
        const previous = addDays(calendarStart, -1);
        if (workingPartsAt(previous, byWeekday, holidays).length > 0) break;
        calendarStart = previous;
      }
    }

    let calendarEnd = last.date;
    if (lastDayParts[lastDayParts.length - 1] === last.part) {
      for (let i = 0; i < config.adjacentNonWorkingCapDays; i++) {
        const next = addDays(calendarEnd, 1);
        if (workingPartsAt(next, byWeekday, holidays).length > 0) break;
        calendarEnd = next;
      }
    }

    const leaveDays = group.length * 0.5;
    const leaveDateCount = new Set(group.map((slot) => slot.date)).size;
    const calendarDays = diffDays(calendarStart, calendarEnd) + 1;
    return {
      leaveStart: first.date,
      leaveEnd: last.date,
      calendarStart,
      calendarEnd,
      leaveDays,
      calendarDays,
      adjacentNonWorkingDays: Math.max(0, calendarDays - leaveDateCount),
      significant: leaveDays >= config.significantBreakMinDays,
    };
  });
}

function horizonStats(
  horizons: readonly number[],
  today: string,
  slots: readonly Slot[],
  absentKeys: ReadonlySet<string>,
): HorizonPlanning[] {
  return horizons.map((days) => {
    const end = addDays(today, days);
    let approvedSlotCount = 0;
    let currentBreakSlots = 0;
    let longestBreakSlots = 0;
    let breakCount = 0;
    for (const slot of slots) {
      if (slot.date < today || slot.date > end) continue;
      if (absentKeys.has(slot.key)) {
        approvedSlotCount++;
        if (currentBreakSlots === 0) breakCount++;
        currentBreakSlots++;
        longestBreakSlots = Math.max(longestBreakSlots, currentBreakSlots);
      } else {
        currentBreakSlots = 0;
      }
    }
    return {
      days,
      approvedDays: approvedSlotCount * 0.5,
      breakCount,
      longestBreakDays: longestBreakSlots * 0.5,
    };
  });
}

function recordsInHorizon<T extends RestLeaveInput>(
  records: readonly T[],
  today: string,
  horizonEnd: string,
): T[] {
  return records.filter((leave) => leave.endDate >= today && leave.startDate <= horizonEnd);
}

function planningState(
  confidence: RestPlanningConfidence,
  days90: number,
  fragmentation: FragmentationPattern,
  nextBreak: RestBreak | null,
): RestPlanningState {
  if (confidence === 'insufficient') return 'data_insufficient';
  if (days90 === 0 && !nextBreak) return 'no_approved_break';
  if (fragmentation === 'short_only') return 'short_breaks_only';
  if (fragmentation === 'continuous') return 'continuous_break_planned';
  return 'planned';
}

/**
 * Calcule une lecture factuelle du planning de pauses.
 *
 * Formule v1 :
 * 1. conversion du rythme individuel en créneaux de 0,5 jour ;
 * 2. union des seuls congés éligibles approuvés (pas de double compte) ;
 * 3. regroupement tant qu'aucun créneau travaillé ne sépare deux absences ;
 * 4. extension civile aux week-ends, fériés et jours non travaillés adjacents ;
 * 5. dimensions 30/60/90 j, continuité, fragmentation, solde et qualité ;
 * 6. demandes en attente calculées séparément, sans modifier les dimensions approuvées.
 */
export function computeRestPlanning(input: RestPlanningInput): RestPlanningResult {
  if (!isValidISODate(input.today)) throw new Error('Date de référence invalide.');
  const config = resolvedConfig(input.config);
  const maxHorizon = Math.max(...config.horizons);
  const rangeStart = addDays(input.today, -config.lookbackDays - config.adjacentNonWorkingCapDays);
  const rangeEnd = addDays(input.today, maxHorizon + config.adjacentNonWorkingCapDays);
  const byWeekday = scheduleMap(input.schedule);
  const slots = workingSlots(rangeStart, rangeEnd, byWeekday, input.holidays);
  const approved = expandLeaves(
    input.approvedLeaves,
    rangeStart,
    rangeEnd,
    byWeekday,
    input.holidays,
  );
  const validPendingLeaves = input.pendingLeaves.filter(isValidLeave);
  const pendingRequests = expandLeaves(
    validPendingLeaves.filter((leave) => (leave.kind ?? 'request') === 'request'),
    input.today,
    addDays(input.today, maxHorizon),
    byWeekday,
    input.holidays,
  );
  const breaks = buildBreaks(slots, approved.keys, byWeekday, input.holidays, config);
  const horizons = horizonStats(config.horizons, input.today, slots, approved.keys);
  const horizon90 = horizons.find((horizon) => horizon.days === 90)!;
  const end90 = addDays(input.today, 90);

  const completedSignificant = breaks
    .filter((item) => item.significant && item.calendarEnd < input.today)
    .sort((a, b) => b.calendarEnd.localeCompare(a.calendarEnd));
  const lastSignificantBreak = completedSignificant[0]
    ? {
        ...completedSignificant[0],
        daysSinceEnd: diffDays(completedSignificant[0].calendarEnd, input.today),
      }
    : null;

  const upcoming = breaks
    .filter((item) => item.calendarEnd >= input.today)
    .sort((a, b) => a.calendarStart.localeCompare(b.calendarStart));
  const nextApprovedBreak = upcoming[0]
    ? {
        ...upcoming[0],
        daysUntilStart: Math.max(0, diffDays(input.today, upcoming[0].leaveStart)),
        ongoing: upcoming[0].calendarStart <= input.today,
      }
    : null;

  const futureBreaks90 = breaks.filter(
    (item) => item.leaveEnd >= input.today && item.leaveStart <= end90,
  );
  const shortBreakCount90 = futureBreaks90.filter(
    (item) => item.leaveDays <= config.shortBreakMaxDays,
  ).length;
  const significantBreakCount90 = futureBreaks90.filter((item) => item.significant).length;
  let fragmentationPattern: FragmentationPattern = 'none';
  if (futureBreaks90.length > 0) {
    if (significantBreakCount90 === 0) fragmentationPattern = 'short_only';
    else if (shortBreakCount90 === 0) fragmentationPattern = 'continuous';
    else fragmentationPattern = 'mixed';
  }

  const pending90 = recordsInHorizon(validPendingLeaves, input.today, end90);
  const pendingSlotCount90 = [...pendingRequests.keys].filter((key) => {
    const date = key.slice(0, 10);
    return date >= input.today && date <= end90;
  }).length;
  const pendingNextStart = pending90
    .map((leave) => leave.startDate)
    .sort((a, b) => a.localeCompare(b))[0] ?? null;
  const newRequestCount90 = pending90.filter(
    (leave) => (leave.kind ?? 'request') === 'request',
  ).length;
  const cancellationCount90 = pending90.filter(
    (leave) => leave.kind === 'cancellation',
  ).length;
  const shorteningCount90 = pending90.filter(
    (leave) => leave.kind === 'shortening',
  ).length;
  const modificationCount90 = cancellationCount90 + shorteningCount90;

  const observedDays = input.observedFrom && isValidISODate(input.observedFrom) && input.observedFrom <= input.today
    ? Math.min(config.lookbackDays, diffDays(input.observedFrom, input.today) + 1)
    : 0;
  const historyCoverageRatio = Math.min(1, observedDays / config.lookbackDays);
  const scheduleDaysPerWeek = [...byWeekday.values()].reduce(
    (sum, day) => sum + (day.working && day.morningWorking ? 0.5 : 0)
      + (day.working && day.afternoonWorking ? 0.5 : 0),
    0,
  );
  const invalidRecords = approved.invalidRecords
    + (input.pendingLeaves.length - validPendingLeaves.length);

  let confidence: RestPlanningConfidence;
  if (
    observedDays < config.minimumHistoryDays
    || scheduleDaysPerWeek === 0
  ) {
    confidence = 'insufficient';
  } else if (
    observedDays < config.lookbackDays
    || input.scheduleSource === 'default'
    || !input.balance
    || invalidRecords > 0
  ) {
    confidence = 'limited';
  } else {
    confidence = 'good';
  }

  const rules: RestPlanningRule[] = [];
  if (confidence === 'insufficient') {
    rules.push({
      code: 'DATA_INSUFFICIENT',
      dimension: 'data',
      tone: 'unknown',
      title: 'Historique encore trop court',
      detail: `${observedDays} jour${observedDays > 1 ? 's' : ''} observé${observedDays > 1 ? 's' : ''} ; ${config.minimumHistoryDays} sont nécessaires pour qualifier le planning.`,
    });
  } else {
    rules.push({
      code: 'DATA_WINDOW',
      dimension: 'data',
      tone: 'neutral',
      title: 'Fenêtre de données connue',
      detail: `${observedDays} jours observés sur une cible de ${config.lookbackDays}.`,
    });
  }
  if (input.scheduleSource === 'default') {
    rules.push({
      code: 'SCHEDULE_DEFAULT',
      dimension: 'rhythm',
      tone: 'unknown',
      title: 'Rythme standard utilisé',
      detail: 'Le rythme lundi–vendredi est appliqué faute de planning individuel configuré.',
    });
  } else if (scheduleDaysPerWeek < 5) {
    rules.push({
      code: 'PART_TIME_CONFIGURED',
      dimension: 'rhythm',
      tone: 'info',
      title: 'Rythme individuel pris en compte',
      detail: `${scheduleDaysPerWeek.toLocaleString('fr-FR')} jours équivalents travaillés par semaine.`,
    });
  }
  if (lastSignificantBreak) {
    rules.push({
      code: 'LAST_SIGNIFICANT_BREAK',
      dimension: 'history',
      tone: 'neutral',
      title: 'Dernière coupure continue retrouvée',
      detail: `${lastSignificantBreak.leaveDays.toLocaleString('fr-FR')} jours posés, ${lastSignificantBreak.calendarDays} jours civils avec les jours non travaillés adjacents.`,
    });
  } else {
    rules.push({
      code: 'NO_SIGNIFICANT_BREAK_IN_WINDOW',
      dimension: 'history',
      tone: confidence === 'insufficient' ? 'unknown' : 'neutral',
      title: 'Pas de coupure continue retrouvée',
      detail: `Aucune coupure d’au moins ${config.significantBreakMinDays.toLocaleString('fr-FR')} jours posés dans la fenêtre connue.`,
    });
  }
  if (nextApprovedBreak) {
    rules.push({
      code: 'NEXT_APPROVED_BREAK',
      dimension: 'planning',
      tone: 'info',
      title: nextApprovedBreak.ongoing ? 'Coupure approuvée en cours' : 'Prochaine coupure approuvée',
      detail: `${nextApprovedBreak.leaveDays.toLocaleString('fr-FR')} jours posés à partir du ${nextApprovedBreak.leaveStart}.`,
    });
  } else {
    rules.push({
      code: 'NO_APPROVED_BREAK_90D',
      dimension: 'planning',
      tone: 'neutral',
      title: 'Aucune coupure approuvée à 90 jours',
      detail: 'C’est un constat de planning, pas une alerte ni une décision automatique.',
    });
  }
  if (fragmentationPattern === 'short_only') {
    rules.push({
      code: 'SHORT_BREAKS_ONLY',
      dimension: 'planning',
      tone: 'neutral',
      title: 'Pauses courtes uniquement',
      detail: `${futureBreaks90.length} coupure${futureBreaks90.length > 1 ? 's' : ''} approuvée${futureBreaks90.length > 1 ? 's' : ''}, toutes sous ${config.significantBreakMinDays.toLocaleString('fr-FR')} jours posés.`,
    });
  } else if (fragmentationPattern === 'continuous') {
    rules.push({
      code: 'CONTINUOUS_BREAK_PLANNED',
      dimension: 'planning',
      tone: 'info',
      title: 'Coupure continue planifiée',
      detail: `${significantBreakCount90} coupure${significantBreakCount90 > 1 ? 's' : ''} d’au moins ${config.significantBreakMinDays.toLocaleString('fr-FR')} jours approuvée${significantBreakCount90 > 1 ? 's' : ''} à 90 jours.`,
    });
  } else if (fragmentationPattern === 'mixed') {
    rules.push({
      code: 'MIXED_BREAK_PATTERN',
      dimension: 'planning',
      tone: 'info',
      title: 'Planning mixte',
      detail: 'Le planning combine coupure continue et pauses courtes.',
    });
  }
  if (pending90.length > 0) {
    const pendingParts = [
      newRequestCount90 > 0
        ? `${newRequestCount90} nouvelle${newRequestCount90 > 1 ? 's' : ''} demande${newRequestCount90 > 1 ? 's' : ''}`
        : null,
      modificationCount90 > 0
        ? `${modificationCount90} modification${modificationCount90 > 1 ? 's' : ''}`
        : null,
    ].filter(Boolean).join(' et ');
    rules.push({
      code: 'PENDING_SEPARATE',
      dimension: 'pending',
      tone: 'neutral',
      title: 'Demandes en attente séparées',
      detail: `${pendingParts} à décider. Les modifications ne retirent pas l’absence approuvée tant qu’elles ne sont pas acceptées.`,
    });
  }
  if (input.balance) {
    rules.push({
      code: 'BALANCE_FACTS',
      dimension: 'balance',
      tone: 'neutral',
      title: 'Soldes disponibles',
      detail: `${input.balance.available.toLocaleString('fr-FR')} j disponibles et ${input.balance.reserved.toLocaleString('fr-FR')} j réservés.`,
    });
  } else {
    rules.push({
      code: 'BALANCE_MISSING',
      dimension: 'balance',
      tone: 'unknown',
      title: 'Solde non disponible',
      detail: 'La dimension solde n’est pas interprétée tant qu’aucun compte éligible n’est disponible.',
    });
  }
  if (invalidRecords > 0) {
    rules.push({
      code: 'INVALID_SOURCE_RECORDS',
      dimension: 'data',
      tone: 'unknown',
      title: 'Données source à vérifier',
      detail: `${invalidRecords} enregistrement${invalidRecords > 1 ? 's' : ''} invalide${invalidRecords > 1 ? 's' : ''} ignoré${invalidRecords > 1 ? 's' : ''}.`,
    });
  }

  return {
    engineVersion: REST_PLANNING_ENGINE_VERSION,
    state: planningState(confidence, horizon90.approvedDays, fragmentationPattern, nextApprovedBreak),
    confidence,
    config,
    dataQuality: {
      observedFrom: input.observedFrom,
      observedDays,
      historyCoverageRatio,
      scheduleSource: input.scheduleSource,
      scheduleDaysPerWeek,
      balanceAvailable: Boolean(input.balance),
      validApprovedRecords: approved.validRecords.length,
      invalidRecords,
    },
    lastSignificantBreak,
    nextApprovedBreak,
    horizons,
    fragmentation: {
      pattern: fragmentationPattern,
      breakCount90: futureBreaks90.length,
      shortBreakCount90,
      significantBreakCount90,
    },
    pending: {
      requestCount90: pending90.length,
      newRequestCount90,
      modificationCount90,
      cancellationCount90,
      shorteningCount90,
      requestedDays90: pendingSlotCount90 * 0.5,
      nextStart: pendingNextStart,
    },
    balance: input.balance,
    rules,
  };
}
