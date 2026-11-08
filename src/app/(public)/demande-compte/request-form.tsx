'use client';

import { useActionState, useRef } from 'react';
import { submittedValues, useRestoreFields, type SubmittedValues } from '@/lib/form-values';
import { Send } from 'lucide-react';
import { requestAccountAction, type AccountRequestState } from './actions';
import { Alert, Button } from '@/components/ui';

const inputClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint focus:border-primary';

export function AccountRequestForm({ initialWorkspace = '' }: { initialWorkspace?: string }) {
  // Constat U4 : saisie conservée après un refus.
  const [state, formAction, pending] = useActionState<AccountRequestState & { values?: SubmittedValues }, FormData>(async (previous, data) => {
    const result = await requestAccountAction(previous, data);
    return result.error ? { ...result, values: submittedValues(data) } : result;
  }, {});
  const formRef = useRef<HTMLFormElement>(null);
  useRestoreFields(formRef, state.values);

  if (state.ok) {
    return (
      <div className="text-center space-y-3 py-6">
        <div className="mx-auto h-14 w-14 rounded-full bg-success-soft text-success flex items-center justify-center pop-check">
          <Send className="h-6 w-6" aria-hidden />
        </div>
        <h2 className="text-lg font-semibold">Demande envoyée</h2>
        <p className="text-sm text-muted max-w-sm mx-auto">
          Un administrateur va examiner votre demande. Vous recevrez vos accès par votre
          responsable ou votre service informatique.
        </p>
      </div>
    );
  }

  return (
    <form ref={formRef} action={formAction} className="space-y-4" noValidate>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      <div className="space-y-1.5">
        <label htmlFor="workspace" className="block text-sm font-medium">Code de votre espace</label>
        <input
          id="workspace"
          name="workspace"
          defaultValue={initialWorkspace}
          maxLength={64}
          autoComplete="organization"
          placeholder="ex. service-sauge"
          className={inputClass}
        />
        <p className="text-xs text-faint">
          Ce code figure dans le lien transmis par votre administrateur.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label htmlFor="firstName" className="block text-sm font-medium">Prénom</label>
          <input id="firstName" name="firstName" required maxLength={80} className={inputClass} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="lastName" className="block text-sm font-medium">Nom</label>
          <input id="lastName" name="lastName" required maxLength={80} className={inputClass} />
        </div>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="email" className="block text-sm font-medium">Email professionnel</label>
        <input id="email" name="email" type="email" required maxLength={200} placeholder="prenom.nom@entreprise.fr" className={inputClass} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="message" className="block text-sm font-medium">
          Contexte <span className="text-faint font-normal">(facultatif)</span>
        </label>
        <textarea
          id="message"
          name="message"
          rows={3}
          maxLength={1000}
          placeholder="Équipe, poste, date d’arrivée…"
          className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint focus:border-primary"
        />
      </div>
      <Button type="submit" size="lg" loading={pending} className="w-full">
        Envoyer la demande
      </Button>
      <p className="text-xs text-faint text-center">
        Votre demande sera validée par un administrateur avant toute création de compte.
      </p>
    </form>
  );
}
