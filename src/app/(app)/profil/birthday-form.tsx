'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { updateBirthDateAction, type BirthdayState } from './actions';

const inputClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary';

export function BirthdayForm({
  initialBirthDate,
  initialBirthdayVisible,
  today,
}: {
  initialBirthDate: string | null;
  initialBirthdayVisible: boolean;
  today: string;
}) {
  const [state, formAction, pending] = useActionState<BirthdayState, FormData>(
    updateBirthDateAction,
    {},
  );

  return (
    <form action={formAction} className="space-y-4 max-w-sm" noValidate>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && (
        <Alert level="success">
          Date enregistrée. Le calendrier affiche uniquement le jour et le mois.
        </Alert>
      )}
      <div className="space-y-1.5">
        <label htmlFor="birthDate" className="block text-sm font-medium">Date de naissance</label>
        <input
          id="birthDate"
          name="birthDate"
          type="date"
          max={today}
          defaultValue={initialBirthDate ?? ''}
          className={inputClass}
        />
        <p className="text-xs text-muted">
          Cette date complète reste privée.
        </p>
      </div>
      <label htmlFor="birthdayVisible" className="flex items-start gap-3 cursor-pointer">
        <input
          id="birthdayVisible"
          name="birthdayVisible"
          type="checkbox"
          value="true"
          defaultChecked={initialBirthdayVisible}
          className="mt-1 h-4 w-4 rounded accent-[var(--primary)]"
        />
        <span>
          <span className="block text-sm font-medium">Afficher mon anniversaire à l’équipe</span>
          <span className="block text-xs text-muted">
            Le calendrier montrera seulement « 🎂 Anniversaire de votre prénom »,
            jamais votre année de naissance ni votre âge.
          </span>
        </span>
      </label>
      <Button type="submit" loading={pending} className="w-full sm:w-auto">Enregistrer</Button>
    </form>
  );
}
