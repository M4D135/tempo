'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Check, MessageSquare, Scissors, X } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { decideAction, decideCancellationAction, decideShorteningAction } from '../actions';

export function DecisionPanel({
  requestId,
  version,
  mode,
}: {
  requestId: string;
  version: number;
  mode: 'approval' | 'cancellation' | 'shortening';
}) {
  const router = useRouter();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [needComment, setNeedComment] = useState<null | 'reject' | 'request_changes'>(null);
  const [pending, start] = useTransition();
  const [inFlight, setInFlight] = useState<string | null>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  const finish = (res: { ok: boolean; error?: string }) => {
    if (res.ok) {
      router.push('/validations');
      router.refresh();
    } else {
      setError(res.error ?? 'Une erreur est survenue.');
    }
  };

  const decide = (action: 'approve' | 'reject' | 'request_changes') => {
    if ((action === 'reject' || action === 'request_changes') && !comment.trim()) {
      setNeedComment(action);
      setError('Une justification est obligatoire — expliquez votre décision au collaborateur.');
      commentRef.current?.focus();
      return;
    }
    setNeedComment(null);
    setError(null);
    setInFlight(action);
    start(async () => {
      finish(await decideAction(requestId, version, action, comment.trim() || undefined));
      setInFlight(null);
    });
  };

  const decideCancel = (approve: boolean) => {
    if (!approve && !comment.trim()) {
      setNeedComment('reject');
      setError('Expliquez pourquoi l’annulation est refusée.');
      commentRef.current?.focus();
      return;
    }
    setNeedComment(null);
    setError(null);
    setInFlight(approve ? 'cancel-approve' : 'cancel-reject');
    start(async () => {
      finish(await decideCancellationAction(requestId, version, approve, comment.trim() || undefined));
      setInFlight(null);
    });
  };

  const decideShorten = (approve: boolean) => {
    if (!approve && !comment.trim()) {
      setNeedComment('reject');
      setError('Expliquez pourquoi le raccourcissement est refusé.');
      commentRef.current?.focus();
      return;
    }
    setNeedComment(null);
    setError(null);
    setInFlight(approve ? 'shorten-approve' : 'shorten-reject');
    start(async () => {
      finish(await decideShorteningAction(requestId, version, approve, comment.trim() || undefined));
      setInFlight(null);
    });
  };

  return (
    <div className="space-y-3">
      {error && <div id="decision-comment-error"><Alert level="danger">{error}</Alert></div>}
      <div className="space-y-1.5">
        <label htmlFor="decision-comment" className="block text-sm font-medium">
          Commentaire {needComment ? <span className="text-danger">(obligatoire)</span> : <span className="text-faint font-normal">(visible du collaborateur)</span>}
        </label>
        <textarea
          ref={commentRef}
          id="decision-comment"
          rows={2}
          maxLength={2000}
          value={comment}
          onChange={(e) => {
            setComment(e.target.value);
            if (e.target.value.trim() && needComment) {
              setNeedComment(null);
              setError(null);
            }
          }}
          aria-invalid={!!needComment}
          aria-describedby={needComment ? 'decision-comment-error' : undefined}
          placeholder={mode === 'approval' ? 'Un mot pour accompagner votre décision…' : 'Motif de votre décision…'}
          className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised placeholder:text-faint"
        />
      </div>
      {mode === 'approval' && (
        <div className="flex flex-wrap gap-2.5">
          <Button onClick={() => decide('approve')} loading={inFlight === 'approve'} disabled={pending && inFlight !== 'approve'}>
            <Check className="h-4 w-4" aria-hidden /> Pré-valider
          </Button>
          <Button variant="secondary" onClick={() => decide('request_changes')} loading={inFlight === 'request_changes'} disabled={pending && inFlight !== 'request_changes'}>
            <MessageSquare className="h-4 w-4" aria-hidden /> Demander une modification
          </Button>
          <Button variant="danger" onClick={() => decide('reject')} loading={inFlight === 'reject'} disabled={pending && inFlight !== 'reject'}>
            <X className="h-4 w-4" aria-hidden /> Ne pas pré-valider
          </Button>
        </div>
      )}
      {mode === 'cancellation' && (
        <div className="flex flex-wrap gap-2.5">
          <Button onClick={() => decideCancel(true)} loading={inFlight === 'cancel-approve'} disabled={pending && inFlight !== 'cancel-approve'}>
            <Check className="h-4 w-4" aria-hidden /> Accepter l’annulation
          </Button>
          <Button variant="danger" onClick={() => decideCancel(false)} loading={inFlight === 'cancel-reject'} disabled={pending && inFlight !== 'cancel-reject'}>
            <X className="h-4 w-4" aria-hidden /> Refuser l’annulation
          </Button>
        </div>
      )}
      {mode === 'shortening' && (
        <div className="flex flex-wrap gap-2.5">
          <Button onClick={() => decideShorten(true)} loading={inFlight === 'shorten-approve'} disabled={pending && inFlight !== 'shorten-approve'}>
            <Scissors className="h-4 w-4" aria-hidden /> Appliquer le raccourcissement
          </Button>
          <Button variant="danger" onClick={() => decideShorten(false)} loading={inFlight === 'shorten-reject'} disabled={pending && inFlight !== 'shorten-reject'}>
            <X className="h-4 w-4" aria-hidden /> Refuser le raccourcissement
          </Button>
        </div>
      )}
    </div>
  );
}
