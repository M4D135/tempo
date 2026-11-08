'use client';
import { useActionState, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { submittedValues, useRestoreFields, type SubmittedValues } from '@/lib/form-values';
import { Alert } from '@/components/ui';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import type { AttendanceFormState } from './actions';

const subscribeHydration = () => () => {};
const clientHydrated = () => true;
const serverHydrated = () => false;
export function AttendanceForm({ action, children, className, guardUnsaved = false }: { guardUnsaved?: boolean; action: (previous: AttendanceFormState, data: FormData) => Promise<AttendanceFormState>; children: ReactNode; className?: string }) {
  const hydrated = useSyncExternalStore(subscribeHydration, clientHydrated, serverHydrated);
  const [dirty, setDirty] = useState(false);
  useUnsavedChanges(guardUnsaved && dirty);
  // Constat U4 : sur erreur, la saisie soumise revient dans l'état et les champs.
  const [state, submit, pending] = useActionState<AttendanceFormState & { values?: SubmittedValues }, FormData>(async (previous, data) => { const result = await action(previous, data); if (result.success) setDirty(false); return result.error ? { ...result, values: submittedValues(data) } : result; }, {});
  const formRef = useRef<HTMLFormElement>(null);
  useRestoreFields(formRef, state.values);
  return <form ref={formRef} data-unsaved-mutation action={submit} onClick={(event) => { const target = event.target instanceof Element ? event.target.closest('button') : null; if (guardUnsaved && target?.type === 'button') setDirty(true); }} onChange={() => { if (guardUnsaved) setDirty(true); }} className={className ?? 'space-y-3'}>
    <fieldset disabled={pending || !hydrated} className="space-y-3 disabled:opacity-60">{children}</fieldset>
    {pending && <p role="status" className="text-sm text-muted">Enregistrement…</p>}
    {state.error && <Alert level="danger">{state.error}</Alert>}
    {state.success && <Alert level="success">{state.success}</Alert>}
  </form>;
}
