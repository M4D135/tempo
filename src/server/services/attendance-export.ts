import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { eachDay, todayISO } from '@/lib/dates';
import { ShiftTimeError } from '@/lib/shift-time';
import { analyzeAttendance, AttendanceError } from '@/server/domain/attendance';
import { validateAttendanceReviewFilters } from '@/server/domain/attendance-review-queue';
import { attendanceGuideContext, type AttendanceMarker } from '@/server/domain/attendance-working-time';
import { teamNowPolicyAt } from '@/server/domain/team-attendance-now';
import { TeamPlanningError } from '@/server/domain/team-planning';
import { listAttendanceManagedTeams } from './attendance-access';
import { loadAttendanceRequests, loadTeamAttendanceData, teamAttendanceDay } from './attendance-period';
import { workingTimeDayKey, workingTimeMarkers } from './attendance-working-time';
import { getFeatureState } from './feature-configuration';
import { DomainError, forbidden } from './errors';

export type AttendanceStatementState = 'COMPLETE' | 'OPEN' | 'INCOHERENT' | 'NO_PUNCH' | 'CORRECTED_EMPTY' | 'SOURCE_ERROR';
export type AttendanceStatementValidation = 'APPROVED' | 'PENDING_CORRECTION' | 'NOT_APPROVED';
export interface AttendanceStatementRow {
  userId: string; email: string; name: string; workDate: string;
  workedMilliseconds: number | null; breakMilliseconds: number | null; expectedMinutes: number | null;
  state: AttendanceStatementState; corrected: boolean; validation: AttendanceStatementValidation; markers: AttendanceMarker[];
}
export interface OwnAttendanceStatementRow extends AttendanceStatementRow { team: string }

const MAX_PEOPLE = 500;
const MAX_OWN_TEAMS = 50;
const EXPORTS_DISABLED = 'Les exports sont désactivés pour votre organisation. Un administrateur peut les réactiver dans la configuration des fonctionnalités.';
type Tx = Prisma.TransactionClient;

/**
 * Décompte d'une équipe par personne et par journée (constat R2, rapport H §8) :
 * mêmes droits et mêmes interrupteurs que la file d'examen, lecture bornée à
 * l'organisation de l'acteur et à une équipe qu'il examine. Les durées sont
 * celles du détail journalier (correction approuvée appliquée, segments
 * terminés seulement) ; aucun motif, commentaire ni type d'absence n'en sort.
 */
export async function getAttendanceStatement(actor: SafeUser, input: { teamId?: unknown; from?: unknown; to?: unknown }, now = new Date()) {
  if (typeof input.teamId !== 'string' || !input.teamId || input.teamId.length > 64) throw new AttendanceError('statement_team', 'Choisissez une équipe dont vous examinez les pointages.');
  const teamId = input.teamId;
  return db.$transaction(async (tx) => {
    const team = (await listAttendanceManagedTeams(actor, tx)).find((item) => item.id === teamId);
    if (!team) throw forbidden('Ce décompte est réservé aux responsables habilités de l’équipe.');
    const organizationId = actor.organizationId;
    const features = await getFeatureState(organizationId, { teamId: team.id }, tx);
    if (!features.enabled.exports) throw new DomainError('feature_disabled', EXPORTS_DISABLED, 403);
    if (!features.enabled.attendance_review) throw new DomainError('feature_disabled', 'La vérification des journées est désactivée pour cette équipe : son décompte ne peut pas être exporté.', 403);
    const policies = await tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId: team.id }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001 });
    if (policies.length > 1000) throw new DomainError('attendance_statement_limit', 'Cette équipe compte plus de 1 000 révisions de pointage. Contactez un administrateur.', 422);
    const today = todayISO(teamNowPolicyAt(policies, now.getTime())?.policy.timeZone ?? actor.timezone, now);
    const { from, to } = validateAttendanceReviewFilters({ from: input.from, to: input.to }, today);
    const rows = await statementRows(tx, { organizationId, teamId: team.id, from, to });
    return { teamId: team.id, from, to, rows };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}

/**
 * Décompte de la personne connectée (rapport H §8 : « soi-même, responsable »).
 * Aucun identifiant de personne ni d'équipe n'est reçu du client : la personne
 * est la session, l'organisation est la sienne, et les équipes sont celles où
 * elle a pointé, demandé une correction ou reçu un service publié sur la
 * période. Mêmes calculs que le décompte du responsable, équipe par équipe.
 */
export async function getOwnAttendanceStatement(actor: SafeUser, input: { from?: unknown; to?: unknown }, now = new Date()) {
  const organizationId = actor.organizationId;
  const { from, to } = validateAttendanceReviewFilters({ from: input.from, to: input.to }, todayISO(actor.timezone || 'Europe/Paris', now));
  return db.$transaction(async (tx) => {
    const person = await tx.user.findFirst({ where: { id: actor.id, organizationId }, select: { id: true } });
    if (!person) throw forbidden('Votre compte ne permet pas cet export.');
    const features = await getFeatureState(organizationId, {}, tx);
    if (!features.enabled.exports) throw new DomainError('feature_disabled', EXPORTS_DISABLED, 403);
    const own = { organizationId, userId: actor.id, workDate: { gte: from, lte: to } };
    const sources = await Promise.all([
      tx.attendancePunch.findMany({ where: own, distinct: ['teamId'], select: { teamId: true }, take: MAX_OWN_TEAMS + 1 }),
      tx.attendanceCorrection.findMany({ where: own, distinct: ['teamId'], select: { teamId: true }, take: MAX_OWN_TEAMS + 1 }),
      tx.teamShift.findMany({ where: { organizationId, userId: actor.id, date: { gte: from, lte: to }, active: true, draft: { organizationId, status: 'PUBLISHED' } },
        distinct: ['teamId'], select: { teamId: true }, take: MAX_OWN_TEAMS + 1 }),
    ]);
    const teamIds = [...new Set(sources.flat().map((row) => row.teamId))];
    if (teamIds.length > MAX_OWN_TEAMS) throw new DomainError('attendance_statement_limit', `Vos pointages concernent plus de ${MAX_OWN_TEAMS} équipes sur cette période. Réduisez la période : aucun fichier partiel n’est produit.`, 422);
    const teams = await tx.team.findMany({ where: { organizationId, id: { in: teamIds } }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    const rows: OwnAttendanceStatementRow[] = [];
    for (const team of teams) {
      for (const row of await statementRows(tx, { organizationId, teamId: team.id, from, to, userId: actor.id })) rows.push({ ...row, team: team.name });
    }
    // Ordre chronologique ; le tri stable garde l'ordre des équipes pour un même jour.
    rows.sort((a, b) => (a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : 0));
    return { from, to, teamIds: teams.map((team) => team.id), rows };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}

/**
 * Lignes du décompte d'une équipe, par personne et par journée, sur une
 * période déjà validée. `userId` restreint les lectures à une seule personne
 * (périmètre « soi-même ») : mêmes sources et mêmes règles que le décompte du
 * responsable, donc les mêmes chiffres pour une même journée.
 */
async function statementRows(tx: Tx, input: { organizationId: string; teamId: string; from: string; to: string; userId?: string }): Promise<AttendanceStatementRow[]> {
  const { organizationId, teamId, from, to } = input;
  // Les repères ont besoin des semaines entières et des veilles de la période.
  const context = attendanceGuideContext(from, to);
  const data = await loadTeamAttendanceData(tx, { organizationId, teamId, from: context.from, to: context.to, userId: input.userId });
  const inPeriod = (workDate: string) => workDate >= from && workDate <= to;
  const userIds = new Set<string>();
  for (const map of [data.rawMap, data.correctionMap]) for (const rows of map.values()) if (inPeriod(rows[0].workDate)) userIds.add(rows[0].userId);
  for (const rows of data.shiftMap.values()) if (inPeriod(rows[0].date)) userIds.add(rows[0].userId);
  if (userIds.size > MAX_PEOPLE) throw new DomainError('attendance_statement_limit', `Plus de ${MAX_PEOPLE} personnes ont des pointages sur cette période. Réduisez la période : aucun fichier partiel n’est produit.`, 422);
  const people = await tx.user.findMany({ where: { organizationId, id: { in: [...userIds] } }, select: { id: true, email: true, firstName: true, lastName: true, displayName: true },
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }], take: MAX_PEOPLE + 1 });
  const requestMap = await loadAttendanceRequests(tx, organizationId, people.map((person) => person.id), from, to);
  const markers = workingTimeMarkers([...data.rawMap.values()].flat(), [...data.correctionMap.values()].flat());
  const rows: AttendanceStatementRow[] = [];
  for (const person of people) {
    for (const date of eachDay(from, to)) {
      const key = workingTimeDayKey({ userId: person.id, workDate: date });
      if (!data.rawMap.has(key) && !data.correctionMap.has(key) && !data.shiftMap.has(key)) continue;
      const base = { userId: person.id, email: person.email, name: person.displayName ?? `${person.firstName} ${person.lastName}`, workDate: date };
      try {
        // Comme la file : une correction approuvée sans date de décision est une source à vérifier.
        const approvedSource = data.correctionMap.get(key)?.find((item) => item.status === 'APPROVED');
        if (approvedSource && !approvedSource.reviewedAt) throw new AttendanceError('statement_source', 'Sources à vérifier.');
        const day = teamAttendanceDay(data, requestMap, { organizationId, teamId, userId: person.id, date });
        const analysis = analyzeAttendance(day.points, { closedDay: true });
        const state: AttendanceStatementState = !day.points.length ? (day.approved ? 'CORRECTED_EMPTY' : 'NO_PUNCH')
          : analysis.anomalies.some((item) => item.code === 'unexpected_event') ? 'INCOHERENT' : analysis.state !== 'OUTSIDE' ? 'OPEN' : 'COMPLETE';
        rows.push({ ...base, workedMilliseconds: analysis.workedMilliseconds, breakMilliseconds: analysis.breakMilliseconds, expectedMinutes: day.expected.expectedMinutes,
          state, corrected: !!day.approved, validation: day.pending ? 'PENDING_CORRECTION' : day.approvalCurrent ? 'APPROVED' : 'NOT_APPROVED', markers: markers.get(key) ?? [] });
      } catch (error) {
        // Même règle que la file : une source illisible est signalée, jamais estimée.
        if (!(error instanceof AttendanceError || error instanceof TeamPlanningError || error instanceof ShiftTimeError)) throw error;
        rows.push({ ...base, workedMilliseconds: null, breakMilliseconds: null, expectedMinutes: null, state: 'SOURCE_ERROR', corrected: false, validation: 'NOT_APPROVED', markers: [] });
      }
    }
  }
  return rows;
}
