'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Pencil, RotateCcw, Scissors, Send, Trash2, Undo2 } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { Modal } from '@/components/modal';
import { addDays, formatMediumFr } from '@/lib/dates';
import {
  cancelRequestAction, reopenRequestAction, requestCancellationAction, requestShorteningAction,
  resubmitRequestAction,
} from '../actions';

export function OwnerActions({
  requestId,
  status,
  startDate,
  endDate,
  canShorten = false,
  started = false,
  leaveCreationEnabled = true,
}: {
  requestId: string;
  status: string;
  startDate?: string;
  endDate?: string;
  /** Garde temporelle calculée côté serveur : le congé n'a pas encore commencé. */
  canShorten?: boolean;
  /** Spec 03 : une absence commencée ne s'annule ni ne se raccourcit plus. */
  started?: boolean;
  leaveCreationEnabled?: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [inFlight, setInFlight] = useState<string | null>(null);

  // Raccourcissement (spec 03).
  const [shortenOpen, setShortenOpen] = useState(false);
  // Constat U6 : la fin actuelle ne raccourcit rien ; proposer la veille.
  const [shortEnd, setShortEnd] = useState(endDate && startDate && addDays(endDate, -1) >= startDate ? addDays(endDate, -1) : endDate ?? '');
  const [shortPart, setShortPart] = useState<'FULL' | 'MORNING'>('FULL');

  const exec = (name: string, fn: (id: string) => Promise<{ ok: boolean; error?: string }>) => {
    setError(null);
    setInFlight(name);
    start(async () => {
      const res = await fn(requestId);
      if (!res.ok) setError(res.error ?? 'Une erreur est survenue.');
      else {
        setConfirming(null);
        router.refresh();
      }
      setInFlight(null);
    });
  };

  return (
    <div className="space-y-3">
      {!leaveCreationEnabled && <Alert level="info">Les nouvelles demandes, modifications et reprises sont désactivées. Vous pouvez toujours annuler cette demande. Si une modification vous a été demandée, annulez-la ou attendez la réactivation pour la reprendre.</Alert>}
      {/* Constat U6 : pendant une fenêtre modale, l’erreur s’affiche dans la fenêtre. */}
      {error && !confirming && !shortenOpen && <Alert level="danger">{error}</Alert>}
      <div className="flex flex-wrap gap-2.5">
        {leaveCreationEnabled && (status === 'DRAFT' || status === 'CHANGES_REQUESTED') && (
          <>
            <Link
              href={`/poser?reprise=${requestId}`}
              className="press inline-flex h-10 px-4 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2"
            >
              <Pencil className="h-4 w-4" aria-hidden />
              {status === 'DRAFT' ? 'Reprendre le brouillon' : 'Modifier et resoumettre'}
            </Link>
            {status === 'DRAFT' && (
              <Button variant="secondary" onClick={() => exec('resubmit', resubmitRequestAction)} loading={inFlight === 'resubmit'} disabled={pending && inFlight !== 'resubmit'}>
                <Send className="h-4 w-4" aria-hidden /> Soumettre tel quel
              </Button>
            )}
          </>
        )}

        {(status === 'DRAFT' || status === 'PENDING' || status === 'CHANGES_REQUESTED') && (
            <Button variant="ghost" onClick={() => { setError(null); setConfirming('cancel'); }} className="text-danger">
              <Trash2 className="h-4 w-4" aria-hidden /> Annuler la demande
            </Button>
          )}

        {leaveCreationEnabled && status === 'CHANGES_REQUESTED' && (
          <Button variant="ghost" onClick={() => exec('reopen', reopenRequestAction)} loading={inFlight === 'reopen'} disabled={pending && inFlight !== 'reopen'}>
            <RotateCcw className="h-4 w-4" aria-hidden /> Repasser en brouillon
          </Button>
        )}

        {status === 'APPROVED' && started && (
          <p className="text-sm text-muted">
            Cette absence a commencé : elle ne peut plus être annulée ni raccourcie. Pour la corriger, adressez-vous à votre responsable ou à l’administration.
          </p>
        )}
        {status === 'APPROVED' && !started && (
            <>
              <Button variant="secondary" onClick={() => { setError(null); setConfirming('request-cancel'); }}>
                <Undo2 className="h-4 w-4" aria-hidden /> Demander l’annulation
              </Button>
              {canShorten && (
                <Button variant="secondary" onClick={() => { setError(null); setShortenOpen(true); }}>
                  <Scissors className="h-4 w-4" aria-hidden /> Raccourcir
                </Button>
              )}
            </>
          )}
      </div>

      <Modal
        open={confirming === 'cancel' || confirming === 'request-cancel'}
        onClose={() => !pending && setConfirming(null)}
        label={confirming === 'cancel' ? 'Confirmer l’annulation de la demande' : 'Confirmer la demande d’annulation'}
      >
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">
            {confirming === 'cancel' ? 'Annuler cette demande ?' : 'Demander l’annulation de cette absence ?'}
          </h2>
          <p className="text-sm text-muted">
            {confirming === 'cancel'
              ? 'La demande sera retirée et ne pourra plus être soumise.'
              : 'Une nouvelle pré-validation sera nécessaire avant de retirer cette absence du planning.'}
          </p>
          {error && <Alert level="danger">{error}</Alert>}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setConfirming(null)} disabled={pending}>Conserver la demande</Button>
            <Button
              variant="danger"
              onClick={() => confirming === 'cancel'
                ? exec('cancel', cancelRequestAction)
                : exec('request-cancel', requestCancellationAction)}
              loading={inFlight === 'cancel' || inFlight === 'request-cancel'}
            >
              {confirming === 'cancel' ? 'Oui, annuler' : 'Envoyer la demande d’annulation'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Modale raccourcissement (spec 03) */}
      <Modal open={shortenOpen} onClose={() => setShortenOpen(false)} label="Raccourcir l’absence">
        <div className="space-y-4 p-6">
          <h2 className="text-lg font-semibold">Raccourcir cette absence</h2>
          <p className="text-sm text-muted">
            Indiquez la nouvelle date de fin. La demande sera soumise à pré-validation.
            {startDate && <span> Début&nbsp;: {formatMediumFr(startDate)}.</span>}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-sm font-medium">Nouvelle date de fin</span>
              <input
                type="date"
                value={shortEnd}
                min={startDate}
                max={endDate}
                onChange={(e) => setShortEnd(e.target.value)}
                className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
              />
            </label>
            <label className="space-y-1">
              <span className="text-sm font-medium">Partie de fin</span>
              <select
                value={shortPart}
                onChange={(e) => setShortPart(e.target.value as 'FULL' | 'MORNING')}
                className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
              >
                <option value="FULL">Journée complète</option>
                <option value="MORNING">Matin uniquement</option>
              </select>
            </label>
          </div>
          {error && <Alert level="danger">{error}</Alert>}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setShortenOpen(false)}>Annuler</Button>
            <Button
              loading={inFlight === 'shorten'}
              disabled={pending && inFlight !== 'shorten' || !shortEnd || (shortEnd === endDate && shortPart === 'FULL')}
              onClick={() => {
                setError(null);
                setInFlight('shorten');
                start(async () => {
                  const res = await requestShorteningAction(requestId, { newEndDate: shortEnd, newEndPart: shortPart });
                  if (!res.ok) setError(res.error ?? 'Une erreur est survenue.');
                  else { setShortenOpen(false); router.refresh(); }
                  setInFlight(null);
                });
              }}
            >
              <Scissors className="h-4 w-4" aria-hidden /> Demander le raccourcissement
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
