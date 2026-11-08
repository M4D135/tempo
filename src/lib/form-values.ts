// Constat U4 : avec une action de formulaire, React vide les champs non
// contrôlés à la fin de l'action, même sur erreur. La saisie soumise est
// gardée dans l'état de l'action puis réinjectée ; jamais les mots de passe,
// fichiers ni champs cachés.

import { useEffect, type RefObject } from 'react';

export type SubmittedValues = Record<string, string>;
const SKIPPED = new Set(['password', 'current', 'next', 'confirm']);

export function submittedValues(data: FormData): SubmittedValues {
  const values: SubmittedValues = {};
  for (const [name, value] of data.entries()) {
    if (typeof value !== 'string' || SKIPPED.has(name) || name.startsWith('$')) continue;
    values[name] = value;
  }
  return values;
}

export function useRestoreFields(formRef: RefObject<HTMLFormElement | null>, values: SubmittedValues | undefined) {
  useEffect(() => {
    const form = formRef.current;
    if (!form || !values) return;
    for (const element of Array.from(form.elements)) {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) || !element.name) continue;
      if (element instanceof HTMLInputElement) {
        if (['hidden', 'password', 'file', 'submit', 'button'].includes(element.type)) continue;
        if (element.type === 'checkbox' || element.type === 'radio') { element.checked = values[element.name] === element.value; continue; }
      }
      if (element.name in values) element.value = values[element.name]!;
    }
  }, [formRef, values]);
}
