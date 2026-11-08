// Forme « Liste » : les journées concernées, l'une sous l'autre. Pour les
// périodes longues, la liste est regroupée par mois puis par semaine ; les
// jours sans absence, anniversaire, férié ou moment d'équipe sont omis.

import Link from 'next/link';
import { GraduationCap } from 'lucide-react';
import { Card, EmptyState, cn } from '@/components/ui';
import { isoWeekOf } from '@/server/domain/calendar-display';
import { pendingLeaveLabel } from '@/server/domain/calendar-cells';
import { monthName } from '@/server/domain/calendar-year';
import { CalendarDayMarkerLabels } from './calendar-markers';
import {
  AbsenceChip,
  CalendarLegend,
  DAY_FULL_FMT,
  collectiveHolidayLabel,
  dayAbsences,
  dayPendingCount,
  utcDate,
  type CalendarViewProps,
} from './calendar-ui';
import type { CalendarData } from './calendar-data';
import { ScrollToToday } from './scroll-to-today';

function zoneLabel(zone: string): string {
  if (zone === 'CORSE') return 'Corse';
  return `Zone ${zone}`;
}

function hasContent(data: CalendarData, date: string): boolean {
  return date === data.today
    || (data.absencesByDate.get(date)?.length ?? 0) > 0
    || (data.teamEventsByDate.get(date)?.length ?? 0) > 0
    || (data.birthdaysByDate.get(date)?.length ?? 0) > 0
    || data.holidayByDate.has(date);
}

function dayAttributes(data: CalendarData, date: string) {
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  return {
    'data-holiday': holiday ? '' : undefined,
    'data-holiday-partial': holiday && !holiday.appliesToAll ? '' : undefined,
    'data-school-holiday': school ? '' : undefined,
    'data-today': date === data.today ? '' : undefined,
  } as const;
}

function DayRow({
  data,
  date,
  dayHref,
  showMarker,
}: {
  data: CalendarData;
  date: string;
  dayHref: (date: string) => string;
  showMarker: (userId: string) => boolean;
}) {
  const absences = dayAbsences(data, date);
  const events = data.teamEventsByDate.get(date) ?? [];
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  const pending = dayPendingCount(absences);
  return (
    <section
      {...dayAttributes(data, date)}
      className={cn(
        'cal-day-marker relative px-4 py-3 pt-4',
        date === data.today && 'bg-primary-soft/40',
      )}
    >
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link href={dayHref(date)} className="text-xs font-semibold text-muted first-letter:uppercase hover:text-primary-ink hover:underline">
          {DAY_FULL_FMT.format(utcDate(date))}
        </Link>
        {holiday && <span className="text-xs font-medium text-solar">· {collectiveHolidayLabel(holiday)}</span>}
        {school && <span className="text-xs font-medium text-info">· Vacances scolaires</span>}
        {absences.length > 0 && (
          <span className="text-xs text-muted">
            · {absences.length} absent{absences.length > 1 ? 's' : ''}
            {pending > 0 ? `, ${pending} demande${pending > 1 ? 's' : ''} ${pending === 1 ? pendingLeaveLabel(absences.find((absence) => absence.pending)!.status) : 'en attente de pré-validation'}` : ''}
          </span>
        )}
        <CalendarDayMarkerLabels holiday={null} schoolHoliday={null} />
      </div>
      <div className="space-y-1.5">
        {events.map((event) => (
          <article
            key={`${event.key}-${date}`}
            className="flex items-start gap-2.5 rounded-control border border-line p-2.5 text-sm"
            style={{ backgroundColor: `color-mix(in srgb, ${event.typeColor} 10%, var(--bg-raised))` }}
          >
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md" aria-hidden>
              {event.typeEmoji}
            </span>
            <div className="min-w-0">
              <p className="font-semibold">{event.title}</p>
              <p className="text-xs text-muted">
                {event.teamName} · {event.typeLabel}
              </p>
              {event.description && <p className="mt-1 text-xs leading-relaxed text-muted">{event.description}</p>}
            </div>
          </article>
        ))}
        {birthdays.map((birthday) => (
          <p key={`birthday-${birthday.userId}-${date}`} className="text-sm font-medium text-solar">
            🎂 Anniversaire de {birthday.firstName}
          </p>
        ))}
        {absences.map((absence) => (
          <AbsenceChip key={`${absence.userId}-${absence.startDate}`} absence={absence} partLabel={null} showMarker={showMarker(absence.userId)} />
        ))}
        {absences.length === 0 && events.length === 0 && birthdays.length === 0 && (
          <p className="text-sm text-muted">Personne d’absent.</p>
        )}
      </div>
    </section>
  );
}

export function CalendarListView({ data, dayHref }: CalendarViewProps) {
  const long = data.window.days.length > 31;
  const contentDays = data.window.days.filter((date) => hasContent(data, date));
  const todayInWindow = contentDays.includes(data.today);
  const showMarker = (userId: string) => data.canSeeContract && !!data.members.find((member) => member.id === userId)?.temporaryContract;
  const months = [...new Set(contentDays.map((date) => date.slice(0, 7)))];
  const periodLabel = data.window.period === 'annee' ? 'de l’année' : data.window.period === 'trimestre' ? 'du trimestre' : data.window.period === 'semestre' ? 'du semestre' : data.window.period === 'mois' ? 'du mois' : 'de la semaine';

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="border-b border-line bg-sunken/40 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Liste {periodLabel}</h2>
          {todayInWindow && (
            <ScrollToToday
              containerId="calendrier-liste"
              windowKey={`${data.window.start}:${data.window.end}`}
              axis="vertical"
            />
          )}
        </div>
        <p className="mt-0.5 text-xs text-muted">
          {long
            ? 'Regroupée par mois et par semaine ; seuls les jours avec un événement, une absence, un anniversaire ou un férié sont listés.'
            : 'Les journées concernées, avec les absences confirmées, les demandes en attente, les anniversaires et les moments d’équipe.'}
        </p>
      </div>

      {data.schoolPeriods.length > 0 && (
        <section aria-labelledby="liste-periodes-scolaires" className="divide-y divide-line border-b border-line">
          <h3 id="liste-periodes-scolaires" className="bg-sunken/35 px-4 py-2 text-xs font-semibold text-muted">
            Périodes scolaires de la vue
          </h3>
          {data.schoolPeriods.map((period) => (
            <Link
              key={`${period.name}-${period.startDate}`}
              href={dayHref(period.clippedStart)}
              className="press flex items-start gap-3 bg-info-soft/25 px-4 py-3 hover:bg-info-soft/40"
            >
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-info/25 bg-raised text-info">
                <GraduationCap className="h-4 w-4" aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-info">{period.name}</span>
                <span className="mt-0.5 block text-xs text-muted">
                  {period.clippedStart.slice(8, 10)}/{period.clippedStart.slice(5, 7)}
                  {' → '}
                  {period.clippedEnd.slice(8, 10)}/{period.clippedEnd.slice(5, 7)}
                  {' · '}{zoneLabel(period.zone)}
                  {' · jours travaillés'}
                </span>
              </span>
            </Link>
          ))}
        </section>
      )}

      {contentDays.length === 0 ? (
        <EmptyState
          title="Aucune journée à lister"
          description="Aucune absence, demande, anniversaire, férié ou moment d’équipe ne correspond aux filtres sur cette période."
        />
      ) : (
        <div id="calendrier-liste" className="divide-y divide-line">
          {months.map((month) => {
            const monthDays = contentDays.filter((date) => date.startsWith(month));
            const weeks: { week: number; days: string[] }[] = [];
            for (const date of monthDays) {
              const week = isoWeekOf(date).week;
              const current = weeks.at(-1);
              if (current?.week === week) current.days = [...current.days, date];
              else weeks[weeks.length] = { week, days: [date] };
            }
            return (
              <div key={month}>
                <h3 className="bg-sunken/50 px-4 py-2 text-sm font-semibold first-letter:uppercase">
                  {monthName(month)} <span className="font-normal text-muted">{month.slice(0, 4)}</span>
                </h3>
                {long ? weeks.map((week) => (
                  <div key={`${month}-${week.week}`}>
                    <h4 className="border-b border-line bg-sunken/25 px-4 py-1.5 text-[0.7rem] font-semibold uppercase tracking-wide text-faint">
                      Semaine {week.week}
                    </h4>
                    <div className="divide-y divide-line">
                      {week.days.map((date) => (
                        <DayRow key={date} data={data} date={date} dayHref={dayHref} showMarker={showMarker} />
                      ))}
                    </div>
                  </div>
                )) : monthDays.map((date) => (
                  <DayRow key={date} data={data} date={date} dayHref={dayHref} showMarker={showMarker} />
                ))}
              </div>
            );
          })}
        </div>
      )}

      <div className="border-t border-line px-4 py-2">
        <CalendarLegend data={data} />
      </div>
    </Card>
  );
}
