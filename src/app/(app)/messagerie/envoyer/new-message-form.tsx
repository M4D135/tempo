'use client';

import { useId, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Send, X } from 'lucide-react';
import { Alert, Avatar, Button, Card } from '@/components/ui';
import { sendMessageAction } from '../actions';

export function NewMessageForm({
  recipients,
}: {
  recipients: Array<{
    id: string;
    firstName: string;
    lastName: string;
    displayName: string | null;
    email: string;
    avatarEmoji: string | null;
    avatarColor: string | null;
    avatarImage: string | null;
    avatarZoom: number;
    avatarOffsetX: number;
    avatarOffsetY: number;
  }>;
}) {
  const [search, setSearch] = useState('');
  const [recipientListOpen, setRecipientListOpen] = useState(false);
  const [activeRecipientIndex, setActiveRecipientIndex] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  const recipientInputId = useId();
  const recipientListId = useId();
  const subjectId = useId();
  const bodyId = useId();

  const selected = recipients.find((r) => r.id === selectedId);
  const filtered = search.trim()
    ? recipients.filter((r) =>
        `${r.firstName} ${r.lastName} ${r.displayName ?? ''} ${r.email}`.toLowerCase().includes(search.trim().toLowerCase()),
      )
    : recipients;
  const visibleRecipients = filtered.slice(0, 20);
  const activeRecipient = visibleRecipients[activeRecipientIndex];

  const selectRecipient = (recipientId: string) => {
    setSelectedId(recipientId);
    setSearch('');
    setRecipientListOpen(false);
    setActiveRecipientIndex(0);
    setError(null);
  };

  const send = () => {
    if (!selectedId) {
      setError('Veuillez choisir un destinataire.');
      return;
    }
    const trimmedBody = body.trim();
    if (!trimmedBody) {
      setError('Le message ne peut pas être vide.');
      return;
    }
    startTransition(async () => {
      setError(null);
      try {
        const result = await sendMessageAction({
          recipientId: selectedId,
          subject: subject.trim(),
          body: trimmedBody,
        });
        if (result.ok) {
          router.push('/messagerie');
        } else {
          setError(result.error);
        }
      } catch {
        setError('Impossible d’envoyer le message. Réessayez.');
      }
    });
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
        <div>
          {selected ? (
            <span className="text-xs font-medium text-muted">Destinataire</span>
          ) : (
            <label className="text-xs font-medium text-muted" htmlFor={recipientInputId}>Destinataire</label>
          )}
          {selected ? (
            <div className="mt-1 flex items-center gap-2 px-3 py-2 rounded-control bg-primary-soft border border-primary/30">
              <span className="font-medium text-sm flex-1">
                {selected.displayName ?? `${selected.firstName} ${selected.lastName}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setSearch('');
                  setRecipientListOpen(true);
                }}
                className="press rounded-control p-1 text-muted hover:bg-sunken hover:text-fg"
                aria-label={`Retirer ${selected.displayName ?? `${selected.firstName} ${selected.lastName}`} des destinataires`}
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
          ) : (
            <div
              className="mt-1 relative"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setRecipientListOpen(false);
              }}
            >
              <input
                id={recipientInputId}
                type="text"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setRecipientListOpen(true);
                  setActiveRecipientIndex(0);
                }}
                onFocus={() => setRecipientListOpen(true)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setRecipientListOpen(false);
                    return;
                  }
                  if (event.key === 'ArrowDown' && visibleRecipients.length > 0) {
                    event.preventDefault();
                    setRecipientListOpen(true);
                    setActiveRecipientIndex((current) => (current + 1) % visibleRecipients.length);
                  } else if (event.key === 'ArrowUp' && visibleRecipients.length > 0) {
                    event.preventDefault();
                    setRecipientListOpen(true);
                    setActiveRecipientIndex((current) => (current - 1 + visibleRecipients.length) % visibleRecipients.length);
                  } else if (event.key === 'Enter' && recipientListOpen && activeRecipient) {
                    event.preventDefault();
                    selectRecipient(activeRecipient.id);
                  }
                }}
                placeholder="Rechercher une personne…"
                className="w-full h-9 px-3 rounded-control border border-line bg-raised text-sm"
                autoFocus
                autoComplete="off"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={recipientListOpen}
                aria-controls={recipientListId}
                aria-activedescendant={recipientListOpen && activeRecipient
                  ? `${recipientListId}-${activeRecipient.id}`
                  : undefined}
              />
              {recipientListOpen && (
                <div
                  id={recipientListId}
                  role="listbox"
                  aria-label="Personnes disponibles"
                  className="absolute z-10 mt-1 w-full bg-raised rounded-card border border-line shadow-pop max-h-56 overflow-y-auto"
                >
                  {visibleRecipients.map((r, index) => (
                    <button
                      key={r.id}
                      id={`${recipientListId}-${r.id}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={index === activeRecipientIndex}
                      onMouseEnter={() => setActiveRecipientIndex(index)}
                      onClick={() => selectRecipient(r.id)}
                      className={`w-full px-3 py-2 text-sm text-left hover:bg-sunken flex items-center gap-2 ${index === activeRecipientIndex ? 'bg-sunken' : ''}`}
                    >
                      <Avatar
                        name={r.displayName ?? `${r.firstName} ${r.lastName}`}
                        emoji={r.avatarEmoji}
                        color={r.avatarColor ?? undefined}
                        imageUrl={r.avatarImage ? `/avatars/${r.id}` : null}
                        zoom={r.avatarZoom}
                        offsetX={r.avatarOffsetX}
                        offsetY={r.avatarOffsetY}
                        size="xs"
                      />
                      <span>{r.displayName ?? `${r.firstName} ${r.lastName}`}</span>
                      <span className="text-faint text-xs ml-auto">{r.email}</span>
                    </button>
                  ))}
                  {visibleRecipients.length === 0 && (
                    <p className="px-3 py-4 text-center text-sm text-muted" role="status">
                      Aucune personne ne correspond à cette recherche.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div>
          <label className="text-xs font-medium text-muted" htmlFor={subjectId}>Objet (optionnel)</label>
          <input
            id={subjectId}
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Objet du message"
            className="mt-1 w-full h-9 px-3 rounded-control border border-line bg-raised text-sm"
            maxLength={200}
          />
        </div>

        <div>
          <label className="text-xs font-medium text-muted" htmlFor={bodyId}>Message</label>
          <textarea
            id={bodyId}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Votre message…"
            className="mt-1 w-full min-h-32 px-3 py-2 rounded-control border border-line bg-raised text-sm resize-none"
            maxLength={5000}
            required
          />
        </div>

        {error && (
          <Alert level="danger">{error}</Alert>
        )}

        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={!selectedId || !body.trim() || isPending}
            loading={isPending}
          >
            <Send className="h-4 w-4" /> Envoyer
          </Button>
        </div>
        </form>
      </Card>
    </div>
  );
}
