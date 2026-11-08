import { addDays, assertISODate, diffDays, eachDay } from '@/lib/dates';
import type { DayPart, ScheduleDay } from './duration';
import { validateParts } from './duration';
import { classifyPresenceHalf, isScheduledHalf, requestCoversHalf, type PresenceRequest } from './presence';
import { uniqueTeamIdsForPeriod, type TeamMembershipPeriod } from './team-membership';

export interface AssistanceRange {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export function validateAssistanceRange(range: AssistanceRange): void {
  assertISODate(range.startDate);
  assertISODate(range.endDate);
  validateParts(range.startDate, range.endDate, range.startPart, range.endPart);
  if (diffDays(range.startDate, range.endDate) > 62) {
    throw new Error('L’aide au planning est disponible pour des périodes de 63 jours maximum.');
  }
}

/** Recherche bornée, du décalage le plus proche au plus lointain. */
export function nearbyLeaveRanges(range: AssistanceRange, today: string): AssistanceRange[] {
  validateAssistanceRange(range);
  assertISODate(today);
  const candidates: AssistanceRange[] = [];
  for (let distance = 1; distance <= 14; distance++) {
    for (const offset of [distance, -distance]) {
      const startDate = addDays(range.startDate, offset);
      if (startDate < today) continue;
      candidates.push({ ...range, startDate, endDate: addDays(range.endDate, offset) });
    }
  }
  return candidates;
}

export function leaveRangesOverlap(a: AssistanceRange, b: AssistanceRange): boolean {
  const start = a.startDate > b.startDate ? a.startDate : b.startDate;
  const end = a.endDate < b.endDate ? a.endDate : b.endDate;
  if (start > end) return false;
  return eachDay(start, end).some((date) =>
    (['MORNING', 'AFTERNOON'] as const).some((half) =>
      requestCoversHalf(a, date, half) && requestCoversHalf(b, date, half),
    ),
  );
}

export interface AssistanceMember {
  primaryTeamId: string | null;
  memberships: Array<TeamMembershipPeriod & { teamId: string }>;
  schedule: readonly ScheduleDay[] | null;
  holidays: ReadonlySet<string>;
  requests: readonly PresenceRequest[];
}

export interface BackupAvailability {
  total: number;
  available: number;
  tentative: number;
  unavailable: number;
  conflicts: Array<{ date: string; half: 'MORNING' | 'AFTERNOON'; tentative: boolean }>;
}

/** Ne révèle jamais le type ni le motif d'une absence. */
export function summarizeBackupAvailability(
  range: AssistanceRange,
  requester: AssistanceMember,
  backup: AssistanceMember,
): BackupAvailability {
  validateAssistanceRange(range);
  const result: BackupAvailability = { total: 0, available: 0, tentative: 0, unavailable: 0, conflicts: [] };
  for (const date of eachDay(range.startDate, range.endDate)) {
    const period = { start: date, end: date };
    const requesterTeams = new Set(uniqueTeamIdsForPeriod({ ...requester, period }));
    const sameTeam = uniqueTeamIdsForPeriod({ ...backup, period }).some((id) => requesterTeams.has(id));
    for (const half of ['MORNING', 'AFTERNOON'] as const) {
      if (!requestCoversHalf(range, date, half)
        || requester.holidays.has(date)
        || !isScheduledHalf(requester.schedule, date, half)) continue;
      result.total++;
      const state = sameTeam ? classifyPresenceHalf({
        schedule: backup.schedule, requests: backup.requests, date, half,
        nonWorking: backup.holidays.has(date),
      }) : 'not_scheduled';
      if (state === 'present') result.available++;
      else {
        if (state === 'tentative') result.tentative++;
        else result.unavailable++;
        if (result.conflicts.length < 6) result.conflicts.push({ date, half, tentative: state === 'tentative' });
      }
    }
  }
  return result;
}
