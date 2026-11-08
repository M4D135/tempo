import { checkPermission } from '@/server/acl/engine';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { getMessagingEnabled } from '@/server/services/messages';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { getMessagesWith } from '@/server/services/messages';
import { ConversationView } from './conversation-view';

export const metadata: Metadata = { title: 'Conversation' };

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const user = await requirePageUser();
  const canSend = await getMessagingEnabled(user.organizationId) && await checkPermission(user.id, 'message.send');

  const otherUser = await db.user.findFirst({
    where: { id, organizationId: user.organizationId },
    select: {
      id: true,
      status: true,
      firstName: true,
      lastName: true,
      displayName: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
      role: true,
      organization: {
        select: { _count: { select: { aclRoles: true } } },
      },
      roleAssignments: {
        where: { role: { organizationId: user.organizationId } },
        select: { role: { select: { name: true } } },
      },
    },
  });
  if (!otherUser) notFound();

  const messages = await getMessagesWith(user, id);
  if (otherUser.status !== 'ACTIVE' && messages.length === 0) notFound();
  const lastMessage = messages[messages.length - 1];
  const roleSummary = otherUser.roleAssignments.length > 0
    ? otherUser.roleAssignments.map((assignment) => assignment.role.name).join(' · ')
    : otherUser.organization._count.aclRoles === 0 && otherUser.role === 'ADMIN'
      ? 'Administration'
      : 'Collaborateur';

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader
        title={otherUser.displayName ?? `${otherUser.firstName} ${otherUser.lastName}`}
        subtitle={roleSummary}
      />
      <ConversationView
        key={`${messages.length}:${lastMessage?.id ?? 'empty'}`}
        canSend={canSend && otherUser.status === 'ACTIVE'}
        messages={messages}
        otherUserId={id}
        userId={user.id}
        timeZone={user.timezone}
        otherName={otherUser.displayName ?? `${otherUser.firstName} ${otherUser.lastName}`}
        otherEmoji={otherUser.avatarEmoji}
        otherColor={otherUser.avatarColor ?? undefined}
        otherImageUrl={otherUser.avatarImage ? `/avatars/${otherUser.id}` : null}
        otherZoom={otherUser.avatarZoom}
        otherOffsetX={otherUser.avatarOffsetX}
        otherOffsetY={otherUser.avatarOffsetY}
      />
    </div>
  );
}
