import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { db } from '@/server/db';
import { Avatar, PageHeader } from '@/components/ui';
import { avatarPropsFor } from '@/lib/avatar';
import { getUserPermissionDetail } from '@/server/services/user-permissions';
import { PermissionOverridesEditor } from './permission-overrides-editor';
import { requirePageAllPermissions } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Permissions individuelles' };

export default async function UserPermissionsPage({
  params,
}: {
  params: Promise<{ userId: string }>;
}) {
  const admin = await requirePageAllPermissions(['user.manage', 'role.manage']);
  const { userId } = await params;

  let detail;
  try {
    detail = await getUserPermissionDetail(admin, userId);
  } catch {
    notFound();
  }
  const account = await db.user.findFirst({
    where: { id: userId, organizationId: admin.organizationId, deletedAt: null },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
    },
  });

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin/utilisateurs"
        backLabel="Utilisateurs"
        title="Permissions individuelles"
        subtitle="Autorisez ou refusez une fonctionnalité pour ce compte, indépendamment de ses rôles."
      />
      <div className="flex items-center gap-3 rounded-control border border-line bg-raised px-4 py-3">
        <Avatar
          {...avatarPropsFor({
            id: account?.id ?? userId,
            firstName: account?.firstName ?? '',
            lastName: account?.lastName ?? '',
            displayName: account?.displayName ?? null,
            avatarEmoji: account?.avatarEmoji ?? null,
            avatarColor: account?.avatarColor ?? null,
            avatarImage: account?.avatarImage ?? null,
            avatarZoom: account?.avatarZoom ?? 1,
            avatarOffsetX: account?.avatarOffsetX ?? 0,
            avatarOffsetY: account?.avatarOffsetY ?? 0,
          })}
          size="md"
        />
        <div className="min-w-0">
          <p className="font-medium leading-snug">{detail.user.name}</p>
          <p className="text-xs text-muted">{detail.user.email}</p>
        </div>
      </div>
      <PermissionOverridesEditor
        userId={detail.user.id}
        groups={detail.groups}
        overrideCount={detail.overrideCount}
      />
    </div>
  );
}
