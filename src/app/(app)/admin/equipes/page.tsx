import type { Metadata } from 'next';
import Link from 'next/link';
import { Palette, UsersRound } from 'lucide-react';
import { db } from '@/server/db';
import { resolveAssignedRolePermissions } from '@/server/acl/engine';
import { Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { TeamManager } from './team-manager';
import { todayISO } from '@/lib/dates';
import { countUniqueTeamMemberIds } from '@/server/domain/team-membership';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';
import { personDisplayName } from '@/server/domain/person-name';
import { TeamAvatar } from '@/components/team-avatar';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Équipes' };

export default async function AdminTeamsPage() {
  const admin = await requirePagePermission('team.manage');
  const today = todayISO(admin.timezone);

  const [teams, managerCandidates, activePeople, aclRoleCount] = await Promise.all([
    db.team.findMany({
      where: { organizationId: admin.organizationId },
      orderBy: { name: 'asc' },
      include: {
        manager: {
          select: {
            id: true,
            organizationId: true,
            firstName: true,
            lastName: true,
            displayName: true,
          },
        },
        primaryMembers: {
          where: {
            organizationId: admin.organizationId,
            status: 'ACTIVE',
          },
          select: { id: true },
        },
        memberships: {
          where: {
            ...membershipOverlapsPeriodWhere({ start: today, end: today }),
            user: {
              organizationId: admin.organizationId,
              status: 'ACTIVE',
            },
          },
          select: { userId: true },
        },
        ruleEditors: {
          orderBy: [{ role: 'asc' }, { userId: 'asc' }],
          select: {
            userId: true,
            role: true,
            user: {
              select: {
                organizationId: true,
                firstName: true,
                lastName: true,
                displayName: true,
                status: true,
              },
            },
          },
        },
      },
    }),
    db.user.findMany({
      where: {
        organizationId: admin.organizationId,
        status: 'ACTIVE',
      },
      orderBy: { firstName: 'asc' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
        role: true,
        roleAssignments: {
          where: { role: { organizationId: admin.organizationId } },
          select: {
            role: {
              select: {
                organizationId: true,
                permissions: true,
                kind: true,
                level: true,
              },
            },
          },
        },
      },
    }),
    db.user.findMany({
      where: {
        organizationId: admin.organizationId,
        status: 'ACTIVE',
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      select: { id: true, firstName: true, lastName: true, displayName: true },
    }),
    db.aclRole.count({ where: { organizationId: admin.organizationId } }),
  ]);
  const managers = managerCandidates.filter((candidate) => (
    aclRoleCount === 0
      ? candidate.role === 'MANAGER'
      : resolveAssignedRolePermissions(
          admin.organizationId,
          candidate.roleAssignments.map((assignment) => assignment.role),
        ).has('request.approve.team')
  ));

  const serializedTeams = teams.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description ?? '',
    managerId: t.managerId,
    managerName: t.manager?.organizationId === admin.organizationId
      ? (t.manager.displayName ?? personDisplayName(t.manager.firstName, t.manager.lastName))
      : null,
    color: t.color,
    avatarKind: t.avatarKind,
    avatarValue: t.avatarValue,
    avatarZoom: t.avatarZoom,
    avatarOffsetX: t.avatarOffsetX,
    avatarOffsetY: t.avatarOffsetY,
    minimumAvailable: t.minimumAvailable,
    coverageThresholdType: t.coverageThresholdType,
    minimumAvailablePercent: t.minimumAvailablePercent,
    coverageMode: t.coverageMode,
    active: t.active,
    continuityOwner: t.ruleEditors
      .filter((editor) => editor.role === 'OWNER')
      .map((editor) => ({
        id: editor.userId,
        name: editor.user.displayName
          ?? personDisplayName(editor.user.firstName, editor.user.lastName),
        active: editor.user.organizationId === admin.organizationId
          && editor.user.status === 'ACTIVE',
      }))[0] ?? null,
    continuityDeputy: t.ruleEditors
      .filter((editor) => editor.role === 'DEPUTY')
      .map((editor) => ({
        id: editor.userId,
        name: editor.user.displayName
          ?? personDisplayName(editor.user.firstName, editor.user.lastName),
        active: editor.user.organizationId === admin.organizationId
          && editor.user.status === 'ACTIVE',
      }))[0] ?? null,
    memberCount: countUniqueTeamMemberIds(
      t.primaryMembers.map((member) => member.id),
      t.memberships.map((membership) => membership.userId),
    ),
  }));

  const managerOptions = managers.map((m) => ({
    id: m.id,
    name: m.displayName ?? personDisplayName(m.firstName, m.lastName),
  }));
  const continuityEditorOptions = activePeople.map((person) => ({
    id: person.id,
    name: person.displayName ?? personDisplayName(person.firstName, person.lastName),
  }));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Équipes"
        subtitle="Composition, responsables, continuité et seuils de chaque activité."
      />
      <TeamManager
        teams={serializedTeams}
        managers={managerOptions}
        continuityEditors={continuityEditorOptions}
      />
      {serializedTeams.length === 0 ? (
        <Card>
          <EmptyState
            title="Aucune équipe pour le moment"
            description="Créez votre première équipe ci-dessus — vous pourrez ensuite y rattacher les collaborateurs."
          />
        </Card>
      ) : (
        <div className="grid gap-4">
          {serializedTeams.map((team) => (
            <Card key={team.id} className="flex flex-col gap-3">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <TeamAvatar
                    teamId={team.id}
                    name={team.name}
                    color={team.color}
                    kind={team.avatarKind}
                    value={team.avatarValue}
                    zoom={team.avatarZoom}
                    offsetX={team.avatarOffsetX}
                    offsetY={team.avatarOffsetY}
                    size="md"
                  />
                  <h3 className="text-lg font-semibold text-fg">{team.name}</h3>
                  {!team.active && <Pill tone="neutral">Inactive</Pill>}
                </div>
                <span className="text-sm text-muted">Effectif : {team.memberCount}</span>
              </div>
              {team.description && <p className="text-sm text-muted">{team.description}</p>}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                <span>
                  <span className="text-faint">Responsable d’équipe : </span>
                  {team.managerName ?? <span className="text-faint italic">aucun</span>}
                </span>
                <span className="text-faint" aria-hidden>·</span>
                <span>
                  <span className="text-faint">Continuité : </span>
                  {team.continuityOwner?.name ?? <span className="text-faint italic">aucun référent</span>}
                  {team.continuityDeputy && (
                    <span className="text-muted">
                      {' '}· suppléant {team.continuityDeputy.name}
                    </span>
                  )}
                </span>
                <span className="text-faint" aria-hidden>·</span>
                <span className="inline-flex items-center gap-2">
                  <span className="text-faint">Couverture :</span>
                  <span className="tabular">
                    min {team.coverageThresholdType === 'PERCENT'
                      ? `${team.minimumAvailablePercent} %`
                      : team.minimumAvailable}
                  </span>
                  <Pill tone={team.coverageMode === 'BLOCK' ? 'danger' : team.coverageMode === 'WARN' ? 'warning' : 'neutral'}>
                    {team.coverageMode === 'BLOCK' ? 'Bloquer' : team.coverageMode === 'WARN' ? 'Avertir' : 'Désactivé'}
                  </Pill>
                </span>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Link href={`/admin/equipes/${team.id}/organisation`} className="press inline-flex h-9 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-fg hover:border-primary/40">
                  Organisation et horaires
                </Link>
                {team.active && <Link href={`/admin/equipes/${team.id}/configuration`} className="inline-flex h-9 items-center gap-2 rounded-control border border-primary/25 bg-primary-soft px-3 text-sm font-medium text-primary-ink">Configurer l’équipe</Link>}
                {team.active && <Link href={`/admin/equipes/${team.id}/rotations`} className="inline-flex h-9 items-center gap-2 rounded-control border border-primary/25 bg-primary-soft px-3 text-sm font-medium text-primary-ink">Groupes de rotation</Link>}
                <Link
                  href={`/admin/equipes/${team.id}`}
                  className="press inline-flex h-9 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-fg hover:border-primary/40"
                >
                  <UsersRound className="h-4 w-4 text-primary-ink" aria-hidden />
                  Gérer les membres
                </Link>
                <Link
                  href={`/admin/equipes/${team.id}/avatar`}
                  className="press inline-flex h-9 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-fg hover:border-primary/40"
                >
                  <Palette className="h-4 w-4 text-primary-ink" aria-hidden />
                  Personnaliser l’avatar
                </Link>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
