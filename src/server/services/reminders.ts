import { periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from './leave-period';
import { getFeatureStates } from './feature-configuration';
import { db } from '@/server/db';
import { addDays, diffDays, todayISO } from '@/lib/dates';
import { permissionArrayContains } from '@/server/acl/json-filter';
import { generateTeamEventOccurrences } from '@/server/domain/team-events';
import { userBelongsToTeamWhere } from '@/server/services/team-scope';
import { audit } from './audit';
import { notify } from './notify';
import { approvalReminderLevel } from '@/server/domain/email-outbox';
import { DECISION_REMINDERS, REMINDER_STATUSES, decisionWaitingSince, decisionReminderType, type ReminderStatus } from '@/server/domain/decision-reminders';
import { getFreshEffectivePermissions } from '@/server/acl/engine';

export interface ReminderRunResult {
  sent: number;
  skipped: number;
  errors: number;
}

function dateInTimezone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export async function runRemindersForOrganization(
  organizationId: string,
  now = new Date(),
): Promise<ReminderRunResult> {
  const org = await db.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: {
      timezone: true,
    },
  });
  const result: ReminderRunResult = { sent: 0, skipped: 0, errors: 0 };
  const today = dateInTimezone(now, org.timezone);

  const send = async (input: Parameters<typeof notify>[0], enabled = true) => {
    if (!enabled) {
      result.skipped++;
      return;
    }
    try {
      const outcome = await notify({ ...input, organizationId });
      if (outcome === 'created') result.sent++;
      else result.skipped++;
    } catch {
      result.errors++;
    }
  };

  const steps = await db.approvalStep.findMany({
    where: { status: 'PENDING', approver: { organizationId },
      leaveRequest: { status: { in: [...REMINDER_STATUSES] }, organizationId } },
    include: {
      approver: { select: { id: true, notifyReminders: true, managerId: true } },
      leaveRequest: {
        select: {
          id: true,
          userId: true,
          status: true,
          version: true,
          submittedAt: true,
          events: { where: { type: { in: ['cancellation_requested', 'shorten_requested'] } }, select: { type: true, createdAt: true } },
          user: { select: { firstName: true, lastName: true } },
          approvalSteps: { where: { status: 'APPROVED', actedAt: { not: null } }, select: { sequence: true, actedAt: true } },
        },
      },
    },
  });
  const currentSequence = new Map<string, number>();
  for (const step of steps) {
    if (step.requestVersion !== step.leaveRequest.version) continue;
    currentSequence.set(step.leaveRequest.id, Math.min(currentSequence.get(step.leaveRequest.id) ?? Infinity, step.sequence));
  }
  for (const step of steps) {
    if (step.requestVersion !== step.leaveRequest.version || step.approver.id === step.leaveRequest.userId) continue;
    if (step.sequence !== currentSequence.get(step.leaveRequest.id)) continue;
    const status = step.leaveRequest.status as ReminderStatus;
    const policy = DECISION_REMINDERS[status];
    const waitingSince = decisionWaitingSince({ status, submittedAt: step.leaveRequest.submittedAt,
      sequence: step.sequence, events: step.leaveRequest.events, approvedSteps: step.leaveRequest.approvalSteps });
    if (!waitingSince) { result.skipped++; continue; }
    const submitted = dateInTimezone(waitingSince, org.timezone);
    const age = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${submitted}T00:00:00Z`)) / 86_400_000);
    const level = approvalReminderLevel(age);
    if (level) {
      await send({
        userId: step.approver.id,
        type: decisionReminderType(status, level),
        title: `${policy.label} en attente depuis au moins ${level === 'J2' ? 2 : 5} jours`,
        body: `${step.leaveRequest.user.firstName} ${step.leaveRequest.user.lastName} attend votre décision.`,
        actionUrl: `/validations/${step.leaveRequest.id}`,
        emailRequestId: step.leaveRequest.id,
        sourceKey: `reminder:approval:${step.id}:${level}`,
      }, step.approver.notifyReminders);
      // Escalade J+5 vers les porteurs de request.approve.any, qui peuvent
      // lire et décider ; le N+2 sans ce droit obtenait un 404 (constat L5).
      if (level === 'J5') {
        const deciders = await db.user.findMany({
          where: { organizationId, status: 'ACTIVE', deletedAt: null, id: { notIn: [step.approver.id, step.leaveRequest.userId] },
            OR: [{ isSuperAdmin: true }, { roleAssignments: { some: { role: { organizationId, permissions: { array_contains: permissionArrayContains('request.approve.any') } } } } },
              { permissionOverrides: { some: { permission: 'request.approve.any', effect: 'ALLOW' } } }] },
          select: { id: true, notifyReminders: true },
        });
        for (const decider of deciders) {
          if (!(await getFreshEffectivePermissions(decider.id))?.has('request.approve.any')) { result.skipped++; continue; }
          await send({
            userId: decider.id,
            type: decisionReminderType(status, level, true),
            title: `${policy.label} en attente depuis au moins 5 jours`,
            body: 'Une demande attend une décision ; vous pouvez la traiter.',
            actionUrl: `/validations/${step.leaveRequest.id}`,
            emailRequestId: step.leaveRequest.id,
            sourceKey: `reminder:escalation:${step.id}:J5:${decider.id}`,
          }, decider.notifyReminders);
        }
      }
    }
  }

  const tomorrow = addDays(today, 1);
  const requests = await db.leaveRequest.findMany({
    where: { organizationId, status: 'APPROVED', startDate: tomorrow },
    include: {
      leaveType: { select: { privacyLevel: true } },
      user: {
        select: {
          firstName: true,
          lastName: true,
          managerId: true,
          primaryTeam: { select: { managerId: true } },
        },
      },
    },
  });
  for (const request of requests) {
    const name = `${request.user.firstName} ${request.user.lastName}`;
    const recipients = new Set(
      [request.backupUserId, request.user.managerId, request.user.primaryTeam?.managerId].filter(
        (id): id is string => Boolean(id),
      ),
    );
    for (const userId of recipients) {
      await send({
        userId,
        emailRequestId: request.id,
        type: 'reminder_leave_j1',
        title: 'Absence demain',
        body: `${name} sera absent demain.`,
        actionUrl: `/demandes/${request.id}`,
        sourceKey: `reminder:leave:${request.id}:${userId}:J1`,
      });
    }
  }

  const reminderOptions = await db.teamEventReminderOption.findMany({
    where: {
      organizationId,
      active: true,
    },
    select: { id: true, daysBefore: true },
  });
  const reminderTargets = new Map(
    reminderOptions.map((option) => [
      option.id,
      addDays(today, option.daysBefore),
    ]),
  );
  const lastReminderTarget = reminderOptions.reduce(
    (latest, option) => {
      const target = reminderTargets.get(option.id)!;
      return target > latest ? target : latest;
    },
    today,
  );
  const teamEvents = reminderOptions.length === 0
    ? []
    : await db.teamEvent.findMany({
      where: {
        organizationId,
        reminderOptionId: { in: reminderOptions.map((option) => option.id) },
        startDate: { lte: lastReminderTarget },
        team: {
          organizationId,
          active: true,
        },
        OR: [
          {
            recurrence: 'NONE',
            startDate: { gte: today },
          },
          {
            recurrence: { not: 'NONE' },
            OR: [
              { recurrenceUntil: null },
              { recurrenceUntil: { gte: today } },
            ],
          },
        ],
      },
      select: {
        id: true,
        teamId: true,
        title: true,
        startDate: true,
        endDate: true,
        startPart: true,
        endPart: true,
        recurrence: true,
        recurrenceInterval: true,
        recurrenceUntil: true,
        reminderOptionId: true,
        team: { select: { name: true } },
      },
    });
  const eventFeatures = await getFeatureStates(organizationId, [...new Set(teamEvents.map((event) => event.teamId))]);
  for (const event of teamEvents) {
    if (!eventFeatures.teams[event.teamId].enabled.team_events) continue;
    if (event.reminderOptionId === null) continue;
    const target = reminderTargets.get(event.reminderOptionId);
    if (!target) continue;

    let occurrence;
    try {
      occurrence = generateTeamEventOccurrences(
        event,
        { start: target, end: target },
      ).find((candidate) => candidate.startDate === target);
    } catch {
      result.errors++;
      continue;
    }
    if (!occurrence) continue;

    let recipients;
    try {
      recipients = await db.user.findMany({
        where: {
          organizationId,
          status: 'ACTIVE',
          ...userBelongsToTeamWhere(event.teamId, {
            start: occurrence.startDate,
            end: occurrence.startDate,
          }),
        },
        select: {
          id: true,
          notifyReminders: true,
        },
      });
    } catch {
      result.errors++;
      continue;
    }
    const actionParams = new URLSearchParams({
      mois: occurrence.startDate.slice(0, 7),
      equipe: event.teamId,
      jour: occurrence.startDate,
    });
    for (const recipient of recipients) {
      await send({
        userId: recipient.id,
        type: 'reminder_team_event',
        title: `Événement d’équipe : ${event.title}`,
        body: `${event.team.name} · ${occurrence.startDate}`,
        actionUrl: `/calendrier?${actionParams.toString()}`,
        sourceKey: `reminder:team-event:${event.id}:${occurrence.startDate}`,
      }, recipient.notifyReminders);
    }
  }

  await audit({
    organizationId,
    action: 'reminder.batch',
    subjectType: 'system',
    data: { date: today, ...result },
  });
  return result;
}

/** Constat L4 : à partir du 1er octobre, chaque calendrier de fériés sans
 * aucun jour pour l'année suivante est signalé, une fois par calendrier et par
 * année, aux personnes qui gèrent les fériés : sans génération, les demandes
 * de cette année seront refusées (holiday_year_missing). */
export async function notifyMissingHolidayYears(organizationId: string, now = new Date()): Promise<ReminderRunResult> {
  const result: ReminderRunResult = { sent: 0, skipped: 0, errors: 0 };
  const today = todayISO('Europe/Paris', now);
  if (Number(today.slice(5, 7)) < 10) return result;
  const year = Number(today.slice(0, 4)) + 1;
  const calendars = await db.holidayCalendar.findMany({ where: { organizationId, holidays: { none: { date: { gte: `${year}-01-01`, lte: `${year}-12-31` } } } },
    select: { id: true, name: true } });
  if (!calendars.length) return result;
  const managers = await db.user.findMany({ where: { organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ isSuperAdmin: true },
    { roleAssignments: { some: { role: { organizationId, permissions: { array_contains: permissionArrayContains('holiday.manage') } } } } }] }, select: { id: true } });
  for (const calendar of calendars) for (const manager of managers) {
    const sent = await notify({ organizationId, userId: manager.id, type: 'holiday_year_missing',
      title: `Jours fériés ${year} à générer`,
      body: `Le calendrier « ${calendar.name} » ne contient encore aucun férié pour ${year} : les demandes de ${year} seront refusées tant qu’ils ne sont pas générés.`,
      actionUrl: '/admin/feries', sourceKey: `holiday-year-missing:${calendar.id}:${year}:${manager.id}` });
    if (sent === 'created') result.sent++; else result.skipped++;
  }
  return result;
}

/** Constat L6 (défaut F3) : à partir du 1er novembre, chaque type suivi en
 * solde dont aucun compte de l'année suivante n'a reçu de droit est signalé,
 * une fois par type et par année, aux personnes qui allouent les droits. */
export async function notifyUnfundedNextExercise(organizationId: string, now = new Date()): Promise<ReminderRunResult> {
  const result: ReminderRunResult = { sent: 0, skipped: 0, errors: 0 };
  const period = await organizationLeavePeriod(db, organizationId);
  const today = todayISO(period.timezone, now);
  const year = periodYearForDate(today, period.config) + 1;
  const nextStart = periodBoundsForYear(year, period.config).periodStart;
  if (diffDays(today, nextStart) > 61) return result;
  const types = await db.leaveType.findMany({ where: { organizationId, active: true, requiresBalance: true,
    balanceAccounts: { none: { periodStart: nextStart, transactions: { some: { type: { in: ['ALLOCATION', 'ACCRUAL', 'CARRYOVER', 'MIGRATION'] } } } } } },
    select: { id: true, label: true } });
  if (!types.length) return result;
  const allocators = await db.user.findMany({ where: { organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ isSuperAdmin: true },
    { roleAssignments: { some: { role: { organizationId, permissions: { array_contains: permissionArrayContains('balance.allocate') } } } } }] }, select: { id: true } });
  for (const type of types) for (const allocator of allocators) {
    const sent = await notify({ organizationId, userId: allocator.id, type: 'exercise_not_funded',
      title: `Droits ${year} à attribuer`,
      body: `Aucun droit ${year} n’est encore attribué pour « ${type.label} » : les demandes de ${year} seront refusées faute de solde. Si ce type s’acquiert chaque mois, vérifiez les acquisitions prévues à partir du ${nextStart}.`,
      actionUrl: '/admin/soldes', sourceKey: `exercise-not-funded:${type.id}:${year}:${allocator.id}` });
    if (sent === 'created') result.sent++; else result.skipped++;
  }
  return result;
}

export async function runAllReminders(now = new Date()): Promise<ReminderRunResult> {
  const orgs = await db.organization.findMany({ select: { id: true } });
  const total: ReminderRunResult = { sent: 0, skipped: 0, errors: 0 };
  for (const org of orgs) {
    for (const one of [await runRemindersForOrganization(org.id, now), await notifyMissingHolidayYears(org.id, now), await notifyUnfundedNextExercise(org.id, now)]) {
      total.sent += one.sent;
      total.skipped += one.skipped;
      total.errors += one.errors;
    }
  }
  return total;
}
