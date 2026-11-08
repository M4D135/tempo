import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { getMessagingEnabled } from '@/server/services/messages';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { NewMessageForm } from './new-message-form';

export const metadata: Metadata = { title: 'Nouveau message' };

export default async function NewMessagePage() {
  const user = await requirePageUser();
  if (!(await getMessagingEnabled(user.organizationId))) redirect('/messagerie');

  const recipients = await db.user.findMany({
    where: { organizationId: user.organizationId, status: 'ACTIVE', id: { not: user.id } },
    orderBy: { firstName: 'asc' },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      email: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
    },
  });

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader title="Nouveau message" />
      <Link
        href="/messagerie"
        className="-mt-4 press inline-flex items-center gap-1 text-sm text-muted hover:text-fg font-medium"
      >
        <ArrowLeft className="h-4 w-4" /> Retour
      </Link>
      <NewMessageForm recipients={recipients} />
    </div>
  );
}
