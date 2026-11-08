'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Check, X } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { Modal } from '@/components/modal';
import { decideAccountRequestAction, type AdminResult } from '../actions';

export function AccountRequestActions({
  requestId,
  teams,
}: {
  requestId: string;
  teams: Array<{ id: string; label: string }>;
}) {
  const router = useRouter();
  const [teamId, setTeamId] = useState('');
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const [inFlight, setInFlight] = useState<'approve' | 'reject' | null>(null);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [rejectNote, setRejectNote] = useState('');

  const decide = (approve: boolean) => {
    setInFlight(approve ? 'approve' : 'reject');
    start(async () => {
      const res = await decideAccountRequestAction(requestId, approve, {
        teamId: teamId || undefined,
        note: approve ? undefined : rejectNote.trim() || undefined,
      });
      setResult(res);
      setInFlight(null);
      setConfirmingReject(false);
      if (res.ok && !res.secret) router.refresh();
      // Avec un secret (mot de passe provisoire), on reste affiché pour le copier.
    });
  };

  if (result?.ok) {
    return (
      <Alert level="success">
        {result.message}
        {result.secret && (
          <span className="block mt-1.5">
            Mot de passe provisoire :{' '}
            <code className="font-mono bg-raised border border-line rounded px-1.5 py-0.5 select-all">{result.secret}</code>
            {' '}— transmettez-le de façon sécurisée, il ne sera plus affiché.
            <Button size="sm" variant="secondary" className="ml-2" onClick={() => router.refresh()}>OK</Button>
          </span>
        )}
      </Alert>
    );
  }

  return (
    <div className="space-y-2.5">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="text-sm text-muted" htmlFor={`team-${requestId}`}>Équipe :</label>
        <select
          id={`team-${requestId}`}
          value={teamId}
          onChange={(e) => setTeamId(e.target.value)}
          className="h-10 px-3 rounded-control border border-line bg-raised text-sm"
        >
          <option value="">— À rattacher plus tard —</option>
          {teams.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
        <Button size="sm" onClick={() => decide(true)} loading={inFlight === 'approve'} disabled={pending && inFlight !== 'approve'}>
          <Check className="h-4 w-4" aria-hidden /> Approuver et créer le compte
        </Button>
        <Button size="sm" variant="ghost" className="text-danger" onClick={() => setConfirmingReject(true)} disabled={pending}>
          <X className="h-4 w-4" aria-hidden /> Refuser
        </Button>
      </div>
      <Modal
        open={confirmingReject}
        onClose={() => {
          if (pending) return;
          setConfirmingReject(false);
          setRejectNote('');
        }}
        label="Confirmer le refus de la demande de compte"
      >
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold">Refuser cette demande de compte ?</h2>
            <p className="mt-1 text-sm text-muted">La personne ne recevra aucun accès à Tempo.</p>
          </div>
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Note interne (facultative)</span>
            <input
              type="text"
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
              className="h-10 w-full rounded-control border border-line bg-raised px-3"
            />
          </label>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => { setConfirmingReject(false); setRejectNote(''); }} disabled={pending}>
              Annuler
            </Button>
            <Button variant="danger" onClick={() => decide(false)} loading={inFlight === 'reject'}>
              Confirmer le refus
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
