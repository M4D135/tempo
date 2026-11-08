import type { Metadata } from 'next';
import Link from 'next/link';
import { Mail, Plus, Send } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { Alert, Card, EmptyState, PageHeader } from '@/components/ui';
import { getConversations, getMessagingEnabled } from '@/server/services/messages';
import { InboxClient } from './inbox-client';
import { MessagingModuleToggle } from './module-toggle';

export const metadata: Metadata = { title: 'Messagerie' };

export default async function MessagingPage() {
  const user = await requirePageUser();
  const [messagingEnabled, canManageModule, canSend] = await Promise.all([
    getMessagingEnabled(user.organizationId),
    checkPermission(user.id, 'user.manage'),
    checkPermission(user.id, 'message.send'),
  ]);

  const [conversations, unreadCount] = await Promise.all([
    getConversations(user),
    db.message.count({
      where: {
        organizationId: user.organizationId,
        recipientId: user.id,
        readAt: null,
      },
    }),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Messagerie"
        subtitle="Échangez avec votre équipe et l'administration."
        actions={
          messagingEnabled && canSend && <Link
            href="/messagerie/envoyer"
            className="press inline-flex h-10 px-4 rounded-control bg-primary text-primary-fg items-center gap-2 text-sm font-medium"
          >
            <Plus className="h-4 w-4" /> Nouveau message
          </Link>
        }
      />

      {!messagingEnabled && <Alert level="info">La messagerie est désactivée. Vous pouvez consulter vos conversations et les marquer comme lues ; les nouveaux envois sont arrêtés.</Alert>}
      <MessagingModuleToggle enabled={messagingEnabled} canManage={canManageModule} />

      {unreadCount > 0 && (
        <Card className="p-4 text-sm flex items-center gap-2 text-primary-ink font-medium">
          <Mail className="h-4 w-4" />
          {unreadCount} message{unreadCount > 1 ? 's' : ''} non lu{unreadCount > 1 ? 's' : ''}
        </Card>
      )}

      {conversations.length === 0 ? (
        <EmptyState
          icon={<Send className="h-8 w-8 text-faint" />}
          title="Aucun message"
          description={messagingEnabled ? "Votre messagerie est vide. Les échanges avec votre équipe apparaîtront ici." : "Aucune conversation enregistrée."}
          action={
            messagingEnabled && canSend && <Link
              href="/messagerie/envoyer"
              className="press inline-flex h-10 px-4 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2"
            >
              <Plus className="h-4 w-4" /> Premier message
            </Link>
          }
        />
      ) : (
        <InboxClient conversations={conversations} userId={user.id} />
      )}
    </div>
  );
}
