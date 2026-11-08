'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { linkPrincipalIdentityAction, type LinkState } from './actions';

const inputClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary';

export function LinkIdentityForm() {
  const [state, formAction, pending] = useActionState<LinkState, FormData>(linkPrincipalIdentityAction, {});

  return (
    <form action={formAction} className="space-y-4 max-w-sm" noValidate>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Compte rattaché à votre identité de l’environnement principal.</Alert>}
      <div className="space-y-1.5">
        <label htmlFor="link-login" className="block text-sm font-medium">Identifiant de l’environnement principal</label>
        <input id="link-login" name="login" type="text" autoComplete="username" required className={inputClass} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="link-password" className="block text-sm font-medium">Mot de passe de l’environnement principal</label>
        <input id="link-password" name="password" type="password" autoComplete="current-password" required className={inputClass} />
        <p className="text-xs text-faint">
          Ce mot de passe est vérifié par l’environnement principal. Il n’est ni enregistré ni affiché ici.
        </p>
      </div>
      <Button type="submit" loading={pending} className="w-full sm:w-auto">
        Rattacher mon compte
      </Button>
    </form>
  );
}
