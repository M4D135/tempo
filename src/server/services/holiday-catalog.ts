import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import {
  frenchHolidaysForYears,
  frenchHolidayZoneLabel,
  planFrenchHolidaySync,
  type FrenchHolidayZone,
  type HolidayYearRange,
} from '@/server/domain/french-holidays';
import { DomainError } from './errors';
import { audit } from './audit';

export interface HolidaySyncResult {
  calendarName: string;
  zone: FrenchHolidayZone;
  zoneLabel: string;
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export async function syncFrenchHolidayCalendar(input: {
  organizationId: string;
  actorId: string;
  calendarId: string;
  range: HolidayYearRange;
  zone: FrenchHolidayZone;
}): Promise<HolidaySyncResult> {
  const expected = frenchHolidaysForYears(input.range, input.zone);

  return db.$transaction(
    async (tx) => {
      const calendar = await tx.holidayCalendar.findFirst({
        where: {
          id: input.calendarId,
          organizationId: input.organizationId,
        },
        select: {
          id: true,
          name: true,
          countryCode: true,
          zone: true,
        },
      });
      if (!calendar) {
        throw new DomainError(
          'holiday_calendar_not_found',
          'Calendrier introuvable dans votre organisation.',
          404,
        );
      }
      if (calendar.countryCode.toUpperCase() !== 'FR') {
        throw new DomainError(
          'holiday_calendar_country',
          `Le calendrier « ${calendar.name} » n’est pas configuré pour la France.`,
          409,
        );
      }

      const existing = await tx.holiday.findMany({
        where: {
          holidayCalendarId: calendar.id,
          date: {
            gte: `${input.range.startYear}-01-01`,
            lte: `${input.range.endYear}-12-31`,
          },
        },
        select: {
          id: true,
          date: true,
          name: true,
          source: true,
        },
        orderBy: { date: 'asc' },
      });
      const plan = planFrenchHolidaySync(existing, expected, input.range);

      if (plan.conflicts.length > 0) {
        const preview = plan.conflicts
          .slice(0, 3)
          .map((holiday) => `${holiday.date} (${holiday.name})`)
          .join(', ');
        const suffix = plan.conflicts.length > 3 ? '…' : '';
        throw new DomainError(
          'holiday_sync_conflict',
          `Génération interrompue : ${plan.conflicts.length} date(s) contiennent un jour manuel ou importé différent (${preview}${suffix}). Retirez ou renommez ces dates avant de relancer.`,
          409,
        );
      }

      const created = plan.create.length > 0
        ? (await tx.holiday.createMany({
            data: plan.create.map((holiday) => ({
              holidayCalendarId: calendar.id,
              date: holiday.date,
              name: holiday.name,
              source: 'OFFICIAL_FR',
            })),
          })).count
        : 0;

      for (const holiday of plan.update) {
        await tx.holiday.update({
          where: { id: holiday.id },
          data: { name: holiday.name, source: 'OFFICIAL_FR' },
        });
      }

      const removed = plan.remove.length > 0
        ? (await tx.holiday.deleteMany({
            where: { id: { in: plan.remove.map((holiday) => holiday.id) } },
          })).count
        : 0;

      await tx.holidayCalendar.update({
        where: { id: calendar.id },
        data: { zone: input.zone },
      });

      await audit({
        organizationId: input.organizationId,
        actorId: input.actorId,
        action: 'holidays.generate',
        subjectType: 'holiday_calendar',
        subjectId: calendar.id,
        data: {
          startYear: input.range.startYear,
          endYear: input.range.endYear,
          zone: input.zone,
          previousZone: calendar.zone,
          created,
          updated: plan.update.length,
          unchanged: plan.unchanged.length,
          removed,
        },
      }, tx);

      return {
        calendarName: calendar.name,
        zone: input.zone,
        zoneLabel: frenchHolidayZoneLabel(input.zone),
        created,
        updated: plan.update.length,
        unchanged: plan.unchanged.length,
        removed,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 30_000,
    },
  );
}
