'use client';

import { useState, useTransition, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { UserX } from 'lucide-react';
import { Alert, Button, Modal } from '@/components/ui';
import { offboardUserAction, previewOffboardingAction } from '../actions';
import type { OffboardingPreview } from '../actions';

export function OffboardModal({
  open,
  onClose,
  userId,
  userName,
  today,
}: {
  open: boolean;
  onClose: () => void;
  userId: string;
  userName: string;
  today: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [preview, setPreview] = useState<OffboardingPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [confirmed, setConfirmed] = useState(false);

  const loadPreview = (date: string) => {
    if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    setInFlight('preview');
    start(async () => {
      const res = await previewOffboardingAction(userId, date);
      if (res.ok) { setPreview(res.preview); setError(null); } else setError(res.error);
      setInFlight(null);
    });
  };

  useEffect(() => {
    if (!open || !userId) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setPreview(null);
      setError(null);
      setReason('');
      setEffectiveDate(today);
      setConfirmed(false);
      setInFlight('preview');
      start(async () => {
        const res = await previewOffboardingAction(userId, today);
        if (!cancelled) {
          if (res.ok) setPreview(res.preview);
          else setError(res.error);
          setInFlight(null);
        }
      });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, userId, today]);

  const close = () => {
    setPreview(null);
    setError(null);
    setReason('');
    setEffectiveDate(today);
    setConfirmed(false);
    setInFlight(null);
    onClose();
  };

  const doOffboard = () => {
    setError(null);
    setInFlight('offboard');
    start(async () => {
      const res = await offboardUserAction({
        userId,
        reason: reason.trim() || undefined,
        effectiveDate: effectiveDate || undefined,
      });
      if (res.ok) {
        close();
        router.refresh();
      } else {
        setError(res.error);
      }
      setInFlight(null);
    });
  };

  return (
    <Modal open={open} onClose={close} label="Désactiver un utilisateur">
      <div className="space-y-4">
        <h2 className="text-lg font-semibold flex items-center gap-2">
          <UserX className="h-5 w-5 text-danger" aria-hidden />
          Désactiver {userName}
        </h2>

        {error && <Alert level="danger">{error}</Alert>}

        {preview && (
          <div className="space-y-2 text-sm">
            <p className="font-medium">Effets de la désactivation :</p>
            <ul className="space-y-1 text-muted">
              <li>
                {preview.pendingApprovals} approbation{preview.pendingApprovals > 1 ? 's' : ''} en attente
                {preview.pendingApprovals > 0 ? ' réaffectée(s)' : ''}.
              </li>
              <li>
                {preview.pendingBalanceAdjustments} correction{preview.pendingBalanceAdjustments > 1 ? 's' : ''} de solde en attente
                {preview.pendingBalanceAdjustments > 0 ? ' réaffectée(s) à un autre manager éligible' : ''}.
              </li>
              <li>
                {preview.futureRequests} absence{preview.futureRequests > 1 ? 's' : ''} à venir annulée{preview.futureRequests > 1 ? 's' : ''} et restituée{preview.futureRequests > 1 ? 's' : ''} sur les comptes du partant.
                {preview.straddlingRequests > 0 && (
                  <span className="block text-warning">
                    {preview.straddlingRequests} absence{preview.straddlingRequests > 1 ? 's' : ''} déjà commencée{preview.straddlingRequests > 1 ? 's' : ''} restent à traiter manuellement.
                  </span>
                )}
              </li>
              <li>
                {preview.activeDelegations} délégation{preview.activeDelegations > 1 ? 's' : ''}
                {preview.activeDelegations > 0 ? ' révoquée(s)' : ''}.
              </li>
              <li>
                {preview.balanceAccounts} compte{preview.balanceAccounts > 1 ? 's' : ''} de solde
                {preview.balanceAccounts > 0 ? ' gelé(s)' : ''}.
              </li>
              <li>Sessions actives coupées.</li>
            </ul>
          </div>
        )}

        {inFlight === 'preview' && <p className="text-sm text-muted">Analyse des effets…</p>}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-sm font-medium">Motif (optionnel)</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={2}
              placeholder="Raison de la désactivation…"
              className="w-full px-3.5 py-2 rounded-control border border-line bg-raised placeholder:text-faint text-sm"
            />
          </label>
          <label className="space-y-1">
            <span className="text-sm font-medium">Date d&rsquo;effet</span>
            <input
              type="date"
              value={effectiveDate}
              onChange={(e) => { setEffectiveDate(e.target.value); loadPreview(e.target.value); }}
              className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
            />
          </label>
        </div>

        <label className="flex items-start gap-2.5 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-line text-primary-ink focus:ring-primary"
          />
          <span className="text-sm font-medium">
            Je confirme la désactivation définitive de <strong>{userName}</strong>.
          </span>
        </label>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={close} disabled={pending}>Annuler</Button>
          <Button
            variant="danger"
            onClick={doOffboard}
            disabled={!confirmed || pending || inFlight === 'preview'}
            loading={inFlight === 'offboard'}
          >
            <UserX className="h-4 w-4" aria-hidden /> Désactiver
          </Button>
        </div>
      </div>
    </Modal>
  );
}
