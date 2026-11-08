'use client';

import { useActionState, useRef } from 'react';
import { submittedValues, useRestoreFields, type SubmittedValues } from '@/lib/form-values';
import { ArrowRight } from 'lucide-react';
import { loginAction, type LoginState } from './actions';
import { Alert, Button } from '@/components/ui';

export function LoginForm({ allowHandle = false }: { allowHandle?: boolean }) {
  // Constat U4 : le courriel saisi reste après un refus (jamais le mot de passe).
  const [state, formAction, pending] = useActionState<LoginState & { values?: SubmittedValues }, FormData>(async (previous, data) => {
    const result = await loginAction(previous, data);
    return result.error ? { ...result, values: submittedValues(data) } : result;
  }, {});
  const formRef = useRef<HTMLFormElement>(null);
  useRestoreFields(formRef, state.values);

  return (
    <form ref={formRef} action={formAction} className="space-y-4" noValidate>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      <div className="space-y-1.5">
        <label htmlFor="email" className="block text-sm font-medium">
          {/* Le jeton d'identifiant n'existe qu'en développement (compte admin
              local) : en production, seul un courriel est accepté. */}
          {allowHandle ? 'Adresse email ou identifiant' : 'Adresse email'}
        </label>
        <input
          id="email"
          name="email"
          type="text"
          inputMode={allowHandle ? 'text' : 'email'}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          placeholder="prenom.nom@entreprise.fr"
          className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint focus:border-primary"
        />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="password" className="block text-sm font-medium">
          Mot de passe
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary"
        />
      </div>
      <Button type="submit" size="lg" loading={pending} className="w-full">
        Se connecter
        <ArrowRight className="h-4 w-4" aria-hidden />
      </Button>
    </form>
  );
}
