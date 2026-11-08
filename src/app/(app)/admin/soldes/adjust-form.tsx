'use client';

import { periodBoundsForYear, DEFAULT_LEAVE_PERIOD, type LeavePeriodConfig } from '@/server/domain/period';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button } from '@/components/ui';
import { adjustBalanceAction, type AdminResult } from '../actions';

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

export function AdjustForm({
  userId,
  leaveTypes,
  year,
  today,
  period = DEFAULT_LEAVE_PERIOD,
}: {
  userId: string;
  leaveTypes: Array<{ id: string; label: string }>;
  year: number;
  today: string;
  period?: LeavePeriodConfig;
}) {
  const router = useRouter();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const [selectedYear, setSelectedYear] = useState(year);
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());

  const submit = (form: FormData) =>
    start(async () => {
      const res = await adjustBalanceAction({
        userId,
        leaveTypeId: String(form.get('leaveTypeId')),
        year: selectedYear,
        effectiveDate,
        quantity: Number(String(form.get('quantity')).replace(',', '.')),
        reason: String(form.get('reason') ?? ''),
        clientRequestId,
        allowProtectedPeriod: form.get('allowProtectedPeriod') === 'on',
      });
      setResult(res);
      if (res.ok) {
        setClientRequestId(crypto.randomUUID());
        router.refresh();
      }
    });

  return (
    <form action={submit} className="space-y-3.5">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result?.ok && <Alert level="success">{result.message}</Alert>}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="space-y-1.5">
          <label htmlFor="adj-type" className="block text-sm font-medium">Type</label>
          <select id="adj-type" name="leaveTypeId" className={inputClass}>
            {leaveTypes.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="adj-year" className="block text-sm font-medium">Exercice (année de début)</label>
          <select
            id="adj-year"
            name="year"
            value={selectedYear}
            onChange={(event) => {
              const nextYear = Number(event.target.value);
              setSelectedYear(nextYear);
              const bounds = periodBoundsForYear(nextYear, period);
              if (effectiveDate < bounds.periodStart || effectiveDate > bounds.periodEnd) {
                setEffectiveDate(bounds.periodStart);
              }
            }}
            className={inputClass}
          >
            {[year - 1, year, year + 1].map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="adj-effective-date" className="block text-sm font-medium">Date d’effet</label>
          <input
            id="adj-effective-date"
            name="effectiveDate"
            type="date"
            min={periodBoundsForYear(selectedYear, period).periodStart}
            max={periodBoundsForYear(selectedYear, period).periodEnd}
            value={effectiveDate}
            onChange={(event) => setEffectiveDate(event.target.value)}
            className={inputClass}
            required
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="adj-qty" className="block text-sm font-medium">Quantité (± jours)</label>
          <input
            id="adj-qty" name="quantity" type="number" step="0.5" required
            placeholder="+2 ou -1,5" className={inputClass}
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="adj-reason" className="block text-sm font-medium">
          Justification <span className="text-danger">*</span>
        </label>
        <input
          id="adj-reason" name="reason" required minLength={3} maxLength={500}
          placeholder="Ex. : régularisation import, prime d’ancienneté…" className={inputClass}
        />
      </div>
      <label className="flex items-start gap-2.5 text-sm text-muted cursor-pointer">
        <input
          type="checkbox"
          name="allowProtectedPeriod"
          className="mt-0.5 h-4 w-4 rounded border-line accent-primary"
        />
        <span>
          Autoriser explicitement une correction exceptionnelle si le solde est gelé ou le compte désactivé. Un exercice clos reste protégé.
        </span>
      </label>
      <Button type="submit" loading={pending}>Enregistrer l’ajustement</Button>
      <p className="text-xs text-faint">
        L’ajustement est ajouté au grand livre — rien n’est jamais écrasé. Le collaborateur est notifié.
      </p>
    </form>
  );
}
