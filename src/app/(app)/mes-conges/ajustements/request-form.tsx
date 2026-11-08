'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowDown, ArrowUp, Send } from 'lucide-react';
import { Alert, Button, cn } from '@/components/ui';
import {
  createBalanceAdjustmentAction,
  type BalanceAdjustmentActionResult,
} from './actions';

interface AdjustableType {
  id: string;
  label: string;
  color: string;
  currentBalance: number;
}

const fieldClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary';

export function BalanceAdjustmentRequestForm({
  leaveTypes,
  today,
  period,
  initialClientRequestId,
}: {
  leaveTypes: AdjustableType[];
  today: string;
  period: { periodStart: string; periodEnd: string };
  initialClientRequestId: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [direction, setDirection] = useState<'add' | 'remove'>('add');
  const [leaveTypeId, setLeaveTypeId] = useState(leaveTypes[0]?.id ?? '');
  const [quantity, setQuantity] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [reason, setReason] = useState('');
  const [clientRequestId, setClientRequestId] = useState(initialClientRequestId);
  const [result, setResult] = useState<BalanceAdjustmentActionResult | null>(null);

  const selectedType = useMemo(
    () => leaveTypes.find((type) => type.id === leaveTypeId),
    [leaveTypeId, leaveTypes],
  );
  const magnitude = Number(quantity.replace(',', '.'));
  const signedQuantity = direction === 'add' ? magnitude : -magnitude;
  const valid =
    !!leaveTypeId
    && Number.isFinite(magnitude)
    && magnitude > 0
    && Math.round(magnitude * 2) === magnitude * 2
    && reason.trim().length >= 3
    && !!effectiveDate;
  const projected =
    selectedType && Number.isFinite(signedQuantity)
      ? selectedType.currentBalance + signedQuantity
      : selectedType?.currentBalance;

  const submit = () => {
    if (!valid) return;
    setResult(null);
    startTransition(async () => {
      const response = await createBalanceAdjustmentAction({
        leaveTypeId,
        effectiveDate,
        quantity: signedQuantity,
        reason,
        clientRequestId,
      });
      setResult(response);
      if (response.ok) {
        setQuantity('');
        setReason('');
        setClientRequestId(crypto.randomUUID());
        router.refresh();
      }
    });
  };

  if (leaveTypes.length === 0) {
    return (
      <Alert level="info">
        Aucun type de congé avec solde n’est disponible pour une correction.
      </Alert>
    );
  }

  return (
    <div className="space-y-4">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result?.ok && (
        <Alert level="success">
          Demande transmise à votre manager. Votre solde ne changera qu’après son accord.
        </Alert>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label htmlFor="adjustment-type" className="block text-sm font-medium">
            Solde concerné
          </label>
          <select
            id="adjustment-type"
            value={leaveTypeId}
            onChange={(event) => setLeaveTypeId(event.target.value)}
            className={fieldClass}
          >
            {leaveTypes.map((type) => (
              <option key={type.id} value={type.id}>{type.label}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="adjustment-date" className="block text-sm font-medium">
            Date d’effet
          </label>
          <input
            id="adjustment-date"
            type="date"
            min={period.periodStart}
            max={period.periodEnd}
            value={effectiveDate}
            onChange={(event) => setEffectiveDate(event.target.value)}
            className={fieldClass}
            required
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-[auto_minmax(0,1fr)] gap-3">
        <fieldset className="space-y-1.5">
          <legend className="block text-sm font-medium mb-1.5">Sens</legend>
          <div className="inline-flex rounded-control border border-line bg-sunken p-1 h-11">
            <button
              type="button"
              onClick={() => setDirection('add')}
              aria-pressed={direction === 'add'}
              className={cn(
                'press inline-flex items-center gap-1.5 rounded-[calc(var(--radius-control)-4px)] px-3 text-sm font-medium',
                direction === 'add' ? 'bg-raised text-success shadow-card' : 'text-muted',
              )}
            >
              <ArrowUp className="h-4 w-4" aria-hidden /> Ajouter
            </button>
            <button
              type="button"
              onClick={() => setDirection('remove')}
              aria-pressed={direction === 'remove'}
              className={cn(
                'press inline-flex items-center gap-1.5 rounded-[calc(var(--radius-control)-4px)] px-3 text-sm font-medium',
                direction === 'remove' ? 'bg-raised text-danger shadow-card' : 'text-muted',
              )}
            >
              <ArrowDown className="h-4 w-4" aria-hidden /> Retirer
            </button>
          </div>
        </fieldset>
        <div className="space-y-1.5">
          <label htmlFor="adjustment-quantity" className="block text-sm font-medium">
            Quantité en jours
          </label>
          <input
            id="adjustment-quantity"
            type="number"
            min="0.5"
            step="0.5"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            placeholder="Ex. 1,5"
            className={fieldClass}
            required
          />
        </div>
      </div>

      {selectedType && (
        <div className="rounded-control border border-line bg-sunken/60 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted">Aperçu sur le solde courant</span>
          <span className="tabular font-medium">
            {selectedType.currentBalance.toLocaleString('fr-FR')} j
            <span className="mx-2 text-faint">→</span>
            <span className={cn(
              projected != null && projected < 0 ? 'text-danger' : 'text-success',
            )}>
              {projected?.toLocaleString('fr-FR')} j
            </span>
          </span>
        </div>
      )}

      <div className="space-y-1.5">
        <label htmlFor="adjustment-reason" className="block text-sm font-medium">
          Pourquoi ce solde doit-il être corrigé ?
        </label>
        <textarea
          id="adjustment-reason"
          rows={3}
          minLength={3}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Ex. une journée acquise n’apparaît pas, une déduction a été comptée deux fois…"
          className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint"
          required
        />
        <p className="text-xs text-faint">
          Cette justification reste visible uniquement par vous et par le manager chargé de la décision.
        </p>
      </div>

      <Button onClick={submit} loading={pending} disabled={!valid}>
        <Send className="h-4 w-4" aria-hidden /> Envoyer au manager
      </Button>
    </div>
  );
}
