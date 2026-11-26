import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { syncFrenchHolidayCalendar } from '@/server/services/holiday-catalog';
import { createTemplateTenant, deleteTemplateTenant } from '../helpers/template-tenant';

const RUN = `holiday-catalog-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('synchronisation des jours fériés (DB réelle)', () => {
  let organizationId = '';
  let actorId = '';
  let calendarId = '';

  beforeAll(async () => {
    // Organisation jetable du gabarit officiel, dont l'administrateur témoin agit : sans
    // seed, « la première organisation » de la base peut n'avoir aucun utilisateur.
    organizationId = await createTemplateTenant(2026);
    const actor = await db.user.findFirstOrThrow({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    });
    actorId = actor.id;
    const calendar = await db.holidayCalendar.create({
      data: {
        organizationId,
        name: RUN,
        countryCode: 'FR',
        zone: 'metropole',
      },
    });
    calendarId = calendar.id;
  });

  afterAll(async () => {
    if (calendarId) {
      await db.auditEvent.deleteMany({
        where: { subjectType: 'holiday_calendar', subjectId: calendarId },
      });
      await db.holidayCalendar.deleteMany({ where: { id: calendarId } });
    }
    if (organizationId) await deleteTemplateTenant(organizationId);
  });

  it('compte exactement les créations puis l’idempotence', async () => {
    const first = await syncFrenchHolidayCalendar({
      organizationId,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'metropole',
    });
    expect(first).toMatchObject({
      created: 11,
      updated: 0,
      unchanged: 0,
      removed: 0,
    });

    const second = await syncFrenchHolidayCalendar({
      organizationId,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'metropole',
    });
    expect(second).toMatchObject({
      created: 0,
      updated: 0,
      unchanged: 11,
      removed: 0,
    });
  });

  it('corrige un libellé officiel et retire les dates de l’ancienne zone', async () => {
    await db.holiday.update({
      where: {
        holidayCalendarId_date: {
          holidayCalendarId: calendarId,
          date: '2026-05-01',
        },
      },
      data: { name: 'Ancien libellé' },
    });

    const corrected = await syncFrenchHolidayCalendar({
      organizationId,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'alsace-moselle',
    });
    expect(corrected).toMatchObject({
      created: 2,
      updated: 1,
      unchanged: 10,
      removed: 0,
    });

    const metropolitan = await syncFrenchHolidayCalendar({
      organizationId,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'metropole',
    });
    expect(metropolitan).toMatchObject({
      created: 0,
      updated: 0,
      unchanged: 11,
      removed: 2,
    });
    expect(await db.holiday.count({ where: { holidayCalendarId: calendarId } })).toBe(11);
  });

  it('n’écrase jamais silencieusement une collision manuelle', async () => {
    await db.holiday.update({
      where: {
        holidayCalendarId_date: {
          holidayCalendarId: calendarId,
          date: '2026-07-14',
        },
      },
      data: { name: 'Journée de l’entreprise', source: 'MANUAL' },
    });

    await expect(syncFrenchHolidayCalendar({
      organizationId,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'metropole',
    })).rejects.toMatchObject({ code: 'holiday_sync_conflict' });

    await db.holiday.update({
      where: {
        holidayCalendarId_date: {
          holidayCalendarId: calendarId,
          date: '2026-07-14',
        },
      },
      data: { name: '14 juillet', source: 'OFFICIAL_FR' },
    });
  });

  it('refuse un calendrier hors de l’organisation demandée', async () => {
    await expect(syncFrenchHolidayCalendar({
      organizationId: `${organizationId}-autre`,
      actorId,
      calendarId,
      range: { startYear: 2026, endYear: 2026 },
      zone: 'metropole',
    })).rejects.toMatchObject({ code: 'holiday_calendar_not_found' });
  });
});
