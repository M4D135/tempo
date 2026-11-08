'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { addHolidayAction, generateHolidaysAction, removeHolidayAction, type AdminResult } from '../actions';

interface HolidayZoneOption {
  id: string;
  label: string;
}

export function HolidayTools({
  calendarId,
  year,
  zone,
  zones,
  countryCode,
}: {
  calendarId: string;
  year: number;
  zone: string;
  zones: HolidayZoneOption[];
  countryCode: string;
}) {
  const router = useRouter();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const yearId = `gen-year-${calendarId}`;
  const spanId = `gen-span-${calendarId}`;
  const zoneId = `gen-zone-${calendarId}`;
  const dateId = `add-date-${calendarId}`;
  const nameId = `add-name-${calendarId}`;

  const run = (fn: () => Promise<AdminResult>) =>
    start(async () => {
      setResult(null);
      const res = await fn();
      setResult(res);
      if (res.ok) router.refresh();
    });

  return (
    <div className="space-y-3">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result?.ok && <Alert level="success">{result.message}</Alert>}
      <div className="grid gap-3 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <form
          action={(form: FormData) => {
            const startYear = Number(form.get('year'));
            const span = Number(form.get('span'));
            run(() => generateHolidaysAction(
              calendarId,
              startYear,
              startYear + span - 1,
              String(form.get('zone')),
            ));
          }}
          className="grid gap-2 sm:grid-cols-[minmax(8rem,1fr)_7rem_8rem_auto] sm:items-end"
        >
          <div className="space-y-1.5">
            <label htmlFor={zoneId} className="block text-sm font-medium">Catalogue français</label>
            <select
              id={zoneId}
              name="zone"
              defaultValue={zone}
              disabled={countryCode.toUpperCase() !== 'FR'}
              className="h-10 w-full px-3 rounded-control border border-line bg-raised text-sm disabled:opacity-60"
            >
              {zones.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor={yearId} className="block text-sm font-medium">Dès</label>
            <select id={yearId} name="year" defaultValue={year} className="h-10 w-full px-3 rounded-control border border-line bg-raised text-sm">
              {[year - 1, year, year + 1, year + 2].map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor={spanId} className="block text-sm font-medium">Période</label>
            <select id={spanId} name="span" defaultValue={3} className="h-10 w-full px-3 rounded-control border border-line bg-raised text-sm">
              <option value={1}>1 an</option>
              <option value={3}>3 ans</option>
            </select>
          </div>
          <Button
            type="submit"
            variant="secondary"
            loading={pending}
            disabled={countryCode.toUpperCase() !== 'FR'}
          >
            <Sparkles className="h-4 w-4" aria-hidden /> Synchroniser
          </Button>
        </form>

        <form
          action={(form: FormData) =>
            run(() => addHolidayAction(calendarId, String(form.get('date')), String(form.get('name'))))
          }
          className="grid gap-2 sm:grid-cols-[10rem_minmax(10rem,1fr)_auto] sm:items-end"
        >
          <div className="space-y-1.5">
            <label htmlFor={dateId} className="block text-sm font-medium">Ajouter un jour</label>
            <input id={dateId} name="date" type="date" required className="h-10 w-full px-3 rounded-control border border-line bg-raised text-sm" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={nameId} className="block text-sm font-medium">Nom</label>
            <input id={nameId} name="name" required maxLength={80} placeholder="Pont de l’Ascension" className="h-10 w-full px-3 rounded-control border border-line bg-raised text-sm" />
          </div>
          <Button type="submit" variant="secondary" loading={pending}>
            <Plus className="h-4 w-4" aria-hidden /> Ajouter
          </Button>
        </form>
      </div>
      {countryCode.toUpperCase() !== 'FR' && (
        <p className="text-xs text-warning">
          La synchronisation officielle est réservée aux calendriers dont le pays est FR. Les ajouts manuels restent disponibles.
        </p>
      )}
    </div>
  );
}

export function RemoveHolidayButton({ holidayId, label }: { holidayId: string; label: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (confirming) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs">
        {error && <span className="text-danger">{error}</span>}
        <span className="text-muted">Retirer ?</span>
        <Button
          variant="danger"
          size="sm"
          loading={pending}
          onClick={() =>
            start(async () => {
              const res = await removeHolidayAction(holidayId);
              if (!res.ok) {
                setError(res.error);
              } else {
                setConfirming(false);
                router.refresh();
              }
            })
          }
        >
          Oui
        </Button>
        <Button variant="ghost" size="sm" onClick={() => { setConfirming(false); setError(null); }}>
          Non
        </Button>
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      className="h-8 w-8 inline-flex items-center justify-center rounded-control text-muted hover:bg-danger-soft hover:text-danger"
      aria-label={`Retirer ${label}`}
      title="Retirer"
    >
      <Trash2 className="h-4 w-4" aria-hidden />
    </button>
  );
}
