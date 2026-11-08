// Gestion managers ↔ équipes : auto-attribution des équipes sans responsable,
// cession négociée entre managers, périmètre cloisonné par organisation.
//
// Cloisonnement : chaque opération relit l'état réel en base (équipe active,
// responsable courant, permissions effectives du destinataire) au moment de
// la décision — jamais un identifiant fourni par le client ne fait foi.

import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { todayISO } from '@/lib/dates';
import { audit } from '@/server/services/audit';
import { notify } from '@/server/services/notify';
import { conflict, DomainError, forbidden, notFound } from '@/server/services/errors';
import { checkPermission, getFreshEffectivePermissions } from '@/server/acl/engine';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';
import { personDisplayName } from '@/server/domain/person-name';

type TeamAssignmentActor = {
  id: string;
  organizationId: string;
};

export interface TeamCard {
  id: string;
  name: string;
  color: string;
  memberCount: number;
  managerName: string | null;
}

export interface TransferCard {
  id: string;
  teamId: string;
  teamName: string;
  teamColor: string;
  counterpartName: string;
  message: string | null;
  createdAt: Date;
}

const teamCardSelect = {
  id: true,
  name: true,
  color: true,
  managerId: true,
  manager: { select: { firstName: true, lastName: true, displayName: true } },
  _count: { select: { primaryMembers: true, memberships: true } },
} as const;

type TeamCardRow = {
  id: string;
  name: string;
  color: string;
  managerId: string | null;
  manager: { firstName: string; lastName: string; displayName: string | null } | null;
  _count: { primaryMembers: number; memberships: number };
};

function toCard(row: TeamCardRow): TeamCard {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    memberCount: row._count.primaryMembers + row._count.memberships,
    managerName: row.manager
      ? personDisplayName(row.manager.firstName, row.manager.lastName)
      : null,
  };
}

/** Équipes managées ou co-gérées (éditeur OWNER/DEPUTY) : périmètre de gestion. */
export function managedOrEditorTeamsWhere(
  userId: string,
): Prisma.TeamWhereInput {
  return {
    OR: [
      { managerId: userId },
      {
        ruleEditors: {
          some: { userId, role: { in: ['OWNER', 'DEPUTY'] } },
        },
      },
    ],
  };
}

async function requireTeamSelfAssignment(actor: TeamAssignmentActor) {
  if (!(await checkPermission(actor.id, 'team.assign.self'))) {
    throw forbidden(
      'Vous ne pouvez pas gérer vos responsabilités d’équipe. Permission « team.assign.self » requise.',
    );
  }
  const active = await db.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!active) throw forbidden('Compte inactif.');
}

/** Un utilisateur peut-il se voir céder la responsabilité d’une équipe ? */
async function canReceiveTeam(userId: string): Promise<boolean> {
  const permissions = await getFreshEffectivePermissions(userId);
  return !!permissions
    && (permissions.has('team.assign.self') || permissions.has('team.manage'));
}

/**
 * Vue complète « Mes équipes » : périmètre géré, co-gestion, rattachements,
 * équipes orphelines prenable, équipes des autres (lecture) et échanges en cours.
 */
export async function listMyTeams(actor: TeamAssignmentActor) {
  await requireTeamSelfAssignment(actor);
  const today = todayISO();

  const [teams, editorRows, incomingRequests, outgoingRequests] = await Promise.all([
    db.team.findMany({
      where: {
        organizationId: actor.organizationId,
        active: true,
        OR: [
          { managerId: actor.id },
          {
            ruleEditors: {
              some: { userId: actor.id, role: { in: ['OWNER', 'DEPUTY'] } },
            },
          },
          {
            memberships: {
              some: {
                userId: actor.id,
                ...membershipOverlapsPeriodWhere({ start: today, end: today }),
              },
            },
          },
          { managerId: null },
        ],
      },
      orderBy: { name: 'asc' },
      select: teamCardSelect,
    }),
    db.teamRuleEditor.findMany({
      where: { userId: actor.id, role: { in: ['OWNER', 'DEPUTY'] } },
      select: { teamId: true },
    }),
    db.teamResponsibilityRequest.findMany({
      where: {
        organizationId: actor.organizationId,
        status: 'PENDING',
        toManagerId: actor.id,
        team: { active: true },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        message: true,
        createdAt: true,
        team: { select: { id: true, name: true, color: true } },
        fromManager: {
          select: { firstName: true, lastName: true, displayName: true },
        },
      },
    }),
    db.teamResponsibilityRequest.findMany({
      where: {
        organizationId: actor.organizationId,
        status: 'PENDING',
        fromManagerId: actor.id,
        team: { active: true },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        message: true,
        createdAt: true,
        team: { select: { id: true, name: true, color: true } },
        toManager: {
          select: { firstName: true, lastName: true, displayName: true },
        },
      },
    }),
  ]);

  const editorTeamIds = new Set(editorRows.map((row) => row.teamId));
  const mine: TeamCard[] = [];
  const coManaged: TeamCard[] = [];
  const memberOf: TeamCard[] = [];
  const unclaimed: TeamCard[] = [];
  for (const row of teams) {
    if (row.managerId === actor.id) mine.push(toCard(row));
    else if (!row.managerId) unclaimed.push(toCard(row));
    else if (editorTeamIds.has(row.id)) coManaged.push(toCard(row));
    else memberOf.push(toCard(row));
  }

  // Destinataires possibles d'une cession : managers actifs du tenant capables
  // de recevoir une équipe, soi exclu.
  const candidatesRaw = await db.user.findMany({
    where: {
      organizationId: actor.organizationId,
      status: 'ACTIVE',
      id: { not: actor.id },
    },
    orderBy: [{ firstName: 'asc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
    },
    take: 200,
  });
  const candidates: Array<{ id: string; name: string }> = [];
  for (const candidate of candidatesRaw) {
    if (await canReceiveTeam(candidate.id)) {
      candidates.push({
        id: candidate.id,
        name: personDisplayName(candidate.firstName, candidate.lastName),
      });
    }
  }

  const toTransferCard = (
    row: (typeof incomingRequests)[number] | (typeof outgoingRequests)[number],
  ): TransferCard => ({
    id: row.id,
    teamId: row.team.id,
    teamName: row.team.name,
    teamColor: row.team.color,
    counterpartName: 'fromManager' in row
      ? personDisplayName(row.fromManager.firstName, row.fromManager.lastName)
      : personDisplayName(row.toManager.firstName, row.toManager.lastName),
    message: row.message,
    createdAt: row.createdAt,
  });

  return {
    mine,
    coManaged,
    memberOf,
    unclaimed,
    incoming: incomingRequests.map(toTransferCard),
    outgoing: outgoingRequests.map(toTransferCard),
    candidates,
  };
}

/** Prend la responsabilité d'une équipe ORPHELINE. Jamais celle d'un autre. */
export async function claimTeam(actor: TeamAssignmentActor, teamId: string) {
  await requireTeamSelfAssignment(actor);
  const claimed = await db.team.updateMany({
    where: {
      id: teamId,
      organizationId: actor.organizationId,
      active: true,
      managerId: null,
    },
    data: { managerId: actor.id },
  });
  if (claimed.count === 0) {
    const exists = await db.team.findFirst({
      where: { id: teamId, organizationId: actor.organizationId },
      select: { managerId: true, active: true },
    });
    if (!exists) throw notFound('Équipe');
    if (!exists.active) throw new DomainError('team_inactive', 'Cette équipe est désactivée.');
    throw conflict(
      'team_already_managed',
      'Cette équipe a déjà un responsable. Proposez-lui une cession ou contactez l’administration.',
    );
  }
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'team.claim',
    subjectType: 'team',
    subjectId: teamId,
  });
}

/** Rend une équipe dont on est responsable (elle redevient orpheline). */
export async function releaseTeam(actor: TeamAssignmentActor, teamId: string) {
  await requireTeamSelfAssignment(actor);
  const released = await db.team.updateMany({
    where: {
      id: teamId,
      organizationId: actor.organizationId,
      managerId: actor.id,
    },
    data: { managerId: null },
  });
  if (released.count === 0) throw notFound('Équipe dont vous êtes responsable');
  await db.teamResponsibilityRequest.updateMany({
    where: {
      teamId,
      status: 'PENDING',
    },
    data: {
      status: 'CANCELLED',
      decisionNote: 'Responsabilité rendue par le manager sortant.',
      decidedAt: new Date(),
    },
  });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'team.release',
    subjectType: 'team',
    subjectId: teamId,
  });
}

/** Le responsable actuel propose la cession d'une de ses équipes. */
export async function proposeTeamTransfer(
  actor: TeamAssignmentActor,
  input: { teamId: string; toManagerId: string; message?: string | null },
) {
  await requireTeamSelfAssignment(actor);
  if (input.toManagerId === actor.id) {
    throw new DomainError(
      'transfer_to_self',
      'Vous êtes déjà responsable de vos équipes : choisissez un autre manager.',
    );
  }
  const team = await db.team.findFirst({
    where: {
      id: input.teamId,
      organizationId: actor.organizationId,
      active: true,
      managerId: actor.id,
    },
    select: { id: true, name: true },
  });
  if (!team) throw forbidden('Vous n’êtes pas responsable de cette équipe.');

  const target = await db.user.findFirst({
    where: {
      id: input.toManagerId,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
    },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!target) throw notFound('Manager destinataire');
  if (!(await canReceiveTeam(target.id))) {
    throw new DomainError(
      'transfer_target_not_eligible',
      'Ce compte ne peut pas recevoir la responsabilité d’une équipe.',
    );
  }
  const existing = await db.teamResponsibilityRequest.findFirst({
    where: { teamId: team.id, toManagerId: target.id, status: 'PENDING' },
    select: { id: true },
  });
  if (existing) {
    throw conflict(
      'transfer_already_pending',
      'Une proposition identique attend déjà la réponse de ce manager.',
    );
  }

  const created = await db.teamResponsibilityRequest.create({
    data: {
      organizationId: actor.organizationId,
      teamId: team.id,
      fromManagerId: actor.id,
      toManagerId: target.id,
      message: input.message?.trim()?.slice(0, 500) || null,
    },
  });
  const actorName = await db.user.findUnique({
    where: { id: actor.id },
    select: { firstName: true, lastName: true },
  });
  await notify({
    userId: target.id,
    type: 'team_transfer_requested',
    title: 'Cession d’équipe proposée',
    body: `${personDisplayName(actorName?.firstName ?? '', actorName?.lastName)} vous propose de prendre la responsabilité de « ${team.name} ».`,
    actionUrl: '/mes-equipes',
    sourceKey: `team-transfer:${created.id}`,
  });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'team.transfer_propose',
    subjectType: 'team_responsibility_request',
    subjectId: created.id,
    data: { teamId: team.id, toManagerId: target.id },
  });
  return created;
}

/** Le destinataire accepte ou refuse la cession proposée. */
export async function decideTeamTransfer(
  actor: TeamAssignmentActor,
  requestId: string,
  accept: boolean,
  note?: string | null,
) {
  await requireTeamSelfAssignment(actor);
  return db.$transaction(async (tx) => {
    const request = await tx.teamResponsibilityRequest.findFirst({
      where: {
        id: requestId,
        organizationId: actor.organizationId,
        toManagerId: actor.id,
      },
      select: {
        id: true,
        teamId: true,
        fromManagerId: true,
        status: true,
        team: { select: { id: true, name: true, active: true } },
      },
    });
    if (!request) throw notFound('Proposition de cession');
    if (request.status !== 'PENDING') {
      throw conflict('transfer_already_decided', 'Cette proposition a déjà été traitée.');
    }
    if (!(await canReceiveTeam(actor.id))) {
      throw forbidden('Votre compte ne peut pas recevoir de responsabilité d’équipe.');
    }
    if (!accept) {
      await tx.teamResponsibilityRequest.update({
        where: { id: request.id },
        data: {
          status: 'DECLINED',
          decisionNote: note?.trim()?.slice(0, 500) || null,
          decidedAt: new Date(),
        },
      });
      await notify({
        userId: request.fromManagerId,
        type: 'team_transfer_declined',
        title: 'Cession refusée',
        body: `« ${request.team.name} » : le manager destinataire a décliné votre proposition.`,
        actionUrl: '/mes-equipes',
        sourceKey: `team-transfer-declined:${request.id}`,
      }, tx);
      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'team.transfer_decline',
        subjectType: 'team_responsibility_request',
        subjectId: request.id,
        data: { teamId: request.teamId },
      }, tx);
      return { accepted: false as const };
    }

    if (!request.team.active) {
      throw conflict('team_inactive', 'Cette équipe est désactivée : cession impossible.');
    }
    // Garde concurrente : la cession ne passe que si le cédant est TOUJOURS
    // le responsable. Sinon, la proposition expire explicitement.
    const handedOver = await tx.team.updateMany({
      where: {
        id: request.teamId,
        managerId: request.fromManagerId,
      },
      data: { managerId: actor.id },
    });
    if (handedOver.count === 0) {
      await tx.teamResponsibilityRequest.update({
        where: { id: request.id },
        data: {
          status: 'CANCELLED',
          decisionNote: 'Le responsable a changé avant la décision.',
          decidedAt: new Date(),
        },
      });
      throw conflict(
        'transfer_stale',
        'Le responsable de cette équipe a changé entre-temps. La proposition est annulée.',
      );
    }
    await tx.teamResponsibilityRequest.update({
      where: { id: request.id },
      data: {
        status: 'ACCEPTED',
        decisionNote: note?.trim()?.slice(0, 500) || null,
        decidedAt: new Date(),
      },
    });
    // Une seule responsabilité : les autres propositions sur cette équipe expirent.
    await tx.teamResponsibilityRequest.updateMany({
      where: {
        teamId: request.teamId,
        status: 'PENDING',
        id: { not: request.id },
      },
      data: {
        status: 'CANCELLED',
        decisionNote: 'Équipe cédée à un autre manager.',
        decidedAt: new Date(),
      },
    });
    const targetName = await tx.user.findUnique({
      where: { id: actor.id },
      select: { firstName: true, lastName: true },
    });
    await notify({
      userId: request.fromManagerId,
      type: 'team_transfer_accepted',
      title: 'Cession acceptée',
      body: `« ${request.team.name} » est désormais gérée par ${personDisplayName(targetName?.firstName ?? '', targetName?.lastName)}.`,
      actionUrl: '/mes-equipes',
      sourceKey: `team-transfer-accepted:${request.id}`,
    }, tx);
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team.transfer_accept',
      subjectType: 'team_responsibility_request',
      subjectId: request.id,
      data: { teamId: request.teamId, fromManagerId: request.fromManagerId },
    }, tx);
    return { accepted: true as const };
  });
}

/** L'émetteur retire sa proposition tant qu'elle est en attente. */
export async function cancelTeamTransfer(
  actor: TeamAssignmentActor,
  requestId: string,
) {
  await requireTeamSelfAssignment(actor);
  const cancelled = await db.teamResponsibilityRequest.updateMany({
    where: {
      id: requestId,
      organizationId: actor.organizationId,
      fromManagerId: actor.id,
      status: 'PENDING',
    },
    data: {
      status: 'CANCELLED',
      decisionNote: 'Retirée par l’émetteur.',
      decidedAt: new Date(),
    },
  });
  if (cancelled.count === 0) throw notFound('Proposition de cession en attente');
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'team.transfer_cancel',
    subjectType: 'team_responsibility_request',
    subjectId: requestId,
  });
}
