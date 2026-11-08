// Grille compacte des absences à venir — volontairement la même grammaire
// visuelle que la vue « Équipe » du calendrier : une ligne par personne,
// matin et après-midi colorés, week-ends estompés. Server-rendered pur.
// Les types d'absence confidentiels restent indiqués « absent » sans libellé.

import Link from 'next/link';
import { CalendarDays } from 'lucide-react';
import { formatMediumFr } from '@/lib/dates';
import { Avatar } from '@/components/ui';
import { cn } from '@/components/ui';
import type { GridMember } from './grid-types';

type HalfState = GridMember['halves'][number]['morning'];

// Cellules pastel : les demi-journées se lisient d'un regard, sans agresser.
const HALF_CLASS: Record<HalfState, string> = {
  away: 'bg-coral/45',
  tentative: 'bg-warning/45',
  present: 'bg-success/25',
  not_scheduled: 'bg-sunken/80',
  outside_membership: 'bg-raised border border-dashed border-line',
};

const HALF_LABEL: Record<HalfState, string> = {
  away: 'absent',
  tentative: 'demande en attente',
  present: 'présent',
  not_scheduled: 'non travaillé',
  outside_membership: 'hors rattachement',
};

export interface AbsenceGridDay {
  date: string;
  weekday: number;
  isToday: boolean;
}

export function AbsenceGrid({
  days,
  members,
  calendarHref,
}: {
  days: AbsenceGridDay[];
  members: GridMember[];
  calendarHref: string;
}) {
  if (days.length === 0 || members.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-card border border-line bg-raised">
        <div
          className="min-w-max"
          style={{ width: '100%' }}
        >
          {/* En-tête : jours */}
          <div
            className="grid border-b border-line bg-sunken/40"
            style={{ gridTemplateColumns: `minmax(11rem,1.4fr) repeat(${days.length}, minmax(1.6rem,1fr))` }}
          >
            <span className="px-3 py-2 text-[0.65rem] font-semibold uppercase tracking-wide text-faint">
              Collaborateur
            </span>
            {days.map((day) => (
              <span
                key={day.date}
                className={cn(
                  'py-2 text-center text-[0.65rem] font-semibold tabular',
                  day.weekday >= 6 && 'bg-sunken/60 text-faint',
                  day.isToday && 'bg-primary-soft/50 text-primary-ink',
                )}
                title={formatMediumFr(day.date)}
              >
                {day.date.slice(8, 10)}
              </span>
            ))}
          </div>

          {/* Lignes : personnes */}
          <ul className="divide-y divide-line">
            {members.map((member) => (
              <li
                key={member.id}
                className="grid items-center hover:bg-sunken/25"
                style={{ gridTemplateColumns: `minmax(11rem,1.4fr) repeat(${days.length}, minmax(1.6rem,1fr))` }}
              >
                <span className="flex min-w-0 items-center gap-2 px-3 py-2">
                  <Avatar
                    name={member.name}
                    size="xs"
                    emoji={member.avatarEmoji}
                    color={member.avatarColor ?? undefined}
                    imageUrl={member.avatarImage}
                    zoom={member.avatarZoom}
                    offsetX={member.avatarOffsetX}
                    offsetY={member.avatarOffsetY}
                  />
                  {/* Le nom porte l'état du jour : vert si présent, rouge si
                      absent, ambre si une demande est en attente. */}
                  <span
                    className={cn(
                      'truncate text-xs font-medium leading-snug',
                      member.todayState === 'present' && 'text-success',
                      member.todayState === 'away' && 'text-coral',
                      member.todayState === 'tentative' && 'text-warning',
                    )}
                    title={member.name}
                  >
                    {member.name}
                  </span>
                </span>
                {days.map((day, dayIndex) => {
                  const morning = member.halves[dayIndex]?.morning ?? 'not_scheduled';
                  const afternoon = member.halves[dayIndex]?.afternoon ?? 'not_scheduled';
                  const isWeekend = day.weekday >= 6;
                  return (
                    <span
                      key={day.date}
                      className="flex h-9 flex-col justify-center gap-[2px] px-[3px]"
                      title={`${member.name} · ${formatMediumFr(day.date)} · matin : ${HALF_LABEL[morning]} · après-midi : ${HALF_LABEL[afternoon]}`}
                    >
                      <span className="sr-only">Matin : {HALF_LABEL[morning]} ; après-midi : {HALF_LABEL[afternoon]}</span>
                      <span className={cn(
                        'h-[14px] rounded-[3px]',
                        HALF_CLASS[morning],
                        isWeekend && 'opacity-45',
                        day.isToday && 'ring-1 ring-primary/40',
                      )} aria-hidden />
                      <span className={cn(
                        'h-[14px] rounded-[3px]',
                        HALF_CLASS[afternoon],
                        isWeekend && 'opacity-45',
                        day.isToday && 'ring-1 ring-primary/40',
                      )} aria-hidden />
                    </span>
                  );
                })}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.68rem] text-muted">
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-coral/45" aria-hidden /> Absent</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-warning/45" aria-hidden /> Demande en attente</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-success/25" aria-hidden /> Présent</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-sunken/80" aria-hidden /> Non travaillé</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm border border-dashed border-line" aria-hidden /> Hors rattachement</span>
          <span>Matin en haut, après-midi en bas · week-ends estompés</span>
        </p>
        <Link
          href={calendarHref}
          className="press inline-flex h-9 items-center gap-2 rounded-control border border-line bg-raised px-3.5 text-xs font-medium hover:border-primary/40"
        >
          <CalendarDays className="h-3.5 w-3.5 text-primary-ink" aria-hidden />
          Ouvrir dans le calendrier
        </Link>
      </div>
    </div>
  );
}
