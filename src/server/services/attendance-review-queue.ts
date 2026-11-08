import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { addDays, isValidISODate, todayISO } from '@/lib/dates';
import { ShiftTimeError } from '@/lib/shift-time';
import { AttendanceError } from '@/server/domain/attendance';
import { attendanceCalculationPolicy } from '@/server/domain/attendance-policy-fingerprint';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';
import { paginateAttendanceReview, reviewAttendanceDay, validateAttendanceReviewFilters, type AttendanceReviewRow } from '@/server/domain/attendance-review-queue';
import { attendanceGuideContext } from '@/server/domain/attendance-working-time';
import { teamNowPolicyAt } from '@/server/domain/team-attendance-now';
import { TeamPlanningError } from '@/server/domain/team-planning';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';
import { getFeatureState } from './feature-configuration';
import { listAttendanceManagedTeams } from './attendance-access';
import { workingTimeMarkers } from './attendance-working-time';
import { calculateExpectedAttendance, expectedWindowSource } from './attendance-expected';
import { storageDateToCivil } from './team-scope';
import { DomainError, forbidden } from './errors';

const MAX_RECORDS = 50_000;
const MAX_PEOPLE = 500;
function bounded<T>(rows: T[], max: number, subject: string) {
  if (rows.length > max) throw new DomainError('attendance_review_limit', `Plus de ${max.toLocaleString('fr-FR')} ${subject} sur cette période. Réduisez la période : aucun résultat partiel n’est affiché.`, 422);
  return rows;
}
function grouped<T>(rows: readonly T[], key: (row: T) => string) {
  const map = new Map<string, T[]>();
  for (const row of rows) { const id = key(row); const list = map.get(id) ?? []; list.push(row); map.set(id, list); }
  return map;
}
const dayKey = (row: { userId: string; workDate: string }) => `${row.userId}:${row.workDate}`;
const snapshotHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Lecture par lots bornés. Le nombre de requêtes ne dépend ni du nombre de
 * personnes ni du nombre de journées ; compteurs et pagination suivent le calcul. */
export async function getAttendanceReviewQueue(actor: SafeUser, input: {
  teamId?: string; from?: unknown; to?: unknown; type?: unknown; query?: unknown; page?: unknown;
} = {}, now = new Date()) {
  return db.$transaction(async (tx) => {
    const teams = await listAttendanceManagedTeams(actor, tx);
    const team = input.teamId ? teams.find((item) => item.id === input.teamId) : teams[0];
    if (!team) throw forbidden('Cette file est réservée aux responsables habilités de l’équipe.');
    const organizationId = actor.organizationId;
    const features = await getFeatureState(organizationId, { teamId: team.id }, tx);
    if (!features.enabled.attendance_review) throw new DomainError('feature_disabled', 'La vérification des journées est désactivée pour cette équipe. Les corrections déjà demandées restent accessibles dans le suivi par journée.', 403);
    const policies = bounded(await tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId: team.id }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001 }), 1000, 'révisions de pointage');
    const timeZone = teamNowPolicyAt(policies, now.getTime())?.policy.timeZone ?? actor.timezone;
    const today = todayISO(timeZone, now);
    const filters = validateAttendanceReviewFilters({ ...input, from: input.from ?? addDays(today, -29), to: input.to ?? today }, today);
    // Une session encore ouverte figure toujours dans la file, même ouverte
    // avant la période : sinon une sortie oubliée depuis 31 jours disparaît.
    const latestPerPerson = await tx.attendancePunch.findMany({ where: { organizationId, teamId: team.id, userId: { not: actor.id } }, distinct: ['userId'],
      orderBy: [{ userId: 'asc' }, { occurredAt: 'desc' }, { id: 'desc' }], select: { userId: true, workDate: true, kind: true }, take: MAX_PEOPLE + 1 });
    const staleOpen = bounded(latestPerPerson, MAX_PEOPLE, 'personnes').filter((row) => row.kind !== 'OUT' && row.workDate < filters.from).map((row) => ({ userId: row.userId, workDate: row.workDate }));
    const periodWhere = { organizationId, teamId: team.id, userId: { not: actor.id }, workDate: { gte: filters.from, lte: filters.to } };
    const where = staleOpen.length ? { organizationId, teamId: team.id, userId: { not: actor.id }, OR: [{ workDate: { gte: filters.from, lte: filters.to } }, ...staleOpen] } : periodWhere;
    // Repères (constat R2) : semaines ISO entières et veilles de la période,
    // lues en plus, sans créer de journée à examiner hors période.
    const context = attendanceGuideContext(filters.from, filters.to);
    const contextWhere = { organizationId, teamId: team.id, userId: { not: actor.id }, OR: [{ workDate: { gte: context.from, lt: filters.from } }, { workDate: { gt: filters.to, lte: context.to } }] };
    const [raw, corrections, shifts, windows, approvals, contextRaw, contextCorrections] = await Promise.all([
      tx.attendancePunch.findMany({ where, select: { id: true, userId: true, workDate: true, policyId: true, timeZone: true, kind: true, occurredAt: true, recordedAt: true }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: MAX_RECORDS + 1 }),
      tx.attendanceCorrection.findMany({ where, select: { id: true, userId: true, workDate: true, timeZone: true, version: true, status: true, proposedPunches: true, reviewedAt: true, createdAt: true }, orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: MAX_RECORDS + 1 }),
      tx.teamShift.findMany({ where: { organizationId, teamId: team.id, userId: { not: actor.id }, date: { gte: filters.from, lte: filters.to }, active: true, draft: { organizationId, teamId: team.id, status: 'PUBLISHED' } },
        select: { id: true, userId: true, version: true, date: true, slotCode: true, positionCode: true, startMinute: true, endMinute: true, endDayOffset: true, breakMinutes: true, plannedBreaks: true, timeZone: true, startsAt: true, endsAt: true, requiredSkillIds: true, draft: { select: expectedWindowSource } },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: MAX_RECORDS + 1 }),
      tx.teamPlanningDraft.findMany({ where: { organizationId, teamId: team.id, status: 'PUBLISHED', startDate: { lte: filters.to }, endDate: { gte: filters.from } }, select: expectedWindowSource,
        orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }], take: 1001 }),
      tx.attendanceDayApproval.findMany({ where, select: { userId: true, workDate: true, sourceFingerprint: true }, take: MAX_RECORDS + 1 }),
      tx.attendancePunch.findMany({ where: contextWhere, select: { id: true, userId: true, workDate: true, kind: true, occurredAt: true, recordedAt: true }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: MAX_RECORDS + 1 }),
      tx.attendanceCorrection.findMany({ where: { ...contextWhere, status: 'APPROVED' }, select: { userId: true, workDate: true, status: true, proposedPunches: true, reviewedAt: true }, orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: MAX_RECORDS + 1 }),
    ]);
    bounded(raw, MAX_RECORDS, 'pointages'); bounded(corrections, MAX_RECORDS, 'corrections'); bounded(shifts, MAX_RECORDS, 'services'); bounded(windows, 1000, 'fenêtres publiées'); bounded(approvals, MAX_RECORDS, 'validations');
    bounded(contextRaw, MAX_RECORDS, 'pointages autour de la période'); bounded(contextCorrections, MAX_RECORDS, 'corrections autour de la période');
    const markers = workingTimeMarkers([...raw, ...contextRaw], [...corrections, ...contextCorrections]);
    const candidates = [...new Map([...raw, ...corrections, ...shifts.map((shift) => ({ userId: shift.userId, workDate: shift.date }))].map((row) => [dayKey(row), { userId: row.userId, workDate: row.workDate }])).values()];
    const ids = bounded([...new Set(candidates.map((item) => item.userId))], MAX_PEOPLE, 'personnes');
    const [people, requests] = await Promise.all([
      tx.user.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, firstName: true, lastName: true, displayName: true, status: true, deletedAt: true, primaryTeamId: true,
        memberships: { where: { teamId: team.id }, select: { startDate: true, endDate: true } } }, take: MAX_PEOPLE + 1 }),
      tx.leaveRequest.findMany({ where: { organizationId, userId: { in: ids }, startDate: { lte: addDays(filters.to, 1) }, endDate: { gte: filters.from }, status: { in: ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
        select: { id: true, userId: true, version: true, status: true, startDate: true, endDate: true, startPart: true, endPart: true }, orderBy: { id: 'asc' }, take: MAX_RECORDS + 1 }),
    ]);
    bounded(people, MAX_PEOPLE, 'personnes'); bounded(requests, MAX_RECORDS, 'absences confirmées');
    const peopleMap = new Map(people.map((person) => [person.id, person]));
    const policyMap = new Map(policies.map((policy) => [policy.id, policy]));
    const rawMap = grouped(raw, dayKey); const correctionMap = grouped(corrections, dayKey);
    const shiftMap = grouped(shifts, (shift) => dayKey({ userId: shift.userId, workDate: shift.date }));
    const requestMap = grouped(requests, (request) => request.userId);
    const approvalMap = new Map(approvals.map((approval) => [dayKey(approval), approval]));
    const rows: AttendanceReviewRow[] = [];
    let checkedDays = 0;
    for (const candidate of candidates) {
      const person = peopleMap.get(candidate.userId);
      if (!person) continue;
      if (!isValidISODate(candidate.workDate)) throw new AttendanceError('review_source_date', 'Une journée enregistrée contient une date invalide. Contactez un administrateur.');
      const key = dayKey(candidate);
      const dayRaw = rawMap.get(key) ?? []; const dayCorrections = correctionMap.get(key) ?? []; const dayShifts = shiftMap.get(key) ?? [];
      const history = dayRaw.length > 0 || dayCorrections.length > 0;
      // Sans canal de pointage actif, le planning seul ne crée pas une anomalie.
      // Les séquences enregistrées et les corrections restent examinables.
      if (!history && !features.enabled.attendance_web) continue;
      const membership = person.primaryTeamId === team.id || person.memberships.some((period) => teamMembershipOverlaps({ startDate: storageDateToCivil(period.startDate), endDate: storageDateToCivil(period.endDate) }, { start: candidate.workDate, end: candidate.workDate }));
      if (!history && (person.status !== 'ACTIVE' || person.deletedAt || !membership)) continue;
      checkedDays++;
      const approved = dayCorrections.find((item) => item.status === 'APPROVED');
      const policy = dayRaw[0] ? policyMap.get(dayRaw[0].policyId) : policies.find((item) => item.effectiveFrom <= candidate.workDate);
      const approval = approvalMap.get(key);
      const common = { userId: person.id, name: person.displayName ?? `${person.firstName} ${person.lastName}`, workDate: candidate.workDate,
        timeZone: dayRaw[0]?.timeZone ?? approved?.timeZone ?? policy?.timeZone ?? 'Europe/Paris', now: now.getTime(), policy: policy ?? null,
        pendingCorrections: dayCorrections.filter((item) => item.status === 'PENDING').length, corrected: !!approved, previousApproval: !!approval,
        publishedServiceActive: dayShifts.some((shift) => shift.startsAt <= now && shift.endsAt > now), plannedEndAt: dayShifts.length ? Math.max(...dayShifts.map((shift) => shift.endsAt.getTime())) : null };
      try {
        if (dayRaw.length > 512 || dayCorrections.length > 100 || (dayRaw.length && !policy) || (approved && !approved.reviewedAt)) throw new AttendanceError('review_source_limit', 'Sources à vérifier.');
        const points = resolveAttendancePoints(dayRaw.map((point) => ({ id: point.id, kind: point.kind, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() })),
          approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt!.getTime() } : null);
        const expected = calculateExpectedAttendance({ organizationId, teamId: team.id, userId: person.id, workDate: candidate.workDate,
          window: windows.find((item) => item.startDate <= candidate.workDate && item.endDate >= candidate.workDate) ?? null, shifts: dayShifts,
          requests: (requestMap.get(person.id) ?? []).filter((request) => request.startDate <= addDays(candidate.workDate, 1) && request.endDate >= candidate.workDate) });
        // Même enveloppe que le détail journalier ; aucun état ancien n'est déclaré
        // validé sur la seule base de son horodatage ou de sa durée.
        const fingerprint = snapshotHash({ raw: dayRaw.map((p) => [p.id, p.kind, p.occurredAt.toISOString(), p.recordedAt.toISOString(), p.policyId]),
          approved: approved && [approved.id, approved.version, approved.proposedPunches], policy: attendanceCalculationPolicy(policy), expected });
        const row = reviewAttendanceDay({ ...common, points, expectedMinutes: expected.expectedMinutes, source: expected.source, approvalCurrent: approval?.sourceFingerprint === fingerprint,
          markers: markers.get(key) ?? [] });
        if (row) rows.push(row);
      } catch (error) {
        if (!(error instanceof AttendanceError || error instanceof TeamPlanningError || error instanceof ShiftTimeError)) throw error;
        const row = reviewAttendanceDay({ ...common, points: [], expectedMinutes: null, source: 'none', approvalCurrent: false, sourceError: true });
        if (row) rows.push(row);
      }
    }
    const result = paginateAttendanceReview(rows, filters);
    return { team, timeZone, today, asOf: now.toISOString(), filters: { ...filters, page: result.page }, checkedDays,
      exportsEnabled: features.enabled.exports === true, ...result };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}
