import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { RolesMatrix } from './roles-matrix';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Grades & responsabilités' };

export default async function RolesPage() {
  const admin = await requirePagePermission('role.manage');

  const [roles, users] = await Promise.all([
    db.aclRole.findMany({
      where: { organizationId: admin.organizationId },
      orderBy: [
        { kind: 'asc' },
        { level: 'desc' },
        { sortOrder: 'asc' },
      ],
      select: {
        id: true,
        name: true,
        description: true,
        icon: true,
        color: true,
        isSystem: true,
        sortOrder: true,
        kind: true,
        level: true,
        permissions: true,
        _count: { select: { assignments: true } },
      },
    }),
    db.user.findMany({
      where: { organizationId: admin.organizationId, status: 'ACTIVE' },
      orderBy: { firstName: 'asc' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
        email: true,
        avatarEmoji: true,
        avatarColor: true,
        role: true,
        isSuperAdmin: true,
        roleAssignments: {
          where: { role: { organizationId: admin.organizationId } },
          select: { roleId: true },
        },
      },
    }),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Grades & responsabilités"
        subtitle="Le grade le plus élevé définit les droits hiérarchiques ; les responsabilités application se cumulent."
      />
      <Link
        href="/admin"
        className="-mt-4 press inline-flex h-10 px-4 rounded-control bg-raised border border-line items-center gap-2 text-sm font-medium hover:bg-sunken"
      >
        <ArrowLeft className="h-4 w-4" /> Administration
      </Link>
      <RolesMatrix roles={roles} users={users} />
    </div>
  );
}
