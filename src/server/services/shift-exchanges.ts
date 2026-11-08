import { requireFeatureEnabled, getFeatureState, lockFeatureConfiguration } from './feature-configuration';
import { Prisma, type TeamShift, type ShiftSwapRequest } from '@/generated/prisma/client';
import { addDays, eachDay, todayISO } from '@/lib/dates';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { explainShiftReplacement, explainShiftSwap, nextShiftSwapStatus, summarizeShiftEquity,
  swapInvalidationReason, type SwapInvalidationReason, type ShiftSwapAction,
  type ExchangeMember, type ExchangeShift, type ShiftSwapStatus } from '@/server/domain/shift-exchanges';
import { belongsToPlanningTeam, parsePlannedBreaks, parseTeamPlanningSettings, validatePlanningRange } from '@/server/domain/team-planning';
import { equityWindowStart, normalizeShiftBurden, planningCapacityMinutes, validateEquityRange } from '@/server/domain/shift-equity';
import { workingTimeContextDays, type WorkingTimeSettings } from '@/server/domain/working-time';
import { listPlanningTeams, requirePlanningTeam, getTeamPlanningEquityContext } from './team-planning';
import { lockTeamOperations } from './team-operations-lock';
import { membershipOverlapsPeriodWhere, storageDateToCivil } from './team-scope';
import { withSerializable } from './transactions';
import { audit } from './audit';
import { notify } from './notify';
import { conflict, DomainError, forbidden, notFound } from './errors';

type Tx = Prisma.TransactionClient;
type ShiftRow = TeamShift & { draft: { status: string } };
const ACTIVE_SWAPS = ['PEER_PENDING', 'MANAGER_PENDING'] as const;
const NAME = { firstName: true, lastName: true, displayName: true } as const;
const nameOf = (user: { firstName: string; lastName: string; displayName: string | null }) => user.displayName ?? `${user.firstName} ${user.lastName}`;
const assertVersion = (version: number) => {
  if (!Number.isSafeInteger(version) || version < 1) throw new DomainError('invalid_version', 'Actualisez le planning avant de continuer.');
};
function toShift(shift: ShiftRow): ExchangeShift {
  if (!Array.isArray(shift.requiredSkillIds) || shift.requiredSkillIds.some((id) => typeof id !== 'string')) {
    throw new DomainError('invalid_shift_skills', 'Les compétences de ce créneau doivent être vérifiées par le responsable.');
  }
  return { ...shift, plannedBreaks: parsePlannedBreaks(shift.plannedBreaks), requiredSkillIds: shift.requiredSkillIds as string[], published: shift.draft.status === 'PUBLISHED' };
}
async function activeActor(tx: Tx, actor: SafeUser) {
  const user = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!user) throw forbidden('Ce compte ne peut plus intervenir sur le planning.');
}
async function lockTeam(tx: Tx, actor: SafeUser, teamId: string) {
  await lockTeamOperations(tx, actor.organizationId, teamId, []);
  const team = await tx.team.findFirst({ where: { id: teamId, organizationId: actor.organizationId, active: true }, select: { id: true } });
  if (!team) throw notFound('Équipe');
}
async function lockShifts(tx: Tx, actor: SafeUser, teamId: string, ids: string[], extraUsers: string[] = []) {
  const where = { id: { in: [...new Set(ids)] }, organizationId: actor.organizationId, teamId };
  const refs = await tx.teamShift.findMany({ where, select: { id: true, userId: true } });
  if (refs.length !== new Set(ids).size) throw notFound('Créneau');
  const users = [...new Set([...extraUsers, ...refs.map((shift) => shift.userId)])].sort();
  await lockTeamOperations(tx, actor.organizationId, teamId, users);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "TeamShift" WHERE "organizationId" = ${actor.organizationId} AND id IN (${Prisma.join([...new Set(ids)].sort())}) ORDER BY id FOR UPDATE`);
  return tx.teamShift.findMany({ where, include: { draft: { select: { status: true } } } });
}
async function settingsFor(tx: Tx, actor: SafeUser, shift: TeamShift) {
  const config = await tx.teamPlanningConfig.findFirst({ where: { organizationId: actor.organizationId, teamId: shift.teamId, effectiveFrom: { lte: shift.date } },
    orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], select: { settings: true } });
  if (!config) throw new DomainError('missing_planning_config', 'Configurez les règles de l’équipe pour cette date avant de modifier le planning.');
  return parseTeamPlanningSettings(config.settings);
}
/** `rules` : réglages appliqués aux services examinés. La fenêtre couvre leur
 * plus grand repère de jours d'affilée (relecture croisée du constat R2). */
async function contextFor(tx: Tx, actor: SafeUser, shifts: ShiftRow[], userIds: string[], rules: readonly WorkingTimeSettings[] = []) {
  const dates = shifts.map((shift) => shift.date).sort();
  const margin = workingTimeContextDays(rules);
  const start = addDays(dates[0], -margin);
  const end = addDays(dates.at(-1)!, margin);
  // Même densité que l'ancienne limite de 3 000 services pour 17 jours.
  const limit = Math.ceil((2 * margin + 1) * 3000 / 17);
  const [users, assignments] = await Promise.all([
    tx.user.findMany({ where: { id: { in: userIds }, organizationId: actor.organizationId }, select: {
      id: true, status: true, deletedAt: true, primaryTeamId: true,
      memberships: { where: { team: { organizationId: actor.organizationId }, ...membershipOverlapsPeriodWhere({ start, end }) }, select: { teamId: true, startDate: true, endDate: true } },
      workSchedule: { select: { days: { select: { weekday: true, working: true, morningWorking: true, afternoonWorking: true } } } },
      site: { select: { organizationId: true, holidayCalendar: { select: { organizationId: true, holidays: { where: { date: { gte: start, lte: end } }, select: { date: true } } } } } },
      skills: { where: { skill: { organizationId: actor.organizationId, active: true } }, select: { skillId: true, validity: true } },
      leaveRequests: { where: { organizationId: actor.organizationId, startDate: { lte: end }, endDate: { gte: start },
        status: { in: ['PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
      select: { startDate: true, endDate: true, startPart: true, endPart: true, status: true } },
    } }),
    tx.teamShift.findMany({ where: { organizationId: actor.organizationId, userId: { in: userIds }, active: true,
      draft: { status: 'PUBLISHED', organizationId: actor.organizationId }, date: { gte: start, lte: end } },
    include: { draft: { select: { status: true } } }, take: limit + 1 }),
  ]);
  if (users.length !== new Set(userIds).size) throw notFound('Personne');
  if (assignments.length > limit) throw new DomainError('planning_too_large', 'Réduisez la période de planning à examiner.');
  const members = new Map(users.map((user): [string, ExchangeMember] => [user.id, {
    id: user.id, active: user.status === 'ACTIVE' && user.deletedAt === null, primaryTeamId: user.primaryTeamId,
    memberships: user.memberships.map((membership) => ({ teamId: membership.teamId,
      // Constat G12 : bornes stockées à 00:00 UTC, lues comme dates civiles.
      startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate) })),
    schedule: user.workSchedule?.days, requests: user.leaveRequests, skillIds: user.skills.map((skill) => skill.skillId), skillValidity: Object.fromEntries(user.skills.map((skill) => [skill.skillId, skill.validity])),
    holidays: new Set(user.site?.organizationId === actor.organizationId && user.site.holidayCalendar?.organizationId === actor.organizationId
      ? user.site.holidayCalendar.holidays.map((holiday) => holiday.date) : []),
  }]));
  return { members, assignments: assignments.map(toShift) };
}
function mustBeEligible(eligible: boolean, issues: { message: string }[]) {
  if (!eligible) throw new DomainError('unavailable_replacement', issues[0]?.message ?? 'Cet échange n’est plus possible. Actualisez le planning.');
}
function coversShiftTeam(member: ExchangeMember, shift: TeamShift) {
  return eachDay(shift.date, shift.endDayOffset > 0 && shift.endMinute > 0 ? addDays(shift.date, shift.endDayOffset) : shift.date)
    .every((date) => belongsToPlanningTeam(member, shift.teamId, date));
}
async function record(tx: Tx, actor: SafeUser, action: string, subjectId: string, data: Prisma.InputJsonValue) {
  await audit({ organizationId: actor.organizationId, actorId: actor.id, action, subjectType: 'team_planning', subjectId, data }, tx);
}
async function inform(tx: Tx, actor: Pick<SafeUser, 'organizationId'>, users: string[], id: string, version: number, type: string, title: string, teamId: string) {
  for (const userId of new Set(users)) await notify({ organizationId: actor.organizationId, userId, type, title,
    actionUrl: `/planning-equipe/echanges?equipe=${encodeURIComponent(teamId)}`,
    sourceKey: `${type}:${id}:${version}:${userId}` }, tx);
}
function invalidationReason(swap: ShiftSwapRequest, offered: ShiftRow, requested: ShiftRow, now = new Date()) {
  return swapInvalidationReason(swap, { ...offered, published: offered.draft.status === 'PUBLISHED' },
    { ...requested, published: requested.draft.status === 'PUBLISHED' }, now);
}

/** Appeler sous le verrou d’équipe. Statut, audit et notifications font un seul commit. */
async function invalidateSwap(tx: Tx, swap: ShiftSwapRequest, reason: SwapInvalidationReason, now: Date, actorId: string | null = null) {
  const changed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, organizationId: swap.organizationId,
    version: swap.version, status: { in: [...ACTIVE_SWAPS] } },
    data: { status: 'STALE', version: { increment: 1 }, invalidationReason: reason, invalidatedAt: now } });
  if (!changed.count) return false;
  await audit({ organizationId: swap.organizationId, actorId, action: 'planning.swap_invalidated',
    subjectType: 'team_planning', subjectId: swap.id, data: { reason, version: swap.version + 1 } }, tx);
  await inform(tx, swap, [swap.requesterId, swap.recipientId], swap.id, swap.version + 1, 'planning_swap_invalidated',
    reason === 'STARTED' ? 'L’échange a expiré au début du premier service' : 'Le planning a changé : l’échange n’est plus valable', swap.teamId);
  return true;
}
async function invalidateRelated(tx: Tx, actor: SafeUser, shiftIds: string[], exceptId?: string) {
  const related = await tx.shiftSwapRequest.findMany({ where: { organizationId: actor.organizationId,
    ...(exceptId ? { id: { not: exceptId } } : {}), status: { in: [...ACTIVE_SWAPS] },
    OR: [{ offeredShiftId: { in: shiftIds } }, { requestedShiftId: { in: shiftIds } }] },
  });
  let changed = 0;
  for (const swap of related) if (await invalidateSwap(tx, swap, 'MODIFIED', new Date(), actor.id)) changed++;
  return changed;
}

export async function previewShiftReplacement(actor: SafeUser, shiftId: string, candidateId: string) {
  return db.$transaction(async (tx) => {
    await activeActor(tx, actor);
    const shift = await tx.teamShift.findFirst({ where: { id: shiftId, organizationId: actor.organizationId }, include: { draft: { select: { status: true } } } });
    if (!shift) throw notFound('Créneau');
    await requirePlanningTeam(actor, shift.teamId, 'manage', tx);
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_swaps', { teamId: shift.teamId });
    const rules = await settingsFor(tx, actor, shift);
    const context = await contextFor(tx, actor, [shift], [candidateId], [rules]);
    const result = explainShiftReplacement({ shift: toShift(shift), candidate: context.members.get(candidateId)!, assignments: context.assignments, rules, now: new Date() });
    return { ...result, shiftId, version: shift.version, candidateId };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function applyShiftReplacement(actor: SafeUser, input: { shiftId: string; candidateId: string; version: number; exceptionReason?: string }) {
  assertVersion(input.version);
  return withSerializable(async (tx) => {
    const ref = await tx.teamShift.findFirst({ where: { id: input.shiftId, organizationId: actor.organizationId }, select: { teamId: true } });
    if (!ref) throw notFound('Créneau');
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_swaps', { teamId: ref.teamId });
    await lockTeam(tx, actor, ref.teamId);
    const [shift] = await lockShifts(tx, actor, ref.teamId, [input.shiftId], [input.candidateId, actor.id]);
    await activeActor(tx, actor);
    await requirePlanningTeam(actor, ref.teamId, 'manage', tx);
    if (shift.version !== input.version) throw conflict('shift_changed', 'Le créneau a changé depuis la prévisualisation. Recommencez la simulation.');
    if (shift.userId === input.candidateId) throw new DomainError('same_replacement', 'Cette personne est déjà affectée à ce créneau.');
    // Constat G10 : même garde que la validation d'un échange.
    if ([shift.userId, input.candidateId].includes(actor.id)) throw forbidden('Un autre responsable doit remplacer un service dont vous êtes titulaire ou remplaçant.');
    const rules = await settingsFor(tx, actor, shift);
    const context = await contextFor(tx, actor, [shift], [input.candidateId], [rules]);
    const result = explainShiftReplacement({ shift: toShift(shift), candidate: context.members.get(input.candidateId)!, assignments: context.assignments, rules, now: new Date() });
    mustBeEligible(result.eligible, result.issues);
    const exception = replacementException(result.issues, input.exceptionReason);
    const updated = await tx.teamShift.updateMany({ where: { id: shift.id, organizationId: actor.organizationId, active: true, version: input.version, userId: shift.userId }, data: { userId: input.candidateId, version: { increment: 1 } } });
    if (updated.count !== 1) throw conflict('shift_changed', 'Le créneau a changé. Actualisez le planning.');
    const invalidated = await invalidateRelated(tx, actor, [shift.id]);
    await record(tx, actor, 'planning.replacement', shift.id, { fromUserId: shift.userId, toUserId: input.candidateId, version: input.version + 1, invalidatedSwaps: invalidated, ...exception });
    await inform(tx, actor, [shift.userId, input.candidateId], shift.id, input.version + 1, 'planning_replacement', 'Une affectation de planning a changé', shift.teamId);
    return { teamId: shift.teamId };
  });
}

export async function proposeShiftSwap(actor: SafeUser, input: { offeredShiftId: string; requestedShiftId: string; offeredVersion: number; requestedVersion: number; message?: string }) {
  assertVersion(input.offeredVersion); assertVersion(input.requestedVersion);
  if (input.offeredShiftId === input.requestedShiftId) throw new DomainError('same_shift', 'Choisissez deux créneaux distincts.');
  const message = input.message?.trim() || null;
  if (message && message.length > 500) throw new DomainError('message_too_long', 'Le message est limité à 500 caractères.');
  return withSerializable(async (tx) => {
    const ref = await tx.teamShift.findFirst({ where: { id: input.offeredShiftId, organizationId: actor.organizationId, userId: actor.id }, select: { teamId: true } });
    if (!ref) throw notFound('Créneau');
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_swaps', { teamId: ref.teamId });
    await lockTeam(tx, actor, ref.teamId);
    const rows = await lockShifts(tx, actor, ref.teamId, [input.offeredShiftId, input.requestedShiftId], [actor.id]);
    await activeActor(tx, actor);
    const offered = rows.find((shift) => shift.id === input.offeredShiftId)!;
    const requested = rows.find((shift) => shift.id === input.requestedShiftId)!;
    if (offered.version !== input.offeredVersion || requested.version !== input.requestedVersion) throw conflict('shift_changed', 'Un créneau a changé. Actualisez le planning.');
    if (offered.userId !== actor.id || requested.userId === actor.id) throw forbidden('Un échange doit être proposé sur votre créneau à un autre salarié.');
    const existing = await tx.shiftSwapRequest.findMany({ where: { organizationId: actor.organizationId, teamId: ref.teamId, status: { in: [...ACTIVE_SWAPS] },
      OR: [{ offeredShiftId: { in: rows.map((shift) => shift.id) } }, { requestedShiftId: { in: rows.map((shift) => shift.id) } }] },
      include: { offeredShift: { include: { draft: { select: { status: true } } } }, requestedShift: { include: { draft: { select: { status: true } } } } } });
    for (const swap of existing) {
      const reason = invalidationReason(swap, swap.offeredShift, swap.requestedShift);
      if (!reason) throw conflict('swap_exists', 'L’un de ces créneaux fait déjà l’objet d’un échange en attente.');
      await invalidateSwap(tx, swap, reason, new Date(), actor.id);
    }
    const rules = await settingsFor(tx, actor, offered);
    const requestedRules = await settingsFor(tx, actor, requested);
    const context = await contextFor(tx, actor, rows, [offered.userId, requested.userId], [rules, requestedRules]);
    if (!coversShiftTeam(context.members.get(offered.userId)!, offered) || !coversShiftTeam(context.members.get(requested.userId)!, requested)) {
      throw forbidden('Le rattachement à l’équipe ne couvre plus les créneaux proposés.');
    }
    const result = explainShiftSwap({ offered: toShift(offered), requested: toShift(requested), requester: context.members.get(offered.userId)!, recipient: context.members.get(requested.userId)!,
      assignments: context.assignments, rules, requestedRules, now: new Date() });
    mustBeEligible(result.eligible, [...result.requester.issues, ...result.recipient.issues]);
    const swap = await tx.shiftSwapRequest.create({ data: { organizationId: actor.organizationId, teamId: offered.teamId, requesterId: actor.id, recipientId: requested.userId,
      offeredShiftId: offered.id, requestedShiftId: requested.id, offeredShiftVersion: offered.version, requestedShiftVersion: requested.version, message } });
    await record(tx, actor, 'planning.swap_requested', swap.id, { offeredShiftId: offered.id, requestedShiftId: requested.id });
    await inform(tx, actor, [requested.userId], swap.id, 1, 'planning_swap_requested', 'Un échange de créneau vous est proposé', offered.teamId);
    return { teamId: offered.teamId, id: swap.id };
  });
}

export async function respondShiftSwap(actor: SafeUser, input: { id: string; version: number; action: ShiftSwapAction; exceptionReason?: string }) {
  assertVersion(input.version);
  const result = await withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    const ref = await tx.shiftSwapRequest.findFirst({ where: { id: input.id, organizationId: actor.organizationId }, select: { teamId: true } });
    if (!ref) throw notFound('Échange');
    await lockTeam(tx, actor, ref.teamId);
    const swap = await tx.shiftSwapRequest.findFirst({ where: { id: input.id, organizationId: actor.organizationId } });
    if (!swap) throw notFound('Échange');
    const rows = await lockShifts(tx, actor, swap.teamId, [swap.offeredShiftId, swap.requestedShiftId], [swap.requesterId, swap.recipientId, actor.id]);
    await activeActor(tx, actor);
    if (swap.version !== input.version) throw conflict('swap_changed', 'Cet échange a déjà changé. Actualisez la page.');
    const manager = input.action.startsWith('manager_');
    if (manager) {
      await requirePlanningTeam(actor, swap.teamId, 'manage', tx);
      if ([swap.requesterId, swap.recipientId].includes(actor.id)) throw forbidden('Un autre responsable doit valider un échange auquel vous participez.');
    } else if ((input.action === 'cancel' ? swap.requesterId : swap.recipientId) !== actor.id) throw forbidden();
    let status: ShiftSwapStatus;
    try { status = nextShiftSwapStatus(swap.status, input.action); } catch { throw conflict('swap_changed', 'Cette réponse n’est plus possible. Actualisez la page.'); }
    const offered = rows.find((shift) => shift.id === swap.offeredShiftId)!;
    const requested = rows.find((shift) => shift.id === swap.requestedShiftId)!;
    const invalid = invalidationReason(swap, offered, requested);
    if (invalid) {
      await invalidateSwap(tx, swap, invalid, new Date(), actor.id);
      return { teamId: swap.teamId, invalid };
    }
    let exception: ReturnType<typeof replacementException> = {};
    if (input.action === 'peer_accept' || input.action === 'manager_approve') {
      const rules = await settingsFor(tx, actor, offered);
      const requestedRules = await settingsFor(tx, actor, requested);
      const context = await contextFor(tx, actor, rows, [swap.requesterId, swap.recipientId], [rules, requestedRules]);
      const result = explainShiftSwap({ offered: toShift(offered), requested: toShift(requested), requester: context.members.get(swap.requesterId)!, recipient: context.members.get(swap.recipientId)!,
        assignments: context.assignments, rules, requestedRules, now: new Date() });
      mustBeEligible(result.eligible, [...result.requester.issues, ...result.recipient.issues]);
      if (input.action === 'manager_approve') exception = replacementException([...result.requester.issues, ...result.recipient.issues], input.exceptionReason);
    }
    if (status === 'APPROVED') {
      const expired = invalidationReason(swap, offered, requested);
      if (expired) {
        await invalidateSwap(tx, swap, expired, new Date(), actor.id);
        return { teamId: swap.teamId, invalid: expired };
      }
      for (const [shift, userId] of [[offered, swap.recipientId], [requested, swap.requesterId]] as const) {
        const updated = await tx.teamShift.updateMany({ where: { id: shift.id, organizationId: actor.organizationId, version: shift.version, active: true, userId: shift.userId, startsAt: { gt: new Date() } }, data: { userId, version: { increment: 1 } } });
        if (updated.count !== 1) throw conflict('shift_changed', 'Le planning a changé. Actualisez la page.');
      }
      await invalidateRelated(tx, actor, rows.map((shift) => shift.id), swap.id);
    }
    const updated = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, organizationId: actor.organizationId, version: input.version, status: swap.status },
      data: { status, version: { increment: 1 },
        ...(input.action.startsWith('peer_') ? { peerRespondedAt: new Date() } : {}),
        ...(manager ? { decidedAt: new Date(), decidedById: actor.id } : {}),
      } });
    if (updated.count !== 1) throw conflict('swap_changed', 'Cet échange a déjà changé. Actualisez la page.');
    await record(tx, actor, `planning.swap_${input.action}`, swap.id, { status, version: input.version + 1, ...exception });
    await inform(tx, actor, [swap.requesterId, swap.recipientId], swap.id, input.version + 1, `planning_swap_${status.toLowerCase()}`,
      status === 'APPROVED' ? 'L’échange est validé et le planning est mis à jour' : status === 'MANAGER_PENDING' ? 'Votre échange attend la validation du responsable' : 'Une réponse à votre échange a été enregistrée', swap.teamId);
    if (status === 'MANAGER_PENDING') {
      const team = await tx.team.findUniqueOrThrow({ where: { id: swap.teamId }, select: { managerId: true, ruleEditors: { where: { role: { in: ['OWNER', 'DEPUTY'] } }, select: { userId: true } } } });
      for (const userId of new Set([team.managerId, ...team.ruleEditors.map((editor) => editor.userId)].filter((id): id is string => !!id && ![swap.requesterId, swap.recipientId].includes(id)))) {
        const manager = await tx.user.findFirst({ where: { id: userId, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
        const permissions = manager ? await getFreshEffectivePermissions(userId) : null;
        if (permissions?.has('team.manage') || permissions?.has('coverage.rule.manage.assigned')) {
          await inform(tx, actor, [userId], swap.id, input.version + 1, 'planning_swap_manager', 'Un échange accepté par les salariés attend votre validation', swap.teamId);
        }
      }
    }
    return { teamId: swap.teamId };
  });
  // L’expiration doit être durable même si l’action demandée est refusée.
  if (result.invalid) throw conflict('shift_changed', result.invalid === 'STARTED'
    ? 'Cet échange a expiré : le premier service a commencé.'
    : 'Le planning a changé depuis la proposition. Un nouvel échange est nécessaire.');
  return { teamId: result.teamId };
}

export async function listShiftExchangeTeams(actor: SafeUser) {
  return listPlanningTeams(actor);
}

/** Balayage explicite par organisation, sans effet lors d’une simple lecture.
 * Le candidat SQL est relu sous les mêmes verrous qu’une réponse utilisateur. */
export async function expireShiftSwaps(organizationId: string, options: { now?: Date; limit?: number } = {}) {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 200;
  if (!Number.isFinite(now.getTime()) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Limites de balayage invalides.');
  const candidates = await db.$queryRaw<Array<{ id: string; teamId: string }>>(Prisma.sql`
    SELECT s.id, s."teamId" FROM "ShiftSwapRequest" s
    JOIN "TeamShift" o ON o.id = s."offeredShiftId"
    JOIN "TeamShift" r ON r.id = s."requestedShiftId"
    JOIN "TeamPlanningDraft" od ON od.id = o."draftId"
    JOIN "TeamPlanningDraft" rd ON rd.id = r."draftId"
    WHERE s."organizationId" = ${organizationId} AND s.status IN ('PEER_PENDING', 'MANAGER_PENDING')
      AND (o."startsAt" <= ${now} OR r."startsAt" <= ${now}
        OR NOT o.active OR NOT r.active OR od.status <> 'PUBLISHED' OR rd.status <> 'PUBLISHED'
        OR o.version <> s."offeredShiftVersion" OR r.version <> s."requestedShiftVersion"
        OR o."userId" <> s."requesterId" OR r."userId" <> s."recipientId"
        OR o."teamId" <> s."teamId" OR r."teamId" <> s."teamId"
        OR o."organizationId" <> s."organizationId" OR r."organizationId" <> s."organizationId")
    ORDER BY s."createdAt", s.id LIMIT ${limit}
  `);
  let invalidated = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      const changed = await withSerializable(async (tx) => {
        // Aucun contrôle « équipe active » ici : une offre d’une équipe retirée
        // doit encore pouvoir expirer. La frontière organisation reste requise.
        await lockTeamOperations(tx, organizationId, candidate.teamId, []);
        const swap = await tx.shiftSwapRequest.findFirst({ where: { id: candidate.id, organizationId,
          status: { in: [...ACTIVE_SWAPS] } }, include: {
          offeredShift: { include: { draft: { select: { status: true } } } },
          requestedShift: { include: { draft: { select: { status: true } } } },
        } });
        if (!swap) return false;
        const reason = invalidationReason(swap, swap.offeredShift, swap.requestedShift, now);
        return reason ? invalidateSwap(tx, swap, reason, now) : false;
      });
      if (changed) invalidated++;
    } catch { failed++; }
  }
  return { examined: candidates.length, invalidated, failed };
}

export async function getShiftExchangeDashboard(actor: SafeUser, input: { teamId: string; start: string; end: string }) {
  validatePlanningRange(input.start, input.end);
  return db.$transaction(async (tx) => {
    await activeActor(tx, actor);
    const { canManage } = await requirePlanningTeam(actor, input.teamId, 'view', tx);
    const features = await getFeatureState(actor.organizationId, { teamId: input.teamId }, tx);
    const [shifts, members, swaps] = await Promise.all([
      tx.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId: input.teamId, active: true, draft: { status: 'PUBLISHED', organizationId: actor.organizationId },
        date: { gte: input.start, lte: input.end }, startsAt: { gt: new Date() } }, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: 1001,
      include: { user: { select: NAME } } }),
      tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null,
        OR: [{ primaryTeamId: input.teamId }, { memberships: { some: { teamId: input.teamId, ...membershipOverlapsPeriodWhere({ start: input.start, end: addDays(input.end, 1) }) } } }] },
      select: { id: true, ...NAME }, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }], take: 501 }),
      tx.shiftSwapRequest.findMany({ where: { organizationId: actor.organizationId, teamId: input.teamId,
        AND: [
          ...(canManage ? [] : [{ OR: [{ requesterId: actor.id }, { recipientId: actor.id }] }]),
          { OR: [{ status: { in: [...ACTIVE_SWAPS] } }, { createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }] },
        ],
      }, include: { requester: { select: NAME }, recipient: { select: NAME }, offeredShift: { include: { draft: { select: { status: true } } } }, requestedShift: { include: { draft: { select: { status: true } } } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 501 }),
    ]);
    if (shifts.length > 1000 || members.length > 500 || swaps.length > 500) throw new DomainError('planning_too_large', 'Réduisez la période ou traitez les échanges en attente avant de continuer.');
    const displayShift = (shift: TeamShift) => ({ id: shift.id, version: shift.version, userId: shift.userId, date: shift.date,
      startMinute: shift.startMinute, endMinute: shift.endMinute, endDayOffset: shift.endDayOffset, slotCode: shift.slotCode, positionCode: shift.positionCode });
    const actorContext = !canManage && shifts.length ? await contextFor(tx, actor, shifts.map((shift) => ({ ...shift, draft: { status: 'PUBLISHED' } })), [actor.id]) : null;
    const visibleShifts = canManage ? shifts : shifts.filter((shift) => coversShiftTeam(actorContext!.members.get(actor.id)!, shift));
    return { canManage, canCreate: features.enabled.shift_swaps, shifts: visibleShifts.map((shift) => ({ ...displayShift(shift), userName: nameOf(shift.user) })),
      members: canManage ? members.map((member) => ({ id: member.id, name: nameOf(member) })) : [],
      swaps: swaps.map((swap) => ({ id: swap.id, version: swap.version, requesterId: swap.requesterId, recipientId: swap.recipientId,
        requesterName: nameOf(swap.requester), recipientName: nameOf(swap.recipient), message: swap.message,
        status: ACTIVE_SWAPS.includes(swap.status as typeof ACTIVE_SWAPS[number]) && invalidationReason(swap, swap.offeredShift, swap.requestedShift) ? 'STALE' as const : swap.status,
        invalidationReason: swap.invalidationReason ?? (ACTIVE_SWAPS.includes(swap.status as typeof ACTIVE_SWAPS[number]) ? invalidationReason(swap, swap.offeredShift, swap.requestedShift) : null),
        offered: displayShift(swap.offeredShift), requested: displayShift(swap.requestedShift) })),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function getShiftEquity(actor: SafeUser, input: { teamId: string; start: string; end: string }) {
  validateEquityRange(input.start, input.end);
  await requirePlanningTeam(actor, input.teamId, 'manage');
  await requireFeatureEnabled(db, actor.organizationId, 'shift_equity', { teamId: input.teamId });
  const [shifts, members] = await Promise.all([db.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId: input.teamId, active: true,
    draft: { status: 'PUBLISHED', organizationId: actor.organizationId }, date: { gte: input.start, lte: input.end } },
  include: { draft: { select: { status: true } }, user: { select: NAME } }, orderBy: { userId: 'asc' }, take: 5001 }),
  db.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null,
    OR: [{ primaryTeamId: input.teamId }, { memberships: { some: { teamId: input.teamId, ...membershipOverlapsPeriodWhere({ start: input.start, end: input.end }) } } }] },
  select: { id: true, ...NAME }, take: 501 })]);
  if (shifts.length > 5000 || members.length > 500) throw new DomainError('planning_too_large', 'Réduisez la période pour lire la répartition du planning.');
  const users = new Map([...members.map((member): [string, string] => [member.id, nameOf(member)]), ...shifts.map((shift): [string, string] => [shift.userId, nameOf(shift.user)])]);
  const context = await getTeamPlanningEquityContext(actor, input.teamId, input.start, input.end);
  // Constat G7 : même fenêtre pour la charge et la capacité ; absences confirmées exclues.
  const windows = new Map(context.members.map((member) => [member.id, equityWindowStart({ ...input, member, assignments: context.assignments, revisions: context.revisions })]));
  const startByUser = new Map([...windows].filter((entry): entry is [string, string] => entry[1] !== null));
  const requestsByUser = new Map(context.members.map((member) => [member.id, member.requests]));
  return summarizeShiftEquity({ assignments: shifts.map(toShift), userIds: [...users.keys()], start: input.start, end: input.end, startByUser, requestsByUser })
    .map((row) => { const member = context.members.find((item) => item.id === row.userId); const windowStart = windows.get(row.userId); const capacity = member && windowStart ? planningCapacityMinutes({ ...input, start: windowStart, member, assignments: context.assignments, revisions: context.revisions }) : null; return { ...row, ...normalizeShiftBurden(row, capacity), name: users.get(row.userId)! }; }).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}

export const defaultExchangePeriod = (actor: SafeUser) => ({ start: todayISO(actor.timezone), end: addDays(todayISO(actor.timezone), 27) });

function replacementException(issues: { code: string; message: string; level?: string }[], reason?: string): Prisma.InputJsonObject {
  const warnings = issues.filter((issue) => issue.level === 'warn');
  if (!warnings.length) return {};
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < 10 || text.length > 1000) throw new DomainError('exception_reason_required', 'Expliquez en 10 à 1 000 caractères pourquoi ces avertissements peuvent être acceptés.');
  return { acceptedWarnings: warnings, exceptionReason: text };
}

export async function suggestPublishedShiftReplacements(actor: SafeUser, shiftId: string) {
  return db.$transaction(async (tx) => {
    await activeActor(tx, actor);
    const shift = await tx.teamShift.findFirst({ where: { id: shiftId, organizationId: actor.organizationId, active: true, draft: { status: 'PUBLISHED' } }, include: { draft: { select: { status: true } } } });
    if (!shift) throw notFound('Créneau');
    await requirePlanningTeam(actor, shift.teamId, 'manage', tx);
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_swaps', { teamId: shift.teamId });
    const people = await tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, id: { not: shift.userId }, OR: [{ primaryTeamId: shift.teamId }, { memberships: { some: { teamId: shift.teamId, ...membershipOverlapsPeriodWhere({ start: shift.date, end: addDays(shift.date, 1) }) } } }] }, select: { id: true, ...NAME }, take: 301 });
    if (people.length > 300) throw new DomainError('too_many_candidates', 'Pour cette grande équipe, choisissez une personne puis prévisualisez son remplacement.');
    if (!people.length) return { shiftId, version: shift.version, historyStart: addDays(shift.date, -90), historyEnd: shift.date, candidates: [] };
    const rules = await settingsFor(tx, actor, shift);
    const context = await contextFor(tx, actor, [shift], people.map((person) => person.id), [rules]);
    const feature = await getFeatureState(actor.organizationId, { teamId: shift.teamId }, tx);
    const historyStart = addDays(shift.date, -90);
    const equity = feature.enabled.shift_equity ? await getShiftEquity(actor, { teamId: shift.teamId, start: historyStart, end: shift.date }) : [];
    const candidates = people.map((person) => {
      const explanation = explainShiftReplacement({ shift: toShift(shift), candidate: context.members.get(person.id)!, assignments: context.assignments, rules, now: new Date() });
      const history = equity.find((row) => row.userId === person.id);
      return { userId: person.id, name: nameOf(person), ...explanation, history: history ? { nights: history.nights, weekends: history.weekends, capacityMinutes: history.capacityMinutes, loadRatio: history.loadRatio, nightsPer100Hours: history.nightsPer100Hours, weekendsPer100Hours: history.weekendsPer100Hours } : null };
    }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.issues.length - b.issues.length || ((a.history?.nightsPer100Hours ?? Infinity) + (a.history?.weekendsPer100Hours ?? Infinity)) - ((b.history?.nightsPer100Hours ?? Infinity) + (b.history?.weekendsPer100Hours ?? Infinity)) || (a.history?.loadRatio ?? Infinity) - (b.history?.loadRatio ?? Infinity) || a.weekMinutesAfter - b.weekMinutesAfter || a.name.localeCompare(b.name, 'fr'));
    return { shiftId, version: shift.version, historyStart, historyEnd: shift.date, candidates };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20000 });
}
