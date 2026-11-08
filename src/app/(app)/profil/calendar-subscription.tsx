'use client';

// Abonnement calendrier ICS : un seul flux actif par utilisateur, périmètre
// dérivé des droits (le serveur le reborne à chaque requête du flux).
// Le jeton n'est montré qu'une fois, à la génération — la régénération
// révoque l'ancien flux, la révocation coupe tout de suite.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarPlus, Copy, ShieldAlert, Trash2 } from 'lucide-react';
import { Alert, Button } from '@/components/ui';

export interface CalendarSubscriptionState {
  createdAt: string;
  lastSeenAt: string | null;
}

export function CalendarSubscription({ initial }: { initial: CalendarSubscriptionState | null }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<CalendarSubscriptionState | null>(initial);
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  const generate = () => {
    startTransition(async () => {
      const response = await fetch('/api/v1/calendrier/abonnement', { method: 'POST' });
      if (!response.ok) {
        setFeedUrl(null);
        return;
      }
      const data: { token: string; createdAt: string } = await response.json();
      setState({ createdAt: data.createdAt, lastSeenAt: null });
      setFeedUrl(`${window.location.origin}/api/v1/calendrier/abonnement/feed/${data.token}`);
      setCopied(false);
    });
  };

  const revoke = () => {
    startTransition(async () => {
      await fetch('/api/v1/calendrier/abonnement', { method: 'DELETE' });
      setState(null);
      setFeedUrl(null);
      setConfirmRevoke(false);
      router.refresh();
    });
  };

  const copy = async () => {
    if (!feedUrl) return;
    try {
      await navigator.clipboard.writeText(feedUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-muted">
        Synchronisez vos absences approuvées et les moments d’équipe dans Google Calendar,
        Outlook ou Apple Calendar : le flux se met à jour tout seul et son périmètre suit
        vos droits — une rétrogradation le réduit immédiatement.
      </p>

      {feedUrl && (
        <Alert level="info" title="Adresse de votre flux — affichée une seule fois">
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-control border border-line bg-sunken px-2 py-1.5 text-xs">
              {feedUrl}
            </code>
            <Button type="button" variant="secondary" onClick={copy}>
              <Copy className="h-4 w-4" aria-hidden />
              {copied ? 'Copié' : 'Copier'}
            </Button>
          </div>
          <p className="mt-2 flex items-start gap-1.5 text-xs">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            Cette adresse est secrète : quiconque la possède lit votre calendrier.
            La régénérer révoque l’ancienne immédiatement.
          </p>
        </Alert>
      )}

      {state ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">
            Flux actif — dernière consultation :{' '}
            {state.lastSeenAt
              ? new Intl.DateTimeFormat('fr-FR', {
                  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Paris',
                }).format(new Date(state.lastSeenAt))
              : 'jamais'}
          </span>
          <span className="flex-1" />
          <Button type="button" variant="secondary" loading={pending} onClick={generate}>
            <CalendarPlus className="h-4 w-4" aria-hidden />
            Régénérer
          </Button>
          {confirmRevoke ? (
            <span className="flex items-center gap-2">
              <Button type="button" variant="danger" loading={pending} onClick={revoke}>
                Oui, révoquer
              </Button>
              <button
                type="button"
                className="press h-10 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
                onClick={() => setConfirmRevoke(false)}
              >
                Annuler
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="press h-10 inline-flex items-center gap-2 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
              onClick={() => setConfirmRevoke(true)}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
              Révoquer
            </button>
          )}
        </div>
      ) : (
        !feedUrl && (
          <Button type="button" loading={pending} onClick={generate}>
            <CalendarPlus className="h-4 w-4" aria-hidden />
            Générer mon flux calendrier
          </Button>
        )
      )}
    </div>
  );
}
