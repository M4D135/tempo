import { latestDatedRevision } from '@/lib/dated-revision';
import { requireFeatureEnabled } from './feature-configuration';
import type { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { todayISO } from '@/lib/dates';
import { parseTeamPlanningSettings, planningSettingsAt, type TeamPlanningRevision } from '@/server/domain/team-planning';
import { normalizeRotationApplication, normalizeRotationGroup, rotationApplicationOffset, rotationMembershipCovers, TeamRotationError,
  type ApplyTeamRotationGroupInput, type SaveTeamRotationGroupInput } from '@/server/domain/team-rotation-groups';
import { requirePlanningTeam } from './team-planning';
import { lockTeamOperations } from './team-operations-lock';
import { civilDateToStorage, storageDateToCivil } from './team-scope';
import { withSerializable } from './transactions';
import { audit } from './audit';
import { conflict, forbidden, notFound } from './errors';

export type { ApplyTeamRotationGroupInput, SaveTeamRotationGroupInput } from '@/server/domain/team-rotation-groups';
export { TeamRotationError } from '@/server/domain/team-rotation-groups';
type Actor = Pick<SafeUser, 'id' | 'organizationId' | 'timezone'>;
type Tx = Prisma.TransactionClient;
export interface TeamRotationGroupsWorkspace {
  team: { id: string; name: string }; configVersion: number; revisions: TeamPlanningRevision[];
  members: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; name: string; version: number; active: boolean; userIds: string[] }>;
  history: Array<{ id: string; groupId: string; groupName: string; groupVersion: number; configVersion: number;
    cycleCode?: string | null; cycleLabel?: string; startDate: string; endDate: string | null; firstCycleDay: number; offset: number; positionCode: string;
    userIds: string[]; assignmentCount: number; createdAt: string }>;
  historyTruncated: boolean;
}
const memberSelect = { id: true, primaryTeamId: true, firstName: true, lastName: true, displayName: true,
  memberships: { select: { teamId: true, startDate: true, endDate: true } } } as const;
const memberName = (user: { firstName: string; lastName: string; displayName: string | null }) => user.displayName ?? `${user.firstName} ${user.lastName}`;
function ensureLimit(rows: readonly unknown[], max: number, message: string) {
  if (rows.length > max) throw new TeamRotationError('rotation_limit', message);
}
async function configurations(actor: Actor, teamId: string, tx: Tx) {
  const rows = await tx.teamPlanningConfig.findMany({ where: { organizationId: actor.organizationId, teamId }, orderBy: { version: 'asc' }, take: 1001 });
  ensureLimit(rows, 1000, 'Trop de révisions de planning. Contactez un administrateur.');
  return { configVersion: rows.at(-1)?.version ?? 0, revisions: rows.map((row) => ({ version: row.version, effectiveFrom: row.effectiveFrom, settings: parseTeamPlanningSettings(row.settings) })) };
}
function snapshot(value: Prisma.JsonValue): { groupName: string; userIds: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.groupName !== 'string' || !Array.isArray(value.userIds)
    || value.userIds.length > 500 || value.userIds.some((id) => typeof id !== 'string')) throw new TeamRotationError('invalid_rotation_history', 'Cet historique de groupe nécessite une vérification.');
  return { groupName: value.groupName, userIds: value.userIds as string[] };
}

/** Administration seulement : aucun détail de groupe n’est exposé par une garde
 * calendrier. Les périodes consultées restent celles de l’équipe autorisée. */
export async function getTeamRotationGroups(actor: Actor, teamId: string): Promise<TeamRotationGroupsWorkspace> {
  return db.$transaction(async (tx) => {
    const access = await requirePlanningTeam(actor, teamId, 'manage', tx);
    const today = todayISO(actor.timezone);
    const [config, groups, members, history] = await Promise.all([
      configurations(actor, teamId, tx),
      tx.teamRotationGroup.findMany({ where: { organizationId: actor.organizationId, teamId }, select: { id: true, name: true, version: true, active: true, members: { select: { userId: true }, orderBy: { userId: 'asc' } } }, orderBy: [{ active: 'desc' }, { name: 'asc' }, { id: 'asc' }], take: 101 }),
      tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ primaryTeamId: teamId },
        { memberships: { some: { teamId, OR: [{ endDate: null }, { endDate: { gte: civilDateToStorage(today) } }] } } }] },
        select: { id: true, firstName: true, lastName: true, displayName: true }, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }], take: 501 }),
      tx.teamRotationApplication.findMany({ where: { organizationId: actor.organizationId, teamId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51 }),
    ]);
    ensureLimit(groups, 100, 'Cette équipe dépasse 100 groupes de rotation.');
    ensureLimit(members, 500, 'Cette équipe dépasse 500 personnes. Réduisez le périmètre des groupes.');
    return { team: { id: access.team.id, name: access.team.name }, ...config,
      groups: groups.map(({ members, ...group }) => ({ ...group, userIds: members.map((member) => member.userId) })),
      members: members.map((member) => ({ id: member.id, name: memberName(member) })),
      history: history.slice(0, 50).map((row) => { const saved = snapshot(row.snapshot); return {
        id: row.id, groupId: row.groupId, groupName: saved.groupName, groupVersion: row.groupVersion, configVersion: row.configVersion,
        cycleCode: row.cycleCode, cycleLabel: row.cycleCode ? latestDatedRevision(config.revisions, row.startDate, row.configVersion)?.settings.namedCycles?.find((cycle) => cycle.code === row.cycleCode)?.label ?? row.cycleCode : 'Cycle initial',
        startDate: row.startDate, endDate: row.endDate, firstCycleDay: row.firstCycleDay, offset: row.offset, positionCode: row.positionCode,
        userIds: saved.userIds, assignmentCount: saved.userIds.length, createdAt: row.createdAt.toISOString(),
      }; }), historyTruncated: history.length > 50 };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function saveTeamRotationGroup(actor: Actor, teamId: string, input: SaveTeamRotationGroupInput) {
  const value = normalizeRotationGroup(input);
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'rotation_groups', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id, ...value.userIds]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const existing = value.id ? await tx.teamRotationGroup.findFirst({ where: { id: value.id, organizationId: actor.organizationId, teamId }, include: { members: { select: { userId: true } } } }) : null;
    if (value.id && !existing) throw notFound('Groupe de rotation');
    if (existing && existing.version !== value.expectedVersion) throw conflict('stale_rotation_group', 'Le groupe a changé. Rechargez sa composition avant de continuer.');
    if (!existing && await tx.teamRotationGroup.count({ where: { organizationId: actor.organizationId, teamId } }) >= 100) throw new TeamRotationError('rotation_limit', 'Une équipe accepte au maximum 100 groupes de rotation.');
    const duplicate = await tx.teamRotationGroup.findFirst({ where: { organizationId: actor.organizationId, teamId, normalizedName: value.normalizedName, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true } });
    if (duplicate) throw conflict('rotation_group_name_used', 'Ce nom de groupe existe déjà dans cette équipe, y compris parmi les groupes archivés.');
    const people = await tx.user.findMany({ where: { id: { in: value.userIds }, organizationId: actor.organizationId,
      ...(value.active ? { status: 'ACTIVE', deletedAt: null } as const : {}),
      OR: [{ primaryTeamId: teamId }, { memberships: { some: { teamId } } },
        // L’archivage conserve les anciens membres transférés. Il ne permet
        // jamais d’introduire une nouvelle personne extérieure à l’équipe.
        ...(!value.active && existing ? [{ id: { in: existing.members.map((member) => member.userId) } }] : []),
      ] }, select: { id: true } });
    if (people.length !== value.userIds.length) throw forbidden('Chaque personne doit appartenir à cette équipe et disposer d’un compte actif pour un groupe actif.');
    const group = existing ? await tx.teamRotationGroup.update({ where: { id: existing.id }, data: { name: value.name, normalizedName: value.normalizedName, active: value.active, version: { increment: 1 } } })
      : await tx.teamRotationGroup.create({ data: { organizationId: actor.organizationId, teamId, name: value.name, normalizedName: value.normalizedName, active: value.active } });
    await tx.teamRotationGroupMember.deleteMany({ where: { groupId: group.id } });
    if (value.userIds.length) await tx.teamRotationGroupMember.createMany({ data: value.userIds.map((userId) => ({ groupId: group.id, userId })) });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: existing ? 'rotation_group.updated' : 'rotation_group.created', subjectType: 'TeamRotationGroup', subjectId: group.id,
      data: { teamId, version: group.version, active: group.active, userIds: value.userIds } }, tx);
    return { id: group.id, version: group.version };
  });
}

export async function applyTeamRotationGroup(actor: Actor, teamId: string, input: ApplyTeamRotationGroupInput) {
  const value = normalizeRotationApplication(input);
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'rotation_groups', { teamId });
    // Le roster est lu sous le verrou d’équipe avant de verrouiller ses membres.
    await lockTeamOperations(tx, actor.organizationId, teamId, []);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const group = await tx.teamRotationGroup.findFirst({ where: { id: value.groupId, organizationId: actor.organizationId, teamId }, include: { members: { orderBy: { userId: 'asc' } } } });
    if (!group) throw notFound('Groupe de rotation');
    if (group.version !== value.expectedVersion) throw conflict('stale_rotation_group', 'Le groupe a changé ou a déjà été appliqué. Rechargez sa composition.');
    if (!group.active) throw forbidden('Réactivez le groupe avant de l’appliquer à une période.');
    const userIds = group.members.map((member) => member.userId);
    if (!userIds.length) throw new TeamRotationError('empty_rotation_group', 'Ajoutez au moins une personne au groupe avant de l’appliquer.');
    ensureLimit(userIds, 500, 'Un groupe accepte au maximum 500 personnes.');
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id, ...userIds]);
    const config = await configurations(actor, teamId, tx);
    if (config.configVersion !== value.configVersion) throw conflict('stale_config', 'Les horaires ont changé. Rechargez le cycle avant d’appliquer le groupe.');
    const settings = planningSettingsAt(config.revisions, value.startDate);
    const offset = rotationApplicationOffset(value, config.revisions, todayISO(settings.timezone));
    const people = await tx.user.findMany({ where: { organizationId: actor.organizationId, id: { in: userIds }, status: 'ACTIVE', deletedAt: null }, select: memberSelect });
    if (people.length !== userIds.length) throw forbidden('La composition contient un compte désactivé ou indisponible. Mettez le groupe à jour.');
    for (const person of people) {
      if (!rotationMembershipCovers({ primaryTeamId: person.primaryTeamId,
        memberships: person.memberships.map((membership) => ({ teamId: membership.teamId, startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate) })) }, teamId, value.startDate, value.endDate))
        throw forbidden('Chaque personne doit être rattachée à cette équipe pendant toute la période, sans interruption. Ajustez les dates ou la composition du groupe.');
    }
    const overlap = await tx.teamCycleAssignment.findFirst({ where: { organizationId: actor.organizationId, teamId, userId: { in: userIds },
      ...(value.endDate ? { startDate: { lte: value.endDate } } : {}), OR: [{ endDate: null }, { endDate: { gte: value.startDate } }] }, select: { id: true } });
    if (overlap) throw conflict('overlapping_assignment', 'Au moins une personne possède déjà une affectation sur cette période. Terminez-la explicitement ou choisissez une autre période. Aucune affectation du groupe n’a été créée.');
    const update = await tx.teamRotationGroup.updateMany({ where: { id: group.id, organizationId: actor.organizationId, teamId, version: value.expectedVersion, active: true }, data: { version: { increment: 1 } } });
    if (update.count !== 1) throw conflict('stale_rotation_group', 'Le groupe a changé. Rechargez la page.');
    const application = await tx.teamRotationApplication.create({ data: { organizationId: actor.organizationId, teamId, groupId: group.id, groupVersion: group.version,
      configVersion: config.configVersion, startDate: value.startDate, endDate: value.endDate, firstCycleDay: value.firstCycleDay, offset, cycleCode: value.cycleCode || null, positionCode: value.positionCode,
      snapshot: { groupName: group.name, userIds }, createdById: actor.id } });
    await tx.teamCycleAssignment.createMany({ data: userIds.map((userId) => ({ organizationId: actor.organizationId, teamId, userId,
      startDate: value.startDate, endDate: value.endDate, offset, cycleCode: value.cycleCode || null, positionCode: value.positionCode, rotationApplicationId: application.id })) });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'rotation_group.applied', subjectType: 'TeamRotationApplication', subjectId: application.id,
      data: { teamId, groupId: group.id, groupVersion: group.version, configVersion: config.configVersion, startDate: value.startDate, endDate: value.endDate, firstCycleDay: value.firstCycleDay, offset, cycleCode: value.cycleCode || null, positionCode: value.positionCode, count: userIds.length } }, tx);
    return { applicationId: application.id, count: userIds.length, groupVersion: group.version + 1 };
  });
}
