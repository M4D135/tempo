import type { Metadata } from 'next';
import { db } from '@/server/db';
import { formatLongFr, todayISO, yearOf } from '@/lib/dates';
import { Alert, Card, PageHeader, Pill } from '@/components/ui';
import {
  FRENCH_HOLIDAY_ZONES,
  frenchHolidayZoneLabel,
  isFrenchHolidayZone,
} from '@/server/domain/french-holidays';
import {
  availableSchoolHolidayYears,
  schoolHolidayCatalogStatus,
} from '@/server/domain/school-holidays';
import { getSchoolHolidaysSettings } from '@/server/services/school-holidays';
import { HolidayTools, RemoveHolidayButton } from './holidays-client';
import { SchoolHolidaysTools } from './school-holidays-client';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Jours fériés' };

export default async function AdminHolidaysPage() {
  const admin = await requirePagePermission('holiday.manage');
  const today = todayISO(admin.timezone);
  const year = yearOf(today);
  const firstDisplayedYear = year - 1;
  const lastDisplayedYear = year + 3;
  const calendars = await db.holidayCalendar.findMany({
    where: { organizationId: admin.organizationId },
    orderBy: { name: 'asc' },
    include: {
      holidays: {
        where: {
          date: {
            gte: `${firstDisplayedYear}-01-01`,
            lte: `${lastDisplayedYear}-12-31`,
          },
        },
        orderBy: { date: 'asc' },
      },
      sites: {
        where: { organizationId: admin.organizationId },
        orderBy: { name: 'asc' },
      },
    },
  });
  const displayedYears = Array.from(
    { length: lastDisplayedYear - firstDisplayedYear + 1 },
    (_, index) => firstDisplayedYear + index,
  );
  const schoolHolidays = await getSchoolHolidaysSettings(admin);
  const schoolYears = schoolHolidays.zone
    ? availableSchoolHolidayYears(schoolHolidays.zone)
    : [];
  const schoolCatalogStatus = schoolHolidays.zone
    ? schoolHolidayCatalogStatus(schoolHolidays.zone, today)
    : null;

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Jours fériés"
        subtitle="Catalogue local officiel par zone française, sans dépendance réseau. Les dates manuelles restent distinctes et protégées."
      />

      <SchoolHolidaysTools
        zone={schoolHolidays.zone}
        periods={schoolHolidays.periods}
        years={schoolYears}
        catalogStatus={schoolCatalogStatus}
      />

      {calendars.length === 0 && (
        <Alert level="warning">
          Aucun calendrier n’est configuré pour votre organisation. Créez et rattachez d’abord un calendrier à un site.
        </Alert>
      )}

      {calendars.map((cal) => {
        const byYear = new Map<number, typeof cal.holidays>();
        for (const h of cal.holidays) {
          const y = yearOf(h.date);
          byYear.set(y, [...(byYear.get(y) ?? []), h]);
        }
        const configuredZone = isFrenchHolidayZone(cal.zone) ? cal.zone : 'metropole';
        return (
          <Card key={cal.id} className="p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-medium">{cal.name}</h2>
                <p className="text-sm text-muted">
                  {cal.sites.length > 0
                    ? `Appliqué aux sites : ${cal.sites.map((s) => s.name).join(', ')}`
                    : 'Aucun site rattaché'}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Pill tone="neutral">{cal.countryCode.toUpperCase()}</Pill>
                <Pill tone="info">{frenchHolidayZoneLabel(configuredZone)}</Pill>
              </div>
            </div>
            {!isFrenchHolidayZone(cal.zone) && (
              <Alert level="warning">
                La zone enregistrée « {cal.zone} » n’est pas reconnue. Choisissez une zone avant de synchroniser.
              </Alert>
            )}
            <HolidayTools
              calendarId={cal.id}
              year={year}
              zone={configuredZone}
              countryCode={cal.countryCode}
              zones={FRENCH_HOLIDAY_ZONES.map((option) => ({ ...option }))}
            />
            <div>
              <p className="text-sm text-muted">
                Période affichée : {firstDisplayedYear}–{lastDisplayedYear}. La synchronisation met à jour uniquement la période choisie.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {displayedYears.map((y) => {
                const holidays = byYear.get(y) ?? [];
                return (
                <div key={y} className="rounded-card border border-line bg-sunken/40 p-4">
                  <h3 className="text-sm font-semibold tabular mb-2">{y}</h3>
                  {holidays.length === 0 ? (
                    <p className="text-sm text-muted">Aucune date enregistrée.</p>
                  ) : (
                    <ul className="space-y-1">
                      {holidays.map((h) => (
                        <li key={h.id} className="flex items-center gap-2 text-sm">
                          <span className="flex-1 min-w-0 truncate first-letter:uppercase">
                            {formatLongFr(h.date)} — <span className="text-muted">{h.name}</span>
                            <span className="sr-only">
                              {h.source === 'OFFICIAL_FR'
                                ? ' · catalogue officiel'
                                : h.source === 'IMPORT'
                                  ? ' · import'
                                  : ' · ajout manuel'}
                            </span>
                          </span>
                          <span className="text-[0.65rem] text-muted" aria-hidden>
                            {h.source === 'OFFICIAL_FR' ? 'Officiel' : h.source === 'IMPORT' ? 'Import' : 'Manuel'}
                          </span>
                          <RemoveHolidayButton holidayId={h.id} label={h.name} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                );
              })}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
