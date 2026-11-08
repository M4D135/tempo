'use client';

import { useState, useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { formatMediumFr } from '@/lib/dates';
import { createLeaveEntitlementCaseAction, type CreateFormState } from './actions';

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';
const textarea = 'w-full min-h-28 px-3 py-2 rounded-control border border-line bg-raised';

interface Props {
  persons: Array<{ id: string; name: string }>;
  types: Array<{ id: string; label: string }>;
  kinds: Array<{ value: 'SICK_CARRYOVER' | 'SPLITTING'; label: string }>;
  sourceStarts: string[];
  clientRequestId: string;
}

export function CreateForm({ persons, types, kinds, sourceStarts, clientRequestId }: Props) {
  const [state, action, pending] = useActionState<CreateFormState, FormData>(createLeaveEntitlementCaseAction, {});
  const values = state.error ? state.values : undefined;
  const value = (name: string, fallback = '') => values?.[name] ?? fallback;
  const [kind, setKind] = useState<string>(values?.kind ?? kinds[0]?.value ?? 'SICK_CARRYOVER');

  if (persons.length === 0) return <Alert level="warning">Aucune personne active n’est disponible.</Alert>;
  if (types.length === 0) return <Alert level="warning">Aucun type de congé suivi en solde n’est actif.</Alert>;
  if (kinds.length === 0) return <Alert level="warning">Aucune nature de dossier n’est définie.</Alert>;

  return (
    <form key={JSON.stringify([state, persons, types, kinds])} action={action} className="space-y-4">
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Dossier ouvert.</Alert>}
      <input type="hidden" name="clientRequestId" defaultValue={value('clientRequestId', clientRequestId)} />
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="block text-muted mb-1">Personne concernée</span>
          <select className={field} name="userId" defaultValue={value('userId', persons[0]?.id ?? '')}>
            {persons.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </label>
        <label className="block text-sm">
          <span className="block text-muted mb-1">Type de congé suivi en solde</span>
          <select className={field} name="leaveTypeId" defaultValue={value('leaveTypeId', types[0]?.id ?? '')}>
            {types.map((type) => <option key={type.id} value={type.id}>{type.label}</option>)}
          </select>
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="block text-muted mb-1">Nature du dossier</span>
          <select className={field} name="kind" value={kind} onChange={(event) => setKind(event.target.value)}>
            {kinds.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="block text-sm">
          <span className="block text-muted mb-1">Exercice d’origine</span>
          <select className={field} name="sourcePeriodStart" defaultValue={value('sourcePeriodStart', sourceStarts[0] ?? '')}>
            {sourceStarts.map((start) => <option key={start} value={start}>{formatMediumFr(start)}</option>)}
          </select>
        </label>
      </div>
      <div className="text-sm">
        <label className="block">
          <span className="block text-muted mb-1">Quantité</span>
          <input className={field} type="number" step="0.5" min="0.5" max={kind === 'SPLITTING' ? 30 : 366} name="quantity" aria-describedby="entitlement-quantity-help" defaultValue={value('quantity')} />
        </label>
        <span id="entitlement-quantity-help" className="block text-xs text-muted mt-1">Par demi-unité. La borne de 30 pour le fractionnement est une limite de saisie, pas une règle juridique.</span>
      </div>
      <div className="text-sm">
        <label className="block">
          <span className="block text-muted mb-1">Justification de la quantité</span>
          <textarea className={textarea} name="basis" maxLength={1000} aria-describedby="entitlement-basis-help" defaultValue={value('basis')} />
        </label>
        <span id="entitlement-basis-help" className="block text-xs text-muted mt-1">Comment l’organisation a établi la quantité. Aucune donnée de santé.</span>
      </div>
      {kind === 'SICK_CARRYOVER' && (
        <div className="grid gap-4 sm:grid-cols-3">
          <label className="block text-sm">
            <span className="block text-muted mb-1">Date de retour déclarée (facultatif)</span>
            <input className={field} type="date" name="returnDate" defaultValue={value('returnDate')} />
          </label>
          <label className="block text-sm">
            <span className="block text-muted mb-1">Date d’information déclarée (facultatif)</span>
            <input className={field} type="date" name="informationDate" defaultValue={value('informationDate')} />
          </label>
          <label className="block text-sm">
            <span className="block text-muted mb-1">Date limite déclarée (facultatif)</span>
            <input className={field} type="date" name="deadlineDate" defaultValue={value('deadlineDate')} />
          </label>
        </div>
      )}
      <Button type="submit" loading={pending}>Ouvrir le dossier</Button>
    </form>
  );
}
