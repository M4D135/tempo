'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Check, X } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { decideBalanceAdjustmentAction } from '../../actions';

export function BalanceAdjustmentDecisionPanel({
  requestId,
  version,
}: {
  requestId: string;
  version: number;
}) {
  const router = useRouter();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [inFlight, setInFlight] = useState<'approve' | 'reject' | null>(null);
  const [commentRequired, setCommentRequired] = useState(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  const decide = (decision: 'approve' | 'reject') => {
    if (decision === 'reject' && !comment.trim()) {
      setCommentRequired(true);
      setError('Expliquez au collaborateur pourquoi la correction est refusée.');
      commentRef.current?.focus();
      return;
    }
    setCommentRequired(false);
    setError(null);
    setInFlight(decision);
    startTransition(async () => {
      const result = await decideBalanceAdjustmentAction(
        requestId,
        version,
        decision,
        comment.trim() || undefined,
      );
      if (result.ok) {
        router.push('/validations');
        router.refresh();
      } else {
        setError(result.error);
        setInFlight(null);
      }
    });
  };

  return (
    <div className="space-y-3">
      {error && <div id="balance-adjustment-comment-error"><Alert level="danger">{error}</Alert></div>}
      <div className="space-y-1.5">
        <label htmlFor="balance-adjustment-decision" className="block text-sm font-medium">
          Commentaire
          <span className="text-faint font-normal"> (obligatoire en cas de refus)</span>
        </label>
        <textarea
          ref={commentRef}
          id="balance-adjustment-decision"
          rows={3}
          maxLength={2_000}
          value={comment}
          onChange={(event) => {
            setComment(event.target.value);
            if (event.target.value.trim() && commentRequired) {
              setCommentRequired(false);
              setError(null);
            }
          }}
          aria-invalid={commentRequired}
          aria-describedby={commentRequired ? 'balance-adjustment-comment-error' : undefined}
          placeholder="Un mot pour accompagner votre décision…"
          className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised placeholder:text-faint"
        />
      </div>
      <div className="flex flex-wrap gap-2.5">
        <Button
          onClick={() => decide('approve')}
          loading={inFlight === 'approve'}
          disabled={pending && inFlight !== 'approve'}
        >
          <Check className="h-4 w-4" aria-hidden /> Approuver la correction
        </Button>
        <Button
          variant="danger"
          onClick={() => decide('reject')}
          loading={inFlight === 'reject'}
          disabled={pending && inFlight !== 'reject'}
        >
          <X className="h-4 w-4" aria-hidden /> Refuser
        </Button>
      </div>
    </div>
  );
}
