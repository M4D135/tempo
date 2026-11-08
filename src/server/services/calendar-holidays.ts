import { db } from '@/server/db';
import {
  buildCalendarHolidayIndex,
  type CalendarHolidayIndex,
  type CalendarHolidayMember,
} from '@/server/domain/calendar-holidays';

/** Charge en une requête les calendriers fériés utiles à une vue calendrier. */
export async function loadCalendarHolidayIndex(input: {
  organizationId: string;
  members: readonly CalendarHolidayMember[];
  window: { start: string; end: string };
}): Promise<CalendarHolidayIndex> {
  const calendars = await db.holidayCalendar.findMany({
    where: { organizationId: input.organizationId },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      holidays: {
        where: {
          date: { gte: input.window.start, lte: input.window.end },
        },
        orderBy: { date: 'asc' },
        select: { date: true, name: true },
      },
    },
  });
  return buildCalendarHolidayIndex({ members: input.members, calendars });
}
