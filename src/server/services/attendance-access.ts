import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { forbidden, notFound } from './errors';
import { userBelongsToTeamWhere } from './team-scope';

type Client = Prisma.TransactionClient;

/** Accès administratif par les droits existants et la responsabilité effective
 * sur l’équipe ; le superadministrateur ne franchit jamais le tenant. */
export async function listAttendanceManagedTeams(actor: SafeUser, client: Client = db) {
  const activeActor = await client.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true },
  });
  if (!activeActor) return [];
  const permissions = await getFreshEffectivePermissions(actor.id);
  if (!permissions || (!permissions.has('team.manage') && !permissions.has('coverage.rule.manage.assigned'))) return [];
  return client.team.findMany({
    where: { organizationId: actor.organizationId, active: true,
      ...(permissions.has('team.manage') ? {} : { OR: [{ managerId: actor.id }, { ruleEditors: { some: { userId: actor.id, role: { in: ['OWNER', 'DEPUTY'] } } } }] }),
    },
    select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

/** `archivedTeamCorrection` : une correction en attente sur une équipe archivée
 * reste décidable par un porteur de `team.manage`. La liste des équipes gérées,
 * qui alimente les sélecteurs, et la garde d'appartenance ne changent pas. */
export async function requireAttendanceManager(actor: SafeUser, teamId: string, client: Client = db, options: { archivedTeamCorrection?: boolean } = {}) {
  const team = (await listAttendanceManagedTeams(actor, client)).find((item) => item.id === teamId);
  if (team) return team;
  if (options.archivedTeamCorrection) {
    const archived = await archivedTeamForCorrection(actor, teamId, client);
    if (archived) return archived;
  }
  throw forbidden('Vous ne pouvez pas administrer le pointage de cette équipe.');
}

/** Équipe archivée de l'organisation qui porte au moins une correction en
 * attente, si l'acteur actif détient `team.manage` ; sinon null. */
export async function archivedTeamForCorrection(actor: SafeUser, teamId: string, client: Client = db) {
  const activeActor = await client.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!activeActor || !(await getFreshEffectivePermissions(actor.id))?.has('team.manage')) return null;
  return client.team.findFirst({ where: { id: teamId, organizationId: actor.organizationId, active: false,
    attendanceCorrections: { some: { organizationId: actor.organizationId, status: 'PENDING' } } }, select: { id: true, name: true } });
}

export async function requireAttendanceMember(organizationId: string, teamId: string, userId: string, workDate: string, client: Client = db) {
  const team = await client.team.findFirst({ where: { id: teamId, organizationId, active: true }, select: { id: true, name: true } });
  if (!team) throw notFound('Équipe');
  const member = await client.user.findFirst({
    where: { id: userId, organizationId, status: 'ACTIVE', deletedAt: null,
      ...userBelongsToTeamWhere(teamId, { start: workDate, end: workDate }) },
    select: { id: true, firstName: true, lastName: true, timezone: true },
  });
  if (!member) throw forbidden('Le pointage nécessite un rattachement actif à cette équipe pour cette journée.');
  return { team, member };
}
