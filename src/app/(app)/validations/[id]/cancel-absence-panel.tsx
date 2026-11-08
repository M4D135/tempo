'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Undo2 } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { cancelRecordedAbsenceAction } from '../actions';

/**
 * Annulation d'une absence pré-validée par un responsable ou la RH, y compris
 * une saisie passée : motif obligatoire, transmis à la personne concernée.
 * La version lue à l'affichage est transmise : si la demande a changé entre
 * temps, le serveur refuse et l'écran demande un rechargement.
 */
export function CancelAbsencePanel({
  requestId,
  version,
  ownerName,
  debitsBalance,
  started,
}: {
  requestId: string;
  /** Version de la demande affichée : garde de concurrence côté serveur. */
  version: number;
  ownerName: string;
  debitsBalance: boolean;
  started: boolean;
}) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, start] = useTransition();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  // Le bouton cliqué disparaît : le focus suit la question, puis revient au
  // bouton d'origine si l'on conserve l'absence.
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      openRef.current?.focus();
    }
  }, [confirming]);

  const ask = () => {
    if (!reason.trim()) {
      setError('Indiquez le motif de l’annulation : il est transmis à la personne concernée.');
      reasonRef.current?.focus();
      return;
    }
    setError(null);
    setConfirming(true);
  };

  const confirm = () => {
    setError(null);
    start(async () => {
      const result = await cancelRecordedAbsenceAction(requestId, reason.trim(), version);
      if (result.ok) {
        setConfirming(false);
        router.refresh();
      } else {
        setConfirming(false);
        setError(result.error);
      }
    });
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        {started
          ? 'Cette absence a déjà commencé ou est passée : l’annulation régularise le planning.'
          : 'L’absence sera retirée du planning.'}
        {debitsBalance ? ' Les jours décomptés seront recrédités exactement sur le solde.' : ''}
        {' '}{ownerName} recevra une notification avec le motif.
      </p>
      {error && <div id="cancel-reason-error"><Alert level="danger">{error}</Alert></div>}
      <div className="space-y-1.5">
        <label htmlFor="cancel-reason" className="block text-sm font-medium">
          Motif de l’annulation <span className="text-danger">(obligatoire)</span>
        </label>
        <textarea
          ref={reasonRef}
          id="cancel-reason"
          rows={2}
          maxLength={2000}
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
            setConfirming(false);
            if (event.target.value.trim()) setError(null);
          }}
          aria-invalid={!!error && !reason.trim()}
          aria-describedby={error ? 'cancel-reason-error' : undefined}
          placeholder="Par exemple : saisie sur la mauvaise personne, dates erronées, retour anticipé…"
          className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised placeholder:text-faint"
        />
      </div>
      {confirming ? (
        <div className="space-y-2 rounded-control border border-line p-3" role="group" aria-label="Confirmer l’annulation">
          <p className="text-sm font-medium">Annuler définitivement cette absence ?</p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="secondary" onClick={() => { returnFocus.current = true; setConfirming(false); }} disabled={pending}>Conserver l’absence</Button>
            <Button ref={confirmRef} variant="danger" onClick={confirm} loading={pending}>Oui, annuler l’absence</Button>
          </div>
        </div>
      ) : (
        <Button ref={openRef} variant="danger" onClick={ask}>
          <Undo2 className="h-4 w-4" aria-hidden /> Annuler cette absence
        </Button>
      )}
    </div>
  );
}
