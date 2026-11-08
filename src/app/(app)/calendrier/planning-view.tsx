// Forme « Planning » : une ligne par personne.
//  - Semaine, Mois : une colonne par demi-journée (matin / après-midi).
//  - Trimestre, Semestre : une colonne par jour, la case coupée en deux.
//  - Année : une colonne par semaine, intensité des absences.
// Chaque case ne porte qu'un code court et un seul libellé (title), sans
// élément enfant ni libellé dupliqué : la page reste légère sur 6 mois.

import Link from 'next/link';
import { Card, cn } from '@/components/ui';
import { isoWeekday } from '@/lib/dates';
import { PendingLeaveMarker } from '@/components/pending-leave-marker';
import {
  calendarMonthSpans,
  calendarWeekColumns,
  frenchDayRange,
} from '@/server/domain/calendar-display';
import { halfCode, PENDING_LEAVE_LABEL, summarizeWeek, weekCellLabel, weekCode, type HalfCode } from '@/server/domain/calendar-cells';
import { monthName } from '@/server/domain/calendar-year';
import { CalendarDayMarkerLabels } from './calendar-markers';
import { SelectableCalendarCell } from './selection';
import { CalendarGroupControls, CalendarTableGroup } from './table-group';
import { ScrollToToday } from './scroll-to-today';
import {
  CalendarLegend,
  MemberLabel,
  WEEKDAY_SHORT_FMT,
  WideViewMobileNotice,
  cellColorStyle,
  collectiveHolidayLabel,
  halfStateLabel,
  plural,
  rowColorStyle,
  rowDayCodes,
  utcDate,
  type CalendarViewProps,
} from './calendar-ui';
import { DayCells } from './grid-cells';
import type { CalendarData, CalendarRow } from './calendar-data';
import styles from './calendar-grid.module.css';

const HALVES = ['MORNING', 'AFTERNOON'] as const;
const SCROLL_ID = 'calendrier-planning-defilement';

function dayHeaderTitle(data: CalendarData, date: string): string {
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const events = data.teamEventsByDate.get(date) ?? [];
  return [
    `${WEEKDAY_SHORT_FMT.format(utcDate(date))} ${Number(date.slice(8, 10))} ${monthName(date.slice(0, 7))}`,
    holiday ? `Férié : ${collectiveHolidayLabel(holiday)}` : null,
    school ? `Vacances scolaires : ${school}` : null,
    birthdays.length ? birthdays.map((birthday) => `🎂 Anniversaire de ${birthday.firstName}`).join(' · ') : null,
    events.length ? events.map((event) => `${event.typeEmoji} ${event.title}`).join(' · ') : null,
    !holiday && isoWeekday(date) >= 6 ? 'Week-end' : null,
  ].filter(Boolean).join(' · ');
}

function CoverageNote({ data }: { data: CalendarData }) {
  const team = data.team;
  if (!team || team.coverageMode === 'OFF') return null;
  const active = team.coverageThresholdType === 'PERCENT' ? team.minimumAvailablePercent > 0 : team.minimumAvailable > 0;
  if (!active) return null;
  return (
    <p className="text-xs text-muted">
      Couverture minimale :{' '}
      <span className="font-semibold text-fg tabular">
        {team.coverageThresholdType === 'PERCENT'
          ? `${team.minimumAvailablePercent} % de l’effectif`
          : plural(team.minimumAvailable, 'présent')}
      </span>
    </p>
  );
}

function PlanningCard({
  props,
  title,
  subtitle,
  children,
  wide,
  legendSplit,
}: {
  props: CalendarViewProps;
  title: string;
  subtitle: string;
  children: React.ReactNode;
  wide: boolean;
  legendSplit: 'none' | 'vertical';
}) {
  const { data } = props;
  const todayInWindow = data.today >= data.window.start && data.today <= data.window.end;
  const groupIds = data.groups.filter((group) => group.name).map((group) => group.id);
  return (
    <Card padded={false} className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/40 px-4 py-3">
        <div>
          <h2 className="font-semibold">{title}</h2>
          <p className="mt-0.5 text-xs text-muted">{subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CoverageNote data={data} />
          <CalendarGroupControls groupIds={groupIds} />
          {wide && todayInWindow && <ScrollToToday containerId={SCROLL_ID} windowKey={`${data.window.start}:${data.window.end}`} />}
        </div>
      </div>
      {wide && <WideViewMobileNotice listHref={props.listHref} />}
      {/* Conteneur défilant dans les deux sens ; l'en-tête reste collé en haut. */}
      <div id={SCROLL_ID} className="calendar-scroll max-h-[70vh] overflow-auto">
        {children}
      </div>
      <div className="border-t border-line px-4 py-2">
        <CalendarLegend data={data} split={legendSplit} />
      </div>
    </Card>
  );
}

const nameHeaderClass = 'sticky left-0 z-20 w-28 min-w-28 max-w-28 border-b border-r border-line bg-raised px-2 py-1.5 text-left sm:w-48 sm:min-w-48 sm:max-w-48 sm:px-3 shadow-[4px_0_8px_-4px_rgb(0_0_0/0.08)]';
const rowHeaderClass = 'sticky left-0 z-10 w-28 min-w-28 max-w-28 border-b border-r border-line bg-raised px-2 py-1 text-left font-medium sm:w-48 sm:min-w-48 sm:max-w-48 sm:px-3 shadow-[4px_0_8px_-4px_rgb(0_0_0/0.08)]';

function rowGroups(props: CalendarViewProps, columns: number, renderRow: (row: CalendarRow) => React.ReactNode) {
  return props.data.groups.map((group) => (
    <CalendarTableGroup key={group.id} id={group.id} name={group.name} count={group.rows.length} columns={columns}>
      {group.rows.map(renderRow)}
    </CalendarTableGroup>
  ));
}

// ── Semaine, Mois : demi-journées ──────────────────────────────────────

function HalfDayPlanning(props: CalendarViewProps) {
  const { data, dayHref, recordHref } = props;
  const days = data.window.days;
  return (
    <table data-print-fit="" className={cn('min-w-max border-collapse text-xs', styles.cells, styles.halfGrid)}>
      <caption className="sr-only">
        Présences par personne, jour, matin et après-midi. {PENDING_LEAVE_LABEL} : repère NV.
      </caption>
      <colgroup>
        <col />
        {days.flatMap((date) => HALVES.map((half) => <col key={`${date}-${half}`} data-t={date === data.today ? '' : undefined} />))}
      </colgroup>
      <thead className="sticky top-0 z-30">
        <tr>
          <th scope="col" className={nameHeaderClass} data-sticky-column>Personne</th>
          {days.map((date) => {
            const holiday = data.holidayByDate.get(date);
            const school = data.schoolHolidayByDate.get(date);
            const birthdays = data.birthdaysByDate.get(date) ?? [];
            const events = data.teamEventsByDate.get(date) ?? [];
            const isToday = date === data.today;
            const weekend = isoWeekday(date) >= 6;
            return (
              <th
                key={date}
                colSpan={2}
                scope="colgroup"
                data-holiday={holiday ? '' : undefined}
                data-holiday-partial={holiday && !holiday.appliesToAll ? '' : undefined}
                data-school-holiday={school ? '' : undefined}
                data-today={isToday ? '' : undefined}
                data-today-column={isToday ? '' : undefined}
                title={dayHeaderTitle(data, date)}
                className={cn(
                  'cal-day-marker relative border-b border-r border-line px-1 py-1.5 text-center font-semibold',
                  holiday?.appliesToAll ? 'bg-solar-soft text-solar' : isToday ? 'bg-primary-soft text-primary-ink' : weekend ? 'bg-sunken text-faint' : 'bg-raised',
                )}
              >
                <Link href={dayHref(date)} className="block rounded-md hover:ring-2 hover:ring-primary/40">
                  <span className="block">{Number(date.slice(8))}</span>
                  <span className="block text-[0.6rem] font-normal">{WEEKDAY_SHORT_FMT.format(utcDate(date))}</span>
                  <CalendarDayMarkerLabels
                    holiday={holiday ? collectiveHolidayLabel(holiday) : null}
                    schoolHoliday={school}
                    compact
                    className="max-w-16 text-[0.58rem]"
                  />
                  {birthdays.length > 0 && <span className="block text-[0.6rem] text-solar" aria-hidden>🎂{birthdays.length > 1 ? ` ×${birthdays.length}` : ''}</span>}
                  {events.length > 0 && (
                    <span className="block max-w-14 truncate text-[0.6rem] text-primary-ink" aria-hidden>
                      {events.slice(0, 2).map((event) => event.typeEmoji).join('')}{events.length > 2 ? ` +${events.length - 2}` : ''}
                    </span>
                  )}
                  <span className="sr-only">: ouvrir le détail du jour{isToday ? ' (aujourd’hui)' : ''}</span>
                </Link>
              </th>
            );
          })}
        </tr>
        <tr>
          <th aria-hidden className="sticky left-0 z-20 border-b border-r border-line bg-raised" />
          {days.flatMap((date) => HALVES.map((half) => {
            const holiday = data.holidayByDate.get(date);
            return (
              <th
                key={`${date}-${half}`}
                scope="col"
                className={cn(
                  'w-7 border-b border-line text-center',
                  half === 'AFTERNOON' && 'border-r',
                  holiday?.appliesToAll ? 'bg-solar-soft/70 text-solar' : date === data.today ? 'bg-primary-soft/60 text-primary-ink' : 'bg-sunken/30 text-faint',
                )}
              >
                <SelectableCalendarCell
                  date={date}
                  half={half}
                  href={dayHref(date)}
                  label={`Sélectionner le ${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)} ${half === 'MORNING' ? 'matin' : 'après-midi'}.`}
                  inactiveAsSpan
                  className="relative inline-flex h-7 w-full items-center justify-center"
                >
                  {half === 'MORNING' ? 'M' : 'A'}
                </SelectableCalendarCell>
              </th>
            );
          }))}
        </tr>
        {/* Synthèse : seuls les créneaux réellement travaillés comptent. */}
        <tr>
          <th scope="row" className="sticky left-0 z-20 border-b border-r border-line bg-sunken/40 px-3 py-1 text-left text-[0.65rem] font-semibold text-muted">
            Présents M/A
          </th>
          {days.flatMap((date) => HALVES.map((half) => {
            const summary = data.presenceByDate.get(date)?.[half];
            const halfLabel = half === 'MORNING' ? 'matin' : 'après-midi';
            const title = !summary || summary.scheduled === 0
              ? `Aucun créneau travaillé ${halfLabel}`
              : `${plural(summary.present, 'présent')} sur ${plural(summary.scheduled, 'planifié')} ${halfLabel}`
                + (summary.away ? `, ${plural(summary.away, 'absent')}` : '')
                + (summary.tentative ? `, ${plural(summary.tentative, 'demande')} ${PENDING_LEAVE_LABEL}` : '')
                + (summary.belowMinimum ? ` — sous le seuil de couverture (${summary.minimumRequired})` : '');
            return (
              <th
                key={`${date}-${half}`}
                title={title}
                className={cn(
                  'border-b border-line py-0.5 text-center text-[0.65rem] font-semibold tabular',
                  half === 'AFTERNOON' && 'border-r',
                  summary?.belowMinimum ? 'bg-warning-soft text-warning' : date === data.today ? 'bg-primary-soft/40 text-primary-ink' : 'bg-sunken/40 text-muted',
                )}
              >
                {!summary || summary.scheduled === 0 ? '—' : summary.present.toLocaleString('fr-FR')}
                {summary?.belowMinimum && <span className="sr-only"> — couverture insuffisante</span>}
              </th>
            );
          }))}
        </tr>
      </thead>
      {rowGroups(props, 1 + days.length * 2, (row) => (
        <tr key={row.key} className="hover:bg-sunken/25" style={rowColorStyle(row)}>
          <th scope="row" className={rowHeaderClass}>
            <MemberLabel row={row} data={data} recordHref={recordHref} />
          </th>
          {days.flatMap((date) => HALVES.map((half) => {
            const cell = data.cell(row, date, half);
            const code = halfCode(cell.state);
            return (
              <td
                key={`${date}-${half}`}
                data-s={code}
                data-pm={half === 'AFTERNOON' ? '' : undefined}
                data-pending-leave={code === 't' ? '' : undefined}
                title={`${half === 'MORNING' ? 'Matin' : 'Après-midi'} : ${halfStateLabel(cell)}`}
                style={cellColorStyle(row, cell)}
              >
                {code === 't' && <PendingLeaveMarker status={cell.absence?.status} className="mb-0.5" />}
              </td>
            );
          }))}
        </tr>
      ))}
    </table>
  );
}

// ── Trimestre, Semestre : une colonne par jour ─────────────────────────

function DayPlanning(props: CalendarViewProps) {
  const { data, dayHref, weekHref, recordHref } = props;
  const days = data.window.days;
  const months = calendarMonthSpans(days);
  const weeks = calendarWeekColumns(data.window.start, data.window.end);
  const dayWidth = data.window.period === 'semestre' ? '0.75rem' : '1rem';
  return (
    <table
      data-print-fit=""
      className={cn('border-collapse text-[0.6rem]', styles.cells, styles.dayGrid, styles.split)}
      style={{ ['--day-width' as string]: dayWidth } as React.CSSProperties}
    >
      <caption className="sr-only">
        Présences par personne et par jour. Chaque case est coupée en deux : matin en haut, après-midi en bas.
        Les hachures signalent une demande {PENDING_LEAVE_LABEL}.
      </caption>
      <colgroup>
        <col />
        {days.map((date) => (
          <col
            key={date}
            data-d=""
            data-m={isoWeekday(date) === 1 || date.endsWith('-01') ? '' : undefined}
            data-t={date === data.today ? '' : undefined}
          />
        ))}
      </colgroup>
      <thead className="sticky top-0 z-30">
        <tr>
          <th scope="col" className={nameHeaderClass} data-sticky-column>{data.window.start.slice(0, 4)}</th>
          {months.map((span) => (
            <th key={span.month} scope="colgroup" colSpan={span.count} className="border-b border-r border-line bg-sunken px-0 py-1.5 text-left text-xs font-semibold">
              <span className="sticky left-28 px-2 first-letter:uppercase sm:left-48">{monthName(span.month)}</span>
            </th>
          ))}
        </tr>
        <tr>
          <th scope="row" className={cn(nameHeaderClass, 'py-1 text-[0.65rem] font-semibold text-muted')}>Semaine</th>
          {weeks.map((week) => {
            const containsToday = data.today >= week.start && data.today <= week.end;
            return (
              <th key={week.key} scope="colgroup" colSpan={week.days.length} className={cn('border-b border-r border-line px-0 py-0.5 text-center font-semibold', containsToday ? 'bg-primary-soft text-primary-ink' : 'bg-raised text-muted')}>
                <Link
                  href={weekHref(week.days[0]!)}
                  className="block truncate rounded-sm hover:text-primary-ink hover:underline"
                  aria-label={`Semaine ${week.week}, ${frenchDayRange(week.start, week.end)} : ouvrir la semaine`}
                >
                  {week.days.length >= 3 ? `S${week.week}` : week.days.length === 2 ? week.week : ''}
                </Link>
              </th>
            );
          })}
        </tr>
        <tr>
          <th scope="col" className={cn(nameHeaderClass, 'py-1 text-[0.65rem] font-semibold text-muted')}>Personne</th>
          {days.map((date) => {
            const holiday = data.holidayByDate.get(date);
            const school = data.schoolHolidayByDate.get(date);
            const isToday = date === data.today;
            const weekend = isoWeekday(date) >= 6;
            return (
              <th
                key={date}
                scope="col"
                data-holiday={holiday ? '' : undefined}
                data-holiday-partial={holiday && !holiday.appliesToAll ? '' : undefined}
                data-school-holiday={school ? '' : undefined}
                data-today-column={isToday ? '' : undefined}
                title={dayHeaderTitle(data, date)}
                className={cn(
                  'cal-day-marker cal-day-marker--tiny relative border-b border-line px-0 pb-0.5 pt-1 text-center font-medium tabular',
                  holiday?.appliesToAll ? 'bg-solar-soft text-solar' : isToday ? 'bg-primary text-primary-fg' : weekend ? 'bg-sunken text-faint' : 'bg-raised text-muted',
                )}
              >
                <Link href={dayHref(date)} tabIndex={-1} className="block">
                  {Number(date.slice(8, 10))}
                </Link>
              </th>
            );
          })}
        </tr>
        <tr>
          <th scope="row" className="sticky left-0 z-20 border-b border-r border-line bg-sunken/40 px-2 py-0.5 text-left text-[0.65rem] font-semibold text-muted sm:px-3">
            Présents
          </th>
          {days.map((date) => {
            const halves = data.presenceByDate.get(date);
            const worked = halves ? HALVES.filter((half) => halves[half].scheduled > 0) : [];
            const lowest = worked.length ? Math.min(...worked.map((half) => halves![half].present)) : null;
            const below = worked.some((half) => halves![half].belowMinimum);
            const tentative = worked.reduce((sum, half) => Math.max(sum, halves![half].tentative), 0);
            return (
              <th
                key={date}
                title={lowest === null
                  ? 'Aucun créneau travaillé'
                  : `Au moins ${plural(lowest, 'présent')} (matin : ${halves!.MORNING.present}/${halves!.MORNING.scheduled}, après-midi : ${halves!.AFTERNOON.present}/${halves!.AFTERNOON.scheduled})`
                    + (tentative ? `, ${plural(tentative, 'demande')} ${PENDING_LEAVE_LABEL}` : '')
                    + (below ? ' — sous le seuil de couverture' : '')}
                className={cn('border-b border-line px-0 py-0.5 text-center font-semibold tabular', below ? 'bg-warning-soft text-warning' : 'bg-sunken/40 text-muted')}
              >
                {lowest === null ? '' : lowest}
              </th>
            );
          })}
        </tr>
      </thead>
      {rowGroups(props, 1 + days.length, (row) => (
        <tr key={row.key} style={rowColorStyle(row)}>
          <th scope="row" className={rowHeaderClass}>
            <MemberLabel row={row} data={data} recordHref={recordHref} dense />
          </th>
          <DayCells {...rowDayCodes(data, row)} />
        </tr>
      ))}
    </table>
  );
}

// ── Année : une colonne par semaine ────────────────────────────────────

function WeekPlanning(props: CalendarViewProps) {
  const { data, weekHref, recordHref } = props;
  const weeks = calendarWeekColumns(data.window.start, data.window.end);
  const monthSpans = calendarMonthSpans(weeks.map((week) => week.days[0]!));
  return (
    <table data-print-fit="" className={cn('border-collapse text-[0.65rem]', styles.cells, styles.weekGrid)}>
      <caption className="sr-only">
        Absences par personne et par semaine : plus la case est foncée, plus la semaine compte d’absences ; les hachures signalent une demande {PENDING_LEAVE_LABEL}.
      </caption>
      <colgroup>
        <col />
        {weeks.map((week) => <col key={week.key} data-t={data.today >= week.start && data.today <= week.end ? '' : undefined} />)}
      </colgroup>
      <thead className="sticky top-0 z-30">
        <tr>
          <th scope="col" className={nameHeaderClass} data-sticky-column>{data.window.start.slice(0, 4)}</th>
          {monthSpans.map((span) => (
            <th key={span.month} scope="colgroup" colSpan={span.count} className="border-b border-r border-line bg-sunken px-1 py-1.5 text-left text-xs font-semibold">
              <span className="block truncate first-letter:uppercase">{monthName(span.month)}</span>
            </th>
          ))}
        </tr>
        <tr>
          <th scope="col" className={cn(nameHeaderClass, 'py-1 text-[0.65rem] font-semibold text-muted')}>Personne</th>
          {weeks.map((week) => {
            const containsToday = data.today >= week.start && data.today <= week.end;
            return (
              <th
                key={week.key}
                scope="col"
                data-today-column={containsToday ? '' : undefined}
                className={cn('border-b border-r border-line px-0 py-1 text-center font-semibold tabular', containsToday ? 'bg-primary text-primary-fg' : 'bg-raised text-muted')}
              >
                <Link
                  href={weekHref(week.days[0]!)}
                  className="block rounded-sm hover:underline"
                  aria-label={`Semaine ${week.week}, ${frenchDayRange(week.start, week.end)} : ouvrir la semaine`}
                >
                  {week.week}
                </Link>
              </th>
            );
          })}
        </tr>
        <tr>
          <th scope="row" className="sticky left-0 z-20 border-b border-r border-line bg-sunken/40 px-2 py-0.5 text-left text-[0.65rem] font-semibold text-muted sm:px-3">
            Absents (pic)
          </th>
          {weeks.map((week) => {
            let peak = 0;
            let below = false;
            for (const date of week.days) {
              const halves = data.presenceByDate.get(date);
              if (!halves) continue;
              for (const half of HALVES) {
                peak = Math.max(peak, halves[half].away);
                below ||= halves[half].belowMinimum;
              }
            }
            return (
              <th
                key={week.key}
                title={`Semaine ${week.week} : jusqu’à ${plural(peak, 'absent')} sur une même demi-journée${below ? ' — couverture sous le seuil' : ''}`}
                className={cn('border-b border-r border-line px-0 py-0.5 text-center font-semibold tabular', below ? 'bg-warning-soft text-warning' : 'bg-sunken/40 text-muted')}
              >
                {peak || ''}
              </th>
            );
          })}
        </tr>
      </thead>
      {rowGroups(props, 1 + weeks.length, (row) => (
        <tr key={row.key} style={rowColorStyle(row)}>
          <th scope="row" className={rowHeaderClass}>
            <MemberLabel row={row} data={data} recordHref={recordHref} dense />
          </th>
          {weeks.map((week) => {
            const halves: HalfCode[] = [];
            const cells = week.days.flatMap((date) => HALVES.map((half) => data.cell(row, date, half)));
            for (const cell of cells) halves.push(halfCode(cell.state));
            const summary = summarizeWeek(halves);
            const code = weekCode(summary);
            const style = cellColorStyle(row, ...cells.filter((cell) => cell.state === 'away'));
            return (
              <td
                key={week.key}
                data-w={code}
                data-pending-leave={summary.tentative > 0 ? '' : undefined}
                title={`Semaine ${week.week} : ${weekCellLabel(summary)}`}
                style={style}
              />
            );
          })}
        </tr>
      ))}
    </table>
  );
}

export function PlanningView(props: CalendarViewProps) {
  const period = props.data.window.period;
  if (period === 'semaine' || period === 'mois') {
    return (
      <PlanningCard
        props={props}
        title={period === 'semaine' ? 'Planning de la semaine' : 'Planning du mois'}
        subtitle="Chaque journée est divisée en deux : M = matin, A = après-midi."
        wide={period === 'mois'}
        legendSplit="none"
      >
        <HalfDayPlanning {...props} />
      </PlanningCard>
    );
  }
  if (period === 'annee') {
    return (
      <PlanningCard
        props={props}
        title="Planning de l’année"
        subtitle="Une colonne par semaine ; cliquez un numéro de semaine pour l’ouvrir en détail."
        wide
        legendSplit="none"
      >
        <WeekPlanning {...props} />
      </PlanningCard>
    );
  }
  return (
    <PlanningCard
      props={props}
      title={period === 'trimestre' ? 'Planning du trimestre' : 'Planning du semestre'}
      subtitle="Une colonne par jour, coupée en deux : matin en haut, après-midi en bas. Les numéros de semaine ouvrent le détail."
      wide
      legendSplit="vertical"
    >
      <DayPlanning {...props} />
    </PlanningCard>
  );
}
