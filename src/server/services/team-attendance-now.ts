import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { addDays, eachDay, todayISO } from '@/lib/dates';
import { buildTeamAttendanceNow, teamNowPolicyAt, type TeamNowCorrection, type TeamNowPunch } from '@/server/domain/team-attendance-now';
import { getFeatureState } from './feature-configuration';
import { listAttendanceManagedTeams } from './attendance-access';
import { membershipOverlapsPeriodWhere, storageDateToCivil } from './team-scope';
import { DomainError, forbidden } from './errors';
import { latestApprovedCorrectionDays, latestPunchDays } from './attendance-latest';

const MAX_PEOPLE = 500;
const MAX_RECORDS = 50_000;
function bounded<T>(rows: T[], max: number, what: string): T[] {
  if (rows.length > max) throw new DomainError('team_now_limit', `La vue dépasse la limite de ${max.toLocaleString('fr-FR')} ${what}. Aucun résultat partiel n’est affiché. Consultez le suivi par journée.`, 422);
  return rows;
}

/** Instantané en lecture seule. Les lectures par lot ne dépendent pas du nombre
 * de personnes ; aucun appel au détail d’une journée dans la boucle de calcul. */
export async function getTeamAttendanceNow(actor: SafeUser, requestedTeamId?: string, now = new Date()) {
  return db.$transaction(async (tx) => {
    const teams = await listAttendanceManagedTeams(actor, tx);
    if (!teams.length) throw forbidden('Cette vue est réservée aux responsables habilités d’une équipe.');
    const team = requestedTeamId ? teams.find((item) => item.id === requestedTeamId) : teams[0];
    if (!team) throw forbidden('Vous ne pouvez pas consulter la situation de cette équipe.');
    const organizationId = actor.organizationId;
    const [policies, planningConfigs, features] = await Promise.all([
      tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId: team.id }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001,
        select: { version: true, effectiveFrom: true, timeZone: true, attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: true } }),
      tx.teamPlanningConfig.findMany({ where: { organizationId, teamId: team.id }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001,
        select: { timeZone: true, effectiveFrom: true } }),
      getFeatureState(organizationId, { teamId: team.id }, tx),
    ]);
    bounded(policies, 1000, 'révisions de pointage'); bounded(planningConfigs, 1000, 'révisions de planning');
    const fallbackTimeZone = planningConfigs.find((config) => config.effectiveFrom <= todayISO(config.timeZone, now))?.timeZone ?? actor.timezone;
    const current = teamNowPolicyAt(policies, now.getTime());
    const timeZone = current?.policy.timeZone ?? fallbackTimeZone;
    const civilToday = todayISO(timeZone, now);
    const workDate = current?.workDate ?? civilToday;
    const from = addDays(workDate, -2);
    const to = addDays(civilToday, 1);
    const people = bounded(await tx.user.findMany({
      where: { organizationId, status: 'ACTIVE', deletedAt: null, OR: [
        { primaryTeamId: team.id }, { memberships: { some: { teamId: team.id, ...membershipOverlapsPeriodWhere({ start: from, end: to }) } } },
      ] },
      select: { id: true, firstName: true, lastName: true, displayName: true, primaryTeamId: true,
        memberships: { where: { teamId: team.id }, select: { teamId: true, startDate: true, endDate: true } } },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }], take: MAX_PEOPLE + 1,
    }), MAX_PEOPLE, 'personnes');
    const ids = people.map((person) => person.id);
    const [shifts, windows, requests] = await Promise.all([
      tx.teamShift.findMany({ where: { organizationId, teamId: team.id, userId: { in: ids }, active: true, draft: { organizationId, status: 'PUBLISHED' }, date: { gte: from, lte: to } },
        select: { userId: true, date: true, startsAt: true, endsAt: true, timeZone: true }, take: MAX_RECORDS + 1 }),
      tx.teamPlanningDraft.findMany({ where: { organizationId, teamId: team.id, status: 'PUBLISHED', startDate: { lte: to }, endDate: { gte: from } }, select: { startDate: true, endDate: true }, take: 1001 }),
      tx.leaveRequest.findMany({ where: { organizationId, userId: { in: ids }, startDate: { lte: to }, endDate: { gte: from }, status: { in: ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
        select: { userId: true, startDate: true, endDate: true, startPart: true, endPart: true, status: true }, take: MAX_RECORDS + 1 }),
    ]);
    bounded(shifts, MAX_RECORDS, 'services'); bounded(windows, 1000, 'fenêtres publiées'); bounded(requests, MAX_RECORDS, 'absences confirmées');
    // Une lecture indexée par personne (LATERAL) retrouve les journées anciennes
    // encore ouvertes sans trier tout l’historique (constat P4).
    const [latestRaw, latestLocalRaw, latestApproved] = await Promise.all([
      latestPunchDays(tx, { organizationId, userIds: ids, before: now }),
      latestPunchDays(tx, { organizationId, userIds: ids, before: now, teamId: team.id }),
      latestApprovedCorrectionDays(tx, { organizationId, userIds: ids }),
    ]);
    const pending = bounded(await tx.attendanceCorrection.findMany({ where: {
      organizationId, teamId: { in: teams.map((item) => item.id) }, userId: { not: actor.id }, status: 'PENDING',
      user: { organizationId },
    }, select: { id: true, userId: true, teamId: true, workDate: true,
      user: { select: { firstName: true, lastName: true, displayName: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 5001 }), 5000, 'corrections en attente');
    const pendingDays = pending.filter((item) => item.teamId === team.id && ids.includes(item.userId))
      .map(({ userId, teamId, workDate }) => ({ userId, teamId, workDate }));
    const keys = [...new Map([...latestRaw, ...latestLocalRaw, ...latestApproved, ...pendingDays].map((item) => [`${item.userId}:${item.teamId}:${item.workDate}`, item])).values()];
    const scope: Prisma.AttendancePunchWhereInput = { organizationId, userId: { in: ids }, OR: [
      { teamId: team.id, workDate: { gte: from, lte: to } }, ...keys,
    ] };
    const [raw, corrections] = await Promise.all([
      tx.attendancePunch.findMany({ where: scope, select: { id: true, userId: true, teamId: true, workDate: true, timeZone: true, kind: true, occurredAt: true, recordedAt: true },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: MAX_RECORDS + 1 }),
      tx.attendanceCorrection.findMany({ where: { organizationId, userId: { in: ids }, status: { in: ['PENDING', 'APPROVED'] }, OR: [
        { teamId: team.id, workDate: { gte: from, lte: to } }, ...keys,
      ] }, select: { id: true, userId: true, teamId: true, workDate: true, timeZone: true, proposedPunches: true, reviewedAt: true, createdAt: true, status: true }, take: MAX_RECORDS + 1 }),
    ]);
    bounded(raw, MAX_RECORDS, 'pointages'); bounded(corrections, MAX_RECORDS, 'corrections');
    const requestMap = new Map<string, typeof requests>();
    for (const request of requests) { const list = requestMap.get(request.userId) ?? []; list.push(request); requestMap.set(request.userId, list); }
    const publishedDates = new Set(windows.flatMap((window) => eachDay(window.startDate < from ? from : window.startDate, window.endDate > to ? to : window.endDate)));
    const normalizedRaw: TeamNowPunch[] = raw.map((point) => ({ ...point, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() }));
    const normalizedCorrections: TeamNowCorrection[] = corrections.map((correction) => ({ ...correction, reviewedAt: correction.reviewedAt?.getTime() ?? null, createdAt: correction.createdAt.getTime() }));
    const state = buildTeamAttendanceNow({
      teamId: team.id, now: now.getTime(), clockEnabled: features.enabled.attendance && features.enabled.attendance_web, fallbackTimeZone, policies,
      people: people.map((person) => ({ id: person.id, name: person.displayName ?? `${person.firstName} ${person.lastName}`, primaryTeamId: person.primaryTeamId,
        memberships: person.memberships.map((m) => ({ teamId: m.teamId, startDate: storageDateToCivil(m.startDate), endDate: storageDateToCivil(m.endDate) })) })),
      punches: normalizedRaw, corrections: normalizedCorrections.filter((item) => item.status !== 'PENDING' || item.userId !== actor.id), shifts: shifts.map((shift) => ({ ...shift, startsAt: shift.startsAt.getTime(), endsAt: shift.endsAt.getTime() })),
      publishedDates, requests: requestMap, managedTeamNames: new Map(teams.map((item) => [item.id, item.name])),
    });
    return { teams, team, features: features.enabled, asOf: now.toISOString(), ...state, pendingCorrections: pending.map((item) => ({ id: item.id, userId: item.userId, teamId: item.teamId, teamName: teams.find((t) => t.id === item.teamId)!.name, workDate: item.workDate, name: item.user.displayName ?? `${item.user.firstName} ${item.user.lastName}` })) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}
