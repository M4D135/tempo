'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { createDelegationAction, type DelegationFormState } from './delegation-actions';

const field = 'w-full h-10 rounded-control border border-line bg-raised px-3';

/** Constat U3 et U4 : refus affiché sous le formulaire, saisie conservée. */
export function DelegationForm({ users }: { users: Array<{ id: string; name: string }> }) {
  const [state, action, pending] = useActionState<DelegationFormState, FormData>(createDelegationAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3" key={state.ok ? 'created' : 'editing'}>
      {state.error && <div className="sm:col-span-3"><Alert level="danger">{state.error}</Alert></div>}
      {state.ok && <div className="sm:col-span-3"><Alert level="success">Délégation créée.</Alert></div>}
      <label className="text-sm sm:col-span-3">
        <span className="block text-muted mb-1">Délégataire</span>
        <select name="delegateId" required defaultValue={values?.delegateId ?? ''} className={field}>
          <option value="">Choisir…</option>
          {users.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
        </select>
      </label>
      <label className="text-sm">
        <span className="block text-muted mb-1">Du</span>
        <input name="startDate" type="date" required defaultValue={values?.startDate} className={field} />
      </label>
      <label className="text-sm">
        <span className="block text-muted mb-1">Au</span>
        <input name="endDate" type="date" required defaultValue={values?.endDate} className={field} />
      </label>
      <div className="flex items-end"><Button type="submit" className="w-full" loading={pending}>Créer la délégation</Button></div>
    </form>
  );
}
