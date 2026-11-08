import type { Metadata } from 'next';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { UserManager, type ManagedUser, type Option } from './user-manager';
import { todayISO } from '@/lib/dates';
import { roleForSystemSortOrder } from '@/server/acl/system-roles';
import { resolveAssignedRolePermissions } from '@/server/acl/engine';
import { personDisplayName } from '@/server/domain/person-name';
import { requirePageAllPermissions } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Utilisateurs' };

export default async function AdminUsersPage() {
  const admin = await requirePageAllPermissions(['user.manage', 'role.manage']);

  const [users, teams, schedules, sites, systemRoleCount] = await Promise.all([
    db.user.findMany({
      where: { organizationId: admin.organizationId, deletedAt: null },
      orderBy: [{ status: 'asc' }, { firstName: 'asc' }],
      include: {
        primaryTeam: true,
        site: { select: { name: true } },
        roleAssignments: {
          where: {
            role: {
              organizationId: admin.organizationId,
            },
          },
          select: {
            role: {
              select: {
                id: true,
                name: true,
                color: true,
                isSystem: true,
                sortOrder: true,
                kind: true,
                level: true,
                organizationId: true,
                permissions: true,
              },
            },
          },
        },
      },
    }),
    db.team.findMany({
      where: { organizationId: admin.organizationId, active: true },
      orderBy: { name: 'asc' },
    }),
    db.workSchedule.findMany({
      where: { organizationId: admin.organizationId, active: true },
      orderBy: { name: 'asc' },
    }),
    db.site.findMany({
      where: { organizationId: admin.organizationId, active: true },
      orderBy: { name: 'asc' },
    }),
    db.aclRole.count({
      where: { organizationId: admin.organizationId, isSystem: true },
    }),
  ]);

  const managed: ManagedUser[] = users.map((u) => {
    const assignedSystemRoles = u.roleAssignments
      .filter((assignment) => assignment.role.isSystem)
      .map((assignment) => roleForSystemSortOrder(assignment.role.sortOrder))
      .filter((role): role is ManagedUser['systemRoles'][number] => role !== null);
    const effectiveGrade = u.roleAssignments
      .map((assignment) => assignment.role)
      .filter((role) => role.kind === 'GRADE')
      .sort((left, right) => right.level - left.level || left.name.localeCompare(right.name, 'fr'))[0];
    const appRoles = u.roleAssignments
      .map((assignment) => assignment.role)
      .filter((role) => role.kind === 'APP')
      .map((role) => ({ id: role.id, name: role.name, color: role.color }));
    return {
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      birthDate: u.birthDate,
      birthdayVisible: u.birthdayVisible,
      autoApprove: u.autoApprove,
      temporaryContract: u.temporaryContract,
      name: u.displayName ?? personDisplayName(u.firstName, u.lastName),
      systemRoles: assignedSystemRoles.length > 0
        ? assignedSystemRoles
        : systemRoleCount === 0 ? [u.role] : [],
      effectiveGrade: effectiveGrade
        ? {
            id: effectiveGrade.id,
            name: effectiveGrade.name,
            level: effectiveGrade.level,
            color: effectiveGrade.color,
          }
        : systemRoleCount === 0 && (u.role === 'EMPLOYEE' || u.role === 'MANAGER')
          ? {
              id: `legacy-${u.role}`,
              name: u.role === 'MANAGER' ? 'Manager' : 'Employé',
              level: u.role === 'MANAGER' ? 50 : 10,
              color: '#5B5BD6',
            }
          : null,
      appRoles,
      status: u.status,
      teamName: u.primaryTeam?.name ?? null,
      siteName: u.site?.name ?? null,
      primaryTeamId: u.primaryTeamId,
      managerId: u.managerId,
      workScheduleId: u.workScheduleId,
      siteId: u.siteId,
      avatarEmoji: u.avatarEmoji,
      avatarColor: u.avatarColor,
      hasImage: !!u.avatarImage,
      avatarZoom: u.avatarZoom,
      avatarOffsetX: u.avatarOffsetX,
      avatarOffsetY: u.avatarOffsetY,
      isSuperAdmin: u.isSuperAdmin,
      mustChangePassword: u.mustChangePassword,
    };
  });

  const managerOptions: Option[] = users
    .filter((u) =>
      u.status === 'ACTIVE'
      && (
        resolveAssignedRolePermissions(
          admin.organizationId,
          u.roleAssignments.map((assignment) => assignment.role),
        ).has('request.approve.team')
        || (systemRoleCount === 0 && u.role === 'MANAGER')
      ))
    .map((u) => ({
      id: u.id,
      label: u.displayName ?? personDisplayName(u.firstName, u.lastName),
    }));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Utilisateurs"
        subtitle="Les accès globaux et les responsabilités d’équipe sont indépendants et peuvent se cumuler."
      />
      <UserManager
        users={managed}
        canManageSuperAdmins={admin.isSuperAdmin}
        teams={teams.map((t) => ({ id: t.id, label: t.name }))}
        managers={managerOptions}
        schedules={schedules.map((s) => ({ id: s.id, label: s.name }))}
        sites={sites.map((s) => ({ id: s.id, label: s.name }))}
        today={todayISO(admin.timezone)}
      />
    </div>
  );
}
