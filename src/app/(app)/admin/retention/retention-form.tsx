'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { save, type RetentionFormState } from './actions';

type Policy = { notificationsDays: number; auditDays: number; archivedRequestsDays: number; messagesDays: number; accountRequestsDays: number; operationsDays: number };
const input = 'w-full h-9 px-3 rounded-md border border-line bg-sunken text-sm';
const fields: Array<{ name: keyof Policy; label: string; min: number; max: number }> = [
  { name: 'notificationsDays', label: 'Notifications (jours)', min: 1, max: 3650 },
  { name: 'auditDays', label: 'Journal d’audit (jours)', min: 30, max: 36500 },
  { name: 'archivedRequestsDays', label: 'Demandes archivées (jours)', min: 30, max: 36500 },
  { name: 'messagesDays', label: 'Messages internes (jours)', min: 1, max: 3650 },
  { name: 'accountRequestsDays', label: 'Demandes de compte décidées (jours)', min: 30, max: 3650 },
  // Article D3171-16 : un an au moins pour les décomptes de durée du travail.
  { name: 'operationsDays', label: 'Pointages, planning, échanges et relèves (jours, 365 au moins)', min: 365, max: 36500 },
];

/** Constat U3 et U4 : refus affiché dans la carte, saisie conservée. */
export function RetentionForm({ organizationId, policy }: { organizationId: string; policy: Policy }) {
  const [state, action, pending] = useActionState<RetentionFormState, FormData>(save, {});
  return (
    <form action={action} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <input type="hidden" name="organizationId" value={organizationId} />
      {fields.map((field) => (
        <label key={field.name} className="text-sm space-y-1">
          <span className="text-muted">{field.label}</span>
          <input type="number" name={field.name} defaultValue={state.error ? state.values?.[field.name] : policy[field.name]} min={field.min} max={field.max} className={input} />
        </label>
      ))}
      {state.error && <div className="sm:col-span-2"><Alert level="danger">{state.error}</Alert></div>}
      {state.ok && <div className="sm:col-span-2"><Alert level="success">Durées enregistrées.</Alert></div>}
      <div className="sm:col-span-2">
        <Button type="submit" variant="secondary" loading={pending}>Enregistrer</Button>
      </div>
    </form>
  );
}
