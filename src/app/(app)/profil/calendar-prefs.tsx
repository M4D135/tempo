'use client';

import { useState, useTransition } from 'react';
import { CalendarDays, Check } from 'lucide-react';
import { savePref } from '@/lib/save-pref';
import {
  CALENDAR_DISPLAYS,
  CALENDAR_DISPLAY_LABELS,
  CALENDAR_PERIODS,
  CALENDAR_PERIOD_LABELS,
  DEFAULT_CALENDAR_CHOICE,
  encodeCalendarChoice,
  isCalendarDisplay,
  isCalendarPeriod,
  parseCalendarChoice,
  type CalendarChoice,
} from '@/server/domain/calendar-display';
import { CALENDAR_MY_TEAMS } from '@/server/domain/calendar-access';

interface TeamOption {
  id: string;
  name: string;
}

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

export function CalendarPrefs({
  teams,
  initialView,
  initialTeamId,
  allowAll,
  allowMyTeams = false,
}: {
  teams: TeamOption[];
  /** Préférence enregistrée, nouvelle (« liste-semestre ») ou ancienne (« equipe »). */
  initialView: string;
  initialTeamId: string | null;
  allowAll: boolean;
  allowMyTeams?: boolean;
}) {
  const [choice, setChoice] = useState<CalendarChoice>(parseCalendarChoice(initialView) ?? DEFAULT_CALENDAR_CHOICE);
  const [teamId, setTeamId] = useState(initialTeamId ?? (allowAll ? 'toutes' : ''));
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function change(next: Partial<CalendarChoice>) {
    setChoice((current) => ({ ...current, ...next }));
    setSaved(false);
    setError(null);
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-1.5">
          <label htmlFor="profile-calendar-display" className="block text-sm font-medium">Affichage préféré</label>
          <select
            id="profile-calendar-display"
            value={choice.display}
            onChange={(event) => { if (isCalendarDisplay(event.target.value)) change({ display: event.target.value }); }}
            className={inputClass}
          >
            {CALENDAR_DISPLAYS.map((display) => <option key={display} value={display}>{CALENDAR_DISPLAY_LABELS[display]}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="profile-calendar-period" className="block text-sm font-medium">Période préférée</label>
          <select
            id="profile-calendar-period"
            value={choice.period}
            onChange={(event) => { if (isCalendarPeriod(event.target.value)) change({ period: event.target.value }); }}
            className={inputClass}
          >
            {CALENDAR_PERIODS.map((period) => <option key={period} value={period}>{CALENDAR_PERIOD_LABELS[period]}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="profile-calendar-team" className="block text-sm font-medium">Équipe affichée</label>
          <select id="profile-calendar-team" value={teamId} onChange={(event) => { setTeamId(event.target.value); setSaved(false); setError(null); }} className={inputClass}>
            {allowAll && <option value="toutes">Toutes les équipes</option>}
            {allowMyTeams && <option value={CALENDAR_MY_TEAMS}>Mes équipes</option>}
            {!allowAll && teams.length === 0 && <option value="">Moi uniquement</option>}
            {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select>
        </div>
      </div>
      <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-3">
        <button
          type="button"
          disabled={pending}
          onClick={() => startTransition(async () => {
            const results = await Promise.all([savePref('cal:vue', encodeCalendarChoice(choice)), savePref('cal:equipe', teamId)]);
            const failure = results.find((result) => !result.ok);
            if (failure && !failure.ok) {
              setError(failure.error);
              return;
            }
            setSaved(true);
          })}
          className="press inline-flex h-10 items-center justify-center gap-2 rounded-control bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-50"
        >
          <CalendarDays className="h-4 w-4" aria-hidden />
          {pending ? 'Enregistrement…' : 'Enregistrer ma vue'}
        </button>
        {saved && <span className="inline-flex items-center gap-1 text-sm text-success" role="status"><Check className="h-4 w-4" aria-hidden /> Enregistré</span>}
        {error && <span className="text-sm text-danger" role="alert">{error}</span>}
      </div>
      <p className="text-xs text-muted">Cette configuration vous suit sur tous vos appareils. Un choix fait directement dans le calendrier la met aussi à jour.</p>
    </div>
  );
}
