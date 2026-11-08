import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { listAttendanceManagedTeams, requireAttendanceManager } from './attendance-access';
import { attendanceWorkDate } from '@/server/domain/attendance';
import { DomainError } from './errors';

/** Paramètres du pointage web pour les seules équipes effectivement gérées. */
export async function getAttendanceAdmin(actor: SafeUser) {
  const teams = await listAttendanceManagedTeams(actor);
  const policies = await db.teamAttendancePolicy.findMany({
    where: { organizationId: actor.organizationId, teamId: { in: teams.map((team) => team.id) } },
    orderBy: { version: 'desc' },
    distinct: ['teamId'],
    select: {
      id: true, teamId: true, version: true, effectiveFrom: true, timeZone: true,
      attendanceEnabled: true, webClockEnabled: true,
      workDayStartMinutes: true, attendanceToleranceMinutes: true, reminderEnabled: true, reminderDelayMinutes: true, reminderQuietStartMinutes: true, reminderQuietEndMinutes: true, reminderManagerEscalationMinutes: true,
    },
  });
  return { teams, policies };
}

/** L'historique n'est chargé que pour l'équipe sélectionnée et autorisée. */
export async function getAttendancePolicyHistory(actor: SafeUser, teamId: string, now = new Date()) {
  await requireAttendanceManager(actor, teamId);
  const revisions = await db.teamAttendancePolicy.findMany({
    where: { organizationId: actor.organizationId, teamId },
    orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
    take: 1001,
    select: { id: true, version: true, effectiveFrom: true, timeZone: true, attendanceEnabled: true,
      webClockEnabled: true, workDayStartMinutes: true, attendanceToleranceMinutes: true, reminderEnabled: true, reminderDelayMinutes: true, reminderQuietStartMinutes: true, reminderQuietEndMinutes: true, reminderManagerEscalationMinutes: true },
  });
  if (revisions.length > 1000) throw new DomainError('policy_limit', 'Trop de révisions de pointage. Contactez un administrateur.');
  const current = revisions.find((revision) => revision.effectiveFrom <= attendanceWorkDate(now.getTime(), revision.timeZone, revision.workDayStartMinutes)) ?? null;
  const lastReminder = await db.auditEvent.findFirst({ where: { organizationId: actor.organizationId, action: 'attendance.reminder.sent', subjectType: 'Team', subjectId: teamId }, select: { createdAt: true }, orderBy: { createdAt: 'desc' } });
  return { current, lastReminderAt: lastReminder?.createdAt.toISOString() ?? null, revisions: revisions.map((revision) => ({ ...revision,
    status: revision.id === current?.id ? 'CURRENT' as const
      : revision.effectiveFrom > attendanceWorkDate(now.getTime(), revision.timeZone, revision.workDayStartMinutes) ? 'FUTURE' as const : 'PAST' as const,
  })) };
}
