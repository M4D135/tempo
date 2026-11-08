'use client';

import { useActionState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button } from '@/components/ui';
import { changePasswordAction, type PasswordState } from './actions';

const inputClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary';

export function PasswordForm({ forced = false }: { forced?: boolean }) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<PasswordState, FormData>(changePasswordAction, {});

  useEffect(() => {
    if (state.ok && forced) router.refresh();
  }, [forced, router, state.ok]);

  return (
    <form action={formAction} className="space-y-4 max-w-sm" noValidate>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Mot de passe mis à jour. Vos autres sessions ont été déconnectées.</Alert>}
      <div className="space-y-1.5">
        <label htmlFor="current" className="block text-sm font-medium">Mot de passe actuel</label>
        <input id="current" name="current" type="password" autoComplete="current-password" required className={inputClass} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="next" className="block text-sm font-medium">Nouveau mot de passe</label>
        <input id="next" name="next" type="password" autoComplete="new-password" required minLength={10} className={inputClass} />
        <p className="text-xs text-faint">Au moins 10 caractères.</p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="confirm" className="block text-sm font-medium">Confirmer</label>
        <input id="confirm" name="confirm" type="password" autoComplete="new-password" required className={inputClass} />
      </div>
      <Button type="submit" loading={pending} className="w-full sm:w-auto">
        {forced ? 'Choisir mon mot de passe' : 'Mettre à jour'}
      </Button>
    </form>
  );
}
