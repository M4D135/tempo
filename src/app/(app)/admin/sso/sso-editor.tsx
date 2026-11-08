'use client';

// Éditeur de la connexion SSO (OIDC) : l'URL de retour est affichée telle
// qu'elle doit être déclarée chez le fournisseur ; le secret saisi n'est
// jamais renvoyé — seul son état de configuration l'est.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { KeyRound } from 'lucide-react';
import { Alert, Button, Card, Pill, cn } from '@/components/ui';
import type { SsoSettingsView } from '@/server/services/sso-settings';
import { setSsoSettingsAction } from './actions';

const inputClass = 'w-full h-10 px-3 rounded-control border border-line bg-raised text-fg text-sm';

export function SsoEditor({ settings }: { settings: SsoSettingsView }) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [issuer, setIssuer] = useState(settings.issuer);
  const [clientId, setClientId] = useState(settings.clientId);
  const [clientSecret, setClientSecret] = useState('');
  const [scopes, setScopes] = useState(settings.scopes);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const save = () =>
    start(async () => {
      const result = await setSsoSettingsAction({
        enabled,
        issuer,
        clientId,
        clientSecret: clientSecret || undefined,
        scopes,
      });
      if (result.ok) {
        setError(null);
        setClientSecret('');
        router.refresh();
      } else {
        setError(result.error ?? 'Enregistrement impossible.');
      }
    });

  return (
    <div className="space-y-4">
      {error && <Alert level="danger">{error}</Alert>}

      <Card className="flex flex-wrap items-center gap-3 p-4">
        <span className="inline-flex h-10 w-10 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
          <KeyRound className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            Connexion par SSO
            <Pill tone={settings.complete ? 'success' : settings.enabled ? 'warning' : 'neutral'}>
              {settings.complete ? 'Active' : settings.enabled ? 'Incomplète' : 'Désactivée'}
            </Pill>
          </p>
          <p className="mt-0.5 text-xs text-muted">
            {settings.secretConfigured
              ? 'Un secret client est configuré — ressaisissez-le seulement pour le remplacer.'
              : 'Aucun secret client enregistré pour l’instant.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Activer la connexion SSO"
          onClick={() => setEnabled(!enabled)}
          className={cn(
            'relative h-6 w-11 shrink-0 rounded-full transition-colors',
            enabled ? 'bg-primary' : 'bg-line',
          )}
        >
          <span className={cn(
            'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all',
            enabled ? 'left-[1.375rem]' : 'left-0.5',
          )} />
        </button>
      </Card>

      <Card className="space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5 sm:col-span-2">
            <span className="block text-sm font-medium">Émetteur (URL de découverte)</span>
            <input
              type="url"
              value={issuer}
              onChange={(event) => setIssuer(event.target.value)}
              className={inputClass}
              placeholder="https://login.microsoftonline.com/VOTRE-TENANT/v2.0"
            />
            <span className="block text-xs text-muted">
              Entra ID : https://login.microsoftonline.com/&lt;tenant&gt;/v2.0 — le gabarit {'{tenantid}'} est accepté.
            </span>
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Identifiant client</span>
            <input
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              className={inputClass}
              placeholder="00000000-0000-0000-0000-000000000000"
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">
              Secret client
              <span className="font-normal text-muted">
                {' '}{settings.secretConfigured ? '(configuré — laisser vide pour conserver)' : ''}
              </span>
            </span>
            <input
              type="password"
              autoComplete="new-password"
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
              className={inputClass}
              placeholder={settings.secretConfigured ? '••••••••••••' : 'Jeu de clés du fournisseur'}
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Scopes</span>
            <input
              value={scopes}
              onChange={(event) => setScopes(event.target.value)}
              className={inputClass}
              placeholder="openid email profile"
            />
          </label>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">URL de retour à déclarer chez le fournisseur</span>
            <code className="block h-10 truncate rounded-control border border-line bg-sunken px-3 text-sm leading-10 text-muted">
              {settings.redirectUrl}
            </code>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save} loading={pending}>
            Enregistrer la configuration
          </Button>
          <p className="text-xs text-muted">
            L’appariement se fait par adresse email du compte Tempo (unique,
            vérifiée par le fournisseur). Sans activation : connexion 100 % locale.
          </p>
        </div>
      </Card>
    </div>
  );
}
