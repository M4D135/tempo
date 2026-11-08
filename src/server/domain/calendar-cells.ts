// Contenu des cases du calendrier, pur et testé : un code court par
// demi-journée, par jour et par semaine, partagé par toutes les formes
// d'affichage. Le rendu n'a plus qu'à traduire ces codes en couleurs.
//
// Règle constante : une absence confirmée prime toujours sur une demande en
// attente dans la même case. Une demande en attente reste une présence
// signalée (repère NV), jamais une absence.

import { requestCoversHalf, type CalendarPresenceState, type PresenceHalf, type PresenceRequest } from './presence';

/** Vocabulaire unique du repère NV (la pastille visible reste « NV »). */
export const PENDING_LEAVE_LABEL = 'en attente de pré-validation';
export const CHANGES_REQUESTED_LEAVE_LABEL = 'renvoyée pour modification';
export const PENDING_LEAVE_LEGEND = 'NV = demande en attente de pré-validation (y compris renvoyée pour modification)';

/** Statuts affichés comme « en attente » : une demande renvoyée reste en attente. */
export const CALENDAR_PENDING_STATUSES = ['PENDING', 'CHANGES_REQUESTED'] as const;
/** Statuts lus par le calendrier : absences confirmées et demandes en attente. */
export const CALENDAR_REQUEST_STATUSES = [
  'PENDING',
  'CHANGES_REQUESTED',
  'APPROVED',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

export function isPendingLeaveStatus(status: string): boolean {
  return (CALENDAR_PENDING_STATUSES as readonly string[]).includes(status);
}

/** Libellé accessible du repère NV selon le statut de la demande. */
export function pendingLeaveLabel(status: string): string {
  return status === 'CHANGES_REQUESTED' ? CHANGES_REQUESTED_LEAVE_LABEL : PENDING_LEAVE_LABEL;
}

/** Demi-journée : e présent, a absent confirmé, t en attente (NV), n non travaillé, o hors équipe. */
export type HalfCode = 'e' | 'a' | 't' | 'n' | 'o';

export function halfCode(state: CalendarPresenceState): HalfCode {
  switch (state) {
    case 'present': return 'e';
    case 'away': return 'a';
    case 'tentative': return 't';
    case 'not_scheduled': return 'n';
    case 'outside_membership': return 'o';
  }
}

/**
 * Journée entière : e présent, m absence confirmée, q absence confirmée et
 * demande en attente sur l'autre demi-journée, p demande en attente seule,
 * f férié, n non travaillé, o hors équipe.
 */
export type DayCode = 'e' | 'm' | 'q' | 'p' | 'f' | 'n' | 'o';

export function dayCode(
  morning: CalendarPresenceState,
  afternoon: CalendarPresenceState,
  holiday: boolean,
): DayCode {
  const halves = [morning, afternoon];
  if (halves.every((state) => state === 'outside_membership')) return 'o';
  if (halves.every((state) => state === 'not_scheduled' || state === 'outside_membership')) {
    return holiday ? 'f' : 'n';
  }
  const away = halves.includes('away');
  const tentative = halves.includes('tentative');
  if (away) return tentative ? 'q' : 'm';
  if (tentative) return 'p';
  return 'e';
}

export interface CalendarCellRequest extends Pick<PresenceRequest, 'startDate' | 'endDate' | 'startPart' | 'endPart'> {
  pending: boolean;
}

/** Demande à montrer dans une demi-journée : la confirmée d'abord, sinon la première en attente. */
export function pickHalfRequest<T extends CalendarCellRequest>(
  requests: readonly T[],
  date: string,
  half: PresenceHalf,
): T | undefined {
  let pending: T | undefined;
  for (const request of requests) {
    if (!requestCoversHalf(request, date, half)) continue;
    if (!request.pending) return request;
    pending ??= request;
  }
  return pending;
}

export interface WeekSummary {
  /** Demi-journées travaillées (présentes, absentes ou en attente). */
  worked: number;
  away: number;
  tentative: number;
  outside: number;
  /** 0 personne absente, 1 jusqu'au tiers, 2 jusqu'aux deux tiers, 3 au-delà. */
  level: 0 | 1 | 2 | 3;
}

export function summarizeWeek(halves: readonly HalfCode[]): WeekSummary {
  let worked = 0;
  let away = 0;
  let tentative = 0;
  let outside = 0;
  for (const half of halves) {
    if (half === 'o') outside += 1;
    if (half === 'e' || half === 'a' || half === 't') worked += 1;
    if (half === 'a') away += 1;
    if (half === 't') tentative += 1;
  }
  const ratio = worked > 0 ? away / worked : 0;
  const level = away === 0 ? 0 : ratio <= 1 / 3 ? 1 : ratio <= 2 / 3 ? 2 : 3;
  return { worked, away, tentative, outside, level };
}

/** Code compact d'une case-semaine : o, n, ou le niveau suivi de « t » s'il y a une demande en attente. */
export function weekCode(summary: WeekSummary): string {
  if (summary.worked === 0) return summary.outside > 0 && summary.away === 0 ? 'o' : 'n';
  return `${summary.level}${summary.tentative > 0 ? 't' : ''}`;
}

/** « 1 jour », « 1,5 jour », « 2 jours » à partir d'un nombre de demi-journées. */
export function halfDaysLabel(halves: number): string {
  const days = halves / 2;
  return `${days.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} jour${days >= 2 ? 's' : ''}`;
}

/** Libellé d'une case-semaine, sans répéter le nom de la personne. */
export function weekCellLabel(summary: WeekSummary): string {
  if (summary.worked === 0) return summary.outside > 0 && summary.away === 0 ? 'Hors équipe' : 'Aucune demi-journée travaillée';
  const parts = [summary.away > 0 ? `${halfDaysLabel(summary.away)} d’absence` : 'Présent'];
  if (summary.tentative > 0) parts.push(`${halfDaysLabel(summary.tentative)} ${PENDING_LEAVE_LABEL}`);
  return parts.join(', ');
}
