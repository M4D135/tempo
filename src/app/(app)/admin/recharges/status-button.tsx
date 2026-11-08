'use client';

import { useState, useTransition } from 'react';
import { Alert, Button } from '@/components/ui';
import { previewRechargeActivationAction, setRechargeStatusAction } from './actions';
import type { RechargeActivationPreview } from '@/server/services/recharge-programs';

export function RechargeStatusButton({ id, active }: { id: string; active: boolean }) {
  const [preview, setPreview] = useState<RechargeActivationPreview | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  function onPrepare() {
    setMessage(null);
    start(async () => {
      const r = await previewRechargeActivationAction(id);
      if (r.ok) setPreview(r.preview);
      else setMessage({ ok: false, text: r.error });
    });
  }

  function onConfirm() {
    if (!preview?.hash) return;
    const hash = preview.hash;
    setMessage(null);
    start(async () => {
      const r = await setRechargeStatusAction(id, true, hash);
      setMessage({ ok: r.ok, text: r.ok ? r.message ?? 'Programme activé.' : r.error ?? 'Activation impossible.' });
      if (r.ok) setPreview(null);
    });
  }

  function onPause() {
    setMessage(null);
    start(async () => {
      const r = await setRechargeStatusAction(id, false);
      setMessage({ ok: r.ok, text: r.ok ? r.message ?? 'Programme en pause.' : r.error ?? 'Mise en pause impossible.' });
      if (r.ok) setPreview(null);
    });
  }

  if (active) {
    return (
      <div className="space-y-2">
        <Button type="button" size="sm" variant="secondary" loading={pending} onClick={onPause}>
          Mettre en pause
        </Button>
        {message && <Alert level={message.ok ? 'success' : 'danger'}>{message.text}</Alert>}
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="space-y-2">
        <Button type="button" size="sm" loading={pending} onClick={onPrepare}>Activer…</Button>
        {message && <Alert level={message.ok ? 'success' : 'danger'}>{message.text}</Alert>}
      </div>
    );
  }

  return (
    <div className="w-full rounded-control border border-line bg-raised p-3 text-sm" role="status" aria-live="polite">
      <p className="font-medium">Confirmer l’activation de « {preview.programName} »</p>
      <p className="text-muted">Date d’effet : {preview.activationEffectiveDate}. Aucune occurrence antérieure ne sera créditée.</p>
      <p className="text-muted">
        Prochaines occurrences : {preview.occurrences.slice(0, 5).join(', ') || 'aucune'}.
      </p>
      <p className="text-muted">
        Bénéficiaires créditables : {preview.creditableCount} sur {preview.beneficiaryCount} · {preview.quantity} j chacun
        {preview.creditableCount > 0 ? ` (${preview.creditableCount * preview.quantity} j au total)` : ''}.
        {preview.skippedPast > 0 ? ` ${preview.skippedPast} occurrence(s) passée(s) seront ignorées.` : ''}
      </p>
      {preview.ignored.length > 0 && (
        <p className="text-muted">Ignoré(s) : {preview.ignored.map((i) => `${i.name} (${i.reason})`).join(', ')}.</p>
      )}
      {preview.closeoutPending && <Alert level="warning">Clôture en cours : les occurrences seront différées puis rejouées.</Alert>}
      {preview.activationBlocked && <Alert level="danger">{preview.activationBlocked.message}</Alert>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          loading={pending}
          disabled={!preview.hash || Boolean(preview.activationBlocked)}
          onClick={onConfirm}
        >
          Confirmer l’activation
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setPreview(null)}>Annuler</Button>
      </div>
      {message && <div className="mt-2"><Alert level={message.ok ? 'success' : 'danger'}>{message.text}</Alert></div>}
    </div>
  );
}
