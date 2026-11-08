'use client';

// Interrupteur tenant de la messagerie interne, réservé à l'administration.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Mail, MailX } from 'lucide-react';
import { Alert, Card, cn } from '@/components/ui';
import { setMessagingEnabledAction } from './module-actions';

export function MessagingModuleToggle({
  enabled,
  canManage,
}: {
  enabled: boolean;
  canManage: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (!canManage) return null;

  const toggle = (next: boolean) =>
    start(async () => {
      const result = await setMessagingEnabledAction(next);
      if (result.ok) {
        setError(null);
        router.refresh();
      } else {
        setError(result.error ?? 'Modification impossible.');
      }
    });

  return (
    <Card className="p-4 space-y-3">
      {error && <Alert level="danger">{error}</Alert>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
            {enabled ? <Mail className="h-4 w-4" aria-hidden /> : <MailX className="h-4 w-4" aria-hidden />}
          </span>
          <div>
            <p className="text-sm font-medium">Messagerie interne</p>
            <p className="text-xs text-muted">
              {enabled
                ? 'Activée pour toute l’organisation.'
                : 'Désactivée : les conversations restent consultables, les nouveaux envois sont arrêtés.'}
            </p>
          </div>
        </div>
        <div className="inline-flex rounded-control border border-line overflow-hidden">
          <button
            type="button"
            disabled={pending || enabled}
            onClick={() => toggle(true)}
            className={cn(
              'h-9 px-3.5 text-xs font-medium',
              enabled ? 'bg-success-soft text-success' : 'bg-raised text-muted hover:bg-sunken/60',
            )}
          >
            Activée
          </button>
          <button
            type="button"
            disabled={pending || !enabled}
            onClick={() => toggle(false)}
            className={cn(
              'h-9 border-l border-line px-3.5 text-xs font-medium',
              !enabled ? 'bg-danger-soft text-danger' : 'bg-raised text-muted hover:bg-sunken/60',
            )}
          >
            Désactivée
          </button>
        </div>
      </div>
      <p className="text-[0.65rem] text-muted">
        L’historique existant est conservé : une réactivation le remet à disposition.
      </p>
    </Card>
  );
}
