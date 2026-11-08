import { planningSettingsAt, type TeamPlanningRevision } from '@/server/domain/team-planning';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { managedOrEditorTeamsWhere } from './team-assignment';
import { getPersonalAttendanceCurrent } from './attendance';

export async function getMyOperations(actor: SafeUser) {
  const [shifts, exchanges, clock] = await Promise.all([
    db.teamShift.findMany({ where: { organizationId: actor.organizationId, userId: actor.id,
      active: true, endsAt: { gt: new Date() }, team: { active: true, organizationId: actor.organizationId }, draft: { status: 'PUBLISHED' } },
      orderBy: { startsAt: 'asc' }, take: 4,
      select: { id: true, teamId: true, date: true, startsAt: true, endsAt: true, timeZone: true, positionCode: true, draft: { select: { settingsSnapshot: true } }, team: { select: { name: true } } } }),
    db.shiftSwapRequest.count({ where: { organizationId: actor.organizationId, recipientId: actor.id, status: 'PEER_PENDING',
      team: { active: true, organizationId: actor.organizationId },
      offeredShift: { active: true, startsAt: { gt: new Date() } }, requestedShift: { active: true, startsAt: { gt: new Date() } } } }),
    getPersonalAttendanceCurrent(actor),
  ]);
  return { shifts: shifts.map(({ draft, ...shift }) => {
    const settings = planningSettingsAt((draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] }).revisions, shift.date);
    return { ...shift, positionLabel: settings.positions.find((position) => position.code === shift.positionCode)?.label ?? shift.positionCode };
  }), exchanges, clock: clock && (clock.allowedKinds.length || clock.lastPoint || clock.state !== 'OUTSIDE') ? {
    teamId: clock.teamId, teamName: clock.teamName, workDate: clock.workDate,
    state: clock.state, lastPoint: clock.lastPoint, timeZone: clock.timeZone, asOf: clock.serverNow,
  } : null };
}

export async function getManagedOperations(actor: SafeUser) {
  const permissions = await getEffectivePermissions(actor.id);
  if (!permissions.has('team.manage') && !permissions.has('coverage.rule.manage.assigned')) return null;
  const teams = await db.team.findMany({ where: { organizationId: actor.organizationId, active: true,
    ...(permissions.has('team.manage') ? {} : managedOrEditorTeamsWhere(actor.id)) }, select: { id: true } });
  if (!teams.length) return null;
  const scope = { organizationId: actor.organizationId, teamId: { in: teams.map((team) => team.id) } };
  const [drafts, exchanges, corrections] = await Promise.all([
    db.teamPlanningDraft.count({ where: { ...scope, status: 'DRAFT' } }),
    db.shiftSwapRequest.count({ where: { ...scope, status: 'MANAGER_PENDING', requesterId: { not: actor.id }, recipientId: { not: actor.id },
      offeredShift: { active: true, startsAt: { gt: new Date() } }, requestedShift: { active: true, startsAt: { gt: new Date() } } } }),
    db.attendanceCorrection.count({ where: { ...scope, status: 'PENDING', userId: { not: actor.id } } }),
  ]);
  return { drafts, exchanges, corrections };
}
