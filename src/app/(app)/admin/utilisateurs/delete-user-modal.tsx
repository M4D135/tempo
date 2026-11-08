'use client';

import { useState, useTransition } from 'react';
import { Trash2 } from 'lucide-react';
import { Alert, Button, Modal } from '@/components/ui';
import { deleteUserAction } from '../actions';

export function DeleteUserModal({
  open,
  onClose,
  onDeleted,
  userId,
  userName,
}: {
  open: boolean;
  onClose: () => void;
  onDeleted: (message: string) => void;
  userId: string;
  userName: string;
}) {
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const matches = confirmation === userName;

  const close = () => {
    if (pending) return;
    setConfirmation('');
    setError(null);
    onClose();
  };

  const remove = () => {
    if (!matches || pending) return;
    setError(null);
    startTransition(async () => {
      const result = await deleteUserAction({ userId, confirmation });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setConfirmation('');
      onDeleted(result.message ?? 'Utilisateur supprimé.');
    });
  };

  return (
    <Modal open={open} onClose={close} label="Supprimer définitivement un utilisateur">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-control bg-danger-soft text-danger">
            <Trash2 className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h2 className="text-lg font-semibold">Supprimer {userName} ?</h2>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Cette action est irréversible. L’identité, l’adresse email, l’avatar,
              les accès et les préférences seront effacés définitivement.
            </p>
          </div>
        </div>

        {error && <Alert level="danger">{error}</Alert>}

        <div className="rounded-control border border-line bg-sunken/45 p-3.5 text-sm">
          <p className="font-medium">Ce qui reste conservé</p>
          <p className="mt-1 leading-relaxed text-muted">
            Les congés, validations et mouvements de soldes restent dans l’historique
            sous le nom neutre « Utilisateur supprimé ».
          </p>
        </div>

        <label className="block space-y-1.5">
          <span className="text-sm font-medium">
            Pour confirmer, recopiez <strong>{userName}</strong>
          </span>
          <input
            type="text"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={confirmation.length > 0 && !matches}
            className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
          />
        </label>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={close} disabled={pending}>
            Annuler
          </Button>
          <Button
            type="button"
            variant="danger"
            onClick={remove}
            disabled={!matches || pending}
            loading={pending}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            Supprimer définitivement
          </Button>
        </div>
      </div>
    </Modal>
  );
}
