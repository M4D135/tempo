import { periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from './leave-period';
import { getPersonalFeatureState } from './personal-features';
import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { addDays, diffDays, todayISO } from '@/lib/dates';
import { computeDuration } from '@/server/domain/duration';
import { checkSufficiency, summarize } from '@/server/domain/balance';
import {
  nearbyLeaveRanges, leaveRangesOverlap, summarizeBackupAvailability, validateAssistanceRange,
  type AssistanceRange, type AssistanceMember, type BackupAvailability,
} from '@/server/domain/leave-assistance';
import { uniqueTeamIdsForPeriod } from '@/server/domain/team-membership';
import { getActivePolicy, getHolidaysFor, getScheduleFor } from './context';
import { simulateRequest } from './leave-requests';
import { getBalances } from './balances';
import { membershipOverlapsPeriodWhere, storageDateToCivil } from './team-scope';
import { DomainError, forbidden, notFound } from './errors';

type AssistanceInput = AssistanceRange & { leaveTypeId: string; excludeRequestId?: string };
const ACTIVE_STATUSES = ['APPROVED', 'PENDING', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] as const;

async function assertAssistanceAccess(user: SafeUser, input: AssistanceInput) {
  if (!(await checkPermission(user.id, 'request.create.self'))) throw forbidden();
  const features = await getPersonalFeatureState(user.organizationId, user.id);
  if (!features.enabled.leave_assistance) throw new DomainError('feature_disabled', 'L’aide à la préparation des congés est désactivée pour votre périmètre.', 403);
  try { validateAssistanceRange(input); }
  catch (error) { throw new DomainError('invalid_assistance_range', error instanceof Error ? error.message : 'Période invalide.'); }
  const type = await db.leaveType.findFirst({
    where: { id: input.leaveTypeId, organizationId: user.organizationId, active: true }, select: { id: true, requiresBalance: true },
  });
  if (!type) throw notFound('Type d’absence');
  if (input.excludeRequestId && !(await db.leaveRequest.findFirst({
    where: { id: input.excludeRequestId, userId: user.id, organizationId: user.organizationId, status: { in: ['DRAFT', 'CHANGES_REQUESTED'] } }, select: { id: true },
  }))) throw notFound('Demande');
  return type;
}

export interface BackupSuggestion extends BackupAvailability { id: string; name: string; availabilityKnown: boolean }

export async function getBackupSuggestions(user: SafeUser, input: AssistanceInput): Promise<{
  canView: boolean; colleagues: BackupSuggestion[]; truncated: boolean;
}> {
  await assertAssistanceAccess(user, input);
  const [all, team] = await Promise.all([
    checkPermission(user.id, 'calendar.view.all'), checkPermission(user.id, 'calendar.view.team'),
  ]);
  if (!all && !team) return { canView: false, colleagues: [], truncated: false };
  const period = { start: input.startDate, end: input.endDate };
  const select = {
    id: true, firstName: true, lastName: true, displayName: true, primaryTeamId: true,
    primaryTeam: { select: { id: true, organizationId: true, active: true } },
    memberships: {
      where: { ...membershipOverlapsPeriodWhere(period), team: { organizationId: user.organizationId, active: true } },
      select: { teamId: true, startDate: true, endDate: true },
    },
    workSchedule: { select: { days: true } },
    site: { select: { holidayCalendarId: true } },
    leaveRequests: {
      where: { organizationId: user.organizationId, status: { in: [...ACTIVE_STATUSES] }, startDate: { lte: input.endDate }, endDate: { gte: input.startDate } },
      select: { startDate: true, endDate: true, startPart: true, endPart: true, status: true },
    },
  } satisfies Prisma.UserSelect;
  const actor = await db.user.findFirst({ where: { id: user.id, organizationId: user.organizationId, status: 'ACTIVE' }, select });
  if (!actor) throw forbidden();
  function toMember(member: NonNullable<typeof actor>, holidays: ReadonlySet<string>): AssistanceMember {
    return {
      primaryTeamId: member.primaryTeam?.active && member.primaryTeam.organizationId === user.organizationId ? member.primaryTeam.id : null,
      memberships: member.memberships.map((membership) => ({
        teamId: membership.teamId, startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate),
      })),
      schedule: member.workSchedule?.days ?? null,
      holidays,
      requests: member.leaveRequests,
    };
  }
  const requester = toMember(actor, await getHolidaysFor(user.id, period));
  const teamIds = uniqueTeamIdsForPeriod({ ...requester, period });
  if (!teamIds.length) return { canView: true, colleagues: [], truncated: false };
  const [members, calendars] = await Promise.all([db.user.findMany({
    where: { organizationId: user.organizationId, status: 'ACTIVE', id: { not: user.id }, OR: [
      { primaryTeamId: { in: teamIds } },
      { memberships: { some: { teamId: { in: teamIds }, ...membershipOverlapsPeriodWhere(period) } } },
    ] },
    select, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }], take: 101,
  }), db.holidayCalendar.findMany({
    where: { organizationId: user.organizationId },
    select: { id: true, holidays: { where: { date: { gte: input.startDate, lte: input.endDate } }, select: { date: true } } },
  })]);
  const calendarsById = new Map(calendars.map((calendar) => [calendar.id, calendar]));
  return {
    canView: true, truncated: members.length > 100,
    colleagues: members.slice(0, 100).map((member) => {
      // Même résolution que getHolidaysFor : site prioritaire, sinon seul
      // calendrier du tenant. L'absence de résolution ne signifie pas « présent ».
      const calendar = member.site
        ? calendarsById.get(member.site.holidayCalendarId ?? '')
        : calendars.length === 1 ? calendars[0] : undefined;
      return {
        id: member.id, name: member.displayName ?? `${member.firstName} ${member.lastName}`,
        availabilityKnown: !!calendar,
        ...(calendar ? summarizeBackupAvailability(input, requester, toMember(member, new Set(calendar.holidays.map((holiday) => holiday.date))))
          : { total: 0, available: 0, tentative: 0, unavailable: 0, conflicts: [] }),
      };
    }).sort((a, b) => Number(b.availabilityKnown) - Number(a.availabilityKnown) || b.available - a.available || a.unavailable - b.unavailable || a.name.localeCompare(b.name, 'fr')),
  };
}

export interface LeaveAlternative extends AssistanceRange { chargedDays: number; minimumAvailable: number | null }

export async function suggestLeaveAlternatives(user: SafeUser, input: AssistanceInput): Promise<LeaveAlternative[]> {
  const leaveType = await assertAssistanceAccess(user, input);
  const today = todayISO(user.timezone);
  const candidates = nearbyLeaveRanges(input, today);
  if (!candidates.length) return [];
  const [schedule, holidays, existing] = await Promise.all([
    getScheduleFor(user.id),
    getHolidaysFor(user.id, { start: addDays(input.startDate, -14), end: addDays(input.endDate, 14) }),
    db.leaveRequest.findMany({
      where: { organizationId: user.organizationId, userId: user.id, status: { in: [...ACTIVE_STATUSES] },
        startDate: { lte: addDays(input.endDate, 14) }, endDate: { gte: addDays(input.startDate, -14) },
        ...(input.excludeRequestId ? { id: { not: input.excludeRequestId } } : {}),
      }, select: { startDate: true, endDate: true, startPart: true, endPart: true },
    }),
  ]);
  const charged = computeDuration({ ...input, schedule, holidays }).chargedDays;
  if (charged <= 0) return [];
  // Les demandes sans réservation ne figurent pas encore au grand livre.
  // La lecture par année reproduit le contrôle de soumission sans créer de
  // compte ni écrire de transaction. Le coût réel est recalculé, jamais repris
  // d'un ancien chargedQuantity ; une demande traversant la fin d’un exercice est
  // ventilée selon ses jours effectivement travaillés dans chaque année.
  const period = await organizationLeavePeriod(db, user.organizationId);
  const annualBalanceReads = new Map<number, Promise<{
    summary: ReturnType<typeof summarize>; pendingUnreserved: number;
  }>>();
  const readAnnualBalance = (year: number) => {
    let pending = annualBalanceReads.get(year);
    if (!pending) {
      pending = (async () => {
        const bounds = periodBoundsForYear(year, period.config);
        const [balances, pendingRequests, currentSchedule] = await Promise.all([
          getBalances(user.id, bounds.periodStart, input.leaveTypeId, user.organizationId),
          db.leaveRequest.findMany({
            where: {
              organizationId: user.organizationId, userId: user.id, leaveTypeId: input.leaveTypeId,
              status: 'PENDING', startDate: { lte: bounds.periodEnd }, endDate: { gte: bounds.periodStart },
              ...(input.excludeRequestId ? { id: { not: input.excludeRequestId } } : {}),
            },
            select: { startDate: true, endDate: true, startPart: true, endPart: true },
          }),
          getScheduleFor(user.id),
        ]);
        let pendingUnreserved = 0;
        for (const request of pendingRequests) {
          const requestHolidays = await getHolidaysFor(user.id, { start: request.startDate, end: request.endDate });
          const duration = computeDuration({ ...request, schedule: currentSchedule, holidays: requestHolidays });
          pendingUnreserved += duration.breakdown
            .filter((day) => periodYearForDate(day.date, period.config) === year)
            .reduce((sum, day) => sum + day.charged, 0);
        }
        return { summary: balances[0]?.summary ?? summarize([]), pendingUnreserved };
      })();
      annualBalanceReads.set(year, pending);
    }
    return pending;
  };
  const results: LeaveAlternative[] = [];
  for (const range of candidates) {
    if (existing.some((request) => leaveRangesOverlap(range, request))) continue;
    if (computeDuration({ ...range, schedule, holidays }).chargedDays !== charged) continue;
    const policy = await getActivePolicy(input.leaveTypeId, undefined, range.startDate);
    if (policy && (diffDays(today, range.startDate) < policy.minimumNoticeDays
      || (policy.maximumConsecutiveDays != null && charged > Number(policy.maximumConsecutiveDays)))) continue;
    const simulation = await simulateRequest(user, { ...range, leaveTypeId: input.leaveTypeId }, input.excludeRequestId);
    if (simulation.coverage.blocked || simulation.coverage.alerts.some((alert) => alert.level !== 'info')
      || simulation.balance?.sufficient === false) continue;
    // La simulation relit le contexte : un changement d'horaire ou de férié
    // pendant la recherche ne doit pas produire un faux « même décompte ».
    if (simulation.duration.chargedDays !== charged) continue;
    if (leaveType.requiresBalance && policy?.reserveOnSubmit === false) {
      let sufficient = true;
      for (const { year, quantity } of simulation.perYear) {
        const { summary, pendingUnreserved } = await readAnnualBalance(year);
        if (!checkSufficiency(summary, quantity + pendingUnreserved, {
          balanceRequired: policy.balanceRequired,
          allowNegative: policy.allowNegative,
          negativeLimit: Number(policy.negativeLimit ?? 0),
        }).ok) {
          sufficient = false;
          break;
        }
      }
      if (!sufficient) continue;
    }
    results.push({ ...range, chargedDays: charged, minimumAvailable: simulation.coverage.worst?.available ?? null });
    if (results.length === 3) break;
  }
  return results;
}
