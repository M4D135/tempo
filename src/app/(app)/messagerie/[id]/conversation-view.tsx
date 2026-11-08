'use client';

import { useState, useTransition, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Send, Trash2 } from 'lucide-react';
import { Alert, Avatar, Button, Card, cn } from '@/components/ui';
import { Modal } from '@/components/modal';
import {
  deleteMessageAction,
  markConversationReadAction,
  sendMessageAction,
} from '../actions';
import { formatInstant } from '@/lib/format-instant';

interface Message {
  id: string;
  subject: string;
  body: string;
  sentAt: Date | null;
  senderId: string;
  recipientId: string | null;
  readAt: Date | null;
  sender: {
    id: string;
    firstName: string;
    lastName: string;
    displayName: string | null;
    avatarEmoji: string | null;
    avatarColor: string | null;
  };
}

export function ConversationView({
  messages: initialMessages,
  canSend = true,
  otherUserId,
  userId,
  otherName,
  otherEmoji,
  otherColor,
  otherImageUrl,
  otherZoom,
  otherOffsetX,
  otherOffsetY,
  timeZone,
}: {
  canSend?: boolean;
  messages: Message[];
  otherUserId: string;
  userId: string;
  otherName: string;
  otherEmoji: string | null;
  otherColor: string | undefined;
  otherImageUrl: string | null;
  otherZoom: number;
  otherOffsetX: number;
  otherOffsetY: number;
  /** Constat U5 : fuseau de la personne connectée. */
  timeZone: string;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState(initialMessages);
  const [body, setBody] = useState('');
  const [subject, setSubject] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [messageToDelete, setMessageToDelete] = useState<Message | null>(null);
  const [isPending, startTransition] = useTransition();
  const bottomRef = useRef<HTMLDivElement>(null);
  const hasUnreadMessages = initialMessages.some(
    (message) => message.recipientId === userId && message.readAt === null,
  );

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages.length]);

  useEffect(() => {
    if (!hasUnreadMessages) return;
    let cancelled = false;
    void markConversationReadAction(otherUserId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        router.refresh();
      } else {
        setError(result.error);
      }
    }).catch(() => {
      if (!cancelled) setError('Impossible de mettre à jour l’état de lecture.');
    });
    return () => {
      cancelled = true;
    };
  }, [hasUnreadMessages, otherUserId, router]);

  const sendReply = () => {
    const trimmedBody = body.trim();
    if (!trimmedBody) {
      setError('Le message ne peut pas être vide.');
      return;
    }
    startTransition(async () => {
      setError(null);
      setNotice(null);
      try {
        const result = await sendMessageAction({
          recipientId: otherUserId,
          subject: subject.trim(),
          body: trimmedBody,
        });
        if (result.ok) {
          setBody('');
          setSubject('');
          setNotice('Message envoyé.');
          router.refresh();
        } else {
          setError(result.error);
        }
      } catch {
        setError('Impossible d’envoyer le message. Réessayez.');
      }
    });
  };

  const confirmDelete = () => {
    const candidate = messageToDelete;
    if (!candidate) return;
    startTransition(async () => {
      setError(null);
      setNotice(null);
      try {
        const result = await deleteMessageAction(candidate.id);
        if (result.ok) {
          setMessages((current) => current.filter((message) => message.id !== candidate.id));
          setMessageToDelete(null);
          setNotice('Message supprimé.');
        } else {
          setError(result.error);
        }
      } catch {
        setError('Impossible de supprimer ce message. Réessayez.');
      }
    });
  };

  return (
    <div className="space-y-4">
      <Link
        href="/messagerie"
        className="press inline-flex items-center gap-1 text-sm text-muted hover:text-fg font-medium"
      >
        <ArrowLeft className="h-4 w-4" /> Retour
      </Link>

      {error && <Alert level="danger">{error}</Alert>}
      {notice && <Alert level="success">{notice}</Alert>}

      <Card
        className="p-0 max-h-[60vh] overflow-y-auto"
        aria-label={`Messages échangés avec ${otherName}`}
      >
        {messages.length === 0 ? (
          <div className="p-8 text-center text-muted text-sm">
            Aucun message. Commencez la conversation ci-dessous.
          </div>
        ) : (
          <div className="divide-y divide-line">
            {messages.map((msg) => {
              const isMine = msg.senderId === userId;
              return (
                <article
                  key={msg.id}
                  className={cn('p-4', isMine ? 'bg-raised' : 'bg-sunken/30')}
                  aria-label={isMine ? 'Message envoyé' : `Message reçu de ${otherName}`}
                >
                  <div className="flex items-start gap-3">
                    {!isMine && (
                      <Avatar
                        name={otherName}
                        emoji={otherEmoji}
                        color={otherColor}
                        imageUrl={otherImageUrl}
                        zoom={otherZoom}
                        offsetX={otherOffsetX}
                        offsetY={otherOffsetY}
                        size="sm"
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      {msg.subject && (
                        <p className="text-xs font-semibold text-muted uppercase mb-1">{msg.subject}</p>
                      )}
                      <p className="text-sm whitespace-pre-wrap">{msg.body}</p>
                      <div className="flex items-center gap-2 mt-1.5">
                        <p className="text-xs text-faint">
                          {msg.sentAt
                            ? formatInstant(msg.sentAt, timeZone, 'long')
                            : ''}
                        </p>
                        {isMine && (
                          <button
                            type="button"
                            onClick={() => setMessageToDelete(msg)}
                            className="text-faint hover:text-danger text-xs"
                            aria-label={`Supprimer le message${msg.subject ? ` « ${msg.subject} »` : ''}`}
                            title="Supprimer"
                            disabled={isPending}
                          >
                            <Trash2 className="h-3 w-3" aria-hidden />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        <div ref={bottomRef} />
      </Card>

      {canSend ? <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          sendReply();
        }}
      >
        <label className="block space-y-1.5" htmlFor="conversation-subject">
          <span className="block text-xs font-medium text-muted">Objet (optionnel)</span>
          <input
            id="conversation-subject"
            type="text"
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            placeholder="Objet de votre réponse"
            className="w-full h-9 px-3 rounded-control border border-line bg-raised text-sm"
            maxLength={200}
          />
        </label>
        <div className="flex gap-2">
          <label className="block flex-1 space-y-1.5" htmlFor="conversation-body">
            <span className="block text-xs font-medium text-muted">Message</span>
            <textarea
              id="conversation-body"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="Votre message…"
              className="w-full min-h-20 px-3 py-2 rounded-control border border-line bg-raised text-sm resize-none"
              maxLength={5000}
              required
            />
          </label>
          <Button
            type="submit"
            disabled={!body.trim() || isPending}
            loading={isPending}
            className="self-end"
            aria-label={`Envoyer le message à ${otherName}`}
            title="Envoyer"
          >
            <Send className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      </form> : <Alert level="info">Cette conversation reste consultable. Les nouveaux messages ne sont pas disponibles pour le moment.</Alert>}

      <Modal
        open={messageToDelete !== null}
        onClose={() => {
          if (!isPending) setMessageToDelete(null);
        }}
        label="Confirmer la suppression du message"
      >
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold">Supprimer ce message ?</h2>
            <p className="mt-1 text-sm text-muted">
              Cette action est définitive. Le message disparaîtra de la conversation.
            </p>
          </div>
          {messageToDelete?.body && (
            <blockquote className="max-h-28 overflow-hidden rounded-control border border-line bg-sunken p-3 text-sm text-muted">
              {messageToDelete.body}
            </blockquote>
          )}
          {error && <Alert level="danger">{error}</Alert>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setMessageToDelete(null)}
              disabled={isPending}
            >
              Annuler
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={confirmDelete}
              loading={isPending}
            >
              <Trash2 className="h-4 w-4" aria-hidden /> Supprimer définitivement
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
