import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { attendancePeriod, attendancePeriodDay, addAttendancePeriodTotals, emptyAttendancePeriodTotals } from '@/server/domain/attendance-period';
import { attendanceCalculationPolicy } from '@/server/domain/attendance-policy-fingerprint';
import { attendanceWorkDate } from '@/server/domain/attendance';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';
import { listAttendanceManagedTeams } from './attendance-access';
import { calculateExpectedAttendance, expectedWindowSource } from './attendance-expected';
import { storageDateToCivil, userBelongsToTeamWhere } from './team-scope';
import { DomainError, forbidden, notFound } from './errors';

const MAX_ROWS = 50_000;
function bounded<T>(rows: T[], maximum: number, label: string) { if (rows.length > maximum) throw new DomainError('attendance_period_limit', `Le bilan dépasse ${maximum.toLocaleString('fr-FR')} ${label}. Choisissez une équipe plus petite ; aucun total partiel n’est affiché.`, 422); return rows; }
function group<T>(rows: readonly T[], key: (row: T) => string) { const map = new Map<string, T[]>(); for (const row of rows) { const id = key(row); const values = map.get(id) ?? []; values.push(row); map.set(id, values); } return map; }
const key = (row: { userId: string; workDate: string }) => `${row.userId}:${row.workDate}`;
type Tx = Prisma.TransactionClient;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * Lectures par lots d'une équipe sur une période : un nombre de requêtes
 * constant, quel que soit le nombre de personnes (bilan, vue équipe du jour —
 * constat P6). `userId` restreint au périmètre personnel.
 */
export async function loadTeamAttendanceData(tx: Tx, input: { organizationId: string; teamId: string; from: string; to: string; userId?: string }) {
  const { organizationId, teamId } = input;
  const dates = { gte: input.from, lte: input.to };
  const userFilter = input.userId ? { userId: input.userId } : {};
  const where = { organizationId, teamId, workDate: dates, ...userFilter };
  const [raw, corrections, shifts, windows, policies, approvals] = await Promise.all([
    tx.attendancePunch.findMany({ where, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: MAX_ROWS + 1 }),
    tx.attendanceCorrection.findMany({ where, orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: MAX_ROWS + 1 }),
    tx.teamShift.findMany({ where: { organizationId, teamId, date: dates, ...userFilter, active: true, draft: { organizationId, teamId, status: 'PUBLISHED' } }, include: { draft: { select: expectedWindowSource } }, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: MAX_ROWS + 1 }),
    tx.teamPlanningDraft.findMany({ where: { organizationId, teamId, status: 'PUBLISHED', startDate: { lte: input.to }, endDate: { gte: input.from } }, select: expectedWindowSource, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }], take: 1001 }),
    tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001 }),
    tx.attendanceDayApproval.findMany({ where, take: MAX_ROWS + 1 }),
  ]);
  bounded(raw, MAX_ROWS, 'pointages'); bounded(corrections, MAX_ROWS, 'corrections'); bounded(shifts, MAX_ROWS, 'services'); bounded(windows, 1000, 'publications'); bounded(policies, 1000, 'règles'); bounded(approvals, MAX_ROWS, 'validations');
  return { windows, policies, rawMap: group(raw, key), correctionMap: group(corrections, key), shiftMap: group(shifts, (row) => key({ userId: row.userId, workDate: row.date })),
    policyMap: new Map(policies.map((policy) => [policy.id, policy])), approvalMap: new Map(approvals.map((approval) => [key(approval), approval])) };
}
type TeamAttendanceData = Awaited<ReturnType<typeof loadTeamAttendanceData>>;

/** Absences confirmées qui touchent la période, par personne, en une lecture. */
export async function loadAttendanceRequests(tx: Tx, organizationId: string, userIds: readonly string[], from: string, to: string) {
  const requests = bounded(await tx.leaveRequest.findMany({ where: { organizationId, userId: { in: [...userIds] }, startDate: { lte: addDays(to, 1) }, endDate: { gte: from }, status: { in: ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } }, select: { id: true, userId: true, version: true, status: true, startDate: true, endDate: true, startPart: true, endPart: true }, orderBy: { id: 'asc' }, take: MAX_ROWS + 1 }), MAX_ROWS, 'absences');
  return group(requests, (row) => row.userId);
}

/** Journée d'une personne, calculée comme daySnapshot à partir des lectures par lots. */
export function teamAttendanceDay(data: TeamAttendanceData, requestMap: Awaited<ReturnType<typeof loadAttendanceRequests>>, input: { organizationId: string; teamId: string; userId: string; date: string }) {
  const { date } = input;
  const dayKey = key({ userId: input.userId, workDate: date }); const dayRaw = data.rawMap.get(dayKey) ?? []; const dayCorrections = data.correctionMap.get(dayKey) ?? []; const dayShifts = data.shiftMap.get(dayKey) ?? [];
  const approved = dayCorrections.find((item) => item.status === 'APPROVED');
  if (dayRaw.length > 512 || dayCorrections.length > 100) throw new DomainError('attendance_period_limit', 'Une journée dépasse les limites de calcul. Consultez son détail avant de produire ce bilan.', 422);
  const policy = dayRaw.length ? data.policyMap.get(dayRaw[0].policyId) ?? null : data.policies.find((item) => item.effectiveFrom <= date) ?? null;
  const points = resolveAttendancePoints(dayRaw.map((point) => ({ id: point.id, kind: point.kind, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() })), approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt?.getTime() ?? null } : null);
  const expected = calculateExpectedAttendance({ organizationId: input.organizationId, teamId: input.teamId, userId: input.userId, workDate: date, window: data.windows.find((item) => item.startDate <= date && item.endDate >= date) ?? null, shifts: dayShifts, requests: (requestMap.get(input.userId) ?? []).filter((request) => request.startDate <= addDays(date, 1) && request.endDate >= date) });
  const fingerprint = hash({ raw: dayRaw.map((point) => [point.id, point.kind, point.occurredAt.toISOString(), point.recordedAt.toISOString(), point.policyId]), approved: approved && [approved.id, approved.version, approved.proposedPunches], policy: attendanceCalculationPolicy(policy), expected });
  return { dayRaw, dayCorrections, dayShifts, approved, policy, points, expected, fingerprint,
    approvalCurrent: data.approvalMap.get(dayKey)?.sourceFingerprint === fingerprint,
    pending: dayCorrections.some((correction) => correction.status === 'PENDING'),
    pendingCorrections: dayCorrections.filter((correction) => correction.status === 'PENDING').length };
}

/** Lectures par lots, quelle que soit la pagination : les totaux concernent toute
 * la sélection autorisée, jamais uniquement les vingt personnes visibles. */
export async function getAttendancePeriod(actor: SafeUser, input: { teamId: string; anchor?: string; mode?: string; scope?: string; page?: string | number }, now = new Date()) {
  const period = attendancePeriod(input.anchor ?? todayISO(actor.timezone, now), input.mode ?? 'week');
  const page = Number(input.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000 || (input.scope !== undefined && !['self', 'team'].includes(input.scope))) throw new DomainError('invalid_attendance_period', 'Choisissez un périmètre et une page valides.', 422);
  return db.$transaction(async (tx) => {
    const active = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
    if (!active) throw forbidden();
    const managed = await listAttendanceManagedTeams(actor, tx);
    const canManage = managed.some((team) => team.id === input.teamId);
    const scope = input.scope ?? 'self';
    if (scope === 'team' && !canManage) throw forbidden('Ce bilan d’équipe est réservé à ses responsables.');
    const team = await tx.team.findFirst({ where: { id: input.teamId, organizationId: actor.organizationId }, select: { id: true, name: true } });
    if (!team) throw notFound('Équipe');
    const dates = { gte: period.from, lte: period.to };
    const [data, people] = await Promise.all([
      loadTeamAttendanceData(tx, { organizationId: actor.organizationId, teamId: team.id, from: period.from, to: period.to, userId: scope === 'self' ? actor.id : undefined }),
      tx.user.findMany({ where: { organizationId: actor.organizationId, ...(scope === 'self' ? { id: actor.id } : {}), OR: [
        { status: 'ACTIVE', deletedAt: null, ...userBelongsToTeamWhere(team.id, { start: period.from, end: period.to }) },
        { attendancePunches: { some: { organizationId: actor.organizationId, teamId: team.id, workDate: dates } } },
        { attendanceCorrections: { some: { organizationId: actor.organizationId, teamId: team.id, workDate: dates } } },
        { plannedShifts: { some: { organizationId: actor.organizationId, teamId: team.id, date: dates, active: true, draft: { status: 'PUBLISHED', organizationId: actor.organizationId } } } },
      ] }, select: { id: true, firstName: true, lastName: true, displayName: true, primaryTeamId: true, status: true, deletedAt: true, memberships: { where: { teamId: team.id }, select: { startDate: true, endDate: true } } }, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }], take: 501 }),
    ]);
    bounded(people, 500, 'personnes');
    if (scope === 'self' && !people.length) throw forbidden('Aucun rattachement ni historique personnel accessible sur cette période.');
    const requestMap = await loadAttendanceRequests(tx, actor.organizationId, people.map((person) => person.id), period.from, period.to);
    const totals = emptyAttendancePeriodTotals();
    const rows = people.map((person) => {
      const sum = emptyAttendancePeriodTotals();
      const days = period.dates.flatMap((date) => {
        const { dayRaw, dayCorrections, dayShifts, approved, policy, points, expected, approvalCurrent, pending } = teamAttendanceDay(data, requestMap, { organizationId: actor.organizationId, teamId: team.id, userId: person.id, date });
        const member = person.status === 'ACTIVE' && !person.deletedAt && (person.primaryTeamId === team.id || person.memberships.some((membership) => teamMembershipOverlaps({ startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate) }, { start: date, end: date })));
        if (!member && !dayRaw.length && !dayCorrections.length && !dayShifts.length) return [];
        const ended = expected.plannedEndAt ? expected.plannedEndAt.getTime() <= now.getTime()
          : date < attendanceWorkDate(now.getTime(), policy?.timeZone ?? actor.timezone, policy?.workDayStartMinutes ?? 0);
        const stats = attendancePeriodDay({ ended, points, expectedMinutes: expected.expectedMinutes, corrected: !!approved, approved: approvalCurrent, pending, now: now.getTime() });
        addAttendancePeriodTotals(sum, stats);
        return [{ date, ...stats }];
      });
      addAttendancePeriodTotals(totals, sum);
      return { userId: person.id, name: person.displayName ?? `${person.firstName} ${person.lastName}`, totals: sum, days };
    });
    const pages = Math.max(1, Math.ceil(rows.length / 20)); const currentPage = Math.min(page, pages);
    return { team, managed, canManage, scope, period, asOf: now.toISOString(), totals, rows: rows.slice((currentPage - 1) * 20, currentPage * 20), peopleCount: rows.length, page: currentPage, pages };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}
