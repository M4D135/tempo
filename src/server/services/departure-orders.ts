import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import { personDisplayName } from '@/server/domain/person-name';
import { parseLeaveRules, subjectIsDefined } from '@/server/domain/leave-rules';
import {
  DepartureOrderError,
  validateDepartureOrderDraft,
  validateEntryPositions,
  validateInformedOn,
  type NormalizedDepartureOrderDraft,
} from '@/server/domain/departure-order';
import { userBelongsToTeamWhere } from './team-scope';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

const DETAIL_INCLUDE = {
  team: { select: { id: true, name: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, displayName: true } },
  publishedBy: { select: { id: true, firstName: true, lastName: true, displayName: true } },
  archivedBy: { select: { id: true, firstName: true, lastName: true, displayName: true } },
  entries: {
    orderBy: { position: 'asc' },
    select: {
      id: true,
      leaveRequestId: true,
      position: true,
      informedOn: true,
      informedById: true,
      informedRecordedAt: true,
      informedBy: { select: { id: true, firstName: true, lastName: true, displayName: true } },
      leaveRequest: {
        select: {
          id: true,
          startDate: true,
          endDate: true,
          status: true,
          user: { select: { id: true, firstName: true, lastName: true, displayName: true } },
          leaveType: { select: { label: true } },
        },
      },
    },
  },
} satisfies Prisma.DepartureOrderInclude;

export type DepartureOrderDetail = Prisma.DepartureOrderGetPayload<{ include: typeof DETAIL_INCLUDE }>;

export interface DepartureOrderSummary {
  id: string;
  teamId: string;
  team: { id: string; name: string };
  periodStart: string;
  periodEnd: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  entryCount: number;
  publishedAt: Date | null;
}

export interface EligibleRequest {
  id: string;
  person: string;
  startDate: string;
  endDate: string;
  type: string;
}

function displayName(person: { firstName: string; lastName: string; displayName: string | null }): string {
  return person.displayName ?? personDisplayName(person.firstName, person.lastName);
}

function toDomainError(error: unknown): never {
  if (error instanceof DepartureOrderError) throw new DomainError(error.code, error.message, 422);
  throw error;
}

async function assertActor(tx: Tx, actor: { id: string; organizationId: string }): Promise<void> {
  const user = await tx.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!user) throw forbidden('Compte actif de votre organisation requis.');
  if (!(await getFreshEffectivePermissions(actor.id))?.has('departureorder.manage')) {
    throw forbidden('Consigner l’ordre des départs demande le droit correspondant.');
  }
}

async function requireReadPermission(userId: string): Promise<void> {
  if (!(await getFreshEffectivePermissions(userId))?.has('departureorder.manage')) {
    throw forbidden('Consigner l’ordre des départs demande le droit correspondant.');
  }
}

async function loadOrder(tx: Tx, organizationId: string, orderId: string): Promise<DepartureOrderDetail> {
  const order = await tx.departureOrder.findFirst({ where: { id: orderId, organizationId }, include: DETAIL_INCLUDE });
  if (!order) throw notFound('Décision d’ordre des départs');
  return order;
}

function sameDraft(existing: DepartureOrderDetail, draft: NormalizedDepartureOrderDraft): boolean {
  return existing.teamId === draft.teamId
    && existing.periodStart === draft.periodStart
    && existing.periodEnd === draft.periodEnd
    && existing.criteria === draft.criteria
    && (existing.consultationReference ?? null) === draft.consultationReference;
}

async function assertEligibleRequests(
  tx: Tx,
  actor: { id: string; organizationId: string },
  order: DepartureOrderDetail,
  requestIds: string[],
): Promise<void> {
  if (requestIds.length === 0) return;
  const eligible = await tx.leaveRequest.findMany({
    where: {
      organizationId: actor.organizationId,
      status: 'APPROVED',
      id: { in: requestIds },
      startDate: { lte: order.periodEnd },
      endDate: { gte: order.periodStart },
      user: {
        organizationId: actor.organizationId,
        ...userBelongsToTeamWhere(order.teamId, { start: order.periodStart, end: order.periodEnd }),
      },
    },
    select: { id: true },
  });
  const eligibleIds = new Set(eligible.map((request) => request.id));
  const rejected = requestIds.filter((id) => !eligibleIds.has(id)).length;
  if (rejected > 0) throw new DomainError('ineligible_request', `${rejected} demande(s) ne sont plus éligibles.`, 422);
}

export async function createDepartureOrder(actor: { id: string; organizationId: string }, input: unknown): Promise<DepartureOrderDetail> {
  let draft: NormalizedDepartureOrderDraft;
  try {
    draft = validateDepartureOrderDraft(input);
  } catch (error) {
    toDomainError(error);
  }

  try {
    return await withSerializable(async (tx) => {
      await assertActor(tx, actor);
      const settings = await lockOrganizationSettings(tx, actor.organizationId);
      const rules = parseLeaveRules(settings);
      if (!subjectIsDefined(rules, 'departureOrder')) {
        throw new DomainError('rules_not_defined', 'Définissez d’abord le régime de l’ordre des départs dans Règles de congés applicables.', 409);
      }

      const existing = await tx.departureOrder.findUnique({
        where: { organizationId_clientRequestId: { organizationId: actor.organizationId, clientRequestId: draft.clientRequestId } },
        include: DETAIL_INCLUDE,
      });
      if (existing) {
        if (sameDraft(existing, draft)) return existing;
        throw conflict('idempotency_mismatch', 'Cette soumission a déjà été utilisée avec un autre contenu.');
      }

      const team = await tx.team.findFirst({
        where: { id: draft.teamId, organizationId: actor.organizationId, active: true },
        select: { id: true },
      });
      if (!team) throw new DomainError('invalid_team', 'Choisissez une équipe active de votre organisation.', 422);

      const created = await tx.departureOrder.create({
        data: {
          organizationId: actor.organizationId,
          teamId: draft.teamId,
          periodStart: draft.periodStart,
          periodEnd: draft.periodEnd,
          criteria: draft.criteria,
          consultationReference: draft.consultationReference,
          clientRequestId: draft.clientRequestId,
          createdById: actor.id,
        },
        include: DETAIL_INCLUDE,
      });

      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'departure_order.create',
        subjectType: 'departure_order',
        subjectId: created.id,
        data: {
          teamId: draft.teamId,
          periodStart: draft.periodStart,
          periodEnd: draft.periodEnd,
          criteriaLength: draft.criteria.length,
          referenceLength: draft.consultationReference?.length ?? 0,
        },
      }, tx);
      return created;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await db.departureOrder.findFirst({
        where: { organizationId: actor.organizationId, clientRequestId: draft.clientRequestId },
        include: DETAIL_INCLUDE,
      });
      if (existing) {
        if (sameDraft(existing, draft)) return existing;
        throw conflict('idempotency_mismatch', 'Cette soumission a déjà été utilisée avec un autre contenu.');
      }
    }
    throw error;
  }
}

export async function listEligibleRequests(actor: { id: string; organizationId: string }, orderId: string): Promise<EligibleRequest[]> {
  await requireReadPermission(actor.id);
  const order = await db.departureOrder.findFirst({
    where: { id: orderId, organizationId: actor.organizationId },
    select: { teamId: true, periodStart: true, periodEnd: true },
  });
  if (!order) throw notFound('Décision d’ordre des départs');

  const requests = await db.leaveRequest.findMany({
    where: {
      organizationId: actor.organizationId,
      status: 'APPROVED',
      startDate: { lte: order.periodEnd },
      endDate: { gte: order.periodStart },
      user: {
        organizationId: actor.organizationId,
        ...userBelongsToTeamWhere(order.teamId, { start: order.periodStart, end: order.periodEnd }),
      },
    },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      leaveType: { select: { label: true } },
      user: { select: { firstName: true, lastName: true, displayName: true } },
    },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
  });

  return requests.map((request) => ({
    id: request.id,
    person: displayName(request.user),
    startDate: request.startDate,
    endDate: request.endDate,
    type: request.leaveType.label,
  }));
}

export async function updateDepartureOrderEntries(
  actor: { id: string; organizationId: string },
  orderId: string,
  expectedVersion: number,
  entries: unknown,
): Promise<DepartureOrderDetail> {
  let normalized;
  try {
    normalized = validateEntryPositions(entries);
  } catch (error) {
    toDomainError(error);
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de décision invalide.', 422);
  }

  return withSerializable(async (tx) => {
    await assertActor(tx, actor);
    const order = await loadOrder(tx, actor.organizationId, orderId);
    if (order.status !== 'DRAFT') throw conflict('not_draft', 'Seule une décision en brouillon peut être modifiée.');
    await assertEligibleRequests(tx, actor, order, normalized.map((entry) => entry.leaveRequestId));

    const updated = await tx.departureOrder.updateMany({
      where: { id: order.id, organizationId: actor.organizationId, status: 'DRAFT', version: expectedVersion },
      data: { version: { increment: 1 } },
    });
    if (updated.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

    await tx.departureOrderEntry.deleteMany({ where: { orderId: order.id } });
    if (normalized.length > 0) {
      await tx.departureOrderEntry.createMany({
        data: normalized.map((entry) => ({ orderId: order.id, leaveRequestId: entry.leaveRequestId, position: entry.position })),
      });
    }

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'departure_order.update_entries',
      subjectType: 'departure_order',
      subjectId: order.id,
      data: { entryCount: normalized.length },
    }, tx);
    return loadOrder(tx, actor.organizationId, order.id);
  });
}

export async function publishDepartureOrder(
  actor: { id: string; organizationId: string },
  orderId: string,
  expectedVersion: number,
  confirm: boolean,
): Promise<DepartureOrderDetail> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de décision invalide.', 422);
  }

  return withSerializable(async (tx) => {
    await assertActor(tx, actor);
    const order = await loadOrder(tx, actor.organizationId, orderId);
    if (order.status !== 'DRAFT') throw conflict('not_draft', 'Seule une décision en brouillon peut être publiée.');
    if (!confirm) throw new DomainError('confirmation_required', 'Confirmez la publication de l’ordre des départs.', 422);
    if (order.entries.length === 0) throw new DomainError('no_entries', 'Ajoutez au moins une demande avant publication.', 422);

    const settings = await lockOrganizationSettings(tx, actor.organizationId);
    const rules = parseLeaveRules(settings);
    if (!subjectIsDefined(rules, 'departureOrder')) {
      throw new DomainError('rules_not_defined', 'Définissez d’abord le régime de l’ordre des départs dans Règles de congés applicables.', 409);
    }

    await assertEligibleRequests(tx, actor, order, order.entries.map((entry) => entry.leaveRequestId));

    const updated = await tx.departureOrder.updateMany({
      where: { id: order.id, organizationId: actor.organizationId, status: 'DRAFT', version: expectedVersion },
      data: {
        status: 'PUBLISHED',
        version: { increment: 1 },
        publishedById: actor.id,
        publishedAt: new Date(),
        rulesSnapshot: { departureOrder: rules.departureOrder, dayUnit: rules.dayUnit } as Prisma.InputJsonValue,
      },
    });
    if (updated.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'departure_order.publish',
      subjectType: 'departure_order',
      subjectId: order.id,
      data: { entryCount: order.entries.length, criteriaLength: order.criteria.length },
    }, tx);
    return loadOrder(tx, actor.organizationId, order.id);
  });
}

export async function recordIndividualInformation(
  actor: { id: string; organizationId: string },
  orderId: string,
  expectedVersion: number,
  entryId: string,
  informedOn: unknown,
): Promise<DepartureOrderDetail> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de décision invalide.', 422);
  }

  return withSerializable(async (tx) => {
    await assertActor(tx, actor);
    const order = await loadOrder(tx, actor.organizationId, orderId);
    if (order.status !== 'PUBLISHED') throw conflict('not_published', 'Seule une décision publiée permet de consigner une information individuelle.');

    const entry = await tx.departureOrderEntry.findFirst({
      where: { id: entryId, orderId: order.id },
      select: { id: true, informedOn: true },
    });
    if (!entry) throw notFound('Ligne de décision');
    if (entry.informedOn !== null) throw conflict('already_recorded', 'Cette information individuelle a déjà été consignée.');

    const organization = await tx.organization.findUniqueOrThrow({ where: { id: actor.organizationId }, select: { timezone: true } });
    let informedDate: string;
    try {
      informedDate = validateInformedOn(informedOn, todayISO(organization.timezone));
    } catch (error) {
      toDomainError(error);
    }

    const updatedOrder = await tx.departureOrder.updateMany({
      where: { id: order.id, organizationId: actor.organizationId, status: 'PUBLISHED', version: expectedVersion },
      data: { version: { increment: 1 } },
    });
    if (updatedOrder.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

    const updatedEntry = await tx.departureOrderEntry.updateMany({
      where: { id: entry.id, orderId: order.id, informedOn: null },
      data: { informedOn: informedDate, informedById: actor.id, informedRecordedAt: new Date() },
    });
    if (updatedEntry.count !== 1) throw conflict('already_recorded', 'Cette information individuelle a déjà été consignée.');

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'departure_order.record_information',
      subjectType: 'departure_order',
      subjectId: order.id,
      data: { entryId: entry.id, informedOn: informedDate },
    }, tx);
    return loadOrder(tx, actor.organizationId, order.id);
  });
}

export async function archiveDepartureOrder(
  actor: { id: string; organizationId: string },
  orderId: string,
  expectedVersion: number,
): Promise<DepartureOrderDetail> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError('invalid_version', 'Version de décision invalide.', 422);
  }

  return withSerializable(async (tx) => {
    await assertActor(tx, actor);
    const order = await loadOrder(tx, actor.organizationId, orderId);
    if (order.status === 'ARCHIVED') throw conflict('already_archived', 'Cette décision est déjà archivée.');

    const updated = await tx.departureOrder.updateMany({
      where: { id: order.id, organizationId: actor.organizationId, status: { in: ['DRAFT', 'PUBLISHED'] }, version: expectedVersion },
      data: { status: 'ARCHIVED', version: { increment: 1 }, archivedById: actor.id, archivedAt: new Date() },
    });
    if (updated.count !== 1) throw conflict('stale_version', 'La décision a changé depuis son affichage. Rechargez la page.');

    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'departure_order.archive',
      subjectType: 'departure_order',
      subjectId: order.id,
      data: { previousStatus: order.status },
    }, tx);
    return loadOrder(tx, actor.organizationId, order.id);
  });
}

export async function listDepartureOrders(actor: { id: string; organizationId: string }): Promise<DepartureOrderSummary[]> {
  await requireReadPermission(actor.id);
  const rows = await db.departureOrder.findMany({
    where: { organizationId: actor.organizationId },
    include: { team: { select: { id: true, name: true } }, _count: { select: { entries: true } } },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map((row) => ({
    id: row.id,
    teamId: row.teamId,
    team: row.team,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    status: row.status,
    entryCount: row._count.entries,
    publishedAt: row.publishedAt,
  }));
}

export async function getDepartureOrder(actor: { id: string; organizationId: string }, orderId: string): Promise<DepartureOrderDetail> {
  await requireReadPermission(actor.id);
  const order = await db.departureOrder.findFirst({
    where: { id: orderId, organizationId: actor.organizationId },
    include: DETAIL_INCLUDE,
  });
  if (!order) throw notFound('Décision d’ordre des départs');
  return order;
}
