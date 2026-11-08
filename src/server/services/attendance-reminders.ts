import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { AttendanceError, attendanceWorkDate } from '@/server/domain/attendance';
import { attendanceReminderEligibility } from '@/server/domain/attendance-reminders';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';
import { getFeatureState, lockFeatureConfiguration } from './feature-configuration';
import { lockTeamOperations } from './team-operations-lock';
import { teamReminderCandidates } from './attendance-latest';
import { withSerializable } from './transactions';
import { notify } from './notify';
import { audit } from './audit';
import { DomainError } from './errors';

export interface AttendanceReminderResult { sent: number; skipped: number; errors: number }
const empty = (): AttendanceReminderResult => ({ sent: 0, skipped: 0, errors: 0 });
function bounded<T>(values: T[], max: number) { if (values.length > max) throw new DomainError('attendance_reminder_limit', 'Le périmètre de rappels dépasse la limite de traitement.', 422); return values; }
const dayKey = (row: { userId: string; workDate: string }) => `${row.userId}:${row.workDate}`;
function grouped<T>(rows: readonly T[], key: (row: T) => string) { const map = new Map<string, T[]>(); for (const row of rows) { const id = key(row); const values = map.get(id) ?? []; values.push(row); map.set(id, values); } return map; }
function logReminderError(organizationId: string, teamId: string, error: unknown) {
  // Cause et équipe uniquement ; jamais le motif ni les données de la personne.
  const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
  console.error(JSON.stringify({ job: 'attendance.reminders', organizationId, teamId, error: String(detail.name ?? 'Error'), code: detail.code === undefined ? null : String(detail.code) }));
}

export async function runAttendanceRemindersForOrganization(organizationId: string, now = new Date()): Promise<AttendanceReminderResult> {
  const result = empty();
  const teams = bounded(await db.team.findMany({ where: { organizationId, active: true, attendancePolicies: { some: { reminderEnabled: true } } }, select: { id: true } }), 1000);
  for (const team of teams) {
    try {
      const outcome = await withSerializable(async (tx) => {
        await lockFeatureConfiguration(tx, organizationId);
        const features = await getFeatureState(organizationId, { teamId: team.id }, tx);
        if (!features.enabled.attendance || !features.enabled.attendance_web) return { ...empty(), skipped: 1 };
        // Constat P3 : dernier pointage par personne en SQL, sans relire
        // l'historique ; seuls les candidats sont verrouillés, avec les verrous
        // habituels du pointage, avant de décider une relance.
        const candidates = bounded(await teamReminderCandidates(tx, { organizationId, teamId: team.id, limit: 501 }), 500);
        if (!candidates.length) return { ...empty(), skipped: 1 };
        const ids = candidates.map((row) => row.userId);
        await lockTeamOperations(tx, organizationId, team.id, ids);
        const definition = await tx.team.findFirst({ where: { id: team.id, organizationId, active: true }, select: { name: true, managerId: true, ruleEditors: { where: { role: { in: ['OWNER', 'DEPUTY'] } }, select: { userId: true } } } });
        if (!definition) return { ...empty(), skipped: 1 };
        const policies = bounded(await tx.teamAttendancePolicy.findMany({ where: { organizationId, teamId: team.id }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }], take: 1001 }), 1000);
        const rule = policies.find((policy) => policy.effectiveFrom <= attendanceWorkDate(now.getTime(), policy.timeZone, policy.workDayStartMinutes));
        if (!rule?.reminderEnabled || !rule.attendanceEnabled || !rule.webClockEnabled) return { ...empty(), skipped: 1 };
        const dayScopes = candidates.map((row) => ({ userId: row.userId, workDate: row.workDate }));
        const [raw, corrections, shifts, recipients] = await Promise.all([
          tx.attendancePunch.findMany({ where: { organizationId, teamId: team.id, OR: dayScopes }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: 50_001 }),
          tx.attendanceCorrection.findMany({ where: { organizationId, teamId: team.id, OR: dayScopes, status: { in: ['APPROVED', 'PENDING'] } }, orderBy: [{ reviewedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: 50_001 }),
          tx.teamShift.findMany({ where: { organizationId, teamId: team.id, userId: { in: ids }, active: true, draft: { organizationId, teamId: team.id, status: 'PUBLISHED' }, OR: dayScopes.map((scope) => ({ userId: scope.userId, date: scope.workDate })) }, select: { userId: true, date: true, startsAt: true, endsAt: true }, take: 50_001 }),
          tx.user.findMany({ where: { organizationId, id: { in: [...ids, ...[definition.managerId, ...definition.ruleEditors.map((editor) => editor.userId)].filter((id): id is string => !!id)] }, status: 'ACTIVE', deletedAt: null, notifyReminders: true }, select: { id: true } }),
        ]);
        bounded(raw, 50_000); bounded(corrections, 50_000); bounded(shifts, 50_000);
        const rawMap = grouped(raw, dayKey); const correctionMap = grouped(corrections, dayKey); const shiftMap = grouped(shifts, (shift) => dayKey({ userId: shift.userId, workDate: shift.date }));
        const allowed = new Set(recipients.map((person) => person.id));
        const managerIds: string[] = [];
        for (const id of [...new Set([definition.managerId, ...definition.ruleEditors.map((editor) => editor.userId)].filter((id): id is string => !!id))]) {
          if (!allowed.has(id)) continue;
          const permissions = await getFreshEffectivePermissions(id);
          if (permissions?.has('team.manage') || permissions?.has('coverage.rule.manage.assigned')) managerIds.push(id);
        }
        const outcome = empty();
        for (const candidate of candidates) {
          const key = dayKey(candidate); const dayRaw = bounded(rawMap.get(key) ?? [], 512); const dayCorrections = bounded(correctionMap.get(key) ?? [], 100);
          const approved = dayCorrections.find((correction) => correction.status === 'APPROVED');
          let points: ReturnType<typeof resolveAttendancePoints>;
          try {
            points = resolveAttendancePoints(dayRaw.map((point) => ({ id: point.id, kind: point.kind, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() })), approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt?.getTime() ?? null } : null);
          } catch (error) {
            if (!(error instanceof AttendanceError)) throw error;
            outcome.errors++;
            logReminderError(organizationId, team.id, error);
            continue;
          }
          const planned = shiftMap.get(key) ?? [];
          const eligible = attendanceReminderEligibility({ points, rule, now: now.getTime(), pendingCorrection: dayCorrections.some((correction) => correction.status === 'PENDING'), plannedEndAt: planned.length ? Math.max(...planned.map((shift) => shift.endsAt.getTime())) : null });
          if (!eligible) { outcome.skipped++; continue; }
          const targetIds = [...(allowed.has(candidate.userId) ? [candidate.userId] : []), ...(eligible.manager ? managerIds.filter((id) => id !== candidate.userId) : [])];
          for (const userId of targetIds) {
            const own = userId === candidate.userId;
            const sent = await notify({ organizationId, userId, type: own ? 'attendance_open_reminder' : 'attendance_open_escalation',
              title: own ? 'Une sortie reste à vérifier' : 'Une session de l’équipe reste à vérifier',
              body: eligible.fallback
                ? `${definition.name} · journée du ${candidate.workDate}. La session est ouverte depuis plus de 10 heures et aucun service n’est publié. Vérifiez la chronologie avant de la corriger.`
                : `${definition.name} · service du ${candidate.workDate}. Le service prévu est terminé ; la session reste ouverte dans Tempo. Vérifiez la chronologie avant de la corriger.`,
              actionUrl: `/pointage?${new URLSearchParams({ teamId: team.id, date: candidate.workDate, ...(own ? {} : { userId: candidate.userId }) })}`,
              sourceKey: `attendance:open:${team.id}:${candidate.userId}:${eligible.sessionStart}:${userId}`,
            }, tx);
            if (sent === 'created') outcome.sent++; else outcome.skipped++;
          }
        }
        if (outcome.sent) await audit({ organizationId, action: 'attendance.reminder.sent', subjectType: 'Team', subjectId: team.id, data: { sent: outcome.sent } }, tx);
        return outcome;
      });
      result.sent += outcome.sent; result.skipped += outcome.skipped; result.errors += outcome.errors;
    } catch (error) {
      result.errors++;
      logReminderError(organizationId, team.id, error);
    }
  }
  return result;
}

export async function runAttendanceReminders({ now = new Date() }: { now?: Date } = {}): Promise<AttendanceReminderResult> {
  const organizations = await db.organization.findMany({ where: { attendancePolicies: { some: { reminderEnabled: true } } }, select: { id: true } });
  const result = empty();
  for (const organization of organizations) { const next = await runAttendanceRemindersForOrganization(organization.id, now); result.sent += next.sent; result.skipped += next.skipped; result.errors += next.errors; }
  return result;
}
