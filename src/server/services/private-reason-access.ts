// Lecture du motif privé d'une demande (constat R3, rapport H §11).
//
// Seul point de passage pour rendre `privateReason` à un écran ou à l'API :
// le titulaire le lit librement ; une personne autorisée à voir toute
// l'organisation le lit aussi, et chaque lecture laisse une trace d'audit, une
// seule par lecteur, par demande et par jour civil du lecteur. La trace ne
// contient jamais le motif.

import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import {
  PRIVATE_REASON_READ_ACTION,
  isPrivateReasonAuthor,
  privateReasonDisclosure,
  privateReasonReadKey,
  privateReasonSubject,
  type PrivateReasonChannel,
} from '@/server/domain/private-reason';
import { audit } from './audit';

interface Reader {
  id: string;
  organizationId: string;
  timezone?: string | null;
}

interface RequestWithPrivateReason {
  id: string;
  organizationId: string;
  userId: string;
  privateReason: string | null;
  /** Événements de la demande, dans l'ordre chronologique : un transfert
   * d'offboarding change l'auteur, que `data.fromUserId` désigne. */
  events: ReadonlyArray<{ type: string; data?: unknown }>;
}

/**
 * Rend le motif privé si le lecteur y a droit, sinon `null`. Pour un lecteur
 * qui n'est pas le titulaire, la trace est écrite AVANT de rendre le motif :
 * si l'audit échoue, le motif n'est pas rendu.
 */
export async function revealPrivateReason(
  reader: Reader,
  request: RequestWithPrivateReason,
  channel: PrivateReasonChannel,
  options: { now?: Date } = {},
): Promise<string | null> {
  // Garde d'organisation : jamais de motif d'un autre tenant, même mal routé.
  if (request.organizationId !== reader.organizationId) return null;
  const isOwner = isPrivateReasonAuthor({
    readerId: reader.id,
    requestUserId: request.userId,
    eventTypes: request.events.map((event) => event.type),
  });
  const disclosure = privateReasonDisclosure({
    isOwner,
    canViewAll: !isOwner && !!request.privateReason?.trim()
      && await checkPermission(reader.id, 'request.view.all'),
    privateReason: request.privateReason,
  });
  if (!disclosure.visible) return null;
  if (disclosure.audit) await recordPrivateReasonRead(reader, request, channel, options.now ?? new Date());
  return request.privateReason;
}

async function recordPrivateReasonRead(
  reader: Reader,
  request: RequestWithPrivateReason,
  channel: PrivateReasonChannel,
  now: Date,
): Promise<void> {
  const day = todayISO(reader.timezone || 'Europe/Paris', now);
  const key = privateReasonReadKey({
    organizationId: reader.organizationId,
    readerId: reader.id,
    requestId: request.id,
    day,
  });
  await db.$transaction(async (tx) => {
    // Deux lectures simultanées (onglets, rafraîchissement) ne doublent pas la
    // trace : le verrou consultatif sérialise le contrôle puis l'écriture.
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const existing = await tx.auditEvent.findFirst({
      where: {
        organizationId: reader.organizationId,
        actorId: reader.id,
        action: PRIVATE_REASON_READ_ACTION,
        subjectType: 'leave_request',
        subjectId: request.id,
        data: { path: ['day'], equals: day },
      },
      select: { id: true },
    });
    if (existing) return;
    await audit({
      organizationId: reader.organizationId,
      actorId: reader.id,
      action: PRIVATE_REASON_READ_ACTION,
      subjectType: 'leave_request',
      subjectId: request.id,
      data: { day, channel, ...privateReasonSubject(request) },
    }, tx);
  });
}
