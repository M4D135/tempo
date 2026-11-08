'use client';

import { useActionState, useRef } from 'react';
import { Alert, Button } from '@/components/ui';
import { useRestoreFields } from '@/lib/form-values';
import { LEGAL_TEXT_MAX_LENGTH, type LegalTextKind } from '@/server/domain/legal-texts';
import { saveLegalTextAction, type LegalTextFormState } from './actions';

/** Constat R3 : un formulaire par texte ; refus affiché, saisie conservée (U4). */
export function LegalTextForm({ kind, label, initialBody, placeholder }: { kind: LegalTextKind; label: string; initialBody: string; placeholder: string }) {
  const [state, action, pending] = useActionState<LegalTextFormState, FormData>(saveLegalTextAction, {});
  const formRef = useRef<HTMLFormElement>(null);
  useRestoreFields(formRef, state.error ? state.values : undefined);
  const fieldId = `legal-text-${kind}`;
  return (
    <form ref={formRef} action={action} className="space-y-3">
      <input type="hidden" name="kind" value={kind} />
      <label htmlFor={fieldId} className="block text-sm font-medium">{label}</label>
      <textarea
        id={fieldId}
        name="body"
        rows={14}
        maxLength={LEGAL_TEXT_MAX_LENGTH}
        defaultValue={initialBody}
        placeholder={placeholder}
        aria-describedby={`${fieldId}-aide`}
        className="w-full rounded-control border border-line bg-raised px-3.5 py-2.5 font-mono text-sm leading-relaxed text-fg placeholder:text-faint focus:border-primary"
      />
      <p id={`${fieldId}-aide`} className="text-xs text-muted">
        {LEGAL_TEXT_MAX_LENGTH.toLocaleString('fr-FR')} caractères au plus. Une ligne vide sépare les paragraphes ; « ## » en début de ligne crée un intertitre, « - » un élément de liste ; **gras** met en valeur et [libellé](https://adresse) crée un lien (une adresse seule reste du texte). Les balises HTML s’affichent comme du texte. Videz le champ puis enregistrez pour retirer la page et ses liens.
      </p>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">{state.removed ? 'Texte retiré : la page et ses liens ne sont plus affichés.' : 'Texte enregistré et publié.'}</Alert>}
      <Button type="submit" loading={pending}>Enregistrer</Button>
    </form>
  );
}
