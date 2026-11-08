import { db } from '@/server/db';
import {
  normalizeTeamMembershipPeriod,
  TeamMembershipError,
  type TeamMembershipKind,
} from '@/server/domain/team-membership';
import { audit } from '@/server/services/audit';
import { DomainError, notFound } from '@/server/services/errors';
import {
  civilDateToStorage,
  storageDateToCivil,
} from '@/server/services/team-scope';

export interface SetTeamAssignmentInput {
  organizationId: string;
  actorId: string;
  userId: string;
  teamId: string;
  kind: TeamMembershipKind;
  startDate?: string | null;
  endDate?: string | null;
}

/**
 * Écrit atomiquement le rattachement d'une personne à une équipe.
 *
 * Une même paire utilisateur/équipe est soit principale, soit secondaire,
 * jamais les deux. L'ancien rattachement principal n'est pas converti
 * implicitement en rattachement secondaire.
 */
export async function setTeamAssignment(input: SetTeamAssignmentInput): Promise<void> {
  let period;
  try {
    period = normalizeTeamMembershipPeriod(input);
  } catch (error) {
    if (error instanceof TeamMembershipError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }

  await db.$transaction(async (tx) => {
    const [actor, user, team] = await Promise.all([
      tx.user.findFirst({
        where: {
          id: input.actorId,
          organizationId: input.organizationId,
          status: 'ACTIVE',
        },
        select: { id: true },
      }),
      tx.user.findFirst({
        where: {
          id: input.userId,
          organizationId: input.organizationId,
        },
        select: {
          id: true,
          primaryTeamId: true,
        },
      }),
      tx.team.findFirst({
        where: {
          id: input.teamId,
          organizationId: input.organizationId,
        },
        select: { id: true },
      }),
    ]);
    // Même réponse pour un identifiant absent et un identifiant d'un autre tenant.
    if (!actor || !user || !team) throw notFound('Personne ou équipe');

    const membership = await tx.teamMembership.findFirst({
      where: {
        userId: user.id,
        teamId: team.id,
        user: { organizationId: input.organizationId },
        team: { organizationId: input.organizationId },
      },
      select: {
        id: true,
        startDate: true,
        endDate: true,
      },
    });
    const before = user.primaryTeamId === team.id
      ? { kind: 'PRIMARY' as const, startDate: null, endDate: null }
      : membership
        ? {
            kind: 'SECONDARY' as const,
            startDate: storageDateToCivil(membership.startDate),
            endDate: storageDateToCivil(membership.endDate),
          }
        : { kind: 'NONE' as const, startDate: null, endDate: null };

    if (input.kind === 'PRIMARY') {
      await tx.user.update({
        where: { id: user.id },
        data: { primaryTeamId: team.id },
      });
      await tx.teamMembership.deleteMany({
        where: { userId: user.id, teamId: team.id },
      });
    } else if (input.kind === 'SECONDARY') {
      if (user.primaryTeamId === team.id) {
        await tx.user.update({
          where: { id: user.id },
          data: { primaryTeamId: null },
        });
      }
      await tx.teamMembership.upsert({
        where: {
          teamId_userId: {
            teamId: team.id,
            userId: user.id,
          },
        },
        create: {
          teamId: team.id,
          userId: user.id,
          startDate: period.startDate ? civilDateToStorage(period.startDate) : null,
          endDate: period.endDate ? civilDateToStorage(period.endDate) : null,
        },
        update: {
          startDate: period.startDate ? civilDateToStorage(period.startDate) : null,
          endDate: period.endDate ? civilDateToStorage(period.endDate) : null,
        },
      });
    } else {
      if (user.primaryTeamId === team.id) {
        await tx.user.update({
          where: { id: user.id },
          data: { primaryTeamId: null },
        });
      }
      await tx.teamMembership.deleteMany({
        where: { userId: user.id, teamId: team.id },
      });
    }

    const after = input.kind === 'SECONDARY'
      ? { kind: input.kind, ...period }
      : { kind: input.kind, startDate: null, endDate: null };
    await audit(
      {
        organizationId: input.organizationId,
        actorId: actor.id,
        action: 'team.membership.update',
        subjectType: 'user',
        subjectId: user.id,
        data: {
          teamId: team.id,
          before,
          after,
        },
      },
      tx,
    );
  });
}
