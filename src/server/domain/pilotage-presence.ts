import { publishedScheduledHalf, type PublishedPresence } from './published-presence';
import { eachDay, isoWeekday } from '@/lib/dates';
import { minimumRequiredForTeamSlot } from './coverage';
import type { ScheduleDay } from './duration';
import { classifyPresenceHalf, type CalendarPresenceState, type PresenceHalf, type PresenceRequest } from './presence';
import { teamMembershipOverlaps, type TeamMembershipPeriod } from './team-membership';

export interface PilotageMember {
  id: string;
  primaryTeamId: string | null;
  memberships: readonly (TeamMembershipPeriod & { teamId: string })[];
  schedule: readonly ScheduleDay[] | null | undefined;
  requests: readonly PresenceRequest[];
  holidays: ReadonlySet<string>;
  publishedPlanning?: PublishedPresence;
}

export interface PilotageTeam {
  id: string;
  name: string;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailable: number;
  minimumAvailablePercent: number;
}

export interface PilotageCoverageHalf {
  scheduled: number;
  /** Disponibles si toutes les demandes en attente sont pré-validées. */
  available: number;
  tentative: number;
  away: number;
  required: number;
  below: boolean;
  /** Le seuil est déjà franchi avec les seules absences confirmées. */
  confirmedBelow: boolean;
}

export interface PilotageRiskSlot extends PilotageCoverageHalf {
  teamId: string;
  date: string;
  half: PresenceHalf;
}

export function belongsToPilotageScope(
  member: PilotageMember,
  teamIds: ReadonlySet<string>,
  date: string,
): boolean {
  if (member.primaryTeamId && teamIds.has(member.primaryTeamId)) return true;
  return member.memberships.some((membership) => (
    teamIds.has(membership.teamId)
    && teamMembershipOverlaps(membership, { start: date, end: date })
  ));
}

/** La même lecture datée sert à la grille, au graphique et aux seuils. */
export function classifyPilotageHalf(
  member: PilotageMember,
  teamIds: ReadonlySet<string>,
  date: string,
  half: PresenceHalf,
): CalendarPresenceState {
  if (!belongsToPilotageScope(member, teamIds, date)) return 'outside_membership';
  return classifyPresenceHalf({
    schedule: member.schedule,
    requests: member.requests,
    date,
    half,
    nonWorking: member.holidays.has(date),
    scheduled: publishedScheduledHalf(member.publishedPlanning, new Set([...teamIds].filter((teamId) => belongsToPilotageScope(member, new Set([teamId]), date))), member.id, date, half),
  });
}

export function summarizePilotageTeamHalf(input: {
  team: PilotageTeam;
  members: readonly PilotageMember[];
  date: string;
  half: PresenceHalf;
}): PilotageCoverageHalf {
  const teamIds = new Set([input.team.id]);
  let available = 0;
  let tentative = 0;
  let away = 0;
  // Une personne rattachée plusieurs fois ne représente qu'une présence.
  for (const member of new Map(input.members.map((member) => [member.id, member])).values()) {
    const state = classifyPilotageHalf(member, teamIds, input.date, input.half);
    if (state === 'present') available++;
    else if (state === 'tentative') tentative++;
    else if (state === 'away') away++;
  }
  const scheduled = available + tentative + away;
  const required = input.team.coverageMode === 'OFF' ? 0 : minimumRequiredForTeamSlot({
    name: input.team.name,
    minimumAvailable: input.team.minimumAvailable,
    thresholdType: input.team.coverageThresholdType,
    minimumAvailablePercent: input.team.minimumAvailablePercent,
    mode: input.team.coverageMode,
  }, scheduled);
  return {
    scheduled,
    available,
    tentative,
    away,
    required,
    // Les jours sans effectif planifié (férié, fermeture) ne sont pas des alertes.
    below: scheduled > 0 && required > 0 && available < required,
    confirmedBelow: scheduled > 0 && required > 0 && available + tentative < required,
  };
}

export function computePilotageWindow(input: {
  teams: readonly PilotageTeam[];
  members: readonly PilotageMember[];
  start: string;
  end: string;
}) {
  const dates = eachDay(input.start, input.end);
  const teamIds = new Set(input.teams.map((team) => team.id));
  const members = [...new Map(input.members.map((member) => [member.id, member])).values()];
  const memberHalves = new Map(members.map((member) => [member.id, dates.map((date) => ({
    morning: classifyPilotageHalf(member, teamIds, date, 'MORNING'),
    afternoon: classifyPilotageHalf(member, teamIds, date, 'AFTERNOON'),
  }))]));
  const presenceDays = dates.map((date, index) => {
    let present = 0;
    let tentative = 0;
    let away = 0;
    for (const halves of memberHalves.values()) {
      const states = [halves[index].morning, halves[index].afternoon];
      if (states.includes('away')) away++;
      else if (states.includes('tentative')) tentative++;
      else if (states.includes('present')) present++;
    }
    return { date, weekday: isoWeekday(date), scheduled: present + tentative + away, present, tentative, away };
  });
  const teamDays = input.teams.map((team) => ({
    teamId: team.id,
    days: dates.map((date) => ({
      date,
      morning: summarizePilotageTeamHalf({ team, members, date, half: 'MORNING' }),
      afternoon: summarizePilotageTeamHalf({ team, members, date, half: 'AFTERNOON' }),
    })),
  }));
  const riskSlots: PilotageRiskSlot[] = teamDays.flatMap(({ teamId, days }) => (
    days.flatMap((day) => (['MORNING', 'AFTERNOON'] as const).flatMap((half) => {
      const summary = half === 'MORNING' ? day.morning : day.afternoon;
      return summary.below ? [{ teamId, date: day.date, half, ...summary }] : [];
    }))
  )).sort((left, right) => (
    left.date.localeCompare(right.date)
    || Number(left.half === 'AFTERNOON') - Number(right.half === 'AFTERNOON')
    || left.teamId.localeCompare(right.teamId)
  ));
  return { dates, memberHalves, presenceDays, teamDays, riskSlots };
}
