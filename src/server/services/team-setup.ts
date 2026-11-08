import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { assertISODate } from '@/lib/dates';
import { assessTeamSetup } from '@/server/domain/team-setup';
import { parseTeamPlanningSettings } from '@/server/domain/team-planning';
import { requirePlanningTeam } from './team-planning';
import { getFeatureState } from './feature-configuration';
import { userBelongsToTeamWhere } from './team-scope';

export async function getTeamSetup(actor: SafeUser, teamId: string, date: string) {
  assertISODate(date);
  return db.$transaction(async (tx) => {
    const { team } = await requirePlanningTeam(actor, teamId, 'manage', tx);
    const [features, members, revisions, assignments, policies, published] = await Promise.all([
      getFeatureState(actor.organizationId, { teamId }, tx),
      tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, ...userBelongsToTeamWhere(teamId, { start: date, end: date }) }, select: { id: true, workScheduleId: true } }),
      tx.teamPlanningConfig.findMany({ where: { organizationId: actor.organizationId, teamId }, select: { version: true, effectiveFrom: true, settings: true } }),
      tx.teamCycleAssignment.findMany({ where: { organizationId: actor.organizationId, teamId, startDate: { lte: date }, OR: [{ endDate: null }, { endDate: { gte: date } }] }, select: { userId: true, startDate: true, endDate: true, cycleCode: true, positionCode: true } }),
      tx.teamAttendancePolicy.findMany({ where: { organizationId: actor.organizationId, teamId }, select: { version: true, effectiveFrom: true, attendanceEnabled: true, webClockEnabled: true, timeZone: true } }),
      tx.teamPlanningDraft.findFirst({ where: { organizationId: actor.organizationId, teamId, status: 'PUBLISHED', startDate: { lte: date }, endDate: { gte: date } }, select: { id: true } }),
    ]);
    return { team: { id: team.id, name: team.name }, features: features.enabled,
      ...assessTeamSetup({ date, features: features.enabled, members: members.map((member) => ({ id: member.id, hasWorkSchedule: member.workScheduleId !== null })), revisions: revisions.map((revision) => ({ ...revision, settings: parseTeamPlanningSettings(revision.settings) })), assignments, policies, hasPublishedWindow: !!published }) };
  }, { isolationLevel: 'RepeatableRead' });
}
