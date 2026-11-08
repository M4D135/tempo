import { assertISODate } from '@/lib/dates';

export type TeamMembershipKind = 'NONE' | 'PRIMARY' | 'SECONDARY';

export interface TeamMembershipPeriod {
  startDate: string | null;
  endDate: string | null;
}

export class TeamMembershipError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'TeamMembershipError';
  }
}

/**
 * Valide une période civile inclusive. Une borne vide signifie « sans limite ».
 * Les DateTime Prisma ne doivent être construits qu'après cette validation.
 */
export function normalizeTeamMembershipPeriod(input: {
  startDate?: string | null;
  endDate?: string | null;
}): TeamMembershipPeriod {
  const startDate = input.startDate?.trim() || null;
  const endDate = input.endDate?.trim() || null;

  if (startDate) {
    try {
      assertISODate(startDate);
    } catch {
      throw new TeamMembershipError(
        'invalid_membership_start',
        'La date de début de rattachement est invalide.',
      );
    }
  }
  if (endDate) {
    try {
      assertISODate(endDate);
    } catch {
      throw new TeamMembershipError(
        'invalid_membership_end',
        'La date de fin de rattachement est invalide.',
      );
    }
  }
  if (startDate && endDate && endDate < startDate) {
    throw new TeamMembershipError(
      'invalid_membership_period',
      'La fin du rattachement doit être postérieure ou égale au début.',
    );
  }

  return { startDate, endDate };
}

/** Une période de rattachement et une période métier sont toutes deux inclusives. */
export function teamMembershipOverlaps(
  membership: TeamMembershipPeriod,
  period: { start: string; end: string },
): boolean {
  assertISODate(period.start);
  assertISODate(period.end);
  if (period.end < period.start) {
    throw new TeamMembershipError(
      'invalid_reference_period',
      'La période de référence est invalide.',
    );
  }
  return (
    (!membership.startDate || membership.startDate <= period.end)
    && (!membership.endDate || membership.endDate >= period.start)
  );
}

/**
 * Retourne les équipes d'un utilisateur sur une période, sans doublon.
 * L'équipe principale est structurelle et reste active tant qu'elle est assignée.
 */
export function uniqueTeamIdsForPeriod(input: {
  primaryTeamId: string | null;
  memberships: Array<TeamMembershipPeriod & { teamId: string }>;
  period: { start: string; end: string };
}): string[] {
  const ids = new Set<string>();
  if (input.primaryTeamId) ids.add(input.primaryTeamId);
  for (const membership of input.memberships) {
    if (
      membership.teamId !== input.primaryTeamId
      && teamMembershipOverlaps(membership, input.period)
    ) {
      ids.add(membership.teamId);
    }
  }
  return [...ids];
}

/** Compte un effectif sans compter deux fois une personne principale + secondaire. */
export function countUniqueTeamMemberIds(
  primaryMemberIds: readonly string[],
  secondaryMemberIds: readonly string[],
): number {
  return new Set([...primaryMemberIds, ...secondaryMemberIds]).size;
}

/** Fusionne les rattachements principaux et secondaires sans doublon. */
export function mergeUniqueTeamMembers<T extends { id: string }>(
  primaryMembers: readonly T[],
  secondaryMembers: readonly T[],
): T[] {
  return [...new Map(
    [...primaryMembers, ...secondaryMembers].map((member) => [member.id, member]),
  ).values()];
}
