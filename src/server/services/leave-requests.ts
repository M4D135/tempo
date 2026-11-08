import { getFeatureStates } from './feature-configuration';
// Orchestrateur des demandes de congé.
// Transactions sérialisables + verrouillage optimiste (version) : deux
// décisions ou soumissions concurrentes ne peuvent pas corrompre les soldes.

import { db } from '@/server/db';
import { Prisma } from '@/generated/prisma/client';
import type { LeaveRequest, LeavePolicy } from '@/generated/prisma/client';
import type { SafeUser as User } from '@/server/auth';
import { addDays, assertISODate, diffDays, formatDaysFr, formatRangeFr, todayISO } from '@/lib/dates';
import { computeDuration, DurationError, type DayPart, type DurationResult } from '@/server/domain/duration';
import { checkSufficiency, isUnfundedFutureExercise, unfundedExerciseMessage } from '@/server/domain/balance';
import { hasStarted, isEditable, type LeaveRequestStatus } from '@/server/domain/state';
import {
  TRANSFERRED_ON_OFFBOARD_EVENT, TRANSFER_REVERTED_EVENT, isTransferredOnOffboard, requestTextsOnUpdate,
} from '@/server/domain/private-reason';
import { asDomainError, nextStatus } from './request-state';
import { buildApprovalChain, WorkflowError } from '@/server/domain/workflow';
import { contiguousBlockFor, type ContiguousRequest } from '@/server/domain/consecutive';
import type { CoverageResult } from '@/server/domain/coverage';
import { getActivePolicy, getHolidaysFor, getScheduleFor, requireApplicablePolicy } from './context';
import { netByAccount, postTransaction, reverseOutstanding, routeDebit, summarizeAccount } from './balances';
import { simulateForUser } from './coverage-loader';
import { DomainError, conflict, forbidden, notFound } from './errors';
import { audit } from './audit';
import { notify } from './notify';
import { emailApprovalRequested, emailDecision } from '@/server/services/notify-emails';
import { checkPermission, getEffectivePermissions, getFreshEffectivePermissions, listActiveUserIdsWithPermission } from '@/server/acl/engine';
import { permissionArrayContains } from '@/server/acl/json-filter';
import {
  listTeamManagerIdsForUserPeriod,
  userInManagerScopeWhere,
  userInRecordingScopeWhere,
} from '@/server/services/team-scope';
import {
  APPROVAL_RIGHT_REQUIRED_MESSAGE,
  canRecordLeaveType,
  consecutiveLimitMessage,
  directLeaveAudience,
  isObservedLeaveType,
  normalizeCancellationReason,
  ofPerson,
  recordingRights,
  assessRecordingPolicy,
  type RecordingBlockerCode,
  type RecordingRights,
} from '@/server/domain/team-recording';
import { withSerializable } from './transactions';
import { invalidateHandover } from './handover';
import { getPersonalFeatureState, requirePersonalFeatureEnabled } from './personal-features';

export { withSerializable } from './transactions';

import { periodBoundsForYear, periodYearForDate, type LeavePeriodConfig } from '@/server/domain/period';
import { organizationLeavePeriod } from './leave-period';
import { directLeaveReason } from '@/server/domain/direct-leave';

type Tx = Prisma.TransactionClient;
type DebitPart = { account: { id: string; periodStart: string; frozen?: boolean }; quantity: number; effectiveDate: string; closed: boolean };

const ACTIVE_STATUSES: LeaveRequestStatus[] = ['PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'];

export interface RequestInput {
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  publicComment?: string | null;
  privateReason?: string | null;
  backupUserId?: string | null;
  handoverNote?: string | null;
}

export interface RecordTeamAbsenceInput {
  targetUserId: string;
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export interface RecordableAbsenceMember {
  id: string;
  name: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  teamNames: string[];
}

// ── Utilitaires ─────────────────────────────────────────────────────────────

async function computeFor(
  userId: string,
  input: Pick<RequestInput, 'startDate' | 'endDate' | 'startPart' | 'endPart'>,
  tx?: Tx,
): Promise<DurationResult> {
  assertISODate(input.startDate);
  assertISODate(input.endDate);
  // Une transaction utilise une seule connexion pg : ne pas y lancer deux
  // requêtes simultanément (comportement déprécié par le pilote).
  const schedule = await getScheduleFor(userId, tx);
  const holidays = await getHolidaysFor(userId, { start: input.startDate, end: input.endDate }, tx, { requireYears: true });
  try {
    return computeDuration({
      startDate: input.startDate,
      endDate: input.endDate,
      startPart: input.startPart,
      endPart: input.endPart,
      schedule,
      holidays,
    });
  } catch (error) {
    throw asDomainError(error);
  }
}

/**
 * Constat L13 : quantité du bloc continu (même personne, même type d'absence)
 * qui contient la demande. Les demandes en cours ou acceptées accolées comptent ;
 * une absence fractionnée ne contourne plus la durée maximale ni le seuil de
 * pré-validation supplémentaire.
 */
async function contiguousChargedDays(
  userId: string,
  leaveTypeId: string,
  current: ContiguousRequest,
  tx?: Tx,
): Promise<number> {
  const client = tx ?? db;
  const neighbours = await client.leaveRequest.findMany({
    where: {
      userId,
      leaveTypeId,
      id: { not: current.id },
      status: { in: ['PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
      startDate: { lte: addDays(current.endDate, 366) },
      endDate: { gte: addDays(current.startDate, -366) },
    },
    select: { id: true, startDate: true, endDate: true, startPart: true, endPart: true, chargedQuantity: true },
  });
  if (neighbours.length === 0) return current.chargedQuantity;
  const others = neighbours.map((row) => ({ ...row, startPart: row.startPart as DayPart, endPart: row.endPart as DayPart, chargedQuantity: Number(row.chargedQuantity) }));
  const all = [current, ...others];
  const start = all.reduce((min, row) => (row.startDate < min ? row.startDate : min), current.startDate);
  const end = all.reduce((max, row) => (row.endDate > max ? row.endDate : max), current.endDate);
  // Une année de fériés manquante hors de la demande compte ses fériés comme
  // travaillés : le bloc se coupe, jamais il ne s'allonge à tort.
  const schedule = await getScheduleFor(userId, tx);
  const holidays = await getHolidaysFor(userId, { start, end }, tx);
  const span = computeDuration({ startDate: start, endDate: end, startPart: 'FULL', endPart: 'FULL', schedule, holidays });
  const worked = new Set(span.breakdown.filter((day) => day.charged > 0).map((day) => day.date));
  return contiguousBlockFor(current, others, worked).chargedQuantity;
}

/**
 * Quantités déduites par exercice (année de début),
 * avec le premier jour réellement décompté de chaque année comme date d'effet.
 */
function splitByYear(duration: DurationResult, period: LeavePeriodConfig): Map<number, { quantity: number; firstDate: string }> {
  const map = new Map<number, { quantity: number; firstDate: string }>();
  for (const day of duration.breakdown) {
    if (day.charged > 0) {
      const y = periodYearForDate(day.date, period);
      const entry = map.get(y) ?? { quantity: 0, firstDate: day.date };
      entry.quantity += day.charged;
      map.set(y, entry);
    }
  }
  return map;
}

/** Demi-journée occupée par une demande sur une date donnée : 'AM' | 'PM' | 'FULL'. */
function occupiedPart(req: { startDate: string; endDate: string; startPart: string; endPart: string }, date: string): 'AM' | 'PM' | 'FULL' {
  const single = req.startDate === req.endDate;
  if (single && req.startPart === 'MORNING') return 'AM';
  if (single && req.startPart === 'AFTERNOON') return 'PM';
  if (date === req.startDate && req.startPart === 'AFTERNOON') return 'PM';
  if (date === req.endDate && req.endPart === 'MORNING') return 'AM';
  return 'FULL';
}

function personName(person: { displayName?: string | null; firstName: string; lastName: string }): string {
  return person.displayName ?? `${person.firstName} ${person.lastName}`;
}

/** `subjectName` : saisie faite pour autrui, le message parle de cette personne. */
async function assertNoOverlap(tx: Tx, userId: string, input: RequestInput, excludeId?: string, subjectName?: string) {
  const overlaps = await tx.leaveRequest.findMany({
    where: {
      userId,
      status: { in: ACTIVE_STATUSES },
      startDate: { lte: input.endDate },
      endDate: { gte: input.startDate },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
  });
  for (const other of overlaps) {
    // Chevauchement limité à une seule journée aux bornes : deux demi-journées
    // complémentaires (matin + après-midi) sont autorisées.
    const overlapStart = input.startDate > other.startDate ? input.startDate : other.startDate;
    const overlapEnd = input.endDate < other.endDate ? input.endDate : other.endDate;
    if (overlapStart === overlapEnd) {
      const mine = occupiedPart(input, overlapStart);
      const theirs = occupiedPart(other, overlapStart);
      if ((mine === 'AM' && theirs === 'PM') || (mine === 'PM' && theirs === 'AM')) continue;
    }
    throw conflict(
      'overlap',
      subjectName
        ? `${subjectName} a déjà une absence ${formatRangeFr(other.startDate, other.endDate)} sur cette période.`
        : `Vous avez déjà une absence ${formatRangeFr(other.startDate, other.endDate)} sur cette période.`,
    );
  }
}

function requestUrl(id: string): string {
  return `/demandes/${id}`;
}

async function addEvent(
  tx: Tx,
  requestId: string,
  type: string,
  actorId: string | null,
  data: Prisma.InputJsonValue = {},
) {
  await tx.leaveRequestEvent.create({ data: { requestId, type, actorId, data } });
}

/** Variant exportée pour les services voisins (shortening, etc.). */
export async function addRequestEvent(
  tx: Tx,
  requestId: string,
  type: string,
  actorId: string | null,
  data: Prisma.InputJsonValue = {},
) {
  await tx.leaveRequestEvent.create({ data: { requestId, type, actorId, data } });
}

// ── Lecture et droits ───────────────────────────────────────────────────────

export async function canViewRequest(viewer: User, request: LeaveRequest & { approvalSteps?: Array<{ approverUserId: string; delegatedFromUserId?: string | null; status?: string }>; events?: Array<{ type: string }> }): Promise<boolean> {
  if (viewer.organizationId !== request.organizationId) return false;
  if (viewer.id === request.userId) return true;
  if (await checkPermission(viewer.id, 'request.view.all')) return true;
  const steps =
    request.approvalSteps ??
    (await db.approvalStep.findMany({
      where: {
        leaveRequestId: request.id,
        leaveRequest: { organizationId: viewer.organizationId },
        status: { not: 'OBSOLETE' },
      },
      select: { approverUserId: true, delegatedFromUserId: true, status: true },
    }));
  if (steps.some((s) => (s.approverUserId === viewer.id || s.delegatedFromUserId === viewer.id) && s.status !== 'OBSOLETE')) return true;
  const permissions = await getEffectivePermissions(viewer.id);
  const period = { start: request.startDate, end: request.endDate };
  // Manager direct ou manager d'une équipe principale/secondaire active sur
  // la période exacte de la demande.
  if (permissions.has('request.view.team') && await db.user.findFirst({
    where: {
      id: request.userId,
      organizationId: viewer.organizationId,
      ...userInManagerScopeWhere(viewer.id, period),
    },
    select: { id: true },
  })) return true;
  // Droits alignés sur la saisie pour autrui : qui peut enregistrer une
  // absence pour cette personne sur cette période peut relire cette saisie
  // (jamais un brouillon ni une demande d'un autre circuit).
  const rights = recordingRights(permissions);
  if (!rights.canRecord || request.status === 'DRAFT') return false;
  const recordedByManager = request.events
    ? request.events.some((event) => event.type === 'recorded_by_manager')
    : !!await db.leaveRequestEvent.findFirst({
        where: {
          requestId: request.id,
          type: 'recorded_by_manager',
          request: { organizationId: viewer.organizationId },
        },
        select: { id: true },
      });
  if (!recordedByManager) return false;
  if (rights.wholeOrganization) return true;
  return !!await db.user.findFirst({
    where: {
      id: request.userId,
      organizationId: viewer.organizationId,
      ...userInRecordingScopeWhere(viewer.id, viewer.organizationId, period),
    },
    select: { id: true },
  });
}

/**
 * Le solde d'une demande n'est lisible que par son titulaire, par
 * l'administration des soldes, ou par un approbateur de cette personne.
 * Contrôle serveur : l'écran ne doit pas même charger les chiffres sinon.
 */
export async function canReadRequestBalance(
  viewer: User,
  request: Pick<LeaveRequest, 'id' | 'userId' | 'organizationId' | 'startDate' | 'endDate'> & {
    approvalSteps?: Array<{ approverUserId: string; delegatedFromUserId?: string | null; status?: string }>;
  },
): Promise<boolean> {
  if (viewer.organizationId !== request.organizationId) return false;
  if (viewer.id === request.userId) return true;
  const permissions = await getEffectivePermissions(viewer.id);
  if (
    permissions.has('balance.adjust')
    || permissions.has('balance.allocate')
    || permissions.has('request.approve.any')
  ) return true;
  const period = { start: request.startDate, end: request.endDate };
  if (!permissions.has('balance.view.team') && !permissions.has('request.approve.team')) return false;
  if (await db.user.findFirst({
    where: {
      id: request.userId,
      organizationId: viewer.organizationId,
      ...userInManagerScopeWhere(viewer.id, period),
    },
    select: { id: true },
  })) return true;
  if (!permissions.has('request.approve.team')) return false;
  if (request.approvalSteps) {
    return request.approvalSteps.some(
      (step) => (step.approverUserId === viewer.id || step.delegatedFromUserId === viewer.id) && step.status !== 'OBSOLETE',
    );
  }
  return !!await db.approvalStep.findFirst({
    where: {
      leaveRequestId: request.id,
      status: { not: 'OBSOLETE' },
      OR: [{ approverUserId: viewer.id }, { delegatedFromUserId: viewer.id }],
      leaveRequest: { organizationId: viewer.organizationId },
    },
    select: { id: true },
  });
}

export async function getRequestOr404(viewer: User, id: string) {
  const request = await db.leaveRequest.findFirst({
    where: { id, organizationId: viewer.organizationId },
    include: {
      leaveType: true,
      policy: true,
      user: true,
      backupUser: true,
      approvalSteps: { orderBy: { sequence: 'asc' }, include: { approver: true } },
      events: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!request) throw notFound('Demande');
  if (!(await canViewRequest(viewer, request))) throw forbidden('Vous n’avez pas accès à cette demande.');
  if (viewer.id === request.userId && isTransferredOnOffboard(request.events.map((event) => event.type))) {
    return { ...request, publicComment: null, handoverNote: null };
  }
  return request;
}

// ── Création / modification de brouillon ────────────────────────────────────

async function validateInputBasics(user: User, input: RequestInput, tx?: Tx) {
  const client = tx ?? db;
  const leaveType = await client.leaveType.findFirst({
    where: {
      id: input.leaveTypeId,
      organizationId: user.organizationId,
    },
  });
  if (!leaveType || !leaveType.active) throw notFound('Type d’absence');
  if (input.backupUserId) {
    if (input.backupUserId === user.id) {
      throw new DomainError('invalid_backup', 'Vous ne pouvez pas être votre propre relais.');
    }
    const backup = await client.user.findFirst({
      where: {
        id: input.backupUserId,
        organizationId: user.organizationId,
      },
    });
    if (!backup || backup.status !== 'ACTIVE') throw notFound('Personne de relais');
  }
  return leaveType;
}

/**
 * Membres proposés dans la saisie manager. La mutation refait toujours le
 * contrôle exact avec les dates demandées : cette liste n'est qu'une aide UI.
 */
export async function listRecordableAbsenceMembers(
  actor: User,
): Promise<RecordableAbsenceMember[]> {
  if (!(await checkPermission(actor.id, 'request.record.team'))) {
    throw forbidden('Vous ne pouvez pas enregistrer une absence pour un collègue.');
  }
  const activeActor = await db.user.findFirst({
    where: {
      id: actor.id,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
    },
    select: { id: true },
  });
  if (!activeActor) throw forbidden('Votre compte ne permet plus cette action.');

  // Même périmètre que la saisie (userInRecordingScopeWhere) : les suppléants
  // de règle de continuité n'enregistrent pas d'absence pour autrui.
  const responsibleTeams = await db.team.findMany({
    where: {
      organizationId: actor.organizationId,
      active: true,
      managerId: actor.id,
    },
    select: { id: true },
  });
  const teamIds = responsibleTeams.map((team) => team.id);
  const scope = await checkPermission(actor.id, 'request.approve.any') ? {} : teamIds.length > 0
    ? {
        OR: [
          { managerId: actor.id },
          { primaryTeamId: { in: teamIds } },
          { memberships: { some: { teamId: { in: teamIds } } } },
        ],
      }
    : { managerId: actor.id };

  const members = await db.user.findMany({
    where: {
      organizationId: actor.organizationId,
      status: 'ACTIVE',
      id: { not: actor.id },
      deletedAt: null,
      ...scope,
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      avatarEmoji: true,
      avatarColor: true,
      primaryTeam: { select: { id: true, name: true } },
      memberships: {
        where: teamIds.length > 0 ? { teamId: { in: teamIds } } : { id: { in: [] } },
        select: { team: { select: { id: true, name: true } } },
      },
    },
  });

  const states = await getFeatureStates(actor.organizationId, [...new Set(members.flatMap((member) => member.primaryTeam ? [member.primaryTeam.id] : []))]);
  return members.filter((member) => (member.primaryTeam ? states.teams[member.primaryTeam.id] : states.organization)?.enabled.leave_requests === true).map((member) => ({
    id: member.id,
    name: member.displayName ?? `${member.firstName} ${member.lastName}`,
    avatarEmoji: member.avatarEmoji,
    avatarColor: member.avatarColor,
    teamNames: [...new Map(
      [
        member.primaryTeam,
        ...member.memberships.map((membership) => membership.team),
      ]
        .filter((team): team is { id: string; name: string } => !!team)
        .map((team) => [team.id, team]),
    ).values()].map((team) => team.name),
  }));
}

export async function createRequest(user: User, input: RequestInput): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.create.self'))) {
    throw forbidden('Vous ne pouvez pas créer de demande.');
  }
  return withSerializable(async (tx) => {
    await requirePersonalFeatureEnabled(tx, user.organizationId, user.id, 'leave_requests');
    const leaveType = await validateInputBasics(user, input, tx);
    const duration = await computeFor(user.id, input, tx);
    const request = await tx.leaveRequest.create({
      data: {
        organizationId: user.organizationId,
        userId: user.id,
        leaveTypeId: leaveType.id,
        startDate: input.startDate,
        endDate: input.endDate,
        startPart: input.startPart,
        endPart: input.endPart,
        chargedQuantity: duration.chargedDays,
        status: 'DRAFT',
        publicComment: input.publicComment ?? null,
        privateReason: input.privateReason ?? null,
        backupUserId: input.backupUserId ?? null,
        handoverNote: input.handoverNote ?? null,
      },
    });
    await tx.leaveRequestEvent.create({
      data: { requestId: request.id, type: 'created', actorId: user.id },
    });
    return request;
  });
}

export async function updateRequest(user: User, id: string, input: RequestInput): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.edit.self'))) {
    throw forbidden('Vous ne pouvez pas modifier de demande.');
  }
  return withSerializable(async (tx) => {
    await requirePersonalFeatureEnabled(tx, user.organizationId, user.id, 'leave_requests');
    const existing = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!existing) throw notFound('Demande');
    if (existing.userId !== user.id) throw forbidden();
    if (!isEditable(existing.status as LeaveRequestStatus)) {
      throw new DomainError('not_editable', 'Cette demande ne peut plus être modifiée.');
    }
    // Une demande réattribuée par l'ancien offboarding porte les textes du
    // partant : la reprise ne les montre pas, un champ vide les conserve et
    // son motif privé ne se remplace pas (relecture du constat R3). Rendue à
    // son auteur (décision 5), elle lui rend la main sur ses textes.
    const transferred = isTransferredOnOffboard((await tx.leaveRequestEvent.findMany({
      where: { requestId: id, type: { in: [TRANSFERRED_ON_OFFBOARD_EVENT, TRANSFER_REVERTED_EVENT] } },
      select: { type: true },
    })).map((event) => event.type));
    const texts = requestTextsOnUpdate({
      transferred,
      stored: { publicComment: existing.publicComment, privateReason: existing.privateReason, handoverNote: existing.handoverNote },
      submitted: {
        publicComment: input.publicComment ?? null,
        privateReason: input.privateReason ?? null,
        handoverNote: input.handoverNote ?? null,
      },
    });
    if (!texts.ok) {
      throw new DomainError(
        'inherited_private_reason',
        'Cette demande vous a été transférée au départ d’une autre personne : son motif privé reste enregistré tel quel et ne peut pas être remplacé. Laissez le motif privé vide, ou posez une nouvelle demande pour indiquer le vôtre.',
      );
    }
    const leaveType = await validateInputBasics(user, input, tx);
    const duration = await computeFor(user.id, input, tx);
    const updated = await tx.leaveRequest.update({
      where: { id, version: existing.version },
      data: {
        leaveTypeId: leaveType.id,
        startDate: input.startDate,
        endDate: input.endDate,
        startPart: input.startPart,
        endPart: input.endPart,
        chargedQuantity: duration.chargedDays,
        publicComment: texts.texts.publicComment,
        privateReason: texts.texts.privateReason,
        backupUserId: input.backupUserId ?? null,
        handoverNote: texts.texts.handoverNote,
        version: { increment: 1 },
      },
    });
    await tx.leaveRequestEvent.create({
      data: { requestId: id, type: 'updated', actorId: user.id },
    });
    await invalidateHandover(tx, existing, updated, user.id);
    return updated;
  });
}

/**
 * Enregistre un congé ou un fait d'absence pour un collaborateur, directement
 * à l'état pré-validé, sans étape de pré-validation. Droits (relus dans la
 * transaction, un DENY l'emporte) : request.record.team sur le périmètre de
 * saisie (userInRecordingScopeWhere ; toute l'organisation avec
 * request.approve.any). Un type qui débite un solde exige en plus le droit
 * de pré-valider (canRecordLeaveType).
 */
async function recordingSubject(actor: User, input: RecordTeamAbsenceInput, tx: Tx) {
  const permissions = await getFreshEffectivePermissions(actor.id, tx);
  const rights = recordingRights(permissions);
  if (!permissions || !rights.canRecord) {
    throw forbidden('Vous ne pouvez pas enregistrer une absence pour un collègue.');
  }
  if (input.targetUserId === actor.id) {
    throw forbidden('Utilisez votre propre parcours pour enregistrer votre absence.');
  }

  try {
    assertISODate(input.startDate);
    assertISODate(input.endDate);
  } catch {
    throw new DomainError('invalid_date', 'Vérifiez les dates de l’absence.', 422);
  }
  if (input.endDate < input.startDate) {
    throw new DomainError('invalid_range', 'La date de fin doit être postérieure ou égale à la date de début.', 422);
  }

  const freshActor = await tx.user.findFirst({
    where: {
      id: actor.id,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
      deletedAt: null,
    },
    select: { id: true, organizationId: true, firstName: true, lastName: true, displayName: true },
  });
  if (!freshActor) throw forbidden('Votre compte ne permet plus cette action.');

  const target = await tx.user.findFirst({
    where: {
      id: input.targetUserId,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
      deletedAt: null,
      ...(rights.wholeOrganization
        ? {}
        : userInRecordingScopeWhere(actor.id, actor.organizationId, { start: input.startDate, end: input.endDate })),
    },
    select: {
      id: true,
      organizationId: true,
      firstName: true,
      lastName: true,
      displayName: true,
      timezone: true,
    },
  });
  if (!target) {
    throw forbidden(
      'Cette personne ne fait pas partie de votre périmètre sur la période choisie.',
    );
  }

  // Le tenant, le statut et le périmètre opérationnel de la cible sont validés
  // AVANT toute lecture de configuration : un acteur hors périmètre ne découvre
  // jamais l'état d'une fonctionnalité ni l'existence d'un compte étranger.
  await requirePersonalFeatureEnabled(tx, actor.organizationId, target.id, 'leave_requests');

  return { freshActor, target, rights, permissions };
}

/** Type actif de l'organisation, permis par les droits de l'acteur. */
async function recordableLeaveType(tx: Tx, actor: User, leaveTypeId: string, rights: RecordingRights) {
  const leaveType = await tx.leaveType.findFirst({
    where: { id: leaveTypeId, organizationId: actor.organizationId, active: true },
  });
  if (!leaveType) {
    throw new DomainError('invalid_recorded_leave_type', 'Choisissez un type d’absence actif de votre organisation.', 422);
  }
  if (!canRecordLeaveType(rights, leaveType)) {
    throw new DomainError('approval_right_required', APPROVAL_RIGHT_REQUIRED_MESSAGE, 403);
  }
  return leaveType;
}

/** Le solde d'autrui ne s'affiche qu'avec un droit de lecture des soldes. */
function canReadOthersBalance(permissions: ReadonlySet<string>): boolean {
  return ['balance.view.team', 'balance.adjust', 'balance.allocate'].some((permission) => permissions.has(permission));
}

function blockerStatus(code: RecordingBlockerCode): 403 | 409 | 422 {
  if (code === 'coverage_blocked') return 409;
  if (code === 'extra_approval_required') return 403;
  return 422;
}

export interface TeamAbsencePreview {
  subjectName: string;
  leaveTypeLabel: string;
  /** Le type débite un solde : l'enregistrement le décompte directement. */
  debitsBalance: boolean;
  chargedDays: number;
  /** Chiffres du solde, seulement pour un lecteur autorisé (balance.view.team ou plus). */
  balance: { available: number; projected: number } | null;
  /** Suffisance du solde (oui / non), annoncée sans chiffres ; null si rien n'est débité. */
  sufficient: boolean | null;
  /** Avertissements non bloquants (saisie tardive, exercice clos, seuil contourné). */
  warnings: string[];
  /** Raisons qui empêchent l'enregistrement : le bouton de confirmation reste désactivé. */
  blockers: string[];
  coverageAlerts: CoverageResult['alerts'];
}

export async function previewTeamAbsence(actor: User, input: RecordTeamAbsenceInput): Promise<TeamAbsencePreview> {
  const client = db as unknown as Tx;
  const { target, rights, permissions } = await recordingSubject(actor, input, client);
  const leaveType = await recordableLeaveType(client, actor, input.leaveTypeId, rights);
  const subjectName = personName(target);
  await assertNoOverlap(client, target.id, { ...input, leaveTypeId: leaveType.id }, undefined, subjectName);
  const observed = isObservedLeaveType(leaveType);
  const core = await simulateCore(target, input, { observed });
  const assessment = assessRecordingPolicy({
    observed,
    today: todayISO(target.timezone),
    startDate: input.startDate,
    chargedDays: core.duration.chargedDays,
    blockDays: core.blockDays,
    minimumNoticeDays: core.policy?.minimumNoticeDays ?? null,
    maximumConsecutiveDays: core.policy?.maximumConsecutiveDays ? Number(core.policy.maximumConsecutiveDays) : null,
    extraApprovalThresholdDays: core.policy?.extraApprovalThresholdDays ? Number(core.policy.extraApprovalThresholdDays) : null,
    coverageBlockMessages: core.coverage.blocked ? core.coverage.alerts.filter((alert) => alert.level === 'block').map((alert) => alert.message) : [],
    canApproveAny: permissions.has('request.approve.any'),
    subjectName,
  });
  const warnings = [...assessment.warnings];
  const blockers = assessment.blockers.map((blocker) => blocker.message);
  if (core.duration.chargedDays <= 0) blockers.unshift('Cette période ne contient aucune demi-journée travaillée à enregistrer.');
  let balance: TeamAbsencePreview['balance'] = null;
  let sufficient: boolean | null = null;
  if (core.debit) {
    warnings.push(...core.debit.routed.map(closedExerciseNotice));
    sufficient = core.debit.sufficient;
    if (core.debit.problem) blockers.push(debitProblemMessage(core.debit.problem, subjectName));
    if (canReadOthersBalance(permissions)) balance = { available: core.debit.available, projected: core.debit.projected };
  }
  return {
    subjectName,
    leaveTypeLabel: leaveType.label,
    debitsBalance: leaveType.requiresBalance,
    chargedDays: core.duration.chargedDays,
    balance,
    sufficient,
    warnings,
    blockers,
    // Une couverture bloquante figure déjà dans les raisons de refus ; pour un
    // type constaté, elle reste un point de vigilance non bloquant.
    coverageAlerts: observed ? core.coverage.alerts : core.coverage.alerts.filter((alert) => alert.level !== 'block'),
  };
}

export async function recordTeamAbsence(
  actor: User,
  input: RecordTeamAbsenceInput,
): Promise<{ request: LeaveRequest; coverage: CoverageResult; warnings: string[]; subjectName: string; leaveTypeLabel: string; debitsBalance: boolean }> {
  return withSerializable(async (tx) => {
    const { freshActor, target, rights, permissions } = await recordingSubject(actor, input, tx);
    const leaveType = await recordableLeaveType(tx, actor, input.leaveTypeId, rights);
    const subjectName = personName(target);

    let duration: DurationResult;
    try {
      duration = await computeFor(target.id, input, tx);
    } catch (error) {
      if (error instanceof DurationError) {
        throw new DomainError(error.code, error.message, 422);
      }
      throw error;
    }
    if (duration.chargedDays <= 0) {
      throw new DomainError(
        'empty_duration',
        'Cette période ne contient aucune demi-journée travaillée à enregistrer.',
        422,
      );
    }

    const requestInput: RequestInput = {
      leaveTypeId: leaveType.id,
      startDate: input.startDate,
      endDate: input.endDate,
      startPart: input.startPart,
      endPart: input.endPart,
    };
    await assertNoOverlap(tx, target.id, requestInput, undefined, subjectName);
    const coverage = await simulateForUser(
      target.id,
      input.startDate,
      input.endDate,
      undefined,
      tx,
      input.startPart,
      input.endPart,
    );
    const observed = isObservedLeaveType(leaveType);
    // Un type observé (MAL/FORM sans solde) est enregistré quelle que soit la
    // couverture : le blocage n'est pas opposable. Le contrat retourné est
    // aligné sur l'aperçu (blocked=false) pour que l'UI n'affiche pas une
    // erreur bloquante sur une absence pourtant acceptée ; les alertes de
    // continuité restent remontées telles quelles.
    const reportedCoverage: CoverageResult = observed ? { ...coverage, blocked: false } : coverage;
    const policy = observed
      ? await getActivePolicy(leaveType.id, tx, input.startDate)
      : await requireApplicablePolicy(leaveType.id, input.startDate, tx);
    const blockDays = !observed && (policy?.maximumConsecutiveDays || policy?.extraApprovalThresholdDays)
      ? await contiguousChargedDays(target.id, leaveType.id, { id: '', ...input, chargedQuantity: duration.chargedDays }, tx)
      : duration.chargedDays;
    const assessment = assessRecordingPolicy({
      observed,
      today: todayISO(target.timezone),
      startDate: input.startDate,
      chargedDays: duration.chargedDays,
      blockDays,
      minimumNoticeDays: policy?.minimumNoticeDays ?? null,
      maximumConsecutiveDays: policy?.maximumConsecutiveDays ? Number(policy.maximumConsecutiveDays) : null,
      extraApprovalThresholdDays: policy?.extraApprovalThresholdDays ? Number(policy.extraApprovalThresholdDays) : null,
      coverageBlockMessages: coverage.blocked ? coverage.alerts.filter((alert) => alert.level === 'block').map((alert) => alert.message) : [],
      canApproveAny: permissions.has('request.approve.any'),
      subjectName,
    });
    const blocker = assessment.blockers[0];
    if (blocker) throw new DomainError(blocker.code, blocker.message, blockerStatus(blocker.code));

    const debitParts = leaveType.requiresBalance
      ? await planSubmissionDebits(tx, { userId: target.id, organizationId: actor.organizationId, leaveTypeId: leaveType.id, duration, policy, subjectName })
      : [];
    const frozen = debitParts.find((part) => part.account.frozen);
    if (frozen) {
      throw conflict('balance_frozen', debitProblemMessage({ kind: 'frozen', year: Number(frozen.account.periodStart.slice(0, 4)) }, subjectName));
    }
    const now = new Date();
    const request = await tx.leaveRequest.create({
      data: {
        organizationId: actor.organizationId,
        userId: target.id,
        leaveTypeId: leaveType.id,
        policyId: policy?.id ?? null,
        startDate: input.startDate,
        endDate: input.endDate,
        startPart: input.startPart,
        endPart: input.endPart,
        chargedQuantity: duration.chargedDays,
        status: nextStatus(nextStatus('DRAFT', 'submit'), 'approve'),
        submittedAt: now,
        decidedAt: now,
      },
    });

    for (const part of debitParts) {
      await postTransaction(tx, { accountId: part.account.id, requestId: request.id, type: 'CONSUMPTION', quantity: -part.quantity, effectiveDate: part.effectiveDate, createdById: actor.id });
    }

    const alertSummary = coverage.alerts.map((alert) => ({
      level: alert.level,
      code: alert.code,
    }));
    const traced = {
      noticeWaived: assessment.noticeWaived,
      extraApprovalBypassed: assessment.extraApproval === 'bypassed',
      debitsBalance: leaveType.requiresBalance,
    };
    await addEvent(tx, request.id, 'recorded_by_manager', actor.id, {
      leaveTypeCode: leaveType.code,
      chargedDays: duration.chargedDays,
      coverageAlerts: alertSummary,
      ...traced,
    });
    const range = formatRangeFr(input.startDate, input.endDate);
    await notify({
      userId: target.id,
      type: 'team_absence_recorded',
      title: `Absence enregistrée : ${leaveType.label}`,
      body: leaveType.requiresBalance
        ? `${personName(freshActor)} a enregistré pour vous ${leaveType.label} ${range} : ${formatDaysFr(duration.chargedDays)} décompté${duration.chargedDays >= 2 ? 's' : ''} de votre solde, sans pré-validation. Votre solde est à jour dans « Mes congés ».`
        : `${personName(freshActor)} a enregistré pour vous ${leaveType.label} ${range} (${formatDaysFr(duration.chargedDays)}), sans incidence sur vos soldes. La décision définitive et les justificatifs restent gérés dans l’outil officiel RH.`,
      actionUrl: requestUrl(request.id),
      sourceKey: `team-absence-recorded:${request.id}`,
    }, tx);
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'leave_request.record_team',
      subjectType: 'leave_request',
      subjectId: request.id,
      data: {
        targetUserId: target.id,
        leaveTypeCode: leaveType.code,
        startDate: input.startDate,
        endDate: input.endDate,
        startPart: input.startPart,
        endPart: input.endPart,
        chargedDays: duration.chargedDays,
        coverageAlerts: alertSummary,
        ...traced,
      },
    }, tx);

    return { request, coverage: reportedCoverage, warnings: assessment.warnings, subjectName, leaveTypeLabel: leaveType.label, debitsBalance: leaveType.requiresBalance };
  });
}

/** Annulation d'une absence par un responsable : mêmes droits que la saisie pour cette personne et ce type. */
async function assertCanCancelForOther(
  tx: Tx,
  actor: User,
  request: Pick<LeaveRequest, 'userId' | 'startDate' | 'endDate'> & { leaveType: { requiresBalance: boolean } },
): Promise<void> {
  if (request.userId === actor.id) {
    throw forbidden('Pour votre propre congé, utilisez « Demander l’annulation » depuis sa fiche.');
  }
  const permissions = await getFreshEffectivePermissions(actor.id, tx);
  const rights = recordingRights(permissions);
  if (!rights.canRecord) throw forbidden('Vous ne pouvez pas annuler l’absence d’un collègue.');
  if (!canRecordLeaveType(rights, request.leaveType)) {
    throw new DomainError('approval_right_required', 'Annuler un congé qui débite un solde exige le droit de pré-valider les demandes de cette personne. Adressez-vous à son responsable ou à l’administration.', 403);
  }
  const owner = await tx.user.findFirst({
    where: {
      id: request.userId,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
      deletedAt: null,
      ...(rights.wholeOrganization
        ? {}
        : userInRecordingScopeWhere(actor.id, actor.organizationId, { start: request.startDate, end: request.endDate })),
    },
    select: { id: true },
  });
  if (!owner) throw forbidden('Cette personne ne fait pas partie de votre périmètre sur la période de cette absence.');
}

/**
 * Pour l'écran de la demande : un responsable peut-il annuler cette absence
 * pour autrui ? Même contrôle que l'annulation elle-même (sans écrire).
 */
export async function canCancelRecordedAbsence(actor: User, requestId: string): Promise<boolean> {
  const request = await db.leaveRequest.findFirst({
    where: { id: requestId, organizationId: actor.organizationId },
    select: { userId: true, startDate: true, endDate: true, status: true, leaveType: { select: { requiresBalance: true } } },
  });
  if (!request || request.status !== 'APPROVED') return false;
  try {
    await assertCanCancelForOther(db as unknown as Tx, actor, request);
    return true;
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
}

/**
 * Un manager ou la RH annule une absence pré-validée qu'il a le droit
 * d'enregistrer pour cette personne, y compris une saisie passée
 * (régularisation). Motif obligatoire ; solde recrédité exactement par les
 * contre-passations existantes ; collaborateur notifié ; audit.
 * La version attendue est exigée : si la demande a changé depuis l'affichage,
 * la concurrence est refusée avant toute écriture — rechargez la page.
 */
export async function cancelRecordedAbsence(actor: User, id: string, rawReason: string | null | undefined, expectedVersion: number): Promise<LeaveRequest> {
  const normalized = normalizeCancellationReason(rawReason);
  if (!normalized.ok) throw new DomainError('comment_required', normalized.message, 422);
  const reason = normalized.reason;
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: { leaveType: true },
    });
    if (!request) throw notFound('Demande');
    await assertCanCancelForOther(tx, actor, request);
    if (request.status !== 'APPROVED') {
      throw conflict(
        'not_cancellable',
        request.status === 'CANCELLED'
          ? 'Cette absence est déjà annulée.'
          : 'Seule une absence pré-validée peut être annulée ici. Une demande en cours se traite depuis les pré-validations.',
      );
    }
    if (request.version !== expectedVersion) {
      throw conflict(
        'stale_version',
        'La demande a changé depuis votre lecture — rechargez la page avant d’annuler.',
      );
    }
    const cancelled = nextStatus(nextStatus(request.status as LeaveRequestStatus, 'request_cancellation'), 'approve_cancellation');
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: 'OBSOLETE' },
    });
    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: cancelled, version: { increment: 1 } },
    });
    await invalidateHandover(tx, request, updated, actor.id);
    // Restitution exacte de ce que la demande a réellement débité, compte par
    // compte (exercice clos compris) : rejouable sans double écriture.
    await reverseOutstanding(tx, { requestId: id, debitType: 'CONSUMPTION', reversalType: 'RESTITUTION', actorId: actor.id, reason: 'Absence annulée par un responsable' });
    await reverseOutstanding(tx, { requestId: id, debitType: 'RESERVATION', reversalType: 'RESERVATION_RELEASE', actorId: actor.id });

    const actorProfile = await tx.user.findFirst({
      where: { id: actor.id, organizationId: actor.organizationId },
      select: { firstName: true, lastName: true, displayName: true },
    });
    await addEvent(tx, id, 'cancelled', actor.id, { byManager: true, comment: reason });
    await notify({
      userId: request.userId,
      type: 'team_absence_cancelled',
      title: `Absence annulée : ${request.leaveType.label}`,
      body: `${actorProfile ? personName(actorProfile) : 'Votre responsable'} a annulé votre absence ${formatRangeFr(request.startDate, request.endDate)}.${request.leaveType.requiresBalance ? ' Les jours décomptés sont recrédités sur votre solde.' : ''} Motif : ${reason}`,
      actionUrl: requestUrl(id),
      sourceKey: `team-absence-cancelled:${id}:v${request.version}`,
    }, tx);
    await audit({
      organizationId: request.organizationId,
      actorId: actor.id,
      action: 'leave_request.cancel_by_manager',
      subjectType: 'leave_request',
      subjectId: id,
      data: {
        targetUserId: request.userId,
        leaveTypeCode: request.leaveType.code,
        startDate: request.startDate,
        endDate: request.endDate,
        chargedDays: Number(request.chargedQuantity),
        comment: reason,
      },
    }, tx);
    return updated;
  });
}

/** Dernières saisies faites par l'acteur, pour les retrouver et les corriger. */
export async function listRecentTeamRecordings(actor: User, limit = 8) {
  const events = await db.leaveRequestEvent.findMany({
    where: {
      type: 'recorded_by_manager',
      actorId: actor.id,
      request: { organizationId: actor.organizationId },
      createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      createdAt: true,
      request: {
        select: {
          id: true,
          status: true,
          startDate: true,
          endDate: true,
          chargedQuantity: true,
          leaveType: { select: { label: true } },
          user: { select: { firstName: true, lastName: true, displayName: true } },
        },
      },
    },
  });
  return events.map((event) => ({
    id: event.request.id,
    status: event.request.status,
    startDate: event.request.startDate,
    endDate: event.request.endDate,
    chargedDays: Number(event.request.chargedQuantity),
    leaveTypeLabel: event.request.leaveType.label,
    personName: personName(event.request.user),
    recordedAt: event.createdAt,
  }));
}

/** Plan de débit commun, contrôlé sur les comptes réellement imputés. */
async function planSubmissionDebits(
  tx: Tx,
  input: { userId: string; organizationId: string; leaveTypeId: string; duration: DurationResult; policy: LeavePolicy | null; excludeRequestId?: string; subjectName?: string },
): Promise<DebitPart[]> {
  const { userId, organizationId, leaveTypeId, duration, policy, excludeRequestId, subjectName } = input;
  const period = await organizationLeavePeriod(tx, organizationId);
  const reserveOnSubmit = policy?.reserveOnSubmit ?? true;
  const perYear = splitByYear(duration, (await organizationLeavePeriod(tx, organizationId)).config);
  // Un débit dont l'année est close part sur le premier exercice ouvert ;
  // le contrôle de solde porte sur le compte réellement débité.
  const parts: DebitPart[] = [];
  for (const [year, { quantity, firstDate }] of perYear) {
    const routed = await routeDebit(tx, {
      userId: userId,
      leaveTypeId: leaveTypeId,
      year,
      quantity,
    });
    for (const part of routed) {
      parts.push({
        account: part.account,
        quantity: part.quantity,
        effectiveDate: firstDate,
        closed: part.closed,
      });
    }
  }
  const byAccount = new Map<string, { account: DebitPart['account']; quantity: number; parts: DebitPart[] }>();
  for (const part of parts) {
    const entry = byAccount.get(part.account.id) ?? { account: part.account, quantity: 0, parts: [] };
    entry.quantity += part.quantity;
    entry.parts.push(part);
    byAccount.set(part.account.id, entry);
  }
  // Sans réservation à la soumission, les autres demandes en attente
  // n'apparaissent pas dans le solde : on les compte explicitement, sur le
  // compte réellement débité.
  const pendingUnreservedByAccount = new Map<string, number>();
  if (!reserveOnSubmit) {
    for (const entry of byAccount.values()) {
      const accountYear = Number(entry.account.periodStart.slice(0, 4));
      const bounds = periodBoundsForYear(accountYear, (await organizationLeavePeriod(tx, organizationId)).config);
      let pendingUnreserved = 0;
      const otherPending = await tx.leaveRequest.findMany({
        where: {
          userId: userId,
          leaveTypeId: leaveTypeId,
          status: 'PENDING',
          ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
          startDate: { lte: bounds.periodEnd },
          endDate: { gte: bounds.periodStart },
        },
        select: { startDate: true, endDate: true, startPart: true, endPart: true },
      });
      // Une demande à cheval sur deux années ne pèse sur CETTE année que
      // pour sa part : imputer chargedQuantity en entier des deux côtés
      // comptait les mêmes jours deux fois et refusait à tort la demande.
      for (const other of otherPending) {
        const otherDuration = await computeFor(userId, {
          startDate: other.startDate,
          endDate: other.endDate,
          startPart: other.startPart as DayPart,
          endPart: other.endPart as DayPart,
        }, tx);
        pendingUnreserved += splitByYear(otherDuration, (await organizationLeavePeriod(tx, organizationId)).config).get(accountYear)?.quantity ?? 0;
      }
      pendingUnreservedByAccount.set(entry.account.id, pendingUnreserved);
    }
  }
  for (const entry of byAccount.values()) {
    const summary = await summarizeAccount(entry.account.id, tx);
    const accountYear = Number(entry.account.periodStart.slice(0, 4));
    const check = checkSufficiency(summary, entry.quantity + (pendingUnreservedByAccount.get(entry.account.id) ?? 0), {
      balanceRequired: policy?.balanceRequired ?? true,
      allowNegative: policy?.allowNegative ?? false,
      negativeLimit: Number(policy?.negativeLimit ?? 0),
    });
    if (!check.ok) {
      const unfunded = isUnfundedFutureExercise(summary, accountYear, periodYearForDate(todayISO(period.timezone), period.config));
      // Saisie pour autrui : le refus parle de cette personne, sans chiffre de solde.
      if (subjectName) {
        const kind = unfunded ? 'unfunded' : check.code === 'negative_limit' ? 'negative_limit' : 'insufficient';
        throw new DomainError(
          unfunded ? 'exercise_not_funded' : kind === 'negative_limit' ? 'negative_limit' : 'insufficient_balance',
          debitProblemMessage({ kind, year: accountYear }, subjectName),
          unfunded ? 409 : 422,
        );
      }
      if (unfunded) {
        throw new DomainError('exercise_not_funded', unfundedExerciseMessage(accountYear), 409);
      }
      throw new DomainError(
        check.code === 'negative_limit' ? 'negative_limit' : 'insufficient_balance',
        check.code === 'negative_limit'
          ? `Le découvert autorisé serait dépassé sur ${accountYear} (solde projeté : ${check.projected.toLocaleString('fr-FR')}).`
          : `Solde insuffisant sur ${accountYear} : il resterait ${check.projected.toLocaleString('fr-FR')} jour(s).`,
      );
    }
  }
  return parts;
}

/**
 * Exemption de pré-validation du titulaire, relue dans la transaction :
 * permission d'approbation effective (un DENY la retire) ou mode confiance.
 */
export async function currentDirectLeaveReason(tx: Tx, user: Pick<User, 'id' | 'organizationId'>): Promise<'trust' | 'responsibility' | null> {
  const profile = await tx.user.findUnique({
    where: { id: user.id },
    select: { autoApprove: true, status: true, deletedAt: true, organizationId: true },
  });
  if (!profile || profile.status !== 'ACTIVE' || profile.deletedAt || profile.organizationId !== user.organizationId) throw forbidden();
  return directLeaveReason(profile.autoApprove, await getFreshEffectivePermissions(user.id, tx));
}

/**
 * Information sans action attendue quand un congé est enregistré, annulé ou
 * raccourci sans pré-validation par son titulaire (responsable ou mode
 * confiance) : N+1 actif et responsables d'équipe ; sans N+1 actif, les
 * autres administrateurs actifs (user.manage). Jamais le titulaire lui-même.
 * Idempotent : une clé de source par destinataire.
 */
export async function informDirectLeaveChange(tx: Tx, input: {
  owner: Pick<User, 'id' | 'organizationId' | 'firstName' | 'lastName'> & { displayName?: string | null };
  request: { id: string; startDate: string; endDate: string; leaveTypeLabel: string };
  kind: 'recorded' | 'cancelled' | 'shortened';
  sourceKey: string;
}): Promise<{ userIds: string[]; administratorsInformed: boolean }> {
  const { owner, request } = input;
  const organizationId = owner.organizationId;
  const ownerRow = await tx.user.findFirst({ where: { id: owner.id, organizationId }, select: { managerId: true } });
  const manager = ownerRow?.managerId
    ? await tx.user.findFirst({ where: { id: ownerRow.managerId, organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } })
    : null;
  const teamManagerIds = await listTeamManagerIdsForUserPeriod({
    organizationId,
    userId: owner.id,
    period: { start: request.startDate, end: request.endDate },
    tx,
  });
  const administratorIds = manager && manager.id !== owner.id
    ? []
    : await listActiveUserIdsWithPermission(organizationId, 'user.manage', tx);
  const audience = directLeaveAudience({
    requesterId: owner.id,
    activeManagerId: manager?.id ?? null,
    teamManagerIds,
    administratorIds,
  });
  const name = personName(owner);
  const range = formatRangeFr(request.startDate, request.endDate);
  const message = {
    recorded: {
      type: 'auto_approved_alert',
      title: 'Absence enregistrée directement',
      body: `${name} — ${request.leaveTypeLabel}, ${range}. Enregistrée directement, sans pré-validation : aucune action requise.`,
    },
    cancelled: {
      type: 'direct_cancellation_alert',
      title: 'Absence annulée directement',
      body: `${name} a annulé son absence (${request.leaveTypeLabel}, ${range}) sans pré-validation : aucune action requise.`,
    },
    shortened: {
      type: 'direct_shortening_alert',
      title: 'Absence raccourcie directement',
      body: `${name} a raccourci son absence (${request.leaveTypeLabel}) : elle couvre désormais ${range}. Aucune action requise.`,
    },
  }[input.kind];
  for (const userId of audience.userIds) {
    const asAdministrator = audience.administratorsInformed && administratorIds.includes(userId) && !teamManagerIds.includes(userId);
    await notify({
      userId,
      type: message.type,
      title: message.title,
      body: asAdministrator
        ? `${message.body} Vous en êtes informé(e) car cette personne n’a pas de responsable hiérarchique (N+1).`
        : message.body,
      actionUrl: requestUrl(request.id),
      sourceKey: input.sourceKey,
    }, tx);
  }
  return audience;
}

// ── Soumission ──────────────────────────────────────────────────────────────

export async function submitRequest(user: User, id: string): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.edit.self'))) {
    throw forbidden('Vous ne pouvez pas soumettre de demande.');
  }
  return withSerializable(async (tx) => {
    await requirePersonalFeatureEnabled(tx, user.organizationId, user.id, 'leave_requests');
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
      include: { leaveType: true },
    });
    if (!request) throw notFound('Demande');
    if (request.userId !== user.id) throw forbidden();
    if (!request.leaveType.active) throw notFound('Type d’absence');
    const target = nextStatus(request.status as LeaveRequestStatus, 'submit');

    const input: RequestInput = {
      leaveTypeId: request.leaveTypeId,
      startDate: request.startDate,
      endDate: request.endDate,
      startPart: request.startPart as DayPart,
      endPart: request.endPart as DayPart,
    };

    // Recalcul systématique à la soumission (le rythme ou les fériés ont pu changer)
    const duration = await computeFor(user.id, input, tx);
    if (duration.chargedDays <= 0) {
      throw new DomainError(
        'empty_duration',
        'Cette période ne contient aucun jour travaillé : rien à déduire, rien à pré-valider.',
      );
    }

    const policy = await requireApplicablePolicy(request.leaveTypeId, request.startDate, tx);

    // Délai de prévenance
    if (policy && policy.minimumNoticeDays > 0) {
      const notice = diffDays(todayISO(user.timezone), request.startDate);
      if (notice < policy.minimumNoticeDays) {
        throw new DomainError(
          'notice_too_short',
          `Ce type d'absence demande ${policy.minimumNoticeDays} jours de prévenance (il en reste ${Math.max(notice, 0)}).`,
        );
      }
    }

    // Durée maximale consécutive, sur le bloc continu (constat L13)
    const blockDays = policy?.maximumConsecutiveDays || policy?.extraApprovalThresholdDays
      ? await contiguousChargedDays(user.id, request.leaveTypeId, { id, ...input, chargedQuantity: duration.chargedDays }, tx)
      : duration.chargedDays;
    if (policy?.maximumConsecutiveDays && blockDays > Number(policy.maximumConsecutiveDays)) {
      throw new DomainError('too_long', consecutiveLimitMessage(Number(policy.maximumConsecutiveDays), duration.chargedDays, blockDays));
    }

    await assertNoOverlap(tx, user.id, input, id);

    // Couverture : une règle en mode blocage empêche la soumission
    const coverage = await simulateForUser(user.id, request.startDate, request.endDate, id, tx, request.startPart, request.endPart);
    if (coverage.blocked) {
      const blockers = coverage.alerts.filter((a) => a.level === 'block').map((a) => a.message);
      throw new DomainError('coverage_blocked', blockers.join(' '), 409);
    }

    const reserveOnSubmit = policy?.reserveOnSubmit ?? true;
    const debitParts = request.leaveType.requiresBalance
      ? await planSubmissionDebits(tx, { userId: user.id, organizationId: user.organizationId, leaveTypeId: request.leaveTypeId, duration, policy, excludeRequestId: id })
      : [];
    if (reserveOnSubmit) {
      for (const part of debitParts) {
        await postTransaction(tx, {
          accountId: part.account.id, requestId: id, type: 'RESERVATION',
          quantity: -part.quantity, effectiveDate: part.effectiveDate, createdById: user.id,
        });
      }
    }

    // ── Mode « confiance » (par personne) ────────────────────────────────
    // Choisi par le manager/administration sur la fiche du compte : la
    // demande passe DIRECTEMENT en pré-validé. La comptabilité reproduit
    // exactement celle d'une approbation (libération de la réservation puis
    // consommation), et le manager reçoit une alerte informative — il voit,
    // il n'a pas à cliquer.
    const directReason = await currentDirectLeaveReason(tx, user);
    // Seuil de pré-validation supplémentaire dépassé : sans request.approve.any,
    // le contrôle voulu par l'administrateur ne peut pas être contourné par le
    // titulaire lui-même. Son congé suit alors le circuit normal — la chaîne
    // ajoutera l'approbateur supplémentaire, comme pour n'importe qui. Avec
    // request.approve.any, l'enregistrement direct reste possible et reste
    // tracé (extraApprovalBypassed) ci-dessous.
    const forcedToCircuit = directReason === 'responsibility'
      && !!policy?.extraApprovalThresholdDays
      && blockDays > Number(policy.extraApprovalThresholdDays)
      && !((await getFreshEffectivePermissions(user.id, tx))?.has('request.approve.any') ?? false);
    if (directReason && !forcedToCircuit) {
      const autoTarget = nextStatus(target, 'approve'); // PENDING → APPROVED
      const updatedAuto = await tx.leaveRequest.update({
        where: { id },
        data: {
          status: autoTarget,
          decidedAt: new Date(),
          // Tracée comme une soumission ordinaire (rapport B §14).
          submittedAt: new Date(),
          policyId: policy?.id ?? null,
          chargedQuantity: duration.chargedDays,
          version: { increment: 1 },
        },
      });

      // Même solde de grand livre qu'une validation : relâcher le net
      // réservé à la soumission, puis consommer la durée du jour.
      const outstanding = await netByAccount(tx, id, 'RESERVATION', 'RESERVATION_RELEASE');
      let hadReservation = false;
      for (const [accountId, { net, effectiveDate }] of outstanding) {
        if (net < 0) {
          hadReservation = true;
          await postTransaction(tx, {
            accountId, requestId: id, type: 'RESERVATION_RELEASE',
            quantity: -net, effectiveDate, createdById: user.id,
          });
        }
      }
      if (hadReservation || request.leaveType.requiresBalance) {
        for (const [year, { quantity, firstDate }] of splitByYear(duration, (await organizationLeavePeriod(tx, request.organizationId)).config)) {
          const routed = await routeDebit(tx, {
            userId: user.id,
            leaveTypeId: request.leaveTypeId,
            year,
            quantity,
          });
          for (const part of routed) {
            await postTransaction(tx, {
              accountId: part.account.id,
              requestId: id,
              type: 'CONSUMPTION',
              quantity: -part.quantity,
              effectiveDate: firstDate,
              createdById: user.id,
            });
          }
        }
      }

      await addEvent(tx, id, 'approved', user.id, {
        autoApprove: true,
        reason: directReason,
        comment: directReason === 'responsibility' ? 'Congé du responsable enregistré directement.' : 'Mode confiance : congé enregistré directement, manager alerté.',
      });
      // Au-delà du seuil de pré-validation supplémentaire, le congé d'un
      // responsable reste enregistré directement : c'est annoncé dans
      // l'aperçu et tracé ici.
      const extraApprovalBypassed = !!policy?.extraApprovalThresholdDays && blockDays > Number(policy.extraApprovalThresholdDays);
      // Alerte informative (voir sans devoir décider) : N+1 actif et
      // responsables d'équipe ; sans N+1, les autres administrateurs.
      const informed = await informDirectLeaveChange(tx, {
        owner: user,
        request: { id, startDate: request.startDate, endDate: request.endDate, leaveTypeLabel: request.leaveType.label },
        kind: 'recorded',
        sourceKey: `autoalert:${id}:v${updatedAuto.version}`,
      });
      await audit(
        {
          organizationId: user.organizationId,
          actorId: user.id,
          action: 'leave_request.auto_approve',
          data: { reason: directReason, extraApprovalBypassed, informed: informed.userIds.length, administratorsInformed: informed.administratorsInformed },
          subjectType: 'leave_request',
          subjectId: id,
        },
        tx,
      );
      return updatedAuto;
    }

    // Chaîne d'approbation matérialisée
    const requester = user;
    const manager = requester.managerId
      ? await tx.user.findFirst({
          where: { id: requester.managerId, organizationId: user.organizationId },
        })
      : null;
    const grandManager = manager?.managerId
      ? await tx.user.findFirst({
          where: { id: manager.managerId, organizationId: user.organizationId },
        })
      : null;
    const teamManagerIds = await listTeamManagerIdsForUserPeriod({
      organizationId: user.organizationId,
      userId: user.id,
      period: {
        start: request.startDate,
        end: request.endDate,
      },
      tx,
    });
    const teamManagers = teamManagerIds.length > 0
      ? await tx.user.findMany({
          where: {
            id: { in: teamManagerIds },
            organizationId: user.organizationId,
            status: 'ACTIVE',
          },
        })
      : [];
    const admins = await tx.user.findMany({
      where: {
        organizationId: user.organizationId,
        status: 'ACTIVE',
        OR: [
          { isSuperAdmin: true },
          {
            roleAssignments: {
              some: {
                role: {
                  organizationId: user.organizationId,
                  permissions: {
                    array_contains: permissionArrayContains('request.approve.any'),
                  },
                },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
    const now = new Date();
    // Seules les délégations des approbateurs potentiels nous concernent.
    const potentialApprovers = [
      manager?.id,
      grandManager?.id,
      ...teamManagerIds,
      ...admins.map((a) => a.id),
    ]
      .filter((x): x is string => !!x);
    const delegations = potentialApprovers.length
      ? await tx.delegation.findMany({
          where: {
            active: true,
            delegator: { organizationId: user.organizationId },
            delegate: { organizationId: user.organizationId },
            startsAt: { lte: now },
            endsAt: { gte: now },
            delegatorId: { in: potentialApprovers },
          },
        })
      : [];
    const usersMap = new Map(
      [requester, manager, grandManager, ...teamManagers, ...admins]
        .filter((u): u is User => !!u)
        .map((u) => [u.id, { id: u.id, managerId: u.managerId, role: u.role, status: u.status }]),
    );
    // Les délégataires doivent aussi être résolus (en un seul appel)
    const missingDelegates = [...new Set(delegations.map((d) => d.delegateId))]
      .filter((did) => !usersMap.has(did));
    if (missingDelegates.length > 0) {
      const delegates = await tx.user.findMany({
        where: {
          id: { in: missingDelegates },
          organizationId: user.organizationId,
        },
        select: { id: true, managerId: true, role: true, status: true },
      });
      for (const d of delegates) usersMap.set(d.id, d);
    }

    let chain;
    try {
      chain = buildApprovalChain({
        requesterId: user.id,
        users: usersMap,
        adminIds: admins.map((a) => a.id),
        teamManagerIds,
        delegations: delegations.map((d) => ({ delegatorId: d.delegatorId, delegateId: d.delegateId })),
        chargedDays: blockDays,
        extraApprovalThresholdDays: policy?.extraApprovalThresholdDays
          ? Number(policy.extraApprovalThresholdDays)
          : null,
      });
    } catch (e) {
      if (e instanceof WorkflowError) throw new DomainError(e.code, e.message);
      throw e;
    }

    // Étapes précédentes obsolètes (resoumission après modification)
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: 'OBSOLETE' },
    });

    const newVersion = request.version + 1;
    for (const step of chain) {
      await tx.approvalStep.create({
        data: {
          leaveRequestId: id,
          sequence: step.sequence,
          approverUserId: step.approverUserId,
          delegatedFromUserId: step.delegatedFromUserId,
          requestVersion: newVersion,
        },
      });
    }

    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: {
        status: target,
        chargedQuantity: duration.chargedDays,
        policyId: policy?.id ?? null,
        submittedAt: new Date(),
        version: newVersion,
      },
    });

    await addEvent(tx, id, 'submitted', user.id, { chargedDays: duration.chargedDays });

    const requesterName = requester?.displayName ?? `${requester?.firstName} ${requester?.lastName}`;
    const first = chain[0];
    await notify(
      {
        userId: first.approverUserId,
        type: 'approval_requested',
        title: 'Nouvelle demande à pré-valider',
        body: `${requesterName} — ${request.leaveType.label}, ${formatDaysFr(duration.chargedDays)} ${formatRangeFr(request.startDate, request.endDate)}.`,
        actionUrl: `/validations/${id}`,
        sourceKey: `approval:${id}:v${newVersion}:s1`,
      },
      tx,
    );
    await emailApprovalRequested({
      organizationId: request.organizationId,
      userId: first.approverUserId,
      requestId: id,
      version: newVersion,
      sourceKey: `approval:${id}:v${newVersion}:s1`,
    }, tx);

    await audit(
      {
        organizationId: user.organizationId,
        actorId: user.id,
        action: 'leave_request.submit',
        subjectType: 'leave_request',
        subjectId: id,
        data: { chargedDays: duration.chargedDays, approvers: chain.map((c) => c.approverUserId) },
      },
      tx,
    );

    return updated;
  });
}

// ── Décision d'un approbateur ───────────────────────────────────────────────

export type DecisionAction = 'approve' | 'reject' | 'request_changes';

export async function decideRequest(
  approver: User,
  id: string,
  expectedVersion: number,
  action: DecisionAction,
  comment?: string | null,
): Promise<LeaveRequest> {
  if ((action === 'reject' || action === 'request_changes') && !comment?.trim()) {
    throw new DomainError('comment_required', 'Une justification est obligatoire pour cette décision.');
  }

  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: approver.organizationId },
      include: {
        leaveType: true,
        user: true,
        approvalSteps: { orderBy: { sequence: 'asc' } },
      },
    });
    if (!request) throw notFound('Demande');
    if (request.status !== 'PENDING') {
      throw conflict('not_pending', 'Cette demande n’est plus en attente de pré-validation.');
    }
    if (request.version !== expectedVersion) {
      throw conflict(
        'stale_version',
        'La demande a été modifiée depuis votre lecture — rechargez avant de décider.',
      );
    }
    if (request.userId === approver.id) {
      throw forbidden('Vous ne pouvez pas pré-valider votre propre demande.');
    }

    const pendingSteps = request.approvalSteps.filter(
      (s) => s.status === 'PENDING' && s.requestVersion === request.version,
    );
    const current = pendingSteps[0];
    if (!current) throw conflict('no_step', 'Aucune étape de pré-validation en attente.');
    // Défaut F5 : le délégant peut toujours décider d'une étape qu'il a déléguée.
    const isAssigned = current.approverUserId === approver.id || current.delegatedFromUserId === approver.id;
    const canApproveTeam = await checkPermission(approver.id, 'request.approve.team');
    const canApproveAny = await checkPermission(approver.id, 'request.approve.any');
    const isAdminOverride = !isAssigned && canApproveAny;
    if ((isAssigned && !canApproveTeam && !canApproveAny) || (!isAssigned && !canApproveAny)) {
      throw forbidden('Cette pré-validation ne vous est pas assignée.');
    }

    const now = new Date();
    const decisionData = {
      status: action === 'approve' ? ('APPROVED' as const) : ('REJECTED' as const),
      comment: comment?.trim() || null,
      actedById: approver.id,
      actedAt: now,
    };

    if (action === 'approve') {
      // La couverture peut avoir changé depuis la soumission. Le re-check est
      // effectué dans la même transaction sérialisable que la décision.
      const coverage = await simulateForUser(
        request.userId,
        request.startDate,
        request.endDate,
        request.id,
        tx,
        request.startPart,
        request.endPart,
      );
      await audit(
        {
          organizationId: request.organizationId,
          actorId: approver.id,
          action: coverage.blocked ? 'coverage.blocked' : coverage.alerts.some((a) => a.level === 'warn') ? 'coverage.warning' : 'coverage.check',
          subjectType: 'leave_request',
          subjectId: id,
          data: {
            stepSequence: current.sequence,
            alerts: coverage.alerts.map((a) => ({ level: a.level, code: a.code })),
          },
        },
        tx,
      );
      if (coverage.blocked) {
        throw new DomainError(
          'coverage_blocked_at_approval',
          coverage.alerts.find((a) => a.level === 'block')?.message
            ?? 'La couverture ne permet plus de pré-valider cette demande.',
          409,
        );
      }
      if (coverage.alerts.some((a) => a.level === 'warn')) {
        await notify(
          {
            userId: approver.id,
            type: 'coverage_warning',
            title: 'Couverture à surveiller',
            body: coverage.alerts.filter((a) => a.level === 'warn').map((a) => a.message).join(' '),
            actionUrl: `/validations/${id}`,
            sourceKey: `coverage:${id}:${current.sequence}:v${request.version}`,
          },
          tx,
        );
      }
      await tx.approvalStep.update({ where: { id: current.id }, data: decisionData });
      const remaining = pendingSteps.filter((s) => s.id !== current.id);

      if (remaining.length > 0) {
        // Étape intermédiaire : la version avance pour invalider tout double
        // clic ou décision concurrente basée sur l'état précédent.
        const newVersion = request.version + 1;
        const bumped = await tx.leaveRequest.update({
          where: { id, version: request.version },
          data: { version: newVersion },
        });
        await tx.approvalStep.updateMany({
          where: { id: { in: remaining.map((s) => s.id) } },
          data: { requestVersion: newVersion },
        });
        const next = remaining[0];
        await notify(
          {
            userId: next.approverUserId,
            type: 'approval_requested',
            title: 'Demande à pré-valider (2ᵉ niveau)',
            body: `${request.user.firstName} ${request.user.lastName} — ${request.leaveType.label}, ${formatRangeFr(request.startDate, request.endDate)}.`,
            actionUrl: `/validations/${id}`,
            sourceKey: `approval:${id}:v${newVersion}:s${next.sequence}`,
          },
          tx,
        );
        await emailApprovalRequested({
          organizationId: request.organizationId,
          userId: next.approverUserId,
          requestId: id,
          version: newVersion,
          sourceKey: `approval:${id}:v${newVersion}:s${next.sequence}`,
        }, tx);
        await addEvent(tx, id, 'step_approved', approver.id, { sequence: current.sequence });
        await audit(
          {
            organizationId: request.organizationId,
            actorId: approver.id,
            action: 'leave_request.step_approve',
            subjectType: 'leave_request',
            subjectId: id,
            data: { sequence: current.sequence, adminOverride: isAdminOverride },
          },
          tx,
        );
        return bumped;
      }

      // Dernière étape : la demande est approuvée.
      // La durée est recalculée pour synchroniser chargedQuantity avec la
      // réalité du moment (rythme ou fériés modifiés depuis la soumission).
      const duration = await computeFor(request.userId, {
        startDate: request.startDate, endDate: request.endDate,
        startPart: request.startPart as DayPart, endPart: request.endPart as DayPart,
      }, tx);

      const target = nextStatus(request.status as LeaveRequestStatus, 'approve');
      const updated = await tx.leaveRequest.update({
        where: { id, version: request.version },
        data: {
          status: target,
          decidedAt: now,
          chargedQuantity: duration.chargedDays,
          version: { increment: 1 },
        },
      });

      // Le grand livre est piloté par ce qu'il CONTIENT pour cette demande, et
      // non par l'état courant du type : un admin peut décocher « suivi de
      // solde » pendant qu'une demande attend, et la réservation déjà posée
      // doit être soldée quoi qu'il arrive (sinon les jours sont perdus à vie).
      // On libère d'abord tout le net réservé (jamais les cycles déjà libérés).
      const outstanding = await netByAccount(tx, id, 'RESERVATION', 'RESERVATION_RELEASE');
      let hadReservation = false;
      for (const [accountId, { net, effectiveDate }] of outstanding) {
        if (net < 0) {
          hadReservation = true;
          await postTransaction(tx, {
            accountId, requestId: id, type: 'RESERVATION_RELEASE',
            quantity: -net, effectiveDate, createdById: approver.id,
          });
        }
      }

      if (hadReservation || request.leaveType.requiresBalance) {
        // Puis on consomme la durée RECALCULÉE ci-dessus — pas la quantité
        // réservée à la soumission : fériés et rythme de travail ont pu changer
        // entre-temps, et chargedQuantity doit refléter le grand livre.
        // La libération est visible dans la même transaction, donc la
        // vérification porte bien sur le solde réellement disponible.
        const policy = request.policyId
          ? await tx.leavePolicy.findUnique({ where: { id: request.policyId } })
          : await getActivePolicy(request.leaveTypeId, tx, request.startDate);
        const consumptionParts: DebitPart[] = [];
        for (const [year, { quantity, firstDate }] of splitByYear(duration, (await organizationLeavePeriod(tx, request.organizationId)).config)) {
          const routed = await routeDebit(tx, {
            userId: request.userId,
            leaveTypeId: request.leaveTypeId,
            year,
            quantity,
          });
          for (const part of routed) {
            consumptionParts.push({
              account: part.account,
              quantity: part.quantity,
              effectiveDate: firstDate,
              closed: part.closed,
            });
          }
        }
        const openByAccount = new Map<string, { account: DebitPart['account']; quantity: number }>();
        for (const part of consumptionParts) {
          if (part.closed) continue;
          const entry = openByAccount.get(part.account.id) ?? { account: part.account, quantity: 0 };
          entry.quantity += part.quantity;
          openByAccount.set(part.account.id, entry);
        }
        for (const entry of openByAccount.values()) {
          const summary = await summarizeAccount(entry.account.id, tx);
          const accountYear = Number(entry.account.periodStart.slice(0, 4));
          const check = checkSufficiency(summary, entry.quantity, {
            balanceRequired: policy?.balanceRequired ?? true,
            allowNegative: policy?.allowNegative ?? false,
            negativeLimit: Number(policy?.negativeLimit ?? 0),
          });
          if (!check.ok) {
            throw new DomainError(
              'insufficient_balance',
              `Le solde ${accountYear} ne suffit plus : la demande coûte ${entry.quantity.toLocaleString('fr-FR')} jour(s) au calcul du jour et le solde projeté tomberait à ${check.projected.toLocaleString('fr-FR')}. Le calendrier ou le solde a changé depuis la soumission — demandez une modification.`,
              409,
            );
          }
        }
        for (const part of consumptionParts) {
          await postTransaction(tx, {
            accountId: part.account.id,
            requestId: id,
            type: 'CONSUMPTION',
            quantity: -part.quantity,
            effectiveDate: part.effectiveDate,
            createdById: approver.id,
          });
        }
      }

      await addEvent(tx, id, 'approved', approver.id, { comment: comment ?? null });
      await notify(
        {
          userId: request.userId,
          type: 'request_approved',
          title: 'Votre demande est pré-validée',
          body: `${request.leaveType.label} ${formatRangeFr(request.startDate, request.endDate)} — le planning Tempo est à jour. La décision définitive reste dans l’outil officiel RH.`,
          actionUrl: requestUrl(id),
          sourceKey: `approved:${id}:v${request.version}`,
        },
        tx,
      );
      await emailDecision({
        organizationId: request.organizationId,
        userId: request.userId,
        requestId: id,
        version: updated.version,
        sourceKey: `approved:${id}:v${request.version}`,
        eventType: 'request_approved',
      }, tx);
      await audit(
        {
          organizationId: request.organizationId,
          actorId: approver.id,
          action: 'leave_request.approve',
          subjectType: 'leave_request',
          subjectId: id,
          data: { adminOverride: isAdminOverride },
        },
        tx,
      );
      return updated;
    }

    // reject ou request_changes
    const transition = action === 'reject' ? 'reject' : 'request_changes';
    const target = nextStatus(request.status as LeaveRequestStatus, transition);
    await tx.approvalStep.update({
      where: { id: current.id },
      data: action === 'reject' ? decisionData : { ...decisionData, status: 'OBSOLETE' },
    });
    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: 'OBSOLETE' },
    });

    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, decidedAt: action === 'reject' ? now : null, version: { increment: 1 } },
    });

    await invalidateHandover(tx, request, updated, approver.id);

    // Libération du net encore réservé (idempotent, cycles multiples compris)
    await reverseOutstanding(tx, {
      requestId: id,
      debitType: 'RESERVATION',
      reversalType: 'RESERVATION_RELEASE',
      actorId: approver.id,
    });

    await addEvent(tx, id, action === 'reject' ? 'rejected' : 'changes_requested', approver.id, {
      comment: comment ?? null,
    });
    await notify(
      {
        userId: request.userId,
        type: action === 'reject' ? 'request_rejected' : 'changes_requested',
        title: action === 'reject' ? 'Votre demande n’a pas été pré-validée' : 'Des modifications sont demandées',
        body: comment?.trim() || undefined,
        actionUrl: requestUrl(id),
        sourceKey: `${action}:${id}:v${request.version}`,
      },
      tx,
    );
    await emailDecision({
      organizationId: request.organizationId,
      userId: request.userId,
      requestId: id,
      version: updated.version,
      sourceKey: `${action}:${id}:v${request.version}`,
      eventType: action === 'reject' ? 'request_rejected' : 'changes_requested',
    }, tx);
    await audit(
      {
        organizationId: request.organizationId,
        actorId: approver.id,
        action: `leave_request.${action}`,
        subjectType: 'leave_request',
        subjectId: id,
        data: { comment: comment ?? null, adminOverride: isAdminOverride },
      },
      tx,
    );
    return updated;
  });
}

// ── Annulation ──────────────────────────────────────────────────────────────

export async function cancelOwnRequest(user: User, id: string): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.edit.self'))) {
    throw forbidden('Vous ne pouvez pas annuler de demande.');
  }
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!request) throw notFound('Demande');
    if (request.userId !== user.id) throw forbidden();
    const target = nextStatus(request.status as LeaveRequestStatus, 'cancel');

    const wasPending = request.status === 'PENDING';
    const pendingSteps = wasPending
      ? await tx.approvalStep.findMany({ where: { leaveRequestId: id, status: 'PENDING' } })
      : [];

    await tx.approvalStep.updateMany({
      where: { leaveRequestId: id, status: 'PENDING' },
      data: { status: 'OBSOLETE' },
    });
    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, version: { increment: 1 } },
    });

    await invalidateHandover(tx, request, updated, user.id);

    // Libération du net encore réservé (idempotent)
    await reverseOutstanding(tx, {
      requestId: id,
      debitType: 'RESERVATION',
      reversalType: 'RESERVATION_RELEASE',
      actorId: user.id,
    });

    await addEvent(tx, id, 'cancelled', user.id);
    for (const step of pendingSteps) {
      await notify(
        {
          userId: step.approverUserId,
          type: 'request_cancelled',
          title: 'Demande annulée par le collaborateur',
          body: `La demande ${formatRangeFr(request.startDate, request.endDate)} a été retirée.`,
          actionUrl: `/validations`,
          sourceKey: `cancelled:${id}:step${step.id}`,
        },
        tx,
      );
    }
    await audit(
      {
        organizationId: request.organizationId,
        actorId: user.id,
        action: 'leave_request.cancel',
        subjectType: 'leave_request',
        subjectId: id,
      },
      tx,
    );
    return updated;
  });
}

export async function requestCancellation(user: User, id: string): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.edit.self'))) {
    throw forbidden("Vous ne pouvez pas demander l'annulation.");
  }
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
      include: { approvalSteps: true, leaveType: true },
    });
    if (!request) throw notFound('Demande');
    if (request.userId !== user.id) throw forbidden();
    const target = nextStatus(request.status as LeaveRequestStatus, 'request_cancellation');
    if (hasStarted(request.startDate, todayISO(user.timezone))) {
      throw conflict('leave_started', 'Cette absence a commencé : elle ne peut plus être annulée ni raccourcie. Pour la corriger, adressez-vous à votre responsable ou à l’administration.');
    }

    // Titulaire exempté de pré-validation (responsable ou mode confiance) :
    // l'annulation s'applique directement, sans approbateur. Un
    // administrateur seul, sans N+1, n'est donc jamais bloqué.
    const directReason = await currentDirectLeaveReason(tx, user);
    if (directReason) {
      const cancelled = nextStatus(target, 'approve_cancellation');
      await tx.approvalStep.updateMany({
        where: { leaveRequestId: id, status: 'PENDING' },
        data: { status: 'OBSOLETE' },
      });
      const updated = await tx.leaveRequest.update({
        where: { id, version: request.version },
        data: { status: cancelled, version: { increment: 1 } },
      });
      await invalidateHandover(tx, request, updated, user.id);
      // Restitution exacte, compte par compte, de ce qui a été débité.
      await reverseOutstanding(tx, { requestId: id, debitType: 'CONSUMPTION', reversalType: 'RESTITUTION', actorId: user.id, reason: 'Annulation directe, sans pré-validation' });
      await reverseOutstanding(tx, { requestId: id, debitType: 'RESERVATION', reversalType: 'RESERVATION_RELEASE', actorId: user.id });
      await addEvent(tx, id, 'cancelled', user.id, {
        direct: true,
        reason: directReason,
        comment: 'Annulation enregistrée directement, sans pré-validation.',
      });
      const informed = await informDirectLeaveChange(tx, {
        owner: user,
        request: { id, startDate: request.startDate, endDate: request.endDate, leaveTypeLabel: request.leaveType.label },
        kind: 'cancelled',
        sourceKey: `directcancel:${id}:v${updated.version}`,
      });
      await audit(
        {
          organizationId: request.organizationId,
          actorId: user.id,
          action: 'leave_request.cancel_direct',
          subjectType: 'leave_request',
          subjectId: id,
          data: { reason: directReason, informed: informed.userIds.length, administratorsInformed: informed.administratorsInformed },
        },
        tx,
      );
      return updated;
    }

    // L'approbateur de l'annulation : dernier approbateur réel encore actif,
    // sinon le manager, sinon un admin — avec délégation appliquée.
    const isUsableApprover = async (candidateId: string | null): Promise<string | null> => {
      if (!candidateId || candidateId === user.id) return null;
      const candidate = await tx.user.findFirst({
        where: { id: candidateId, organizationId: user.organizationId },
        select: { id: true, status: true },
      });
      return candidate?.status === 'ACTIVE' ? candidate.id : null;
    };
    const lastApprover = request.approvalSteps
      .filter((s) => s.status === 'APPROVED')
      .sort((a, b) => b.sequence - a.sequence)[0];
    let approverId = await isUsableApprover(lastApprover?.approverUserId ?? null);
    if (!approverId) approverId = await isUsableApprover(user.managerId);
    if (!approverId) {
      const admin = await tx.user.findFirst({
        where: {
          organizationId: user.organizationId,
          status: 'ACTIVE',
          id: { not: user.id },
          OR: [
            { isSuperAdmin: true },
            {
              roleAssignments: {
                some: {
                  role: {
                    organizationId: user.organizationId,
                    permissions: {
                      array_contains: permissionArrayContains('request.approve.any'),
                    },
                  },
                },
              },
            },
          ],
        },
        orderBy: { createdAt: 'asc' },
      });
      approverId = admin?.id ?? null;
    }
    if (!approverId) throw new DomainError('no_approver', 'Aucun approbateur disponible pour l’annulation.');
    // Délégation active de l'approbateur retenu (un niveau, jamais vers le demandeur)
    let delegatedFromUserId: string | null = null;
    const nowD = new Date();
    const delegation = await tx.delegation.findFirst({
      where: {
        active: true,
        delegatorId: approverId,
        delegator: { organizationId: user.organizationId },
        delegate: { organizationId: user.organizationId },
        startsAt: { lte: nowD },
        endsAt: { gte: nowD },
      },
    });
    if (delegation && delegation.delegateId !== user.id) {
      const delegate = await tx.user.findFirst({
        where: {
          id: delegation.delegateId,
          organizationId: user.organizationId,
        },
        select: { id: true, status: true },
      });
      if (delegate?.status === 'ACTIVE') {
        delegatedFromUserId = approverId;
        approverId = delegate.id;
      }
    }

    const newVersion = request.version + 1;
    const maxSeq = Math.max(0, ...request.approvalSteps.map((s) => s.sequence));
    await tx.approvalStep.create({
      data: {
        leaveRequestId: id,
        sequence: maxSeq + 1,
        approverUserId: approverId,
        delegatedFromUserId,
        requestVersion: newVersion,
      },
    });
    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, version: newVersion },
    });

    await addEvent(tx, id, 'cancellation_requested', user.id);
    await notify(
      {
        userId: approverId,
        type: 'cancellation_requested',
        title: 'Demande d’annulation à traiter',
        body: `${user.firstName} ${user.lastName} souhaite annuler son absence ${formatRangeFr(request.startDate, request.endDate)}.`,
        actionUrl: `/validations/${id}`,
        sourceKey: `cancellation:${id}:v${newVersion}`,
      },
      tx,
    );
    await audit(
      {
        organizationId: request.organizationId,
        actorId: user.id,
        action: 'leave_request.request_cancellation',
        subjectType: 'leave_request',
        subjectId: id,
      },
      tx,
    );
    return updated;
  });
}

export async function decideCancellation(
  approver: User,
  id: string,
  expectedVersion: number,
  approve: boolean,
  comment?: string | null,
): Promise<LeaveRequest> {
  if (!approve && !comment?.trim()) {
    throw new DomainError('comment_required', 'Expliquez pourquoi l’annulation est refusée.');
  }
  return withSerializable(async (tx) => {
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: approver.organizationId },
      include: { approvalSteps: { orderBy: { sequence: 'asc' } }, leaveType: true },
    });
    if (!request) throw notFound('Demande');
    if (request.status !== 'CANCELLATION_PENDING') {
      throw conflict('not_pending', 'Cette demande n’attend pas de décision d’annulation.');
    }
    if (request.version !== expectedVersion) {
      throw conflict('stale_version', 'La demande a changé — rechargez avant de décider.');
    }
    if (request.userId === approver.id) throw forbidden('Vous ne pouvez pas décider de votre propre annulation.');
    if (approve && hasStarted(request.startDate, todayISO(approver.timezone))) {
      throw conflict('leave_started', 'Cette absence a commencé : l’annulation ne peut plus être acceptée. Refusez-la en l’expliquant ; une correction éventuelle passe par l’administration.');
    }

    const step = request.approvalSteps.find(
      (s) => s.status === 'PENDING' && s.requestVersion === request.version,
    );
    if (!step) throw conflict('no_step', 'Aucune étape d’annulation en attente.');
    const assigned = step.approverUserId === approver.id;
    const canApproveTeam = await checkPermission(approver.id, 'request.approve.team');
    const canApproveAny = await checkPermission(approver.id, 'request.approve.any');
    if ((assigned && !canApproveTeam && !canApproveAny) || (!assigned && !canApproveAny)) {
      throw forbidden('Cette décision ne vous est pas assignée.');
    }

    const now = new Date();
    await tx.approvalStep.update({
      where: { id: step.id },
      data: {
        status: approve ? 'APPROVED' : 'REJECTED',
        comment: comment?.trim() || null,
        actedById: approver.id,
        actedAt: now,
      },
    });

    const target = nextStatus(
      request.status as LeaveRequestStatus,
      approve ? 'approve_cancellation' : 'reject_cancellation',
    );
    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, version: { increment: 1 } },
    });

    await invalidateHandover(tx, request, updated, approver.id);

    if (approve) {
      // Solder les DEUX couples, sans garde sur requiresBalance (le drapeau a
      // pu changer depuis la soumission) : reverseOutstanding ne poste rien
      // quand le net est nul, l'appel est donc sûr et rejouable.
      await reverseOutstanding(tx, {
        requestId: id,
        debitType: 'CONSUMPTION',
        reversalType: 'RESTITUTION',
        actorId: approver.id,
      });
      await reverseOutstanding(tx, {
        requestId: id,
        debitType: 'RESERVATION',
        reversalType: 'RESERVATION_RELEASE',
        actorId: approver.id,
      });
    }

    await addEvent(tx, id, approve ? 'cancellation_approved' : 'cancellation_rejected', approver.id, {
      comment: comment ?? null,
    });
    await notify(
      {
        userId: request.userId,
        type: approve ? 'cancellation_approved' : 'cancellation_rejected',
        title: approve ? 'Annulation acceptée' : 'Annulation refusée',
        body: approve
          ? `Votre absence ${formatRangeFr(request.startDate, request.endDate)} est annulée et votre solde restitué.`
          : comment?.trim() || undefined,
        actionUrl: requestUrl(id),
        sourceKey: `canceldecision:${id}:v${request.version}`,
      },
      tx,
    );
    await audit(
      {
        organizationId: request.organizationId,
        actorId: approver.id,
        action: approve ? 'leave_request.cancellation_approve' : 'leave_request.cancellation_reject',
        subjectType: 'leave_request',
        subjectId: id,
      },
      tx,
    );
    return updated;
  });
}

export async function reopenRequest(user: User, id: string): Promise<LeaveRequest> {
  if (!(await checkPermission(user.id, 'request.edit.self'))) {
    throw forbidden('Vous ne pouvez pas rouvrir de demande.');
  }
  return withSerializable(async (tx) => {
    await requirePersonalFeatureEnabled(tx, user.organizationId, user.id, 'leave_requests');
    const request = await tx.leaveRequest.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!request) throw notFound('Demande');
    if (request.userId !== user.id) throw forbidden();
    const target = nextStatus(request.status as LeaveRequestStatus, 'reopen');
    const updated = await tx.leaveRequest.update({
      where: { id, version: request.version },
      data: { status: target, version: { increment: 1 } },
    });
    await tx.leaveRequestEvent.create({ data: { requestId: id, type: 'reopened', actorId: user.id } });
    return updated;
  });
}

// ── Simulation (aperçu en direct du parcours de pose) ───────────────────────

export interface SimulationResult {
  duration: DurationResult;
  perYear: Array<{ year: number; quantity: number }>;
  balance: {
    available: number;
    reserved: number;
    projected: number;
    sufficient: boolean;
    message: string | null;
  } | null;
  coverage: CoverageResult;
  policyNotices: string[];
  /** Exempté (responsable) au-delà du seuil sans request.approve.any : le
   * congé ne part pas en direct, il suivra le circuit de validation. */
  extraApprovalCircuit: boolean;
}

export async function simulateRequest(
  user: User,
  input: Pick<RequestInput, 'leaveTypeId' | 'startDate' | 'endDate' | 'startPart' | 'endPart'>,
  excludeRequestId?: string,
): Promise<SimulationResult> {
  if (!(await checkPermission(user.id, 'request.create.self'))) {
    throw forbidden('Vous ne pouvez pas créer de demande.');
  }
  if (!(await getPersonalFeatureState(user.organizationId, user.id)).enabled.leave_requests) throw new DomainError('feature_disabled', 'La préparation de nouvelles demandes est désactivée pour votre périmètre.', 403);
  const permissions = await getFreshEffectivePermissions(user.id);
  return simulateForSubject(
    user,
    input,
    excludeRequestId,
    directLeaveReason(user.autoApprove, permissions),
    permissions?.has('request.approve.any') ?? false,
  );
}

type DebitProblem = { kind: 'frozen' | 'unfunded' | 'negative_limit' | 'insufficient'; year: number };

interface DebitPreview {
  available: number;
  reserved: number;
  projected: number;
  sufficient: boolean;
  problem: DebitProblem | null;
  /** Exercices clos dont le débit part sur le premier exercice ouvert (routeDebit). */
  routed: Array<{ from: number; to: number }>;
}

/** Refus de débit, rédigé pour soi ou, avec `subjectName`, pour autrui. */
function debitProblemMessage(problem: DebitProblem, subjectName?: string): string {
  if (!subjectName) {
    switch (problem.kind) {
      case 'frozen': return `Votre compte de solde ${problem.year} est gelé : aucun nouveau débit n’est possible.`;
      case 'unfunded': return unfundedExerciseMessage(problem.year);
      case 'negative_limit': return `Au-delà du découvert autorisé sur ${problem.year}.`;
      default: return `Solde insuffisant sur ${problem.year}.`;
    }
  }
  const of = ofPerson(subjectName);
  switch (problem.kind) {
    case 'frozen': return `Le compte de solde ${problem.year} ${of} est gelé : aucun nouveau débit n’est possible, ce congé ne peut pas être enregistré.`;
    case 'unfunded': return `Les droits ${problem.year} ${of} pour ce type ne sont pas encore attribués : l’enregistrement sera possible une fois ces droits crédités par l’administration des congés.`;
    case 'negative_limit': return `Ce congé dépasserait le découvert autorisé sur le solde ${problem.year} ${of}.`;
    default: return `Le solde ${problem.year} ${of} ne couvre pas ce congé.`;
  }
}

function closedExerciseNotice(route: { from: number; to: number }): string {
  return `L’exercice ${route.from} est clos : ce congé sera décompté sur l’exercice ${route.to}.`;
}

/**
 * Premier exercice ouvert à partir de `year`, comme routeDebit, en lecture
 * seule : aucun compte n'est créé par un aperçu.
 */
async function openExerciseFor(userId: string, organizationId: string, leaveTypeId: string, year: number, config: LeavePeriodConfig) {
  for (let candidate = year; candidate <= year + 5; candidate++) {
    const account = await db.leaveBalanceAccount.findUnique({
      where: { userId_leaveTypeId_periodStart: { userId, leaveTypeId, periodStart: periodBoundsForYear(candidate, config).periodStart } },
      select: { id: true, locked: true, frozen: true },
    });
    const run = await db.closeoutRun.findUnique({
      where: { organizationId_year: { organizationId, year: candidate } },
      select: { status: true },
    });
    if (!account?.locked && run?.status !== 'COMPLETED') return { year: candidate, account };
  }
  return { year, account: null };
}

async function previewDebit(
  user: Pick<User, 'id' | 'organizationId'>,
  leaveTypeId: string,
  perYear: Array<{ year: number; quantity: number }>,
  chargedDays: number,
  startDate: string,
  policy: LeavePolicy | null,
  period: Awaited<ReturnType<typeof organizationLeavePeriod>>,
): Promise<DebitPreview> {
  const requested = perYear.length > 0 ? perYear : [{ year: periodYearForDate(startDate, period.config), quantity: 0 }];
  const targets = new Map<number, { year: number; account: { id: string; frozen: boolean } | null; quantity: number }>();
  const routed: DebitPreview['routed'] = [];
  for (const { year, quantity } of requested) {
    const open = await openExerciseFor(user.id, user.organizationId, leaveTypeId, year, period.config);
    if (open.year !== year) routed.push({ from: year, to: open.year });
    const entry = targets.get(open.year) ?? { year: open.year, account: open.account, quantity: 0 };
    entry.quantity += quantity;
    targets.set(open.year, entry);
  }
  const currentYear = periodYearForDate(todayISO(period.timezone), period.config);
  let available = 0;
  let reserved = 0;
  let problem: DebitProblem | null = null;
  for (const target of targets.values()) {
    const summary = target.account
      ? await summarizeAccount(target.account.id)
      : { entitled: 0, adjusted: 0, reserved: 0, consumed: 0, expired: 0, carriedOut: 0, available: 0 };
    available += summary.available;
    reserved += summary.reserved;
    if (target.account?.frozen && target.quantity > 0) {
      problem ??= { kind: 'frozen', year: target.year };
      continue;
    }
    const check = checkSufficiency(summary, target.quantity, {
      balanceRequired: policy?.balanceRequired ?? true,
      allowNegative: policy?.allowNegative ?? false,
      negativeLimit: Number(policy?.negativeLimit ?? 0),
    });
    if (!check.ok) {
      problem ??= {
        kind: isUnfundedFutureExercise(summary, target.year, currentYear)
          ? 'unfunded'
          : check.code === 'negative_limit' ? 'negative_limit' : 'insufficient',
        year: target.year,
      };
    }
  }
  return { available, reserved, projected: available - chargedDays, sufficient: !problem, problem, routed };
}

/** Faits communs à l'aperçu du parcours « Poser » et à celui de la saisie pour autrui. */
async function simulateCore(
  user: Pick<User, 'id' | 'organizationId' | 'timezone'>,
  input: Pick<RequestInput, 'leaveTypeId' | 'startDate' | 'endDate' | 'startPart' | 'endPart'>,
  options: { excludeRequestId?: string; observed?: boolean } = {},
) {
  const leaveType = await db.leaveType.findFirst({
    where: {
      id: input.leaveTypeId,
      organizationId: user.organizationId,
      active: true,
    },
  });
  if (!leaveType) throw notFound('Type d’absence');
  // Indépendants : durée, politique et couverture se chargent en parallèle.
  const [durationResult, policy, coverage] = await Promise.all([
    computeFor(user.id, input).then(
      (d) => ({ ok: true as const, d }),
      (e) => ({ ok: false as const, e }),
    ),
    options.observed ? getActivePolicy(input.leaveTypeId, undefined, input.startDate) : requireApplicablePolicy(input.leaveTypeId, input.startDate),
    simulateForUser(user.id, input.startDate, input.endDate, options.excludeRequestId, undefined, input.startPart, input.endPart),
  ]);
  if (!durationResult.ok) {
    const e = durationResult.e;
    if (e instanceof DurationError) throw new DomainError(e.code, e.message, 400);
    throw e;
  }
  const duration = durationResult.d;
  const period = await organizationLeavePeriod(db, user.organizationId);
  const perYear = [...splitByYear(duration, period.config)].map(([year, { quantity }]) => ({ year, quantity }));
  const debit = leaveType.requiresBalance
    ? await previewDebit(user, leaveType.id, perYear, duration.chargedDays, input.startDate, policy, period)
    : null;
  const blockDays = !options.observed && (policy?.maximumConsecutiveDays || policy?.extraApprovalThresholdDays)
    ? await contiguousChargedDays(user.id, input.leaveTypeId, { id: options.excludeRequestId ?? '', ...input, chargedQuantity: duration.chargedDays })
    : duration.chargedDays;
  return { leaveType, duration, perYear, policy, coverage, debit, blockDays };
}

async function simulateForSubject(
  user: Pick<User, 'id' | 'organizationId' | 'timezone'>,
  input: Pick<RequestInput, 'leaveTypeId' | 'startDate' | 'endDate' | 'startPart' | 'endPart'>,
  excludeRequestId?: string,
  directReason: 'trust' | 'responsibility' | null = null,
  canApproveAny = false,
): Promise<SimulationResult> {
  const { duration, perYear, policy, coverage, debit, blockDays } = await simulateCore(user, input, { excludeRequestId });
  const policyNotices: string[] = [];
  let balance: SimulationResult['balance'] = null;
  if (debit) {
    balance = {
      available: debit.available,
      reserved: debit.reserved,
      projected: debit.projected,
      sufficient: debit.sufficient,
      message: debit.problem ? debitProblemMessage(debit.problem) : null,
    };
    policyNotices.push(...debit.routed.map(closedExerciseNotice));
  }

  if (policy && policy.minimumNoticeDays > 0) {
    const notice = diffDays(todayISO(user.timezone), input.startDate);
    if (notice < policy.minimumNoticeDays) {
      policyNotices.push(
        `Ce type demande ${policy.minimumNoticeDays} jours de prévenance — cette demande est tardive.`,
      );
    }
  }
  if (policy?.maximumConsecutiveDays && blockDays > Number(policy.maximumConsecutiveDays)) {
    policyNotices.push(
      blockDays > duration.chargedDays
        ? `Avec les absences accolées, le bloc atteint ${formatDaysFr(blockDays)} : au-delà du maximum de ${formatDaysFr(Number(policy.maximumConsecutiveDays))} consécutifs.`
        : `Durée au-delà du maximum de ${formatDaysFr(Number(policy.maximumConsecutiveDays))} consécutifs.`,
    );
  }
  let extraApprovalCircuit = false;
  if (policy?.extraApprovalThresholdDays && blockDays > Number(policy.extraApprovalThresholdDays)) {
    const threshold = formatDaysFr(Number(policy.extraApprovalThresholdDays));
    if (directReason === 'responsibility' && canApproveAny) {
      policyNotices.push(`Au-delà de ${threshold} consécutifs, cette politique prévoit une pré-validation supplémentaire : en tant que responsable, votre congé reste enregistré directement.`);
    } else if (directReason === 'trust') {
      policyNotices.push(`Au-delà de ${threshold} consécutifs, cette politique prévoit une pré-validation supplémentaire : votre compte bénéficie du mode confiance, votre congé reste enregistré directement.`);
    } else if (directReason) {
      extraApprovalCircuit = true;
      policyNotices.push(`Au-delà de ${threshold} consécutifs, cette politique prévoit une pré-validation supplémentaire : votre congé ne sera pas enregistré directement, il suivra le circuit de validation.`);
    } else {
      policyNotices.push('Une pré-validation supplémentaire sera nécessaire au-delà de ce seuil.');
    }
  }

  return { duration, perYear, balance, coverage, policyNotices, extraApprovalCircuit };
}
