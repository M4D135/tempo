// Forme « Frise compacte » : une barre par personne et par jour, coupée en
// deux (matin à gauche, après-midi à droite). Les cases s'affinent quand la
// période s'allonge ; au-delà du mois, chaque ligne est résumée en une phrase
// pour les lecteurs d'écran.

import Link from 'next/link';
import { Card, cn } from '@/components/ui';
import { isoWeekday } from '@/lib/dates';
import { PendingLeaveMarker } from '@/components/pending-leave-marker';
import { calendarMonthSpans, frenchDayRange, isoWeekOf } from '@/server/domain/calendar-display';
import { halfCode, pendingLeaveLabel } from '@/server/domain/calendar-cells';
import { monthName } from '@/server/domain/calendar-year';
import { CalendarDayMarkerLabels } from './calendar-markers';
import { SelectableCalendarCell } from './selection';
import { CalendarCompactGroup, CalendarGroupControls } from './table-group';
import { ScrollToToday } from './scroll-to-today';
import { FriseCells } from './grid-cells';
import {
  CalendarLegend,
  MemberLabel,
  WEEKDAY_SHORT_FMT,
  WideViewMobileNotice,
  cellColorStyle,
  collectiveHolidayLabel,
  dayCellLabel,
  rowColorStyle,
  rowDayCodes,
  utcDate,
  type CalendarViewProps,
} from './calendar-ui';
import type { CalendarData, CalendarRow } from './calendar-data';
import styles from './calendar-grid.module.css';

const CELL_WIDTH: Record<string, string> = {
  semaine: '5rem',
  mois: '2.25rem',
  trimestre: '0.85rem',
  semestre: '0.6rem',
  annee: '0.34rem',
};
const SCROLL_ID = 'calendrier-frise-defilement';

/** Résumé d'une ligne pour les lecteurs d'écran : absences et demandes de la période. */
function rowSummary(data: CalendarData, row: CalendarRow): string {
  const items = (data.absencesByUser.get(row.member.id) ?? [])
    .flatMap((absence) => row.periods.flatMap((period) => {
      const start = [absence.startDate, period.start, data.window.start].sort().at(-1)!;
      const end = [absence.endDate, period.end, data.window.end].sort()[0]!;
      return start <= end ? [{ ...absence, startDate: start, endDate: end }] : [];
    }))
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((absence) => `${absence.label} ${frenchDayRange(absence.startDate, absence.endDate)}${absence.pending ? ` (${pendingLeaveLabel(absence.status)})` : ''}`);
  return `${row.member.name}${row.member.temporaryContract ? ', contrat temporaire' : ''} : ${items.length ? items.join(' ; ') : 'aucune absence sur la période'}.`;
}

export function CompactView(props: CalendarViewProps) {
  const { data, dayHref, weekHref, recordHref } = props;
  const period = data.window.period;
  const days = data.window.days;
  const detailed = period === 'semaine' || period === 'mois';
  const cell = CELL_WIDTH[period] ?? '1rem';
  const gridTemplate = `var(--name-col) repeat(${days.length}, minmax(${cell}, 1fr))`;
  const minWidth = `calc(var(--name-col) + ${days.length} * ${cell})`;
  const todayIndex = days.indexOf(data.today);
  const todayInWindow = todayIndex >= 0;
  const groupIds = data.groups.filter((group) => group.name).map((group) => group.id);

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/40 px-4 py-3">
        <div>
          <h2 className="font-semibold">Équipe — frise compacte</h2>
          <p className="mt-0.5 text-xs text-muted">
            Chaque barre est divisée en deux : matin à gauche, après-midi à droite.
            {detailed ? ' Cliquez une journée pour voir tous les détails.' : ' Les numéros de semaine ouvrent le détail.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CalendarGroupControls groupIds={groupIds} />
          {!detailed && todayInWindow && <ScrollToToday containerId={SCROLL_ID} windowKey={`${data.window.start}:${data.window.end}`} />}
        </div>
      </div>
      {!detailed && <WideViewMobileNotice listHref={props.listHref} />}
      <div id={SCROLL_ID} className="calendar-scroll overflow-x-auto px-3 py-3 sm:px-4 [--name-col:7.5rem] sm:[--name-col:11rem]">
        <div className="space-y-1" style={{ minWidth }}>
          {detailed ? (
            <div className="grid" style={{ gridTemplateColumns: gridTemplate }}>
              <span data-sticky-column />
              {days.map((date) => {
                const holiday = data.holidayByDate.get(date);
                const school = data.schoolHolidayByDate.get(date);
                const birthdays = data.birthdaysByDate.get(date) ?? [];
                const events = data.teamEventsByDate.get(date) ?? [];
                return (
                  <Link
                    key={date}
                    href={dayHref(date)}
                    data-holiday={holiday ? '' : undefined}
                    data-holiday-partial={holiday && !holiday.appliesToAll ? '' : undefined}
                    data-school-holiday={school ? '' : undefined}
                    data-today={date === data.today ? '' : undefined}
                    data-today-column={date === data.today ? '' : undefined}
                    className={cn(
                      'cal-day-marker relative rounded-control px-0.5 pb-1.5 pt-1 text-center text-[0.65rem] font-medium hover:text-primary-ink',
                      holiday?.appliesToAll ? 'bg-solar-soft text-solar' : date === data.today ? 'text-primary-ink' : 'text-faint',
                    )}
                  >
                    <span className="block first-letter:uppercase">
                      {period === 'semaine' ? `${WEEKDAY_SHORT_FMT.format(utcDate(date))} ` : <span className="block">{WEEKDAY_SHORT_FMT.format(utcDate(date)).slice(0, 2)}</span>}
                      {Number(date.slice(8))}
                    </span>
                    {period === 'semaine' && (
                      <CalendarDayMarkerLabels
                        holiday={holiday ? collectiveHolidayLabel(holiday) : null}
                        schoolHoliday={school}
                        compact
                        className="mt-0.5 text-[0.6rem]"
                      />
                    )}
                    {birthdays.length > 0 && <span className="block text-[0.6rem] text-solar" aria-hidden>🎂{period === 'semaine' && birthdays.length > 1 ? ` ×${birthdays.length}` : ''}</span>}
                    {events.length > 0 && (
                      <span className="block truncate text-[0.6rem] text-primary-ink" aria-hidden>
                        {events.slice(0, period === 'semaine' ? 2 : 1).map((event) => event.typeEmoji).join('')}
                      </span>
                    )}
                    <span className="sr-only">
                      {[
                        holiday ? `férié : ${collectiveHolidayLabel(holiday)}` : null,
                        school ? `vacances scolaires : ${school}` : null,
                        birthdays.length ? birthdays.map((birthday) => `anniversaire de ${birthday.firstName}`).join(', ') : null,
                        events.length ? events.map((event) => event.title).join(', ') : null,
                        'ouvrir le détail du jour',
                      ].filter(Boolean).join(' — ')}
                    </span>
                  </Link>
                );
              })}
            </div>
          ) : (
            <LongHeader data={data} gridTemplate={gridTemplate} weekHref={weekHref} dayHref={dayHref} />
          )}
          {detailed && (
            <div className="grid items-center" style={{ gridTemplateColumns: gridTemplate }} aria-label="Sélection des demi-journées">
              <span className="pr-2 text-[0.65rem] font-semibold uppercase tracking-wide text-faint">Sélection M/A</span>
              {days.map((date) => (
                <span key={`selection-${date}`} className="mx-px flex h-7 overflow-hidden rounded-md border border-line bg-sunken/40">
                  {(['MORNING', 'AFTERNOON'] as const).map((half) => (
                    <SelectableCalendarCell
                      key={half}
                      date={date}
                      half={half}
                      href={dayHref(date)}
                      label={`Sélectionner le ${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)} ${half === 'MORNING' ? 'matin' : 'après-midi'}.`}
                      inactiveAsSpan
                      className={cn('relative inline-flex h-full w-1/2 items-center justify-center text-[0.6rem] font-semibold text-muted', half === 'MORNING' && 'border-r border-line')}
                    >
                      {half === 'MORNING' ? 'M' : 'A'}
                    </SelectableCalendarCell>
                  ))}
                </span>
              ))}
            </div>
          )}
          {data.groups.map((group) => (
            <CalendarCompactGroup key={group.id} id={group.id} name={group.name} count={group.rows.length}>
              {group.rows.map((row) => (
                <div
                  key={row.key}
                  className={cn('grid items-center', styles.cells, styles.splitRow, styles.frise)}
                  style={{ gridTemplateColumns: gridTemplate, ...rowColorStyle(row) }}
                >
                  <span className="sticky left-0 z-10 min-w-0 bg-raised pr-2">
                    <MemberLabel row={row} data={data} recordHref={recordHref} dense={!detailed} />
                  </span>
                  {detailed
                    ? days.map((date, index) => {
                        const morning = data.cell(row, date, 'MORNING');
                        const afternoon = data.cell(row, date, 'AFTERNOON');
                        const code = `${halfCode(morning.state)}${halfCode(afternoon.state)}`;
                        const pending = morning.state === 'tentative' ? morning : afternoon.state === 'tentative' ? afternoon : null;
                        return (
                          <span
                            key={date}
                            role="img"
                            data-s={code}
                            data-t={index === todayIndex ? '' : undefined}
                            data-pending-leave={pending ? '' : undefined}
                            title={`${row.member.name} — ${dayCellLabel(morning, afternoon)}`}
                            style={cellColorStyle(row, morning, afternoon)}
                          >
                            {pending && <PendingLeaveMarker status={pending.absence?.status} className="relative z-[1]" />}
                          </span>
                        );
                      })
                    : (
                        <>
                          <span className="sr-only">{rowSummary(data, row)}</span>
                          <FriseCells {...rowDayCodes(data, row)} todayIndex={todayIndex} />
                        </>
                      )}
                </div>
              ))}
            </CalendarCompactGroup>
          ))}
        </div>
      </div>
      <div className="border-t border-line px-4 py-2">
        <CalendarLegend data={data} split="horizontal" />
      </div>
    </Card>
  );
}

function LongHeader({
  data,
  gridTemplate,
  weekHref,
  dayHref,
}: {
  data: CalendarData;
  gridTemplate: string;
  weekHref: (date: string) => string;
  dayHref: (date: string) => string;
}) {
  const days = data.window.days;
  const months = calendarMonthSpans(days);
  const monthColumns = months.map((span, index) => ({
    span,
    start: 2 + months.slice(0, index).reduce((total, previous) => total + previous.count, 0),
  }));
  return (
    <div className="space-y-0.5">
      <div className="grid" style={{ gridTemplateColumns: gridTemplate }}>
        <span data-sticky-column className="text-[0.65rem] font-semibold text-muted">{data.window.start.slice(0, 4)}</span>
        {monthColumns.map(({ span, start }) => (
          <span
            key={span.month}
            className="truncate border-l border-line-strong px-1 text-xs font-semibold first-letter:uppercase"
            style={{ gridColumn: `${start} / span ${span.count}` }}
          >
            {monthName(span.month)}
          </span>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: gridTemplate }}>
        <span className="text-[0.6rem] text-faint">Semaine</span>
        {days.map((date, index) => {
          const monday = isoWeekday(date) === 1 || index === 0;
          const holiday = data.holidayByDate.get(date);
          const school = data.schoolHolidayByDate.get(date);
          if (!monday && !holiday && !school && date !== data.today) return <span key={date} aria-hidden />;
          return (
            <span
              key={date}
              data-holiday={holiday ? '' : undefined}
              data-holiday-partial={holiday && !holiday.appliesToAll ? '' : undefined}
              data-school-holiday={school ? '' : undefined}
              data-today-column={date === data.today ? '' : undefined}
              className={cn('cal-day-marker cal-day-marker--tiny relative block overflow-visible pt-1 text-[0.55rem] leading-none tabular', date === data.today ? 'font-bold text-primary-ink' : 'text-faint')}
            >
              {monday ? (
                <Link
                  href={weekHref(date)}
                  className="hover:text-primary-ink hover:underline"
                  aria-label={`Semaine ${isoWeekOf(date).week}, à partir du ${date.slice(8, 10)}/${date.slice(5, 7)} : ouvrir la semaine`}
                >
                  {isoWeekOf(date).week}
                </Link>
              ) : date === data.today ? (
                <Link href={dayHref(date)} tabIndex={-1} aria-label="Aujourd’hui : ouvrir le détail du jour">•</Link>
              ) : null}
              {(holiday || school) && (
                <span className="sr-only">
                  {date.slice(8, 10)}/{date.slice(5, 7)} : {[holiday ? `férié (${collectiveHolidayLabel(holiday)})` : null, school ? `vacances scolaires (${school})` : null].filter(Boolean).join(', ')}
                </span>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}
