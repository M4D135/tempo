import { cache } from 'react';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import type { FeatureKey, FeatureState } from '@/server/domain/feature-configuration';
import { getFeatureStates } from './feature-configuration';
import { listActiveTeamIdsForUserPeriod } from './team-scope';
import { managedOrEditorTeamsWhere } from './team-assignment';
import { forbidden } from './errors';
import { buildAccessibleCalendarTeamsWhere } from './calendar-page-access';
import { canPilot, hasOrganizationWideScope } from '@/server/acl/pilotage';
import { getPersonalFeatureState } from './personal-features';

/** Agrégation de visibilité seulement : chaque page et écriture garde ses contrôles propres. */
export const getActorFeatureAccess = cache(async (actor: SafeUser) => {
  if (actor.status !== 'ACTIVE' || actor.deletedAt) throw forbidden('Compte inactif.');
  const permissions = await getEffectivePermissions(actor.id);
  const today = todayISO(actor.timezone);
  const canManageAll = permissions.has('team.manage');
  const canManageAssigned = permissions.has('coverage.rule.manage.assigned');
  const canReadAll = permissions.has('calendar.view.all') || hasOrganizationWideScope(permissions);
  const canReadTeams = canReadAll || permissions.has('calendar.view.team') || canPilot(permissions);
  const [personalTeamIds, managedTeams, readableTeams] = await Promise.all([
    listActiveTeamIdsForUserPeriod({ organizationId: actor.organizationId, userId: actor.id, period: { start: today, end: today } }),
    canManageAll || canManageAssigned ? db.team.findMany({
      where: { organizationId: actor.organizationId, active: true, ...(canManageAll ? {} : managedOrEditorTeamsWhere(actor.id)) },
      select: { id: true, name: true }, orderBy: { name: 'asc' },
    }) : Promise.resolve([]),
    canReadTeams ? db.team.findMany({
      where: buildAccessibleCalendarTeamsWhere(actor, canReadAll ? 'ALL' : 'TEAM', { start: today, end: today }),
      select: { id: true, name: true }, orderBy: { name: 'asc' },
    }) : Promise.resolve([]),
  ]);
  const availableTeamIds = [...new Set([...personalTeamIds, ...managedTeams.map((team) => team.id), ...readableTeams.map((team) => team.id)])];
  const [states, personalState] = await Promise.all([
    getFeatureStates(actor.organizationId, availableTeamIds),
    getPersonalFeatureState(actor.organizationId, actor.id),
  ]);
  const aggregate = (teamIds: string[], fallback?: FeatureState) => Object.fromEntries(
    (Object.keys(states.organization.enabled) as FeatureKey[]).map((key) => [key,
      teamIds.length ? teamIds.some((teamId) => states.teams[teamId]?.enabled[key] === true) : fallback?.enabled[key] === true,
    ]),
  ) as Record<FeatureKey, boolean>;
  return {
    organization: states.organization.enabled,
    personal: personalState.enabled,
    personalTeams: aggregate(personalTeamIds, states.organization),
    managed: aggregate(managedTeams.map((team) => team.id)),
    available: aggregate(availableTeamIds, states.organization),
    teamStates: states.teams,
    personalTeamIds,
    managedTeams,
    readableTeams,
    canManageOrganization: permissions.has('user.manage'),
  };
});
