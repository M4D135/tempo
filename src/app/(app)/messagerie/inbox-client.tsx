'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Mail } from 'lucide-react';
import { Alert, Avatar, Button, cn } from '@/components/ui';
import { markAllReadAction } from './actions';

interface Conversation {
  otherUserId: string;
  otherName: string;
  otherEmoji: string | null;
  otherColor: string | null;
  otherImageUrl: string | null;
  otherZoom: number;
  otherOffsetX: number;
  otherOffsetY: number;
  lastMessage: {
    id: string;
    subject: string;
    body: string;
    sentAt: Date | null;
    senderId: string;
    recipientId: string | null;
    readAt: Date | null;
  };
  unread: number;
}

export function InboxClient({
  conversations,
  userId,
}: {
  conversations: Conversation[];
  userId: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const unreadTotal = conversations.reduce((total, conversation) => total + conversation.unread, 0);

  return (
    <div className="space-y-3">
      {error && <Alert level="danger">{error}</Alert>}
      {unreadTotal > 0 && (
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => startTransition(async () => {
              try {
                setError(null);
                await markAllReadAction();
                router.refresh();
              } catch {
                setError('Impossible de marquer les messages comme lus. Réessayez.');
              }
            })}
            loading={isPending}
          >
            <Mail className="h-4 w-4" aria-hidden /> Tout marquer comme lu
          </Button>
        </div>
      )}

      {conversations.map((conv) => (
        <Link
          key={conv.otherUserId}
          href={`/messagerie/${conv.otherUserId}`}
          className={cn(
            'flex items-center gap-4 p-4 rounded-card border border-line bg-raised hover:border-line-strong transition-colors',
            conv.unread > 0 && 'border-primary/30 bg-primary-soft/30',
          )}
        >
          <Avatar
            name={conv.otherName}
            emoji={conv.otherEmoji}
            color={conv.otherColor ?? undefined}
            imageUrl={conv.otherImageUrl}
            zoom={conv.otherZoom}
            offsetX={conv.otherOffsetX}
            offsetY={conv.otherOffsetY}
            size="md"
          />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className={cn('font-medium truncate', conv.unread > 0 && 'text-primary-ink')}>
                {conv.otherName}
              </span>
              {conv.unread > 0 && (
                <span className="min-w-5 h-5 px-1.5 rounded-full bg-primary text-primary-fg text-xs font-semibold inline-flex items-center justify-center">
                  {conv.unread}
                </span>
              )}
            </div>
            <p className="text-sm text-muted truncate mt-0.5">
              {conv.lastMessage.senderId === userId ? 'Vous : ' : ''}
              {conv.lastMessage.subject || conv.lastMessage.body}
            </p>
            <p className="text-xs text-faint mt-0.5">
              {conv.lastMessage.sentAt
                ? new Intl.DateTimeFormat('fr-FR', {
                    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
                    timeZone: 'Europe/Paris',
                  }).format(new Date(conv.lastMessage.sentAt))
                : ''}
            </p>
          </div>
        </Link>
      ))}
    </div>
  );
}
