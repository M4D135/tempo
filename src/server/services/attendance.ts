import { getFeatureState, getFeatureStates, lockFeatureConfiguration } from './feature-configuration';
import { attendanceCalculationPolicy } from '@/server/domain/attendance-policy-fingerprint';
import { attendanceKindsForFeatures, canRequestAttendanceCorrectionForFeatures, teamOffersWebClock } from '@/server/domain/attendance-features';
import { createHash } from 'node:crypto';
import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { addDays, isValidISODate, todayISO } from '@/lib/dates';
import { analyzeAttendance, assertAttendanceTransition, attendanceVariance, attendanceWorkDate, AttendanceError, validateAttendanceCorrection, type AttendanceKind, type AttendancePoint, type AttendanceState } from '@/server/domain/attendance';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';
import { publishedAttendanceServiceDate } from '@/server/domain/attendance-service-day';
import { ATTENDANCE_LONG_SESSION_MINUTES } from '@/server/domain/attendance-review-queue';
import { validateAttendancePolicy, type AttendancePolicyInput } from '@/server/domain/attendance-policy';
import { expectedAttendanceForDay } from './team-planning';
import { requireAttendanceManager, requireAttendanceMember, listAttendanceManagedTeams, archivedTeamForCorrection } from './attendance-access';
import { listActiveTeamIdsForUserPeriod, membershipOverlapsPeriodWhere, userBelongsToTeamWhere } from './team-scope';
import { lockTeamOperations } from './team-operations-lock';
import { loadAttendanceRequests, loadTeamAttendanceData, teamAttendanceDay } from './attendance-period';
import { withSerializable } from './transactions';
import { audit } from './audit';
import { notify } from './notify';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { permissionArrayContains } from '@/server/acl/json-filter';
import { conflict, DomainError, forbidden, notFound } from './errors';

type Tx = Prisma.TransactionClient;
export const attendanceHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function correctionPayload(value: Prisma.JsonValue): { points: AttendancePoint[]; sourcePunchIds: string[] } {
  // Les propositions de la version initiale (liste seule) restent lisibles.
  if (Array.isArray(value)) return { points: value as unknown as AttendancePoint[], sourcePunchIds: [] };
  const data = value as unknown as { points: AttendancePoint[]; sourcePunchIds: string[] };
  return { points: data.points, sourcePunchIds: data.sourcePunchIds };
}
const dayWhere = (organizationId: string, teamId: string, userId: string, workDate: string) => ({ organizationId, teamId, userId, workDate });
function validDate(date: string) { if (!isValidISODate(date)) throw new AttendanceError('invalid_date', 'Choisissez une date valide.'); }

export async function attendancePolicy(organizationId: string, teamId: string, workDate: string, tx: Tx = db) {
  validDate(workDate);
  return tx.teamAttendancePolicy.findFirst({ where: { organizationId, teamId, effectiveFrom: { lte: workDate } }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }] });
}

/** Lot 18 : la barre mobile propose la badgeuse quand au moins une équipe de
 * la personne à la date du jour (rattachement actif, même organisation) a le
 * pointage web selon sa règle datée et ses modules. Renvoie l'équipe à ouvrir :
 * l'équipe principale quand elle le propose (la badgeuse l'ouvre par défaut),
 * sinon la première autre qui le propose, que le lien doit alors désigner.
 * Visibilité seulement : la page et l'écriture gardent leurs propres contrôles. */
export async function personalWebClockTeam(actor: SafeUser, now = new Date()): Promise<{ teamId: string; primary: boolean } | null> {
  const today = todayISO(actor.timezone, now);
  // Équipe principale en tête de liste quand elle est active.
  const teamIds = await listActiveTeamIdsForUserPeriod({ organizationId: actor.organizationId, userId: actor.id, period: { start: today, end: today } });
  if (!teamIds.length) return null;
  const [states, policies] = await Promise.all([
    getFeatureStates(actor.organizationId, teamIds),
    Promise.all(teamIds.map((teamId) => attendancePolicy(actor.organizationId, teamId, today))),
  ]);
  const teamId = teamIds.find((id, index) => teamOffersWebClock({ features: states.teams[id]?.enabled, policy: policies[index] }));
  return teamId ? { teamId, primary: teamId === actor.primaryTeamId } : null;
}

async function policyForInstant(organizationId: string, teamId: string, occurredAt: Date, tx: Tx = db) {
  const candidates = await tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001 });
  if (candidates.length > 1000) throw new DomainError('policy_limit', 'Trop de révisions de pointage. Contactez un administrateur.');
  for (const policy of candidates) {
    const workDate = attendanceWorkDate(occurredAt.getTime(), policy.timeZone, policy.workDayStartMinutes);
    if (policy.effectiveFrom <= workDate) return { policy, workDate };
  }
  return null;
}

/** Le planning publié fournit le jour de début uniquement pour un service
 * unique en cours. Sinon, la frontière de journée configurée reste applicable. */
async function entryContextForInstant(organizationId: string, teamId: string, userId: string, occurredAt: Date, tx: Tx = db) {
  const shifts = await tx.teamShift.findMany({ where: { organizationId, teamId, userId, active: true,
    draft: { organizationId, teamId, status: 'PUBLISHED' }, startsAt: { lte: occurredAt }, endsAt: { gt: occurredAt } },
    select: { date: true, startsAt: true, endsAt: true }, take: 2 });
  const workDate = publishedAttendanceServiceDate(shifts.map((shift) => ({ ...shift, startsAt: shift.startsAt.getTime(), endsAt: shift.endsAt.getTime() })), occurredAt.getTime());
  if (workDate) return { workDate, publishedServiceDate: workDate, policy: await attendancePolicy(organizationId, teamId, workDate, tx) };
  const fallback = await policyForInstant(organizationId, teamId, occurredAt, tx);
  return fallback ? { ...fallback, publishedServiceDate: null } : null;
}

/** Une nuit en cours reste accessible le lendemain de la fin d’un rattachement.
 * Seules les propres affectations valides au jour de ce service sont proposées. */
async function currentPublishedMemberTeams(organizationId: string, userId: string, now: Date, tx: Tx = db) {
  const shifts = await tx.teamShift.findMany({ where: { organizationId, userId, active: true,
    draft: { organizationId, status: 'PUBLISHED' }, startsAt: { lte: now }, endsAt: { gt: now } },
    select: { teamId: true, date: true }, take: 101 });
  if (shifts.length > 100) throw new DomainError('attendance_limit', 'Trop de services simultanés. Votre responsable doit vérifier le planning.');
  if (!shifts.length) return [];
  return tx.team.findMany({ where: { organizationId, active: true, OR: shifts.map((shift) => ({ id: shift.teamId, OR: [
    { primaryMembers: { some: { id: userId, organizationId, status: 'ACTIVE', deletedAt: null } } },
    { memberships: { some: { userId, ...membershipOverlapsPeriodWhere({ start: shift.date, end: shift.date }) } } },
  ] })) }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
}

export async function saveAttendancePolicy(actor: SafeUser, teamId: string, expectedVersion: number, input: AttendancePolicyInput, now = new Date()) {
  const config = validateAttendancePolicy(input);
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    await requireAttendanceManager(actor, teamId, tx);
    const head = await tx.teamAttendancePolicy.findFirst({ where: { organizationId: actor.organizationId, teamId }, orderBy: { version: 'desc' } });
    if (config.effectiveFrom < todayISO(config.timeZone, now) && (await tx.attendancePunch.count({ where: { organizationId: actor.organizationId, teamId } }) || await tx.attendanceCorrection.count({ where: { organizationId: actor.organizationId, teamId } }))) throw new AttendanceError('past_policy', 'Une règle de pointage ne peut pas modifier les journées passées. Choisissez aujourd’hui ou une date future.');
    if ((head?.version ?? 0) !== expectedVersion) throw conflict('stale_policy', 'Les paramètres ont changé. Rechargez la page.');
    const policy = await tx.teamAttendancePolicy.create({ data: { ...config, deviceClockEnabled: false, organizationId: actor.organizationId, teamId, version: expectedVersion + 1, createdById: actor.id } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'attendance.policy.revised', subjectType: 'TeamAttendancePolicy', subjectId: policy.id, data: { teamId, version: policy.version, effectiveFrom: policy.effectiveFrom } }, tx);
    return policy;
  });
}

/** Lecture interne : l’appelant doit déjà avoir contrôlé propriétaire ou équipe. */
/** Écart d'une journée, partagé par le détail et la vue équipe du jour (constat P6). */
function dayVariance(points: readonly AttendancePoint[], analysis: ReturnType<typeof analyzeAttendance>, expected: { expectedMinutes: number | null; plannedStartAt?: Date },
  policy: { attendanceEnabled: boolean; attendanceToleranceMinutes: number } | null, now = new Date()) {
  return { ...attendanceVariance({ expectedMinutes: expected.expectedMinutes, workedMilliseconds: analysis.workedMilliseconds, toleranceMinutes: policy?.attendanceToleranceMinutes ?? 0, complete: analysis.complete, pointCount: points.length }),
    ...(!policy?.attendanceEnabled && !points.length ? { status: 'DISABLED' as const } : !points.length && expected.plannedStartAt && expected.plannedStartAt > now ? { status: 'NOT_STARTED' as const } : {}) };
}

async function daySnapshot(organizationId: string, teamId: string, userId: string, workDate: string, tx: Tx = db) {
  validDate(workDate);
  const where = dayWhere(organizationId, teamId, userId, workDate);
  const [raw, corrections, approval, applicablePolicy, expected] = await Promise.all([
    tx.attendancePunch.findMany({ where, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: 513 }),
    tx.attendanceCorrection.findMany({ where, orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: 101 }),
    tx.attendanceDayApproval.findUnique({ where: { organizationId_teamId_userId_workDate: where } }),
    attendancePolicy(organizationId, teamId, workDate, tx),
    expectedAttendanceForDay({ organizationId, teamId, userId, workDate }, tx),
  ]);
  if (raw.length > 512 || corrections.length > 100) throw new DomainError('attendance_limit', 'Cette journée dépasse la limite de consultation. Contactez un administrateur.');
  const approved = corrections.find((item) => item.status === 'APPROVED');
  const policy = raw[0] ? await tx.teamAttendancePolicy.findUnique({ where: { id: raw[0].policyId } }) : applicablePolicy;
  const points = resolveAttendancePoints(raw.map((point) => ({ id: point.id, kind: point.kind, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() })),
    approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt?.getTime() ?? null } : null);
  const analysis = analyzeAttendance(points, { closedDay: true });
  const fingerprint = attendanceHash({ raw: raw.map((p) => [p.id, p.kind, p.occurredAt.toISOString(), p.recordedAt.toISOString(), p.policyId]), approved: approved && [approved.id, approved.version, approved.proposedPunches], policy: attendanceCalculationPolicy(policy), expected });
  return {
    workDate, timeZone: raw[0]?.timeZone ?? approved?.timeZone ?? policy?.timeZone ?? 'Europe/Paris',
    points, raw: raw.map((p) => ({ id: p.id, kind: p.kind, at: p.occurredAt.getTime(), source: p.source })),
    analysis, expected, policy, fingerprint,
    variance: dayVariance(points, analysis, expected, policy),
    corrections: corrections.map((c) => ({ id: c.id, reason: c.reason, status: c.status, version: c.version, proposedPunches: correctionPayload(c.proposedPunches).points, reviewComment: c.reviewComment, sourceFingerprint: c.sourceFingerprint })),
    approval: approval ? { id: approval.id, version: approval.version, current: approval.sourceFingerprint === fingerprint, approvedAt: approval.approvedAt.toISOString() } : null,
  };
}

async function requireDayAccess(actor: SafeUser, teamId: string, userId: string, workDate: string, tx: Tx = db) {
  validDate(workDate);
  const active = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!active) throw forbidden();
  if (actor.id !== userId) await requireAttendanceManager(actor, teamId, tx, {
    archivedTeamCorrection: (await tx.attendanceCorrection.count({ where: { ...dayWhere(actor.organizationId, teamId, userId, workDate), status: 'PENDING' } })) > 0,
  });
  // Un ancien membre garde accès à ses propres traces ; aucun accès à autrui
  // n’est accordé par un identifiant de journée fourni par le navigateur.
  const traces = await tx.attendancePunch.count({ where: dayWhere(actor.organizationId, teamId, userId, workDate) });
  const corrected = await tx.attendanceCorrection.count({ where: dayWhere(actor.organizationId, teamId, userId, workDate) });
  if (!traces && !corrected) await requireAttendanceMember(actor.organizationId, teamId, userId, workDate, tx);
  else if (!await tx.user.findFirst({ where: { id: userId, organizationId: actor.organizationId }, select: { id: true } })) throw notFound('Personne');
}

async function attendanceFeatureActions(organizationId: string, teamId: string, userId: string, workDate: string, day: Awaited<ReturnType<typeof daySnapshot>>, tx: Tx, now = new Date()) {
  const features = await getFeatureState(organizationId, { teamId }, tx);
  let historicalPublishedService = false;
  const disabledSince = features.disabledSince.attendance;
  if (!features.enabled.attendance && !day.raw.length && !day.corrections.length && disabledSince) {
    const cutoff = new Date(disabledSince);
    historicalPublishedService = !!await tx.teamShift.findFirst({ where: {
      organizationId, teamId, userId, date: workDate, active: true,
      startsAt: { lt: cutoff }, endsAt: { lte: now },
      draft: { organizationId, teamId, status: 'PUBLISHED', publishedAt: { lte: cutoff } },
    }, select: { id: true } });
  }
  const historical = day.raw.length > 0 || day.corrections.length > 0 || historicalPublishedService;
  return {
    canRequestCorrection: canRequestAttendanceCorrectionForFeatures({ attendanceEnabled: features.enabled.attendance,
      correctionsEnabled: features.configuredEnabled.attendance_corrections, rawCount: day.raw.length,
      correctionCount: day.corrections.length, historicalPublishedService }),
    canApproveDay: features.configuredEnabled.attendance_review && (features.enabled.attendance || historical),
  };
}

export async function getAttendanceDay(actor: SafeUser, teamId: string, userId: string, workDate: string) {
  return withSerializable(async (tx) => {
    await requireDayAccess(actor, teamId, userId, workDate, tx);
    const day = await daySnapshot(actor.organizationId, teamId, userId, workDate, tx);
    return { ...day, featureActions: await attendanceFeatureActions(actor.organizationId, teamId, userId, workDate, day, tx) };
  });
}

async function latestAttendance(organizationId: string, userId: string, tx: Tx) {
  const latest = await tx.attendancePunch.findFirst({ where: { organizationId, userId }, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }] });
  if (!latest) return null;
  const snapshot = await daySnapshot(organizationId, latest.teamId, userId, latest.workDate, tx);
  return { latest, snapshot };
}

export interface CurrentAttendanceClock {
  teamId: string; teamName: string; workDate: string; timeZone: string; serverNow: string;
  state: AttendanceState; snapshotToken: string; allowedKinds: AttendanceKind[];
  lastPoint: { kind: AttendanceKind; at: string } | null;
  workedMilliseconds: number; breakMilliseconds: number;
  expected: { expectedMinutes: number | null; plannedStartAt: string | null; plannedEndAt: string | null };
  disabledReason: string | null;
  openInOtherTeam: { id: string; name: string; workDate: string } | null;
  /** Session ouverte ici sur une journée antérieure (sortie probablement oubliée). */
  staleSession: { workDate: string } | null;
}

/** État de la personne connectée, indépendant de toute date/personne consultée
 * dans l’historique. Le token exclut l’heure et les compteurs qui avancent seuls. */
async function currentAttendanceClock(actor: SafeUser, teamId: string, now: Date, tx: Tx) {
  const active = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!active) throw forbidden();
  const team = await tx.team.findFirst({ where: { id: teamId, organizationId: actor.organizationId }, select: { id: true, name: true, active: true } });
  if (!team) throw notFound('Équipe');
  const [previous, resolved, newestCorrection] = await Promise.all([
    latestAttendance(actor.organizationId, actor.id, tx),
    entryContextForInstant(actor.organizationId, teamId, actor.id, now, tx),
    tx.attendanceCorrection.findFirst({ where: { organizationId: actor.organizationId, userId: actor.id, status: 'APPROVED' },
      orderBy: [{ workDate: 'desc' }, { reviewedAt: 'desc' }, { id: 'desc' }], select: { id: true, version: true } }),
  ]);
  const open = previous && previous.snapshot.analysis.state !== 'OUTSIDE' ? previous : null;
  const openHere = open?.latest.teamId === teamId ? open : null;
  const workDate = openHere?.latest.workDate ?? resolved?.workDate ?? todayISO(actor.timezone, now);
  let membershipProblem: string | null = null;
  try { await requireAttendanceMember(actor.organizationId, teamId, actor.id, workDate, tx); }
  catch (error) {
    if (!(error instanceof DomainError) || (error.status !== 403 && !(error.status === 404 && !team.active))) throw error;
    // Historique personnel et administration restent consultables après la fin
    // d’une affectation, sans autoriser un pointage hors de cette affectation.
    const traces = await tx.attendancePunch.count({ where: { organizationId: actor.organizationId, teamId, userId: actor.id } });
    const corrections = traces ? 0 : await tx.attendanceCorrection.count({ where: { organizationId: actor.organizationId, teamId, userId: actor.id } });
    if (!traces && !corrections) {
      // Un membre qui commence aujourd’hui peut ouvrir sa propre badgeuse avant
      // la frontière horaire. Le DTO reste désactivé pour la journée précédente ;
      // l’écriture et l’accès à l’historique conservent leurs gardes par workDate.
      const civilDate = todayISO(resolved?.policy?.timeZone ?? actor.timezone, now);
      const currentMember = team.active && await tx.user.findFirst({ where: {
        id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null,
        ...userBelongsToTeamWhere(teamId, { start: civilDate, end: civilDate }),
      }, select: { id: true } });
      if (!currentMember) await requireAttendanceManager(actor, teamId, tx);
    }
    membershipProblem = !team.active ? 'Cette équipe est archivée. Vos pointages précédents restent consultables dans l’historique.' : error.message;
  }
  const day = openHere?.snapshot ?? await daySnapshot(actor.organizationId, teamId, actor.id, workDate, tx);
  const policy = openHere ? day.policy : resolved?.policy ?? null;
  const live = analyzeAttendance(day.points, { now: now.getTime() });
  const otherTeam = open && !openHere ? await tx.team.findFirst({ where: { id: open.latest.teamId, organizationId: actor.organizationId }, select: { id: true, name: true } }) : null;
  const openInOtherTeam = otherTeam && open ? { ...otherTeam, workDate: open.latest.workDate } : null;
  const features = await getFeatureState(actor.organizationId, { teamId }, tx);
  const newActionsEnabled = features.enabled.attendance && features.enabled.attendance_web;
  // Une session ouverte ici se termine toujours, même si l'équipe a été
  // archivée ou la personne a changé d'équipe entre-temps.
  const disabledReason = (openHere ? null : membershipProblem) ?? (openInOtherTeam ? 'Terminez le pointage déjà ouvert dans l’autre équipe.'
    : !openHere && !newActionsEnabled ? 'Les nouvelles entrées sont désactivées pour votre périmètre. Votre historique reste consultable.'
    : !openHere && (!policy?.attendanceEnabled || !policy.webClockEnabled) ? 'Le pointage web est désactivé pour cette équipe. Un responsable peut l’activer dans les paramètres.' : null);
  const lastPoint = live.points.at(-1);
  const snapshotToken = attendanceHash({ actorId: actor.id, organizationId: actor.organizationId, teamId, workDate,
    policyId: policy?.id ?? null, latest: previous ? [previous.latest.id, previous.latest.teamId, previous.snapshot.fingerprint] : null,
    correction: newestCorrection, day: day.fingerprint, membership: !membershipProblem, newActionsEnabled });
  const clock: CurrentAttendanceClock = {
    teamId, teamName: team.name, workDate, timeZone: openHere?.latest.timeZone ?? policy?.timeZone ?? day.timeZone,
    serverNow: now.toISOString(), state: live.state, snapshotToken,
    allowedKinds: disabledReason ? [] : attendanceKindsForFeatures(live.state, newActionsEnabled && !membershipProblem),
    lastPoint: lastPoint ? { kind: lastPoint.kind, at: new Date(lastPoint.at).toISOString() } : null,
    workedMilliseconds: live.workedMilliseconds, breakMilliseconds: live.breakMilliseconds,
    expected: { expectedMinutes: day.expected.expectedMinutes, plannedStartAt: day.expected.plannedStartAt?.toISOString() ?? null, plannedEndAt: day.expected.plannedEndAt?.toISOString() ?? null },
    disabledReason, openInOtherTeam,
    // Même règle que le suivi d'équipe : une journée antérieure, hors service publié encore en cours.
    staleSession: openHere && resolved?.workDate && openHere.latest.workDate < resolved.workDate
      && !(day.expected.plannedEndAt && day.expected.plannedEndAt.getTime() > now.getTime()) ? { workDate: openHere.latest.workDate } : null,
  };
  return { clock, previous };
}

export async function getCurrentAttendanceClock(actor: SafeUser, teamId: string, now = new Date()): Promise<CurrentAttendanceClock> {
  return db.$transaction(async (tx) => (await currentAttendanceClock(actor, teamId, now, tx)).clock, { isolationLevel: 'RepeatableRead' });
}

/** Projection d’accueil : une seule personne, aucune synthèse de ses collègues. */
export async function getPersonalAttendanceCurrent(actor: SafeUser, now = new Date()): Promise<CurrentAttendanceClock | null> {
  return db.$transaction(async (tx) => {
    const person = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { primaryTeamId: true } });
    if (!person) throw forbidden();
    const latest = await latestAttendance(actor.organizationId, actor.id, tx);
    if (latest && latest.snapshot.analysis.state !== 'OUTSIDE') return (await currentAttendanceClock(actor, latest.latest.teamId, now, tx)).clock;
    const date = todayISO(actor.timezone, now);
    const [memberTeams, publishedTeams] = await Promise.all([
      tx.team.findMany({ where: { organizationId: actor.organizationId, active: true,
        OR: [{ primaryMembers: { some: { id: actor.id } } }, { memberships: { some: { userId: actor.id, ...membershipOverlapsPeriodWhere({ start: date, end: date }) } } }] },
        select: { id: true }, orderBy: { name: 'asc' }, take: 101 }),
      currentPublishedMemberTeams(actor.organizationId, actor.id, now, tx),
    ]);
    const teams = [...new Map([...memberTeams, ...publishedTeams].map((team) => [team.id, team])).values()];
    const selected = teams.find((team) => team.id === person.primaryTeamId) ?? teams[0];
    return selected ? (await currentAttendanceClock(actor, selected.id, now, tx)).clock : null;
  }, { isolationLevel: 'RepeatableRead' });
}

/** Appelé uniquement sous verrou équipe + personne depuis recordWebAttendance,
 * qui vérifie le snapshot affiché. Les événements sont créés, jamais modifiés.
 * Les reprises utilisent un hash du payload canonique. */
export async function recordAttendancePunch(tx: Tx, input: {
  organizationId: string; teamId: string; userId: string; kind: AttendanceKind; occurredAt: Date;
  source: 'WEB'; sourceKey: string; payloadHash: string; actorId?: string;
}) {
  // Le connecteur externe est retiré. Refuser aussi les appels non typés,
  // avant toute lecture d’idempotence ou écriture, sans altérer les traces anciennes.
  if (input.source !== 'WEB') throw forbidden('Seul le pointage web peut enregistrer de nouveaux événements.');
  const existing = await tx.attendancePunch.findUnique({ where: { organizationId_sourceKey: { organizationId: input.organizationId, sourceKey: input.sourceKey } } });
  if (existing) {
    if (existing.payloadHash !== input.payloadHash || existing.userId !== input.userId || existing.teamId !== input.teamId || existing.kind !== input.kind || existing.source !== 'WEB') throw conflict('idempotency_conflict', 'Cet identifiant d’événement a déjà été utilisé avec un autre contenu.');
    return { id: existing.id, kind: existing.kind, timeZone: existing.timeZone, workDate: existing.workDate, occurredAt: existing.occurredAt.toISOString(), replayed: true };
  }
  const features = await getFeatureState(input.organizationId, { teamId: input.teamId }, tx);
  if ((!features.enabled.attendance || !features.enabled.attendance_web) && !['OUT', 'BREAK_END'].includes(input.kind)) {
    throw new DomainError('feature_disabled', 'Les nouvelles entrées et pauses sont désactivées. Vous pouvez terminer la session déjà ouverte.', 403);
  }
  const previous = await latestAttendance(input.organizationId, input.userId, tx);
  const newestCorrection = await tx.attendanceCorrection.findFirst({ where: { organizationId: input.organizationId, userId: input.userId, status: 'APPROVED' }, orderBy: [{ workDate: 'desc' }, { reviewedAt: 'desc' }] });
  const correctedLastAt = newestCorrection ? correctionPayload(newestCorrection.proposedPunches).points.at(-1)?.at ?? 0 : 0;
  if (input.occurredAt.getTime() <= correctedLastAt) throw conflict('event_order', 'Cet horaire est déjà couvert par une correction approuvée. Faites une nouvelle correction justifiée.');
  const open = previous && previous.snapshot.analysis.state !== 'OUTSIDE' ? previous : null;
  if (open && open.latest.teamId !== input.teamId) throw conflict('other_team_session', 'Terminez le pointage déjà ouvert dans l’autre équipe.');
  if (previous && input.occurredAt.getTime() <= Math.max(previous.latest.occurredAt.getTime(), previous.snapshot.analysis.lastAt ?? 0)) throw conflict('event_order', 'Cet horodatage précède un événement déjà enregistré. Faites une correction justifiée.');
  assertAttendanceTransition(open?.snapshot.analysis.state ?? 'OUTSIDE', input.kind);
  let policy = open ? await tx.teamAttendancePolicy.findUnique({ where: { id: open.latest.policyId } }) : null;
  let workDate = open?.latest.workDate;
  if (!open) {
    // On résout le fuseau à partir de la révision applicable à la date locale,
    // puis le jour de travail et sa révision ; une révision future ne s’applique pas tôt.
    const resolved = await entryContextForInstant(input.organizationId, input.teamId, input.userId, input.occurredAt, tx);
    policy = resolved?.policy ?? null; workDate = resolved?.workDate;
    if (!policy?.attendanceEnabled || !policy.webClockEnabled) throw forbidden('Le pointage par ce canal n’est pas activé pour cette équipe et cette journée.');
  }
  if (!policy || !workDate) throw forbidden('Le pointage n’est pas configuré pour cette journée.');
  // Fin de pause et sortie d'une session déjà ouverte ne dépendent pas du
  // rattachement ; une entrée ou une nouvelle pause, si.
  if (!open || !['OUT', 'BREAK_END'].includes(input.kind)) await requireAttendanceMember(input.organizationId, input.teamId, input.userId, workDate, tx);
  const row = await tx.attendancePunch.create({ data: { organizationId: input.organizationId, teamId: input.teamId, userId: input.userId, kind: input.kind, occurredAt: input.occurredAt, source: input.source, sourceKey: input.sourceKey, payloadHash: input.payloadHash, workDate, timeZone: open?.latest.timeZone ?? policy.timeZone, policyId: policy.id } });
  await audit({ organizationId: input.organizationId, actorId: input.actorId, action: 'attendance.punch.recorded', subjectType: 'AttendancePunch', subjectId: row.id, data: { teamId: input.teamId, source: input.source, kind: input.kind } }, tx);
  return { id: row.id, kind: row.kind, timeZone: row.timeZone, workDate, occurredAt: row.occurredAt.toISOString(), replayed: false };
}

export async function recordWebAttendance(actor: SafeUser, input: { teamId: string; kind: AttendanceKind; eventId: string; snapshotToken: string }, now = new Date()) {
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(input.eventId)) throw new AttendanceError('invalid_event_id', 'Rechargez la page pour pointer.');
  if (!/^[a-f0-9]{64}$/.test(input.snapshotToken ?? '')) throw conflict('stale_clock', 'Votre état de pointage doit être actualisé. Vérifiez-le avant de choisir une nouvelle action.');
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await lockTeamOperations(tx, actor.organizationId, input.teamId, [actor.id]);
    const active = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
    if (!active) throw forbidden();
    const sourceKey = `web:${actor.id}:${input.eventId}`;
    const existing = await tx.attendancePunch.findUnique({ where: { organizationId_sourceKey: { organizationId: actor.organizationId, sourceKey } }, select: { id: true } });
    // Une reprise d’un événement accepté rend sa confirmation originale, même
    // après d’autres pointages. Seules les nouvelles intentions vérifient l’état.
    if (!existing) {
      const current = (await currentAttendanceClock(actor, input.teamId, now, tx)).clock;
      if (input.snapshotToken !== current.snapshotToken) throw conflict('stale_clock', 'Votre pointage a changé depuis l’affichage de cette action. Vérifiez l’état actualisé avant de continuer.');
    }
    return recordAttendancePunch(tx, { ...input, organizationId: actor.organizationId, userId: actor.id, actorId: actor.id, source: 'WEB', sourceKey,
      payloadHash: attendanceHash([input.teamId, actor.id, input.kind, input.snapshotToken]), occurredAt: now });
  });
}

/** Une correction ne peut créer deux présences simultanées, même dans deux
 * équipes. La présence inclut les pauses : une pause ne libère pas un service. */
async function assertCorrectionNoOverlap(organizationId: string, teamId: string, userId: string, workDate: string, points: AttendancePoint[], tx: Tx) {
  if (!points.length) return;
  const sessions: Array<[number, number]> = [];
  let start: number | null = null;
  for (const point of points) { if (point.kind === 'IN') start = point.at; else if (point.kind === 'OUT' && start !== null) { sessions.push([start, point.at]); start = null; } }
  const range = { gte: addDays(workDate, -3), lte: addDays(workDate, 3) };
  const [rawDays, correctedDays] = await Promise.all([
    tx.attendancePunch.findMany({ where: { organizationId, userId, workDate: range }, distinct: ['teamId', 'workDate'], select: { teamId: true, workDate: true }, take: 101 }),
    tx.attendanceCorrection.findMany({ where: { organizationId, userId, workDate: range, status: 'APPROVED' }, distinct: ['teamId', 'workDate'], select: { teamId: true, workDate: true }, take: 101 }),
  ]);
  if (rawDays.length > 100 || correctedDays.length > 100) throw new AttendanceError('attendance_limit', 'Trop de journées voisines à vérifier. Contactez un administrateur.');
  const days = new Map([...rawDays, ...correctedDays].map((d) => [`${d.teamId}:${d.workDate}`, d]));
  // Une entrée ancienne encore ouverte doit également bloquer une correction,
  // même si elle se situe hors de la fenêtre de voisinage.
  const latest = await tx.attendancePunch.findFirst({ where: { organizationId, userId }, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], select: { teamId: true, workDate: true } });
  if (latest) days.set(`${latest.teamId}:${latest.workDate}`, latest);
  for (const other of days.values()) {
    if (other.teamId === teamId && other.workDate === workDate) continue;
    const day = await daySnapshot(organizationId, other.teamId, userId, other.workDate, tx);
    let begin: number | null = null;
    for (const point of day.analysis.points) {
      if (point.kind === 'IN') begin = point.at;
      else if (point.kind === 'OUT' && begin !== null) {
        if (sessions.some(([a, b]) => a < point.at && b > begin!)) throw conflict('attendance_overlap', 'La correction chevauche un autre service de cette personne. Corrigez d’abord les horaires concernés.');
        begin = null;
      }
    }
    if (begin !== null && sessions.some(([, b]) => b > begin!)) throw conflict('attendance_overlap', 'Un autre service est encore ouvert. Terminez-le ou corrigez-le avant cette proposition.');
  }
}

async function notifyCorrectionManagers(organizationId: string, teamId: string, userId: string, workDate: string, correctionId: string, tx: Tx) {
  const team = await tx.team.findFirst({ where: { id: teamId, organizationId }, select: { managerId: true, ruleEditors: { where: { role: { in: ['OWNER', 'DEPUTY'] } }, select: { userId: true } } } });
  if (!team) return;
  const send = async (recipient: { id: string }) => {
    await notify({ organizationId, userId: recipient.id, type: 'attendance_correction_requested', title: 'Une correction de pointage attend votre décision', actionUrl: `/pointage?teamId=${encodeURIComponent(teamId)}&date=${workDate}&userId=${encodeURIComponent(userId)}`, sourceKey: `attendance:correction:${correctionId}:requested:${recipient.id}` }, tx);
  };
  const ids = [...new Set([team.managerId, ...team.ruleEditors.map((editor) => editor.userId)].filter((id): id is string => !!id && id !== userId))];
  const recipients = await tx.user.findMany({ where: { id: { in: ids }, organizationId, status: 'ACTIVE', deletedAt: null, notifyApprovals: true }, select: { id: true } });
  let notified = 0;
  for (const recipient of recipients) {
    const permissions = await getFreshEffectivePermissions(recipient.id);
    if (!permissions?.has('team.manage') && !permissions?.has('coverage.rule.manage.assigned')) continue;
    await send(recipient);
    notified++;
  }
  if (notified) return;
  // Constat P5 : l'auteur est le seul valideur de son équipe. Les porteurs de
  // team.manage de l'organisation peuvent décider ; ils sont prévenus.
  const fallback = await tx.user.findMany({ where: { organizationId, status: 'ACTIVE', deletedAt: null, notifyApprovals: true, id: { not: userId },
    OR: [{ isSuperAdmin: true }, { roleAssignments: { some: { role: { organizationId, permissions: { array_contains: permissionArrayContains('team.manage') } } } } },
      { permissionOverrides: { some: { permission: 'team.manage', effect: 'ALLOW' } } }] },
  select: { id: true }, orderBy: { id: 'asc' }, take: 101 });
  for (const recipient of fallback.slice(0, 100)) {
    if ((await getFreshEffectivePermissions(recipient.id))?.has('team.manage')) await send(recipient);
  }
}
async function notifyAttendanceDecision(organizationId: string, userId: string, teamId: string, workDate: string, sourceKey: string, title: string, tx: Tx) {
  const recipient = await tx.user.findFirst({ where: { id: userId, organizationId, status: 'ACTIVE', deletedAt: null, notifyDecisions: true }, select: { id: true } });
  if (recipient) await notify({ organizationId, userId, type: 'attendance_decision', title, actionUrl: `/pointage?teamId=${encodeURIComponent(teamId)}&date=${workDate}`, sourceKey }, tx);
}

export async function requestAttendanceCorrection(actor: SafeUser, input: { teamId: string; workDate: string; fingerprint: string; points: AttendancePoint[]; reason: string }, now = new Date()) {
  const proposal = validateAttendanceCorrection(input);
  validDate(input.workDate);
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await lockTeamOperations(tx, actor.organizationId, input.teamId, [actor.id]);
    await requireDayAccess(actor, input.teamId, actor.id, input.workDate, tx);
    const day = await daySnapshot(actor.organizationId, input.teamId, actor.id, input.workDate, tx);
    const featureActions = await attendanceFeatureActions(actor.organizationId, input.teamId, actor.id, input.workDate, day, tx, now);
    if (!featureActions.canRequestCorrection) throw new DomainError('feature_disabled', 'Les nouvelles corrections sont désactivées, ou cette journée ne porte pas de source antérieure à l’arrêt du pointage. Les propositions déjà transmises restent traitables.', 403);
    if (!day.policy?.attendanceEnabled && !day.raw.length) throw forbidden('Le pointage n’était pas configuré pour cette journée.');
    if (input.workDate > todayISO(day.timeZone, now) || proposal.points.some((p) => p.at > now.getTime())) throw new AttendanceError('future_correction', 'Une correction ne peut pas porter sur des horaires futurs.');
    for (const point of proposal.points.filter((p) => p.kind === 'IN')) {
      // La règle enregistrée reste recevable pour les corrections historiques.
      // Les nouvelles entrées rattachées à une nuit publiée peuvent également
      // être corrigées dans leur journée de service, sans déplacer les bruts.
      if (attendanceWorkDate(point.at, day.timeZone, day.policy?.workDayStartMinutes ?? 0) === input.workDate) continue;
      const service = await entryContextForInstant(actor.organizationId, input.teamId, actor.id, new Date(point.at), tx);
      if (service?.publishedServiceDate !== input.workDate) throw new AttendanceError('wrong_work_day', 'Chaque entrée doit appartenir à la journée de travail choisie ou à son service publié.');
    }
    await assertCorrectionNoOverlap(actor.organizationId, input.teamId, actor.id, input.workDate, proposal.points, tx);
    if (day.fingerprint !== input.fingerprint) throw conflict('stale_attendance', 'La journée a changé. Rechargez-la avant de proposer une correction.');
    if (day.corrections.some((c) => c.status === 'PENDING')) throw conflict('pending_correction', 'Une correction attend déjà une validation pour cette journée.');
    const row = await tx.attendanceCorrection.create({ data: { organizationId: actor.organizationId, teamId: input.teamId, userId: actor.id, workDate: input.workDate, timeZone: day.timeZone, proposedPunches: { points: proposal.points, sourcePunchIds: day.raw.map((p) => p.id) } as unknown as Prisma.InputJsonValue, reason: proposal.reason, requestedById: actor.id, sourceFingerprint: day.fingerprint } });
    await notifyCorrectionManagers(actor.organizationId, input.teamId, actor.id, input.workDate, row.id, tx);
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'attendance.correction.requested', subjectType: 'AttendanceCorrection', subjectId: row.id, data: { teamId: input.teamId, workDate: input.workDate } }, tx);
    return { id: row.id };
  });
}

export async function reviewAttendanceCorrection(actor: SafeUser, input: { correctionId: string; expectedVersion: number; fingerprint: string; approve: boolean; comment?: string }) {
  if ((input.comment?.length ?? 0) > 2000) throw new AttendanceError('invalid_comment', 'Le commentaire est limité à 2 000 caractères.');
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    const row = await tx.attendanceCorrection.findFirst({ where: { id: input.correctionId, organizationId: actor.organizationId } });
    if (!row) throw notFound('Correction');
    await lockTeamOperations(tx, actor.organizationId, row.teamId, [actor.id, row.userId]);
    await requireAttendanceManager(actor, row.teamId, tx, { archivedTeamCorrection: row.status === 'PENDING' });
    if (row.userId === actor.id) throw forbidden('Une autre personne habilitée doit valider votre correction.');
    if (row.version !== input.expectedVersion || row.status !== 'PENDING') throw conflict('stale_correction', 'Cette correction a déjà été traitée. Rechargez la page.');
    const day = await daySnapshot(actor.organizationId, row.teamId, row.userId, row.workDate, tx);
    if (input.fingerprint !== day.fingerprint || (input.approve && row.sourceFingerprint !== day.fingerprint)) throw conflict('stale_attendance', 'Les sources ont changé. Refusez la proposition dépassée après relecture, puis demandez une nouvelle correction.');
    if (input.approve) await assertCorrectionNoOverlap(actor.organizationId, row.teamId, row.userId, row.workDate, correctionPayload(row.proposedPunches).points, tx);
    await tx.attendanceCorrection.update({ where: { id: row.id }, data: { status: input.approve ? 'APPROVED' : 'REJECTED', version: { increment: 1 }, reviewedById: actor.id, reviewedAt: new Date(), reviewComment: input.comment?.trim() || null } });
    await notifyAttendanceDecision(actor.organizationId, row.userId, row.teamId, row.workDate, `attendance:correction:${row.id}:reviewed`, input.approve ? 'Votre correction de pointage est approuvée' : 'Votre correction de pointage est refusée', tx);
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: input.approve ? 'attendance.correction.approved' : 'attendance.correction.rejected', subjectType: 'AttendanceCorrection', subjectId: row.id }, tx);
    return { id: row.id };
  });
}

/** Constat P5 : l'auteur retire sa proposition en attente, erronée ou périmée. */
export async function withdrawAttendanceCorrection(actor: SafeUser, input: { correctionId: string; expectedVersion: number }) {
  return withSerializable(async (tx) => {
    const row = await tx.attendanceCorrection.findFirst({ where: { id: input.correctionId, organizationId: actor.organizationId } });
    if (!row || row.requestedById !== actor.id) throw notFound('Correction');
    await lockTeamOperations(tx, actor.organizationId, row.teamId, [actor.id]);
    if (row.version !== input.expectedVersion || row.status !== 'PENDING') throw conflict('stale_correction', 'Cette correction a déjà été traitée ou retirée. Rechargez la page.');
    await tx.attendanceCorrection.update({ where: { id: row.id }, data: { status: 'WITHDRAWN', version: { increment: 1 } } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'attendance.correction.withdrawn', subjectType: 'AttendanceCorrection', subjectId: row.id, data: { teamId: row.teamId, workDate: row.workDate } }, tx);
    return { id: row.id };
  });
}

export async function approveAttendanceDay(actor: SafeUser, input: { teamId: string; userId: string; workDate: string; fingerprint: string; expectedVersion: number; confirmLongSession?: boolean }) {
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await lockTeamOperations(tx, actor.organizationId, input.teamId, [actor.id, input.userId]);
    await requireAttendanceManager(actor, input.teamId, tx);
    if (actor.id === input.userId) throw forbidden('Une autre personne habilitée doit valider votre journée.');
    await requireDayAccess(actor, input.teamId, input.userId, input.workDate, tx);
    const day = await daySnapshot(actor.organizationId, input.teamId, input.userId, input.workDate, tx);
    if (!(await attendanceFeatureActions(actor.organizationId, input.teamId, input.userId, input.workDate, day, tx)).canApproveDay) throw new DomainError('feature_disabled', 'Les nouvelles validations de journée sont désactivées pour cette équipe. Les corrections déjà demandées restent traitables.', 403);
    if (day.fingerprint !== input.fingerprint || (day.approval?.version ?? 0) !== input.expectedVersion) throw conflict('stale_attendance', 'La journée a changé. Rechargez-la avant validation.');
    if (day.variance.status === 'DISABLED') throw forbidden('Le pointage n’est pas activé pour cette journée.');
    if (!day.analysis.complete || day.corrections.some((c) => c.status === 'PENDING')) throw conflict('incomplete_attendance', 'Terminez les pointages et traitez la correction en attente avant de valider.');
    if (input.workDate > todayISO(day.timeZone)) throw forbidden('Une journée future ne peut pas être validée.');
    if (day.analysis.workedMilliseconds > ATTENDANCE_LONG_SESSION_MINUTES * 60_000 && !input.confirmLongSession) {
      throw conflict('long_session_confirmation', `Cette journée compte plus de ${ATTENDANCE_LONG_SESSION_MINUTES / 60} heures de travail : vérifiez une sortie oubliée. Pour la valider telle quelle, confirmez explicitement.`);
    }
    const where = dayWhere(actor.organizationId, input.teamId, input.userId, input.workDate);
    const data = { sourceFingerprint: day.fingerprint, approvedMilliseconds: BigInt(day.analysis.workedMilliseconds), approvedById: actor.id, approvedAt: new Date(), version: input.expectedVersion + 1 };
    const previous = await tx.attendanceDayApproval.findUnique({ where: { organizationId_teamId_userId_workDate: where }, select: { approvedMilliseconds: true, sourceFingerprint: true, version: true } });
    const row = await tx.attendanceDayApproval.upsert({ where: { organizationId_teamId_userId_workDate: where }, create: { ...where, ...data }, update: data });
    await notifyAttendanceDecision(actor.organizationId, input.userId, input.teamId, input.workDate, `attendance:day:${row.id}:approved:${row.version}`, 'Votre journée de pointage est validée', tx);
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'attendance.day.approved', subjectType: 'AttendanceDayApproval', subjectId: row.id, data: { teamId: input.teamId, workDate: input.workDate,
      // Constat P5 : une revalidation garde la trace des valeurs remplacées.
      approvedMilliseconds: day.analysis.workedMilliseconds, sourceFingerprint: day.fingerprint, version: row.version,
      previous: previous ? { approvedMilliseconds: Number(previous.approvedMilliseconds), sourceFingerprint: previous.sourceFingerprint, version: previous.version } : null } }, tx);
    return { id: row.id };
  });
}

export async function attendanceWorkspace(actor: SafeUser, requestedTeamId?: string, requestedDate?: string, requestedUserId?: string, options: { includeOverview?: boolean } = {}) {
  const today = todayISO(actor.timezone);
  const explicitDate = !!requestedDate && isValidISODate(requestedDate);
  let date = explicitDate ? requestedDate! : today;
  const active = await db.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true, primaryTeamId: true } });
  if (!active) throw forbidden();
  const [managed, memberTeams, historicTeams, correctedTeams, latest, publishedTeams] = await Promise.all([
    listAttendanceManagedTeams(actor),
    db.team.findMany({ where: { organizationId: actor.organizationId, active: true, OR: [{ primaryMembers: { some: { id: actor.id } } }, { memberships: { some: { userId: actor.id, ...membershipOverlapsPeriodWhere({ start: date, end: date }) } } }] }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    // Constat P6 : regroupement par PostgreSQL, sans charger chaque pointage.
    db.attendancePunch.groupBy({ by: ['teamId'], where: { organizationId: actor.organizationId, userId: actor.id }, orderBy: { teamId: 'asc' }, take: 100 }),
    db.attendanceCorrection.groupBy({ by: ['teamId'], where: { organizationId: actor.organizationId, userId: actor.id }, orderBy: { teamId: 'asc' }, take: 100 }),
    latestAttendance(actor.organizationId, actor.id, db),
    currentPublishedMemberTeams(actor.organizationId, actor.id, new Date()),
  ]);
  // Lien de la notification de correction : une équipe archivée qui porte une
  // correction en attente reste ouverte au porteur de team.manage pour la décider.
  const archivedReview = requestedTeamId && !managed.some((t) => t.id === requestedTeamId) ? await archivedTeamForCorrection(actor, requestedTeamId) : null;
  const tracedIds = [...new Set([...historicTeams, ...correctedTeams].map((row) => row.teamId))];
  const tracedTeams = tracedIds.length ? await db.team.findMany({ where: { organizationId: actor.organizationId, id: { in: tracedIds } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }) : [];
  const teams = [...new Map([...memberTeams, ...publishedTeams, ...tracedTeams, ...managed, ...(archivedReview ? [archivedReview] : [])].map((t) => [t.id, t])).values()];
  const explicitTeam = requestedTeamId && teams.some((t) => t.id === requestedTeamId) ? requestedTeamId : null;
  const openTeam = latest && latest.snapshot.analysis.state !== 'OUTSIDE' ? latest.latest.teamId : null;
  const primaryTeam = memberTeams.find((t) => t.id === active.primaryTeamId)?.id;
  const teamId = explicitTeam ?? openTeam ?? primaryTeam ?? teams[0]?.id;
  if (!teamId) return { teams, managed, teamId: null, date, people: [], overview: [], userId: actor.id, day: null, open: null, currentPolicy: null };
  const currentContext = await entryContextForInstant(actor.organizationId, teamId, actor.id, new Date());
  const currentPolicy = currentContext?.policy ?? null;
  if (!explicitDate) date = latest && latest.latest.teamId === teamId && latest.snapshot.analysis.state !== 'OUTSIDE'
    ? latest.latest.workDate : currentContext?.workDate ?? today;
  const canManage = managed.some((t) => t.id === teamId) || archivedReview?.id === teamId;
  // Les comptes archivés restent consultables par le responsable uniquement
  // pour les journées qui portent déjà une trace dans cette équipe.
  const people = canManage ? await db.user.findMany({ where: { organizationId: actor.organizationId, OR: [
    { status: 'ACTIVE', deletedAt: null, ...userBelongsToTeamWhere(teamId, { start: date, end: date }) },
    { attendancePunches: { some: { teamId, organizationId: actor.organizationId, workDate: date } } },
    { attendanceCorrections: { some: { teamId, organizationId: actor.organizationId, workDate: date } } },
  ] }, select: { id: true, firstName: true, lastName: true }, orderBy: [{ lastName: 'asc' }, { id: 'asc' }], take: 501 }) : [];
  if (people.length > 500) throw new DomainError('attendance_limit', 'L’équipe dépasse 500 personnes. Consultez une équipe plus petite.');
  const overview: Array<{ userId: string; name: string; status: string; expectedMinutes: number | null; actualMinutes: number; pendingCorrections: number; approved: boolean }> = [];
  if (canManage && options.includeOverview && people.length) {
    // Constat P6 : lectures par lots, nombre de requêtes constant quel que soit
    // l'effectif ; même calcul que le détail d'une journée.
    const [data, requestMap] = await Promise.all([
      loadTeamAttendanceData(db, { organizationId: actor.organizationId, teamId, from: date, to: date }),
      loadAttendanceRequests(db, actor.organizationId, people.map((person) => person.id), date, date),
    ]);
    for (const person of people) {
      const day = teamAttendanceDay(data, requestMap, { organizationId: actor.organizationId, teamId, userId: person.id, date });
      const variance = dayVariance(day.points, analyzeAttendance(day.points, { closedDay: true }), day.expected, day.policy);
      overview.push({ userId: person.id, name: `${person.firstName} ${person.lastName}`, status: variance.status, expectedMinutes: day.expected.expectedMinutes, actualMinutes: variance.actualMinutes, pendingCorrections: day.pendingCorrections, approved: day.approvalCurrent });
    }
  }
  const userId = canManage && requestedUserId && people.some((p) => p.id === requestedUserId) ? requestedUserId : actor.id;
  const day = await getAttendanceDay(actor, teamId, userId, date).catch((error) => { if (error instanceof DomainError && [403, 404].includes(error.status) && userId === actor.id) return null; throw error; });
  return { teams, managed, teamId, date, people, overview, userId, day, open: latest && latest.snapshot.analysis.state !== 'OUTSIDE' ? { teamId: latest.latest.teamId, workDate: latest.latest.workDate, state: latest.snapshot.analysis.state } : null, currentPolicy };
}
