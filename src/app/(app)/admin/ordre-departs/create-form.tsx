'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { createDepartureOrderAction, type CreateFormState } from './actions';

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';
const textarea = 'w-full min-h-28 px-3 py-2 rounded-control border border-line bg-raised';

export function CreateForm({ teams, clientRequestId }: { teams: Array<{ id: string; name: string }>; clientRequestId: string }) {
  const [state, action, pending] = useActionState<CreateFormState, FormData>(createDepartureOrderAction, {});
  const values = state.error ? state.values : undefined;
  const value = (name: string, fallback = '') => values?.[name] ?? fallback;

  if (teams.length === 0) {
    return <Alert level="warning">Aucune équipe active n’est disponible pour cette organisation.</Alert>;
  }

  return (
    <form key={JSON.stringify([state, teams])} action={action} className="space-y-4">
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Décision créée en brouillon.</Alert>}
      <input type="hidden" name="clientRequestId" defaultValue={value('clientRequestId', clientRequestId)} />
      <label className="block text-sm">
        <span className="block text-muted mb-1">Équipe</span>
        <select className={field} name="teamId" defaultValue={value('teamId', teams[0]?.id ?? '')}>
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="block text-muted mb-1">Début de période</span>
          <input className={field} type="date" name="periodStart" defaultValue={value('periodStart')} />
        </label>
        <label className="block text-sm">
          <span className="block text-muted mb-1">Fin de période</span>
          <input className={field} type="date" name="periodEnd" defaultValue={value('periodEnd')} />
        </label>
      </div>
      <label className="block text-sm">
        <span className="block text-muted mb-1">Critères appliqués</span>
        <textarea className={textarea} name="criteria" maxLength={2000} aria-describedby="departure-criteria-help" defaultValue={value('criteria')} />
        <span id="departure-criteria-help" className="block text-xs text-muted mt-1">Décrivez les critères retenus par l’organisation, sans détail de santé ni de situation familiale individuelle.</span>
      </label>
      <label className="block text-sm">
        <span className="block text-muted mb-1">Référence d’avis ou de consultation (facultatif)</span>
        <input className={field} name="consultationReference" maxLength={300} defaultValue={value('consultationReference')} />
      </label>
      <Button type="submit" loading={pending}>Créer la décision</Button>
    </form>
  );
}
