// Forme « Calendrier » : des cases par jour avec les absents.
//  - Semaine : une rangée de sept grandes cases.
//  - Mois : la grille mensuelle historique.
//  - Trimestre, Semestre : une grille par mois de la fenêtre.
//  - Année : douze petits mois muraux, avec le nombre d'absents et le
//    repère NV de chaque jour ; le détail reste accessible au clic.
// Le nombre d'éléments par jour reste borné : la vue Année n'affiche pas une
// pastille par personne, mais un compteur et un libellé accessible.

import Link from 'next/link';
import { Card, EmptyState, cn } from '@/components/ui';
import { PendingLeaveMarker } from '@/components/pending-leave-marker';
import { isoWeekday } from '@/lib/dates';
import { monthName, yearMonthLayout } from '@/server/domain/calendar-year';
import { pendingLeaveLabel } from '@/server/domain/calendar-cells';
import { CalendarDayMarkerLabels } from './calendar-markers';
import { TeamEventChip } from './calendar-ui';
import {
  AbsenceChip,
  CalendarLegend,
  DAY_LONG_FMT,
  collectiveHolidayLabel,
  dayAbsences,
  dayPendingCount,
  plural,
  utcDate,
  type CalendarViewProps,
} from './calendar-ui';
import type { CalendarAbsence, CalendarData } from './calendar-data';


function absenceText(absence: CalendarAbsence): string {
  return `${absence.userName} — ${absence.label}${absence.pending ? ` (${pendingLeaveLabel(absence.status)})` : ''}`;
}

function daySummary(data: CalendarData, date: string): string {
  const absences = dayAbsences(data, date);
  const events = data.teamEventsByDate.get(date) ?? [];
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  return [
    DAY_LONG_FMT.format(utcDate(date)),
    holiday ? `férié : ${collectiveHolidayLabel(holiday)}` : null,
    school ? `vacances scolaires : ${school}` : null,
    absences.length ? `${plural(absences.length, 'absent')} : ${absences.map(absenceText).join(' ; ')}` : 'personne d’absent',
    events.length ? `moments d’équipe : ${events.map((event) => event.title).join(', ')}` : null,
    birthdays.length ? `anniversaires : ${birthdays.map((birthday) => birthday.firstName).join(', ')}` : null,
  ].filter(Boolean).join(' — ');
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

function DayHeader({ data, date, dayHref }: { data: CalendarData; date: string; dayHref: (date: string) => string }) {
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  const isToday = date === data.today;
  const weekend = isoWeekday(date) >= 6;
  return (
    <div className="flex min-w-0 items-start justify-between gap-1">
      <Link
        href={dayHref(date)}
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular hover:ring-2 hover:ring-primary/50',
          isToday ? 'bg-primary text-primary-fg' : 'text-muted',
        )}
        aria-label={`Ouvrir le détail du ${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}${isToday ? ', aujourd’hui' : ''}`}
      >
        {Number(date.slice(8, 10))}
      </Link>
      <CalendarDayMarkerLabels
        holiday={holiday ? collectiveHolidayLabel(holiday) : null}
        schoolHoliday={school}
        compact
        className={cn('justify-end text-[0.6rem]', weekend && !holiday && 'text-faint')}
      />
    </div>
  );
}

/** Grande case de la semaine, ou case mensuelle détaillée. */
function DetailedDay({
  data,
  date,
  dayHref,
  showMarker,
  compact = false,
}: {
  data: CalendarData;
  date: string;
  dayHref: (date: string) => string;
  showMarker: (userId: string) => boolean;
  compact?: boolean;
}) {
  const absences = dayAbsences(data, date);
  const events = data.teamEventsByDate.get(date) ?? [];
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const holiday = data.holidayByDate.get(date);
  const weekend = isoWeekday(date) >= 6;
  const isToday = date === data.today;
  const eventChips = events.slice(0, compact ? 1 : 2);
  const birthdayChips = birthdays.slice(0, Math.max(0, (compact ? 1 : 2) - eventChips.length));
  const maxAbsences = Math.max(0, (compact ? 2 : 3) - eventChips.length - birthdayChips.length);
  const chips = absences.slice(0, maxAbsences);
  const hidden = absences.slice(maxAbsences);

  return (
    <div
      {...dayAttributes(data, date)}
      className={cn(
        'cal-day-marker relative flex min-w-0 flex-col gap-1 border-line p-1.5 pt-2.5',
        compact ? 'min-h-24 border-b border-r' : 'min-h-28 border-b border-r sm:min-h-32',
        (weekend || holiday?.appliesToAll) && 'bg-sunken/35',
        isToday && 'bg-primary-soft/25',
      )}
    >
      <DayHeader data={data} date={date} dayHref={dayHref} />
      <div className="min-w-0 space-y-1">
        {eventChips.map((event) => <TeamEventChip key={`${event.key}-${date}`} item={event} date={date} compact />)}
        {birthdays.slice(0, birthdayChips.length).map((birthday) => (
          <Link
            key={`birthday-${birthday.userId}`}
            href={dayHref(date)}
            className="block truncate rounded-md bg-solar-soft px-1 py-0.5 text-[0.65rem] font-medium text-solar"
            title={`Anniversaire de ${birthday.firstName}`}
          >
            🎂 {birthday.firstName}
          </Link>
        ))}
        {absences.length > 0 && (
          <p className="text-[0.6rem] font-semibold text-muted sm:hidden">
            {plural(absences.length, 'absent')}{dayPendingCount(absences) > 0 ? ` · ${dayPendingCount(absences)} NV` : ''}
          </p>
        )}
        <div className="hidden min-w-0 space-y-1 sm:block">
          {chips.map((absence) => (
            <AbsenceChip key={`${absence.userId}-${absence.startDate}`} absence={absence} partLabel={null} showMarker={showMarker(absence.userId)} />
          ))}
          {hidden.length > 0 && (
            <Link
              href={dayHref(date)}
              className="block truncate rounded-md px-1 py-0.5 text-[0.65rem] font-medium text-muted hover:bg-sunken hover:text-fg"
              title={hidden.map(absenceText).join('\n')}
            >
              + {hidden.length} autre{hidden.length > 1 ? 's' : ''}
              {dayPendingCount(hidden) > 0 ? `, dont ${dayPendingCount(hidden)} NV` : ''}
            </Link>
          )}
        </div>
        {events.length > eventChips.length && (
          <Link href={dayHref(date)} className="block truncate rounded-md bg-primary-soft px-1 py-0.5 text-[0.65rem] font-medium text-primary-ink hover:underline">
            + {events.length - eventChips.length} moment{events.length - eventChips.length > 1 ? 's' : ''} d’équipe
          </Link>
        )}
        {birthdays.length > birthdayChips.length && (
          <Link href={dayHref(date)} className="block truncate rounded-md bg-solar-soft px-1 py-0.5 text-[0.65rem] font-medium text-solar hover:underline">
            + {birthdays.length - birthdayChips.length} anniversaire{birthdays.length - birthdayChips.length > 1 ? 's' : ''}
          </Link>
        )}
      </div>
      <span className="sr-only">{daySummary(data, date)}</span>
    </div>
  );
}

/** Petit jour d'un mois de la vue Année : compteur d'absents et repère NV. */
function CompactDay({
  data,
  date,
  dayHref,
}: {
  data: CalendarData;
  date: string;
  dayHref: (date: string) => string;
}) {
  const absences = dayAbsences(data, date);
  const pending = dayPendingCount(absences);
  const events = data.teamEventsByDate.get(date) ?? [];
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const holiday = data.holidayByDate.get(date);
  const isToday = date === data.today;
  const weekend = isoWeekday(date) >= 6;
  const hasNews = pending > 0 || events.length > 0 || birthdays.length > 0;
  return (
    <Link
      href={dayHref(date)}
      {...dayAttributes(data, date)}
      title={daySummary(data, date)}
      className={cn(
        'cal-day-marker relative flex h-9 min-w-0 flex-col items-center justify-center rounded-[3px] border border-transparent text-[0.6rem] leading-none',
        weekend || holiday?.appliesToAll ? 'bg-sunken/60' : 'bg-raised',
        absences.length > 0 && 'border-coral/25 bg-coral-soft/50 font-semibold text-coral',
        isToday && 'ring-1 ring-primary/60',
      )}
    >
      <span className="tabular">{Number(date.slice(8, 10))}</span>
      {absences.length > 0 && <span className="mt-0.5 tabular">{absences.length}</span>}
      {hasNews && (
        <span className="absolute right-0.5 top-0.5 flex items-center gap-px">
          {pending > 0 && <PendingLeaveMarker className="scale-75" />}
          {events.length > 0 && <span className="text-[0.5rem] text-primary-ink" aria-hidden>📅</span>}
          {birthdays.length > 0 && <span className="text-[0.5rem] text-solar" aria-hidden>🎂</span>}
        </span>
      )}
      <span className="sr-only">{daySummary(data, date)}</span>
    </Link>
  );
}

function MonthBlock({
  data,
  month,
  dayHref,
  showMarker,
  mode,
}: {
  data: CalendarData;
  month: string;
  dayHref: (date: string) => string;
  showMarker: (userId: string) => boolean;
  mode: 'detailed' | 'compact';
}) {
  const layout = yearMonthLayout({ month });
  const { window } = data;
  return (
    <section aria-labelledby={`calendrier-mois-${month}`} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 id={`calendrier-mois-${month}`} className="text-sm font-semibold first-letter:uppercase">
          {monthName(month)} <span className="font-normal text-muted">{month.slice(0, 4)}</span>
        </h3>
        {mode === 'compact' && (
          <span className="text-[0.65rem] text-faint">chiffre = absents</span>
        )}
      </div>
      <div className="overflow-hidden rounded-control border border-line">
        <div className="grid grid-cols-7 border-b border-line bg-sunken/50">
          {WEEKDAYS.map((day) => (
            <span key={day} className="py-1 text-center text-[0.6rem] font-medium text-muted">{day}</span>
          ))}
        </div>
        <div className={cn('grid grid-cols-7', mode === 'compact' && 'gap-px bg-line')}>
          {layout.weeks.flatMap((week, weekIndex) => week.map((date, index) => {
            if (!date || date < window.start || date > window.end) {
              return (
                <span
                  key={`${month}-blank-${weekIndex}-${index}`}
                  className={cn('bg-sunken/30', mode === 'compact' ? 'h-9' : 'min-h-24')}
                  aria-hidden
                />
              );
            }
            return mode === 'compact'
              ? <CompactDay key={date} data={data} date={date} dayHref={dayHref} />
              : <DetailedDay key={date} data={data} date={date} dayHref={dayHref} showMarker={showMarker} />;
          }))}
        </div>
      </div>
    </section>
  );
}

export function CalendarGridView({ data, dayHref }: CalendarViewProps) {
  const period = data.window.period;
  const showMarker = (userId: string) => data.canSeeContract && !!data.members.find((member) => member.id === userId)?.temporaryContract;
  const hasAny = data.filteredMembers.length > 0
    || data.absences.length > 0
    || data.teamEvents.length > 0
    || data.birthdays.length > 0;

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line bg-sunken/40 px-4 py-3">
        <div>
          <h2 className="font-semibold">
            {period === 'semaine' ? 'Calendrier de la semaine' : period === 'mois' ? 'Calendrier du mois' : period === 'annee' ? 'Calendrier de l’année' : period === 'trimestre' ? 'Calendrier du trimestre' : 'Calendrier du semestre'}
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            {period === 'annee'
              ? 'Douze mois muraux : le chiffre indique le nombre d’absents, la pastille NV une demande en attente. Cliquez un jour pour le détail.'
              : 'Une case par jour : moments d’équipe, anniversaires, absences confirmées et demandes en attente. Cliquez un jour pour le détail.'}
          </p>
        </div>
      </div>

      {!hasAny ? (
        <EmptyState
          title="Aucune donnée sur cette période"
          description="Aucun membre, absence, anniversaire ou moment d’équipe ne correspond aux filtres."
        />
      ) : period === 'semaine' ? (
        <div className="grid grid-cols-1 gap-px bg-line sm:grid-cols-2 lg:grid-cols-7">
          {data.window.days.map((date) => (
            <DetailedDay key={date} data={data} date={date} dayHref={dayHref} showMarker={showMarker} />
          ))}
        </div>
      ) : period === 'mois' ? (
        <div className="grid grid-cols-7 border-b border-line bg-sunken/50">
          {WEEKDAYS.map((day) => (
            <span key={day} className="py-1.5 text-center text-[0.65rem] font-medium text-muted">{day}</span>
          ))}
          {Array.from({ length: isoWeekday(data.window.start) - 1 }).map((_, index) => (
            <span key={`blank-${index}`} className="min-h-24 border-b border-r border-line bg-sunken/30" aria-hidden />
          ))}
          {data.window.days.map((date) => (
            <DetailedDay key={date} data={data} date={date} dayHref={dayHref} showMarker={showMarker} />
          ))}
        </div>
      ) : (
        <div className={cn('space-y-5 p-3 sm:p-4', period === 'annee' && 'grid gap-4 space-y-0 sm:grid-cols-2 xl:grid-cols-3')}>
          {data.window.months.map((month) => (
            <MonthBlock
              key={month}
              data={data}
              month={month}
              dayHref={dayHref}
              showMarker={showMarker}
              mode={period === 'annee' ? 'compact' : 'detailed'}
            />
          ))}
        </div>
      )}

      <div className="border-t border-line px-4 py-2">
        <CalendarLegend data={data} />
      </div>
    </Card>
  );
}

const WEEKDAYS = ['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'];
