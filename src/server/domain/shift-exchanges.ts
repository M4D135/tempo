import { skillValidForPeriod } from './skills-validity';
import { addDays, eachDay, isoWeekday, toOrdinal } from '@/lib/dates';
import { requestCoversHalf } from './presence';
import {
  belongsToPlanningTeam, planningShiftAbsence, plannedServiceAvailability, teamShiftInterval, teamShiftMinutes, workingTimeShift, type PlanningMember, type PlanningBreak,
} from './team-planning';
import { changeNoticeMessage, withinChangeNotice, workingTimeIssues, workingTimeRules, type WorkingTimeIssueCode, type WorkingTimeSettings } from './working-time';
import type { PresenceRequest } from './presence';

/** Constat G7 (valeur par défaut, à confirmer) : un service compte comme nuit
 * s'il recouvre au moins trois heures de la plage 22 h–6 h. */
export const EQUITY_NIGHT_MINIMUM_MINUTES = 180;

export interface ExchangeShift {
  id: string;
  teamId: string;
  userId: string;
  date: string;
  startMinute: number;
  endMinute: number;
  endDayOffset: number;
  breakMinutes: number;
  plannedBreaks?: readonly PlanningBreak[];
  startsAt: string | Date;
  endsAt: string | Date;
  timeZone: string;
  requiredSkillIds: readonly string[];
  active: boolean;
  published: boolean;
  version: number;
}

export interface ExchangeMember extends PlanningMember {
  active: boolean;
}

/** Les repères du constat R2 avertissent par défaut, ici comme au planning. */
export interface ExchangeRules extends WorkingTimeSettings {
  minRestMinutes: number;
  maxWeekMinutes: number;
  mode?: 'OFFICE' | 'CYCLE';
  respectHolidays?: boolean;
  restSeverity?: 'WARN' | 'BLOCK'; weeklyHoursSeverity?: 'WARN' | 'BLOCK';
}

export type ExchangeIssueCode = 'unpublished' | 'started' | 'inactive_user' | 'outside_team'
  | 'missing_skill' | 'absence' | 'pending_absence' | 'not_scheduled' | 'overlap' | 'rest' | 'weekly_limit' | 'short_notice' | WorkingTimeIssueCode;
export interface ExchangeIssue { code: ExchangeIssueCode; message: string; level?: 'warn' | 'block' }
export interface ReplacementExplanation {
  eligible: boolean;
  issues: ExchangeIssue[];
  weekMinutesAfter: number;
}

const weekStart = (date: string) => addDays(date, 1 - isoWeekday(date));
const workingDates = (shift: ExchangeShift) => eachDay(shift.date,
  shift.endDayOffset > 0 && shift.endMinute > 0 ? addDays(shift.date, shift.endDayOffset) : shift.date);
const published = (shift: ExchangeShift) => shift.active && shift.published;
const civilInterval = (shift: Pick<ExchangeShift, 'date' | 'startMinute' | 'endMinute' | 'endDayOffset'>) => ({
  start: toOrdinal(shift.date) * 1440 + shift.startMinute,
  end: (toOrdinal(shift.date) + shift.endDayOffset) * 1440 + shift.endMinute,
});

/** Explication sans motif privé, identité de collègue ni écriture. */
export function explainShiftReplacement(input: {
  shift: ExchangeShift;
  candidate: ExchangeMember;
  assignments: readonly ExchangeShift[];
  rules: ExchangeRules;
  now: string | Date;
  /** Les deux affectations initiales sont retirées lors de la simulation d'échange. */
  excludedShiftIds?: readonly string[];
  /** Constat R6 : faux pour un échange demandé et accepté par les deux personnes. */
  changeNotice?: boolean;
}): ReplacementExplanation {
  const { shift, candidate, rules } = input;
  const issues: ExchangeIssue[] = [];
  const add = (code: ExchangeIssueCode, message: string, warn = false) => {
    if (!issues.some((issue) => issue.code === code)) issues.push({ code, message, ...(warn ? { level: 'warn' as const } : {}) });
  };
  const interval = teamShiftInterval(shift);
  const now = (typeof input.now === 'string' ? Date.parse(input.now) : input.now.getTime()) / 60_000;
  if (!Number.isFinite(now)) throw new Error('Instant de simulation invalide.');
  const civil = civilInterval(shift);
  if (!published(shift)) add('unpublished', 'Ce créneau n’est plus publié et actif.');
  if (interval.start <= now) add('started', 'Ce créneau a déjà commencé.');
  if (!candidate.active) add('inactive_user', 'Ce compte n’est plus actif.');
  const dates = workingDates(shift);
  if (!dates.every((date) => belongsToPlanningTeam(candidate, shift.teamId, date))) {
    add('outside_team', 'Le rattachement à l’équipe ne couvre pas tout le créneau.');
  }
  if (shift.requiredSkillIds.some((id) => !candidate.skillIds.includes(id) || !skillValidForPeriod(candidate.skillValidity?.[id], shift.date, dates.at(-1)!))) {
    add('missing_skill', 'Une compétence requise sur ce poste manque.');
  }
  // Constat G4 : même prédicat que la simulation du planning.
  if (plannedServiceAvailability(candidate, shift, rules)) add('not_scheduled', 'Ce créneau n’est pas travaillé selon le rythme ou les fériés de cette personne.');
  for (const date of dates) {
    for (const half of ['MORNING', 'AFTERNOON'] as const) {
      const halfInterval = civilInterval({ date, startMinute: half === 'MORNING' ? 0 : 720,
        endMinute: half === 'MORNING' ? 720 : 0, endDayOffset: half === 'MORNING' ? 0 : 1 });
      if (civil.start >= halfInterval.end || civil.end <= halfInterval.start) continue;
      for (const request of candidate.requests) {
        if (!requestCoversHalf(request, date, half)) continue;
        if (['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'].includes(request.status)) {
          add('absence', 'Une absence pré-validée couvre ce créneau.');
        } else if (['PENDING', 'CHANGES_REQUESTED'].includes(request.status)) {
          add('pending_absence', 'Une demande d’absence doit être décidée avant cet échange.');
        }
      }
    }
  }
  const excludedIds = new Set([shift.id, ...(input.excludedShiftIds ?? [])]);
  const otherAssignments = [...new Map(input.assignments.map((assignment) => [assignment.id, assignment])).values()]
    .filter((assignment) => assignment.userId === candidate.id && published(assignment) && !excludedIds.has(assignment.id));
  for (const other of otherAssignments) {
    const otherInterval = teamShiftInterval(other);
    if (interval.start < otherInterval.end && interval.end > otherInterval.start) {
      add('overlap', 'Un autre créneau publié chevauche ces horaires.');
    } else {
      const gap = interval.start >= otherInterval.end ? interval.start - otherInterval.end : otherInterval.start - interval.end;
      const sameOfficeDay = rules.mode === 'OFFICE' && other.teamId === shift.teamId
        && other.date === shift.date && shift.endDayOffset === 0 && other.endDayOffset === 0;
      if (!sameOfficeDay && gap < rules.minRestMinutes) add('rest', 'Le repos entre deux créneaux serait inférieur au minimum de l’équipe.', rules.restSeverity === 'WARN');
    }
  }
  const week = weekStart(shift.date);
  const weekMinutesAfter = teamShiftMinutes(shift) + otherAssignments
    .filter((other) => weekStart(other.date) === week)
    .reduce((sum, other) => sum + teamShiftMinutes(other), 0);
  if (rules.maxWeekMinutes > 0 && weekMinutesAfter > rules.maxWeekMinutes) {
    add('weekly_limit', 'La charge prévue dépasserait le plafond hebdomadaire de l’équipe.', rules.weeklyHoursSeverity === 'WARN');
  }
  // Constat R2 : mêmes contrôles purs que la simulation du planning.
  const workingTime = workingTimeRules(rules);
  for (const issue of workingTimeIssues({ shifts: [...otherAssignments, shift].map((item) => workingTimeShift(item, teamShiftMinutes(item))), focusIds: new Set([shift.id]),
    rulesAt: () => workingTime, timeZoneAt: () => shift.timeZone })) add(issue.code, issue.message, issue.level === 'warn');
  // Constat R6 : un remplacement imposé dans le délai de prévenance demande un motif.
  if (input.changeNotice !== false && withinChangeNotice(shift.startsAt, input.now, workingTime.changeNoticeDays, shift.timeZone)) add('short_notice', changeNoticeMessage(workingTime.changeNoticeDays, 'replacement'), true);
  return { eligible: !issues.some((issue) => issue.level !== 'warn'), issues, weekMinutesAfter };
}

export function explainShiftSwap(input: {
  offered: ExchangeShift;
  requested: ExchangeShift;
  requester: ExchangeMember;
  recipient: ExchangeMember;
  assignments: readonly ExchangeShift[];
  rules: ExchangeRules;
  requestedRules?: ExchangeRules;
  now: string | Date;
}) {
  const sameTeam = input.offered.teamId === input.requested.teamId;
  const distinct = input.offered.id !== input.requested.id && input.requester.id !== input.recipient.id;
  const owned = input.offered.userId === input.requester.id && input.requested.userId === input.recipient.id;
  // Constat R6 : un échange voulu par les deux personnes n'est pas un
  // changement imposé ; le délai de prévenance ne s'y applique pas.
  const common = { assignments: input.assignments, rules: input.rules, now: input.now,
    excludedShiftIds: [input.offered.id, input.requested.id], changeNotice: false };
  const requester = explainShiftReplacement({ ...common, rules: input.requestedRules ?? input.rules, shift: input.requested, candidate: input.requester });
  const recipient = explainShiftReplacement({ ...common, shift: input.offered, candidate: input.recipient });
  return { eligible: sameTeam && distinct && owned && requester.eligible && recipient.eligible,
    sameTeam, distinct, owned, requester, recipient };
}

export type ShiftSwapStatus = 'PEER_PENDING' | 'MANAGER_PENDING' | 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'STALE';
export type ShiftSwapAction = 'peer_accept' | 'peer_decline' | 'peer_retract' | 'manager_approve' | 'manager_decline' | 'cancel';

/** Aucun raccourci entre demande de pair et accord manager. */
export function nextShiftSwapStatus(status: ShiftSwapStatus, action: ShiftSwapAction): ShiftSwapStatus {
  if (status === 'PEER_PENDING' && action === 'peer_accept') return 'MANAGER_PENDING';
  if (status === 'PEER_PENDING' && action === 'peer_decline') return 'DECLINED';
  if (status === 'MANAGER_PENDING' && action === 'manager_approve') return 'APPROVED';
  if (status === 'MANAGER_PENDING' && action === 'manager_decline') return 'DECLINED';
  if (status === 'MANAGER_PENDING' && action === 'peer_retract') return 'DECLINED';
  if (['PEER_PENDING', 'MANAGER_PENDING'].includes(status) && action === 'cancel') return 'CANCELLED';
  throw new Error('Cette réponse n’est plus possible pour cet échange.');
}

export type SwapInvalidationReason = 'STARTED' | 'MODIFIED';
/** Comparaison de la proposition figée avec les deux services actuels. */
export function swapInvalidationReason(
  swap: { organizationId: string; teamId: string; requesterId: string; recipientId: string; offeredShiftVersion: number; requestedShiftVersion: number },
  offered: Pick<ExchangeShift, 'teamId' | 'userId' | 'active' | 'published' | 'version' | 'startsAt'> & { organizationId: string },
  requested: typeof offered,
  now = new Date(),
): SwapInvalidationReason | null {
  if ([offered, requested].some((shift) => shift.organizationId !== swap.organizationId || shift.teamId !== swap.teamId || !shift.active || !shift.published)
    || offered.version !== swap.offeredShiftVersion || requested.version !== swap.requestedShiftVersion
    || offered.userId !== swap.requesterId || requested.userId !== swap.recipientId) return 'MODIFIED';
  const starts = [offered, requested].map((shift) => new Date(shift.startsAt).getTime());
  if (starts.some((start) => !Number.isFinite(start))) return 'MODIFIED';
  return Math.min(...starts) <= now.getTime() ? 'STARTED' : null;
}

/** Indicateurs descriptifs : semaine et période rattachées à la date de début.
 * Constat G7 : `startByUser` borne la fenêtre de chaque personne comme sa
 * capacité ; un service couvert par une absence confirmée (`requestsByUser`)
 * n'est pas compté. */
export function summarizeShiftEquity(input: {
  assignments: readonly ExchangeShift[];
  userIds: readonly string[];
  start: string;
  end: string;
  startByUser?: ReadonlyMap<string, string>;
  requestsByUser?: ReadonlyMap<string, readonly PresenceRequest[]>;
}) {
  return [...new Set(input.userIds)].map((userId) => {
    const start = input.startByUser?.get(userId) ?? input.start;
    const requests = input.requestsByUser?.get(userId) ?? [];
    const shifts = [...new Map(input.assignments.map((shift) => [shift.id, shift])).values()]
      .filter((shift) => shift.userId === userId && published(shift) && shift.date >= start && shift.date <= input.end)
      .filter((shift) => !requests.length || planningShiftAbsence(shift, requests) !== 'confirmed');
    let nights = 0;
    let weekends = 0;
    for (const shift of shifts) {
      const interval = civilInterval(shift);
      const dates = workingDates(shift);
      if (dates.some((date) => isoWeekday(date) >= 6)) weekends++;
      const nightMinutes = eachDay(addDays(shift.date, -1), addDays(shift.date, shift.endDayOffset)).reduce((sum, date) => {
        const night = civilInterval({ date, startMinute: 22 * 60, endMinute: 6 * 60, endDayOffset: 1 });
        return sum + Math.max(0, Math.min(interval.end, night.end) - Math.max(interval.start, night.start));
      }, 0);
      if (nightMinutes >= EQUITY_NIGHT_MINIMUM_MINUTES) nights++;
    }
    return { userId, shifts: shifts.length, minutes: shifts.reduce((sum, shift) => sum + teamShiftMinutes(shift), 0), nights, weekends };
  });
}
