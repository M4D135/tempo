'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { CalendarRange, LayoutGrid } from 'lucide-react';
import { savePref } from '@/lib/save-pref';
import {
  CALENDAR_DISPLAYS,
  CALENDAR_DISPLAY_LABELS,
  CALENDAR_PERIODS,
  CALENDAR_PERIOD_LABELS,
  encodeCalendarChoice,
  isCalendarDisplay,
  isCalendarPeriod,
  type CalendarChoice,
} from '@/server/domain/calendar-display';

/**
 * Deux listes indépendantes : la forme (« Affichage ») et la durée
 * (« Période »). Les 25 combinaisons existent ; le choix est mémorisé dans le
 * profil et le cookie, puis remplace l'ancienne `vue=` de l'URL.
 */
export function CalendarDisplayPicker({ value }: { value: CalendarChoice }) {
  const router = useRouter();
  const params = useSearchParams();

  function choose(next: CalendarChoice) {
    const query = new URLSearchParams(params.toString());
    query.delete('vue');
    query.delete('annee');
    query.delete('jour');
    if (next.period !== 'semaine') query.delete('ancre');
    // La sélection matin/après-midi ne survit qu'aux formes qui la proposent.
    query.delete('selection');
    query.set('affichage', next.display);
    query.set('periode', next.period);
    void savePref('cal:vue', encodeCalendarChoice(next));
    router.push(`/calendrier?${query.toString()}`);
  }

  const fieldClass = 'inline-flex h-9 min-w-0 items-center gap-2 rounded-control border border-line bg-raised px-3 focus-within:ring-2 focus-within:ring-primary/40';
  const selectClass = 'min-w-0 flex-1 cursor-pointer bg-transparent text-sm font-semibold outline-none';

  return (
    <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex" role="group" aria-label="Affichage et période du calendrier">
      <label className={fieldClass}>
        <LayoutGrid className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
        <span className="sr-only sm:not-sr-only sm:text-sm sm:font-medium">Affichage</span>
        <select
          aria-label="Affichage"
          value={value.display}
          onChange={(event) => {
            if (isCalendarDisplay(event.target.value)) choose({ ...value, display: event.target.value });
          }}
          className={selectClass}
        >
          {CALENDAR_DISPLAYS.map((display) => (
            <option key={display} value={display}>{CALENDAR_DISPLAY_LABELS[display]}</option>
          ))}
        </select>
      </label>
      <label className={fieldClass}>
        <CalendarRange className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
        <span className="sr-only sm:not-sr-only sm:text-sm sm:font-medium">Période</span>
        <select
          aria-label="Période"
          value={value.period}
          onChange={(event) => {
            if (isCalendarPeriod(event.target.value)) choose({ ...value, period: event.target.value });
          }}
          className={selectClass}
        >
          {CALENDAR_PERIODS.map((period) => (
            <option key={period} value={period}>{CALENDAR_PERIOD_LABELS[period]}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
