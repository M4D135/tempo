import { tempo } from '@/server/tempo';

import type { DayPart, ScheduleDay } from './duration';
import type { PresenceRequest } from './presence';
import type { TeamMembershipPeriod } from './team-membership';

export interface AssistanceRange {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export function validateAssistanceRange(range: AssistanceRange): void {
  tempo('validateAssistanceRange', range);
}

/** Recherche bornée, du décalage le plus proche au plus lointain. */
export function nearbyLeaveRanges(range: AssistanceRange, today: string): AssistanceRange[] {
  return tempo('nearbyLeaveRanges', [range, today]);
}

export function leaveRangesOverlap(a: AssistanceRange, b: AssistanceRange): boolean {
  return tempo('leaveRangesOverlap', [a, b]);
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
  const member = (m: AssistanceMember) => ({
    primaryTeamId: m.primaryTeamId, memberships: m.memberships, schedule: m.schedule,
    holidays: [...m.holidays], requests: m.requests,
  });
  return tempo('summarizeBackupAvailability', [range, member(requester), member(backup)]);
}
