import Link from 'next/link';
import { GraduationCap, PartyPopper } from 'lucide-react';
import { cn } from '@/components/ui';
import type { CalendarHolidayMarker } from '@/server/domain/calendar-holidays';

export interface VisibleSchoolHolidayPeriod {
  name: string;
  zone: string;
  startDate: string;
  endDate: string;
  clippedStart: string;
  clippedEnd: string;
}

function zoneLabel(zone: string): string {
  if (zone === 'CORSE') return 'Corse';
  if (/^[ABC]$/.test(zone)) return `Zone ${zone}`;
  return zone;
}

function holidayScope(marker: CalendarHolidayMarker): string | null {
  if (marker.appliesToAll || marker.totalMembers === 0) return null;
  return `${marker.userIds.length}/${marker.totalMembers} personnes`;
}

export function CalendarContextKey({
  className,
  detailed = false,
}: {
  className?: string;
  detailed?: boolean;
}) {
  return (
    <div
      role="list"
      aria-label="Légende des repères calendaires"
      className={cn('flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted', className)}
    >
      <span role="listitem" className="inline-flex items-center gap-1.5">
        <i
          aria-hidden
          data-holiday
          className="cal-day-marker relative inline-block h-3 w-5 overflow-hidden rounded-sm border border-line bg-sunken"
        />
        <span>
          <strong className="font-semibold text-fg">Jour férié</strong>
          {detailed && <span> · plein pour tous, discontinu selon le site</span>}
        </span>
      </span>
      <span role="listitem" className="inline-flex items-center gap-1.5">
        <i
          aria-hidden
          data-school-holiday
          className="cal-day-marker relative inline-block h-3 w-5 overflow-hidden rounded-sm border border-line bg-raised"
        />
        <span>
          <strong className="font-semibold text-fg">Vacances scolaires</strong>
          {detailed && <span> · journée travaillée</span>}
        </span>
      </span>
    </div>
  );
}

export function CalendarDayMarkerLabels({
  holiday,
  schoolHoliday,
  compact = false,
  className,
}: {
  holiday?: string | null;
  schoolHoliday?: string | null;
  compact?: boolean;
  className?: string;
}) {
  if (!holiday && !schoolHoliday) return null;
  return (
    <span className={cn('flex min-w-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5', className)}>
      {holiday && (
        <span
          className="inline-flex min-w-0 items-center gap-0.5 font-semibold text-solar"
          title={`Jour férié : ${holiday}`}
        >
          <PartyPopper className="h-2.5 w-2.5 shrink-0" aria-hidden />
          <span className="truncate" aria-hidden>Férié</span>
          <span className="sr-only">Jour férié : {holiday}</span>
        </span>
      )}
      {schoolHoliday && (
        <span
          className="inline-flex min-w-0 items-center gap-0.5 font-semibold text-info"
          title={`Vacances scolaires : ${schoolHoliday}`}
        >
          <GraduationCap className="h-2.5 w-2.5 shrink-0" aria-hidden />
          <span className="truncate" aria-hidden>{compact ? 'Vac.' : 'Vacances'}</span>
          <span className="sr-only">Vacances scolaires : {schoolHoliday}</span>
        </span>
      )}
    </span>
  );
}

/** Résumé unique et compact, commun à toutes les vues non annuelles. */
export function CalendarPeriodMarkers({
  holidays,
  schoolPeriods,
  dayHref,
}: {
  holidays: readonly CalendarHolidayMarker[];
  schoolPeriods: readonly VisibleSchoolHolidayPeriod[];
  dayHref: (date: string) => string;
}) {
  if (holidays.length === 0 && schoolPeriods.length === 0) return null;
  const zones = [...new Set(schoolPeriods.map((period) => zoneLabel(period.zone)))];
  const hasBoth = holidays.length > 0 && schoolPeriods.length > 0;

  return (
    <section
      aria-labelledby="calendar-period-markers-title"
      className="calendar-period-markers rounded-card border border-line bg-raised p-3.5 shadow-card sm:p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div>
          <h2 id="calendar-period-markers-title" className="text-sm font-semibold">
            Repères de la période
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            Deux marqueurs qui se superposent aux présences sans les masquer.
          </p>
        </div>
        <CalendarContextKey detailed />
      </div>
      <div className={cn('mt-3 grid gap-2.5', hasBoth && 'lg:grid-cols-2')}>
        {holidays.length > 0 && (
          <div className="rounded-control border border-solar/25 bg-solar-soft/35 p-3">
            <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-solar">
              <PartyPopper className="h-3.5 w-3.5" aria-hidden />
              Jours fériés
            </div>
            <div className="flex flex-wrap gap-1.5">
              {holidays.map((holiday) => {
                const scope = holidayScope(holiday);
                return (
                  <Link
                    key={holiday.date}
                    href={dayHref(holiday.date)}
                    className="press inline-flex min-w-0 items-center gap-1.5 rounded-full border border-solar/25 bg-raised px-2.5 py-1 text-xs font-medium text-fg hover:border-solar/50"
                    title={`Ouvrir le détail du jour férié ${holiday.label}`}
                  >
                    <span className="tabular text-solar">
                      {holiday.date.slice(8, 10)}/{holiday.date.slice(5, 7)}
                    </span>
                    <span className="truncate">{holiday.label}</span>
                    {scope && <span className="whitespace-nowrap text-muted">· {scope}</span>}
                  </Link>
                );
              })}
            </div>
          </div>
        )}
        {schoolPeriods.length > 0 && (
          <div className="rounded-control border border-info/25 bg-info-soft/30 p-3">
            <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-info">
              <span className="inline-flex items-center gap-2">
                <GraduationCap className="h-3.5 w-3.5" aria-hidden />
                Vacances scolaires
              </span>
              {zones.length > 0 && <span className="font-medium text-muted">· {zones.join(' / ')}</span>}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {schoolPeriods.map((period) => (
                <Link
                  key={`${period.name}-${period.startDate}`}
                  href={dayHref(period.clippedStart)}
                  className="press inline-flex min-w-0 items-center gap-1.5 rounded-full border border-info/25 bg-raised px-2.5 py-1 text-xs font-medium text-fg hover:border-info/50"
                  title={`Ouvrir le début de ${period.name}`}
                >
                  <span className="truncate">{period.name}</span>
                  <span className="whitespace-nowrap tabular text-info">
                    {period.clippedStart.slice(8, 10)}/{period.clippedStart.slice(5, 7)}
                    {' → '}
                    {period.clippedEnd.slice(8, 10)}/{period.clippedEnd.slice(5, 7)}
                  </span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
