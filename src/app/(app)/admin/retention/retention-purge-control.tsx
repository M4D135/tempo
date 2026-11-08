'use client';

import { useActionState, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Modal } from '@/components/modal';
import { Button } from '@/components/ui';
import { purge, type PurgeActionState } from './actions';

const INITIAL_STATE: PurgeActionState = { status: 'idle' };

export function RetentionPurgeControl({
  organizationId,
  total,
}: {
  organizationId: string;
  total: number;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [state, formAction, pending] = useActionState<PurgeActionState, FormData>(
    async (previousState, formData) => {
      const result = await purge(previousState, formData);
      if (result.status === 'success') {
        setOpen(false);
        setConfirmation('');
      }
      return result;
    },
    INITIAL_STATE,
  );

  return (
    <>
      <Button type="button" variant="danger" onClick={() => setOpen(true)} disabled={total === 0}>
        Purger maintenant
      </Button>
      <p className="sr-only" aria-live="polite">
        {state.status === 'idle' ? '' : state.message}
      </p>

      <Modal open={open} onClose={() => !pending && setOpen(false)} label="Confirmer la purge RGPD">
        <form action={formAction} className="space-y-5">
          <input type="hidden" name="organizationId" value={organizationId} />
          <div className="flex items-start gap-3">
            <span className="mt-0.5 rounded-full bg-danger-soft p-2 text-danger" aria-hidden>
              <TriangleAlert className="h-5 w-5" />
            </span>
            <div>
              <h2 className="text-lg font-semibold text-fg">Supprimer définitivement ces données ?</h2>
              <p className="mt-1 text-sm leading-relaxed text-muted">
                Cette opération supprimera {total.toLocaleString('fr-FR')} ligne{total > 1 ? 's' : ''}
                {' '}éligible{total > 1 ? 's' : ''}. Elle est irréversible.
              </p>
            </div>
          </div>

          <label className="block space-y-1.5 text-sm">
            <span className="font-medium text-fg">
              Pour confirmer, saisissez <strong>PURGER</strong>
            </span>
            <input
              name="confirmation"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="h-10 w-full rounded-control border border-line bg-sunken px-3 text-fg outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </label>

          {state.status === 'error' && (
            <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-sm text-danger">
              {state.message}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              Annuler
            </Button>
            <Button type="submit" variant="danger" loading={pending} disabled={confirmation !== 'PURGER'}>
              Supprimer définitivement
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
