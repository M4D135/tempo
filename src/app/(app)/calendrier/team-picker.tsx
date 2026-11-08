'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { UsersRound } from 'lucide-react';
import { cn } from '@/components/ui';
import { savePref } from '@/lib/save-pref';
import { CALENDAR_MY_TEAMS } from '@/server/domain/calendar-access';

interface TeamLite {
  id: string;
  name: string;
  color: string;
}

export function CalendarTeamPicker({
  teams,
  activeTeamId,
  allowAll,
  allowMyTeams = false,
  myTeamsActive = false,
  month,
  visibleStart,
  visibleEnd,
}: {
  teams: TeamLite[];
  activeTeamId: string | null;
  allowAll: boolean;
  /** Responsable de plusieurs équipes avec seul calendar.view.team. */
  allowMyTeams?: boolean;
  myTeamsActive?: boolean;
  month: string;
  visibleStart: string;
  visibleEnd: string;
}) {
  const router = useRouter();
  const params = useSearchParams();

  function choose(value: string | null) {
    const next = new URLSearchParams(params.toString());
    if (value === CALENDAR_MY_TEAMS || value === 'toutes') next.set('equipe', value);
    else next.delete('equipe');
    next.delete('jour');
    // Persiste le choix d'équipe pour les prochaines visites.
    void savePref('cal:equipe', value ?? (allowAll ? 'toutes' : ''), month, visibleStart, visibleEnd);
    router.replace(`/calendrier?${next.toString()}`);
  }

  const selectedValue = myTeamsActive
    ? CALENDAR_MY_TEAMS
    : activeTeamId ?? (allowAll ? 'toutes' : teams[0]?.id ?? '');

  return (
    <>
      <label className="flex h-10 w-full items-center gap-2 rounded-control border border-line bg-raised px-3 sm:hidden">
        <UsersRound className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
        <span className="text-sm font-medium">Équipe</span>
        <select
          aria-label="Équipe affichée"
          value={selectedValue}
          onChange={(event) => choose(event.target.value || null)}
          className="min-w-0 flex-1 cursor-pointer bg-transparent text-right text-sm font-semibold outline-none"
        >
          {teams.map((team) => (
            <option key={team.id} value={team.id}>{team.name}</option>
          ))}
          {allowMyTeams && <option value={CALENDAR_MY_TEAMS}>Mes équipes</option>}
          {allowAll && <option value="toutes">Toutes</option>}
          {!allowAll && teams.length === 0 && <option value="">Moi uniquement</option>}
        </select>
      </label>
      <nav aria-label="Équipes" className="ml-auto hidden flex-wrap gap-1.5 sm:flex">
        {teams.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => choose(t.id)}
            aria-current={!myTeamsActive && activeTeamId === t.id ? 'page' : undefined}
            className={cn(
              'press h-8 px-3 rounded-full text-sm font-medium inline-flex items-center gap-1.5',
              !myTeamsActive && activeTeamId === t.id ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken',
            )}
          >
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: t.color }} aria-hidden />
            {t.name}
          </button>
        ))}
        {allowMyTeams && (
          <button
            type="button"
            onClick={() => choose(CALENDAR_MY_TEAMS)}
            aria-current={myTeamsActive ? 'page' : undefined}
            className={cn(
              'press h-8 px-3 rounded-full text-sm font-medium inline-flex items-center',
              myTeamsActive ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken',
            )}
          >
            Mes équipes
          </button>
        )}
        {allowAll && (
          <button
            type="button"
            onClick={() => choose('toutes')}
            aria-current={!myTeamsActive && activeTeamId === null ? 'page' : undefined}
            className={cn(
              'press h-8 px-3 rounded-full text-sm font-medium inline-flex items-center',
              !myTeamsActive && activeTeamId === null ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken',
            )}
          >
            Toutes
          </button>
        )}
      </nav>
    </>
  );
}
