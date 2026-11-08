import { getPersonalFeatureState } from './personal-features';
import { lockFeatureConfiguration } from './feature-configuration';
import { db } from '@/server/db';
import { Prisma, type LeaveHandover, type LeaveRequest } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { todayISO } from '@/lib/dates';
import {
  canRequestHandover, canRespondToHandover, effectiveHandoverStatus, sameHandoverScope,
  shouldInvalidateHandover, type HandoverResponse, type HandoverStatus,
} from '@/server/domain/handover';
import { checkPermission } from '@/server/acl/engine';
import { isTransferredOnOffboard } from '@/server/domain/private-reason';
import { audit } from './audit';
import { notify } from './notify';
import { withSerializable } from './transactions';
import { conflict, DomainError, forbidden, notFound } from './errors';

type Tx = Prisma.TransactionClient;
const NAME_SELECT = { displayName: true, firstName: true, lastName: true } as const;
const nameOf = (user: { displayName: string | null; firstName: string; lastName: string }) =>
  user.displayName ?? `${user.firstName} ${user.lastName}`;

async function handoverFeatureAllows(request: LeaveRequest, existing: boolean, tx: Tx = db) {
  if (existing) return true;
  const features = await getPersonalFeatureState(request.organizationId, request.userId, tx);
  const stoppedAt = features.disabledSince.handovers;
  return features.enabled.handovers || !!(stoppedAt && request.submittedAt && request.submittedAt.getTime() < new Date(stoppedAt).getTime());
}

function assertVersion(version: number) {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DomainError('invalid_version', 'Actualisez la page avant de réessayer.');
  }
}

async function requireActiveActor(tx: Tx, actor: SafeUser) {
  const active = await tx.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!active) throw forbidden('Votre compte ne peut pas intervenir sur cette passation.');
}

async function hasInheritedTexts(tx: Tx, requestId: string): Promise<boolean> {
  const events = await tx.leaveRequestEvent.findMany({ where: { requestId }, select: { type: true } });
  return isTransferredOnOffboard(events.map((event) => event.type));
}

async function requireOwnHandoverTexts(tx: Tx, requestId: string) {
  if (await hasInheritedTexts(tx, requestId)) {
    throw conflict('inherited_handover', 'Cette demande provient d’un ancien transfert. Demandez à l’administration de la rendre à son auteur avant de modifier ou partager sa passation.');
  }
}

/** Verrou partagé avec les mutations de demande, sans toucher à son statut ni à sa version. */
async function lockedRequest(tx: Tx, organizationId: string, requestId: string) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "LeaveRequest" WHERE "id" = ${requestId} AND "organizationId" = ${organizationId} FOR UPDATE`);
  const request = await tx.leaveRequest.findFirst({ where: { id: requestId, organizationId } });
  if (!request) throw notFound('Passation');
  return request;
}

async function activeBackup(tx: Tx, request: Pick<LeaveRequest, 'userId' | 'backupUserId' | 'organizationId'>) {
  if (!request.backupUserId || request.backupUserId === request.userId) {
    throw new DomainError('invalid_backup', 'Choisissez un autre collègue pour assurer le relais.');
  }
  const backup = await tx.user.findFirst({
    where: { id: request.backupUserId, organizationId: request.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true, ...NAME_SELECT },
  });
  if (!backup) throw new DomainError('unavailable_backup', 'Cette personne n’est plus disponible comme relais. Choisissez un autre collègue.');
  return backup;
}

async function recordHandoverEvent(tx: Tx, request: LeaveRequest, handover: Pick<LeaveHandover, 'id' | 'version' | 'backupUserId'> | null, actorId: string, type: string) {
  const data = handover ? { handoverId: handover.id, version: handover.version, backupUserId: handover.backupUserId } : {};
  await tx.leaveRequestEvent.create({ data: { requestId: request.id, type, actorId, data } });
  await audit({ organizationId: request.organizationId, actorId, action: type.replace('handover_', 'handover.'),
    subjectType: 'leave_request', subjectId: request.id, data }, tx);
}

/** À appeler dans la transaction qui change les dates, le relais, la note ou clôt la demande. */
export async function invalidateHandover(tx: Tx, before: LeaveRequest, after: LeaveRequest, actorId: string) {
  if (before.id !== after.id || before.organizationId !== after.organizationId) throw forbidden();
  if (!shouldInvalidateHandover(before, after)) return;
  const handover = await tx.leaveHandover.findFirst({
    where: { requestId: after.id, organizationId: after.organizationId, status: { not: 'INVALIDATED' } },
  });
  if (!handover) return;
  const updated = await tx.leaveHandover.updateMany({
    where: { id: handover.id, organizationId: after.organizationId, version: handover.version },
    data: { status: 'INVALIDATED', version: { increment: 1 } },
  });
  if (!updated.count) throw conflict('handover_changed', 'La passation a changé. Actualisez la page.');
  await recordHandoverEvent(tx, after, { ...handover, version: handover.version + 1 }, actorId, 'handover_invalidated');
  await notify({ organizationId: after.organizationId, userId: handover.backupUserId,
    type: 'handover_invalidated', title: 'Une sollicitation de relais n’est plus valable',
    body: 'La demande ou sa passation a changé. Une nouvelle confirmation sera nécessaire.',
    actionUrl: '/relais', sourceKey: `handover:${handover.id}:${handover.version + 1}:invalidated` }, tx);
}

/** Sollicitation volontaire : aucun accord ni aucune notification n’est créé à la lecture. */
export async function requestHandover(actor: SafeUser, requestId: string, expectedRequestVersion: number) {
  assertVersion(expectedRequestVersion);
  if (!(await checkPermission(actor.id, 'request.edit.self'))) throw forbidden();
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await requireActiveActor(tx, actor);
    const request = await lockedRequest(tx, actor.organizationId, requestId);
    if (request.userId !== actor.id) throw forbidden();
    await requireOwnHandoverTexts(tx, requestId);
    if (request.version !== expectedRequestVersion) throw conflict('request_changed', 'La demande a changé. Actualisez la page avant de solliciter votre relais.');
    if (!canRequestHandover(request, todayISO(actor.timezone))) {
      throw new DomainError('handover_unavailable', 'La demande doit être soumise, encore en cours et avoir une personne de relais.');
    }
    if ((request.handoverNote?.length ?? 0) > 2000) throw new DomainError('handover_note_too_long', 'Raccourcissez la note de passation à 2 000 caractères avant de la partager.');
    const backup = await activeBackup(tx, request);
    const previous = await tx.leaveHandover.findFirst({ where: { requestId, organizationId: actor.organizationId } });
    if (!(await handoverFeatureAllows(request, !!previous, tx))) throw new DomainError('feature_disabled', 'Les nouvelles passations sont désactivées. Seules les passations déjà engagées ou les demandes soumises avant l’arrêt peuvent être poursuivies.', 403);
    if (previous && sameHandoverScope(previous, request) && ['REQUESTED', 'ACCEPTED'].includes(previous.status)) {
      throw conflict('handover_already_requested', 'Cette passation a déjà été envoyée ou confirmée. Actualisez la page pour voir son état.');
    }
    const version = (previous?.version ?? 0) + 1;
    const data = {
      backupUserId: backup.id, startDate: request.startDate, endDate: request.endDate,
      startPart: request.startPart, endPart: request.endPart, handoverNote: request.handoverNote,
      status: 'REQUESTED' as const, requestedAt: new Date(), respondedAt: null, version,
    };
    let handoverId: string;
    if (previous) {
      const result = await tx.leaveHandover.updateMany({
        where: { id: previous.id, organizationId: actor.organizationId, version: previous.version }, data,
      });
      if (!result.count) throw conflict('handover_changed', 'La passation a changé. Actualisez la page.');
      handoverId = previous.id;
    } else {
      const created = await tx.leaveHandover.create({ data: { ...data, requestId, organizationId: actor.organizationId } });
      handoverId = created.id;
    }
    await recordHandoverEvent(tx, request, { id: handoverId, version, backupUserId: backup.id }, actor.id, 'handover_requested');
    await notify({ organizationId: actor.organizationId, userId: backup.id, type: 'handover_requested',
      title: 'Une confirmation de relais vous est demandée', body: 'Consultez les dates et la note de passation avant de répondre.',
      actionUrl: `/relais#${handoverId}`, sourceKey: `handover:${handoverId}:${version}:requested` }, tx);
    return { id: handoverId, requestId, version };
  });
}

export async function respondHandover(actor: SafeUser, handoverId: string, expectedVersion: number, response: HandoverResponse) {
  assertVersion(expectedVersion);
  if (response !== 'ACCEPTED' && response !== 'DECLINED') throw new DomainError('invalid_response', 'Choisissez de confirmer ou de refuser ce relais.');
  return withSerializable(async (tx) => {
    await requireActiveActor(tx, actor);
    const reference = await tx.leaveHandover.findFirst({
      where: { id: handoverId, organizationId: actor.organizationId, backupUserId: actor.id },
      select: { requestId: true },
    });
    if (!reference) throw notFound('Sollicitation');
    const request = await lockedRequest(tx, actor.organizationId, reference.requestId);
    const handover = await tx.leaveHandover.findFirst({
      where: { id: handoverId, organizationId: actor.organizationId, backupUserId: actor.id },
    });
    if (!handover) throw notFound('Sollicitation');
    if (handover.version !== expectedVersion || !canRespondToHandover(handover, request, todayISO(actor.timezone))) {
      throw conflict('handover_changed', 'Cette sollicitation a changé, a déjà reçu une réponse ou concerne une période terminée. Actualisez la page.');
    }
    if (request.userId === actor.id) throw forbidden();
    const version = handover.version + 1;
    const result = await tx.leaveHandover.updateMany({
      where: { id: handoverId, organizationId: actor.organizationId, backupUserId: actor.id, status: 'REQUESTED', version: expectedVersion },
      data: { status: response, version: { increment: 1 }, respondedAt: new Date() },
    });
    if (!result.count) throw conflict('handover_changed', 'Une réponse a déjà été enregistrée. Actualisez la page.');
    const type = response === 'ACCEPTED' ? 'handover_accepted' : 'handover_declined';
    await recordHandoverEvent(tx, request, { ...handover, version }, actor.id, type);
    await notify({ organizationId: actor.organizationId, userId: request.userId, type,
      title: response === 'ACCEPTED' ? 'Votre relais a confirmé la passation' : 'Votre relais a décliné la passation',
      body: response === 'ACCEPTED' ? 'Son accord concerne les dates et la note partagées.' : 'Prévoyez une autre personne ou adaptez la passation.',
      actionUrl: `/demandes/${request.id}`, sourceKey: `handover:${handover.id}:${version}:${response.toLowerCase()}` }, tx);
    return { requestId: request.id };
  });
}

export async function updateRequestHandover(actor: SafeUser, requestId: string, expectedRequestVersion: number, input: { backupUserId: string | null; handoverNote: string | null }) {
  assertVersion(expectedRequestVersion);
  if (!(await checkPermission(actor.id, 'request.edit.self'))) throw forbidden();
  if (input.handoverNote !== null && (typeof input.handoverNote !== 'string' || input.handoverNote.length > 2000)) {
    throw new DomainError('invalid_handover_note', 'La note de passation est limitée à 2 000 caractères.');
  }
  if (input.backupUserId !== null && (typeof input.backupUserId !== 'string' || !input.backupUserId || input.backupUserId.length > 200)) throw new DomainError('invalid_backup', 'Choisissez une personne de relais valide.');
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await requireActiveActor(tx, actor);
    const request = await lockedRequest(tx, actor.organizationId, requestId);
    if (request.userId !== actor.id) throw forbidden();
    await requireOwnHandoverTexts(tx, requestId);
    if (request.version !== expectedRequestVersion) throw conflict('request_changed', 'La demande a changé. Actualisez la page avant de modifier la passation.');
    if (!canRequestHandover({ ...request, backupUserId: actor.id }, todayISO(actor.timezone))) {
      throw new DomainError('handover_unavailable', 'La passation peut être préparée ici une fois la demande soumise et tant que la période n’est pas terminée.');
    }
    const existingHandover = await tx.leaveHandover.findFirst({ where: { requestId, organizationId: actor.organizationId }, select: { id: true } });
    if (!(await handoverFeatureAllows(request, !!existingHandover, tx))) throw new DomainError('feature_disabled', 'La préparation de nouvelles passations est désactivée pour cette demande. Les passations déjà engagées restent traitables.', 403);
    if (input.backupUserId) await activeBackup(tx, { ...request, backupUserId: input.backupUserId });
    const nextScope = { ...request, backupUserId: input.backupUserId, handoverNote: input.handoverNote?.trim() || null };
    if (sameHandoverScope(request, nextScope)) return { requestId };
    const after = await tx.leaveRequest.update({
      where: { id: requestId, organizationId: actor.organizationId, userId: actor.id, version: expectedRequestVersion },
      data: { backupUserId: nextScope.backupUserId, handoverNote: nextScope.handoverNote, version: { increment: 1 } },
    });
    // La passation ne reconstruit pas le circuit : les étapes encore ouvertes
    // restent attachées à la version actuelle de la demande.
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: requestId, leaveRequest: { organizationId: actor.organizationId },
        status: 'PENDING', requestVersion: expectedRequestVersion },
      data: { requestVersion: after.version },
    });
    if (request.status === 'PENDING') {
      // Même prévalidation et même message durable : seuls les emails qui
      // attendent encore leur première/prochaine tentative suivent la version.
      // Ni message déjà livré, ni lease d'un worker, ni autre événement modifié.
      const emails = await tx.emailOutbox.updateMany({
        where: { organizationId: actor.organizationId, requestId, eventType: 'approval_requested',
          status: 'PENDING', requestVersion: expectedRequestVersion },
        data: { requestVersion: after.version },
      });
      if (emails.count) await audit({
        organizationId: actor.organizationId, actorId: actor.id,
        action: 'handover.approval_email_version_updated', subjectType: 'leave_request', subjectId: requestId,
        data: { count: emails.count, fromVersion: expectedRequestVersion, toVersion: after.version },
      }, tx);
    }
    await invalidateHandover(tx, request, after, actor.id);
    await recordHandoverEvent(tx, after, null, actor.id, 'handover_updated');
    return { requestId };
  });
}

export interface HandoverPanelData {
  requestId: string;
  requestVersion: number;
  status: HandoverStatus | 'NOT_REQUESTED';
  backupUserId: string | null;
  backupName: string | null;
  handoverNote: string | null;
  requestedAt: string | null;
  respondedAt: string | null;
  canManage: boolean;
  canSolicit: boolean;
  options: Array<{ id: string; name: string }>;
}

export async function getRequestHandover(actor: SafeUser, requestId: string): Promise<HandoverPanelData> {
  const { canViewRequest } = await import('./leave-requests');
  const request = await db.leaveRequest.findFirst({ where: { id: requestId, organizationId: actor.organizationId } });
  if (!request || !(await canViewRequest(actor, request))) throw notFound('Passation');
  const inherited = request.userId === actor.id && await hasInheritedTexts(db, requestId);
  const [handover, backup, canEdit] = await Promise.all([
    db.leaveHandover.findFirst({ where: { requestId, organizationId: actor.organizationId } }),
    request.backupUserId ? db.user.findFirst({ where: { id: request.backupUserId, organizationId: actor.organizationId }, select: { ...NAME_SELECT, status: true, deletedAt: true } }) : null,
    request.userId === actor.id && checkPermission(actor.id, 'request.edit.self'),
  ]);
  const status = handover ? effectiveHandoverStatus(handover, request) : 'NOT_REQUESTED';
  const active = canRequestHandover({ ...request, backupUserId: actor.id }, todayISO(actor.timezone));
  const canManage = !inherited && !!canEdit && active && await handoverFeatureAllows(request, !!handover);
  const options = canManage ? await db.user.findMany({
    where: { organizationId: actor.organizationId, id: { not: actor.id }, status: 'ACTIVE', deletedAt: null },
    select: { id: true, ...NAME_SELECT }, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
  }) : [];
  return {
    requestId, requestVersion: request.version, status,
    backupUserId: request.backupUserId, backupName: backup ? nameOf(backup) : null,
    handoverNote: inherited ? null : request.handoverNote, requestedAt: handover?.requestedAt.toISOString() ?? null,
    respondedAt: handover?.respondedAt?.toISOString() ?? null, canManage,
    canSolicit: canManage && !!backup && backup.status === 'ACTIVE' && !backup.deletedAt
      && (request.handoverNote?.length ?? 0) <= 2000 && status !== 'REQUESTED' && status !== 'ACCEPTED',
    options: options.map((user) => ({ id: user.id, name: nameOf(user) })),
  };
}

export interface MyHandover {
  id: string;
  version: number;
  colleagueName: string;
  startDate: string;
  endDate: string;
  startPart: LeaveRequest['startPart'];
  endPart: LeaveRequest['endPart'];
  handoverNote: string | null;
  status: HandoverStatus;
  requestedAt: string;
  respondedAt: string | null;
  canRespond: boolean;
  isPast: boolean;
}

/** Filtrer avant de limiter : un ancien relais encore ouvert ne doit jamais
 * disparaître derrière des réponses plus récentes. Projection minimale pour
 * l'accueil ; aucun motif, type d'absence ou contenu de passation n'en sort. */
export async function listPendingHandoverActions(actor: SafeUser, limit = 3) {
  const today = todayISO(actor.timezone);
  const take = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = await db.$queryRaw<Array<{
    id: string; colleagueName: string; startDate: string; endDate: string; total: bigint;
  }>>(Prisma.sql`
    SELECT h.id, h."startDate", h."endDate",
      COALESCE(u."displayName", u."firstName" || ' ' || u."lastName") AS "colleagueName",
      COUNT(*) OVER () AS total
    FROM "LeaveHandover" h
    JOIN "LeaveRequest" r ON r.id = h."requestId"
    JOIN "User" u ON u.id = r."userId" AND u."organizationId" = ${actor.organizationId}
    JOIN "User" recipient ON recipient.id = h."backupUserId"
      AND recipient."organizationId" = ${actor.organizationId}
      AND recipient.status = 'ACTIVE' AND recipient."deletedAt" IS NULL
    WHERE h."organizationId" = ${actor.organizationId}
      AND r."organizationId" = ${actor.organizationId}
      AND h."backupUserId" = ${actor.id} AND r."userId" <> ${actor.id}
      AND h.status = 'REQUESTED'
      AND r.status IN ('PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING')
      AND r."endDate" >= ${today}
      AND h."startDate" = r."startDate" AND h."endDate" = r."endDate"
      AND h."startPart" = r."startPart" AND h."endPart" = r."endPart"
      AND h."backupUserId" = r."backupUserId"
      AND h."handoverNote" IS NOT DISTINCT FROM r."handoverNote"
    ORDER BY h."startDate", h."requestedAt", h.id
    LIMIT ${take}
  `);
  return {
    total: Number(rows[0]?.total ?? 0),
    items: rows.map(({ id, colleagueName, startDate, endDate }) => ({ id, colleagueName, startDate, endDate })),
  };
}

/** Projection autonome : le relais n’acquiert aucun droit de lecture sur la demande complète. */
export async function listMyHandovers(actor: SafeUser): Promise<MyHandover[]> {
  return (await listMyHandoverInbox(actor)).items;
}

export async function listMyHandoverInbox(actor: SafeUser) {
  const pending = await listPendingHandoverActions(actor, 100);
  const rows = await db.leaveHandover.findMany({
    where: { organizationId: actor.organizationId, backupUserId: actor.id,
      request: { organizationId: actor.organizationId } },
    include: { request: { select: {
      startDate: true, endDate: true, startPart: true, endPart: true, backupUserId: true,
      handoverNote: true, status: true, userId: true, user: { select: NAME_SELECT },
    } } },
    orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }], take: 100,
  });
  const present = new Set(rows.map((row) => row.id));
  const missing = pending.items.filter((item) => !present.has(item.id));
  if (missing.length) {
    rows.push(...await db.leaveHandover.findMany({
      where: { id: { in: missing.map((item) => item.id) }, organizationId: actor.organizationId,
        backupUserId: actor.id, request: { organizationId: actor.organizationId } },
      include: { request: { select: {
        startDate: true, endDate: true, startPart: true, endPart: true, backupUserId: true,
        handoverNote: true, status: true, userId: true, user: { select: NAME_SELECT },
      } } },
    }));
  }
  const today = todayISO(actor.timezone);
  const items = rows.map((row) => {
    const status = effectiveHandoverStatus(row, row.request);
    return {
      id: row.id, version: row.version, colleagueName: nameOf(row.request.user),
      startDate: row.startDate, endDate: row.endDate, startPart: row.startPart, endPart: row.endPart,
      handoverNote: status === 'INVALIDATED' ? null : row.handoverNote,
      status, requestedAt: row.requestedAt.toISOString(), respondedAt: row.respondedAt?.toISOString() ?? null,
      canRespond: canRespondToHandover(row, row.request, today), isPast: row.endDate < today,
    };
  }).sort((a, b) => Number(b.canRespond) - Number(a.canRespond)
    || (a.canRespond ? a.startDate.localeCompare(b.startDate) : b.requestedAt.localeCompare(a.requestedAt)));
  return { items, pendingTotal: pending.total };
}
