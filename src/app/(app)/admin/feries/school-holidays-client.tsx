'use client';

// Réglages des vacances scolaires : zone, génération officielle, périodes
// manuelles. Le module entier se coupe en retirant la zone.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarOff, Plus, Sparkles, Trash2 } from 'lucide-react';
import { Alert, Button, Card, Pill, cn } from '@/components/ui';
import type { SchoolHolidayCatalogStatus } from '@/server/domain/school-holidays';
import type { SchoolHolidayPeriodRow } from '@/server/services/school-holidays';
import {
  addSchoolHolidayPeriodAction,
  generateSchoolHolidaysAction,
  removeSchoolHolidayPeriodAction,
  setSchoolHolidaysZoneAction,
  type AdminResult,
} from '../actions';

const inputClass = 'w-full h-10 px-3 rounded-control border border-line bg-raised text-fg';

export function SchoolHolidaysTools({
  zone,
  periods,
  years,
  catalogStatus,
}: {
  zone: string | null;
  periods: SchoolHolidayPeriodRow[];
  years: number[];
  catalogStatus: SchoolHolidayCatalogStatus | null;
}) {
  const router = useRouter();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const run = (fn: () => Promise<AdminResult>, reset = false) =>
    start(async () => {
      const res = await fn();
      setResult(res);
      if (res.ok) {
        if (reset) {
          setName('');
          setStartDate('');
          setEndDate('');
        }
        router.refresh();
      }
    });

  return (
    <Card className="p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-medium">Vacances scolaires</h2>
          <p className="text-sm text-muted">
            Zones françaises A, B, C et Corse. Les calendriers apparaissent dans la vue
            calendrier dès qu’une zone est choisie.
          </p>
        </div>
        {zone && <Pill tone="info">{zone === 'CORSE' ? 'Corse' : `Zone ${zone}`}</Pill>}
      </div>

      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result?.ok && result.message && <Alert level="success">{result.message}</Alert>}

      {zone && catalogStatus && (
        <Alert level={catalogStatus.targetAvailable ? 'info' : 'warning'}
          title={catalogStatus.targetAvailable ? 'Catalogue officiel contrôlé' : 'Mise à jour du catalogue requise'}
        >
          {catalogStatus.targetAvailable ? (
            <>
              L’année {catalogStatus.targetSchoolYear}-{catalogStatus.targetSchoolYear + 1} est disponible.
              {' '}Dernière année embarquée : {catalogStatus.latestAvailableYear}-{(catalogStatus.latestAvailableYear ?? 0) + 1}.
            </>
          ) : (
            <>
              L’année {catalogStatus.targetSchoolYear}-{catalogStatus.targetSchoolYear + 1} n’est pas encore embarquée.
              {' '}Ajoutez ses périodes manuellement en attendant la prochaine mise à jour officielle.
            </>
          )}
          {catalogStatus.provisionalSummerEnd && (
            <span className="block mt-1">
              La fin des grandes vacances reste provisoirement fixée au 31 août,
              jusqu’à la publication de la rentrée suivante.
            </span>
          )}
          {!catalogStatus.nextAvailable && (
            <span className="block mt-1">
              L’année suivante n’est pas encore embarquée ; le contrôle de maintenance
              la signalera dès son apparition dans les données du ministère.
            </span>
          )}
          {catalogStatus.source && (
            <span className="block mt-1">
              Source vérifiée le {catalogStatus.source.checkedOn.split('-').reverse().join('/')} :{' '}
              <a
                href={catalogStatus.source.url}
                target="_blank"
                rel="noreferrer"
                className="font-medium underline underline-offset-2"
              >
                {catalogStatus.source.label}
              </a>
            </span>
          )}
        </Alert>
      )}

      <div className="flex flex-wrap items-end gap-2.5">
        <div className="space-y-1">
          <label htmlFor="school-zone" className="block text-xs font-medium text-muted">
            Zone de l’organisation
          </label>
          <select
            id="school-zone"
            value={zone ?? ''}
            disabled={pending}
            onChange={(event) => run(() => setSchoolHolidaysZoneAction(event.target.value || null))}
            className={cn(inputClass, 'w-44')}
          >
            <option value="">Désactivé</option>
            <option value="A">Zone A</option>
            <option value="B">Zone B</option>
            <option value="C">Zone C</option>
            <option value="CORSE">Corse</option>
          </select>
        </div>
        {zone && years.map((year) => (
          <Button
            key={year}
            variant="secondary"
            disabled={pending}
            onClick={() => run(() => generateSchoolHolidaysAction(year))}
          >
            <Sparkles className="h-4 w-4" aria-hidden />
            Générer {year}-{year + 1}
          </Button>
        ))}
      </div>

      {zone && (
        <form
          className="grid gap-2.5 sm:grid-cols-[1fr_auto_auto_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || !startDate || !endDate) return;
            run(() => addSchoolHolidayPeriodAction({ name, startDate, endDate }), true);
          }}
        >
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Nom (ex. Pont de mai)"
            maxLength={80}
            aria-label="Nom de la période"
            className={inputClass}
          />
          <input
            type="date"
            value={startDate}
            onChange={(event) => setStartDate(event.target.value)}
            aria-label="Premier jour"
            className={inputClass}
          />
          <input
            type="date"
            value={endDate}
            onChange={(event) => setEndDate(event.target.value)}
            aria-label="Dernier jour"
            className={inputClass}
          />
          <Button type="submit" variant="secondary" disabled={pending || !name.trim() || !startDate || !endDate}>
            <Plus className="h-4 w-4" aria-hidden /> Ajouter
          </Button>
        </form>
      )}

      {periods.length > 0 ? (
        <ul className="divide-y divide-line rounded-control border border-line">
          {periods.map((period) => (
            <li key={period.id} className="flex items-center gap-3 px-3.5 py-2.5">
              <CalendarOff className="h-4 w-4 text-faint shrink-0" aria-hidden />
              <span className="flex-1 min-w-0 text-sm">
                <span className="font-medium">{period.name}</span>
                <span className="text-muted">
                  {' '}· du {period.startDate.split('-').reverse().join('/')} au {period.endDate.split('-').reverse().join('/')}
                </span>
              </span>
              <span className="text-[0.65rem] text-muted shrink-0">
                {period.source === 'official_fr' ? 'Officiel' : 'Manuel'}
              </span>
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => removeSchoolHolidayPeriodAction(period.id))}
                aria-label={`Retirer ${period.name}`}
                className="press h-8 w-8 inline-flex items-center justify-center rounded-control text-muted hover:bg-danger-soft hover:text-danger"
              >
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : zone ? (
        <p className="text-sm text-muted">
          Aucune période enregistrée. Générez l’année scolaire courante ou ajoutez
          des périodes manuellement.
        </p>
      ) : null}
    </Card>
  );
}
